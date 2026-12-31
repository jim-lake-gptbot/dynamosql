import { SQLError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { statementTimeCell } from '@/lib/helpers/column_default';
import {
  lowerKeys,
  prepareDuplicateUpdate,
} from '@/lib/helpers/duplicate_update';
import type { DuplicateUpdatePlan } from '@/lib/helpers/duplicate_update';
import { tableIoFor } from '@/lib/perf';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { parallelLimit } from '@/tools/parallel_limit';

import { cellConvert } from '../helpers/cell_convert';

import { toTableInfo } from './catalog';
import { deleteRowWrites } from './delete';
import { readVersions } from './helpers/match_rows';
import {
  changedRow,
  convertAssigned,
  createEqualers,
} from './helpers/update_rows';
import { physicalId } from './identity';
import { decodeRow } from './select';
import {
  MVCC_TABLES,
  firstVisibleVersion,
  readAttr,
  tableEncoders,
} from './storage';
import { stageStatement } from './transaction';
import { encodeRow, fitsDecimalExactly } from './values';
import {
  commitPinnedWrite,
  declaredDataKey,
  encoderValues,
  findCurrentTable,
  isEmptyKey,
  newStatementState,
  secondaryWrites,
} from './write';

import type { CellRow, InsertParams, AffectedResult } from '../index';
import type { MvccContext, Snapshot, TableEncoders } from './storage';
import type {
  CommitPlanner,
  DataKey,
  PlanEntry,
  PlanRead,
  UniqueCheck,
} from './write';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { TableDef } from '@dynamodb/mvcc-types';

const ROW_ID_RESERVE = 32;
const ROW_READ_CONCURRENCY = 16;
const CONFLICT_MESSAGE =
  'mvcc insert kept conflicting with other commits; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc insert commit outcome is unresolved; the row may still be inserted';

interface RowIdRange {
  next: number;
  end: number;
}

interface Image {
  key: DataKey;
  item: ItemRecord;
}

interface PendingRow {
  existing: ItemRecord | undefined;
  image: Image | undefined;
  touched: boolean;
}

interface Conflict {
  rowId: string;
  keyName: string;
  keyValue: string;
  image: Image;
}

interface Built {
  cellRow: CellRow;
  image: Image;
  rowId: string;
}

const rowIdRanges = new WeakMap<object, Map<string, RowIdRange>>();

function uniqueChecksOf(
  table: TableDef,
  snapshot: Snapshot,
  encoders: TableEncoders,
  tx: number,
  image: Image
): UniqueCheck[] {
  return secondaryWrites(
    table,
    snapshot,
    encoders,
    image.item,
    tx,
    image.key,
    'insert'
  ).uniqueChecks;
}

function stripTxId(version: ItemRecord): ItemRecord {
  const item = { ...version };
  delete item.TX_ID;
  return item;
}

function changedEncoders(
  encoders: TableEncoders,
  before: ItemRecord,
  after: ItemRecord
): TableEncoders {
  return {
    ...encoders,
    secondary: encoders.secondary.filter(
      (encoder) =>
        JSON.stringify(encoderValues(encoder.columns, before).map(String)) !==
        JSON.stringify(encoderValues(encoder.columns, after).map(String))
    ),
  };
}

function duplicateError(conflict: Conflict): SQLError {
  return new SQLError({
    err: 'dup_primary_key_entry',
    args: [conflict.keyValue, conflict.keyName],
  });
}

export async function insertRowList(
  params: InsertParams
): Promise<AffectedResult> {
  ensureDynamodb(params);
  if (params.list.length === 0) {
    return { affectedRows: 0 };
  }
  const ctx: MvccContext = params;
  const { signal, session, database, transaction } = params;
  const domain = session.transactionDomain;
  const ranges =
    rowIdRanges.get(params.dynamodb) ?? new Map<string, RowIdRange>();
  rowIdRanges.set(params.dynamodb, ranges);
  let rowIds: number[] = [];
  let rowIdTableUuid = '';
  let affectedRows = 0;
  const outcome = { planEmpty: false };

  async function planner(
    ...args: Parameters<CommitPlanner>
  ): ReturnType<CommitPlanner> {
    const [snapshot, tx, attempt, ordinals] = args;
    signal.throwIfAborted();
    affectedRows = 0;
    outcome.planEmpty = false;
    const found = await findCurrentTable(
      ctx,
      snapshot,
      attempt,
      database,
      params.table
    );
    const current = found.snapshot;
    const table = found.table;
    const loaded = tableEncoders.get(table);
    if (loaded === undefined) {
      throw new Error(`mvcc table ${table.name} has no loaded index encoders`);
    }
    const encoders: TableEncoders = loaded;
    const declared = encoders.primary.columns;
    if (declared.length === 0 && rowIdTableUuid !== table.table_uuid) {
      const count = params.list.length;
      const rangeKey = `${domain}\u0000${table.table_uuid}`;
      const range = ranges.get(rangeKey) ?? { next: 1, end: 0 };
      rowIds = [];
      if (range.end - range.next + 1 < count) {
        for (; range.next <= range.end; range.next++) {
          rowIds.push(range.next);
        }
        signal.throwIfAborted();
        const increment = Math.max(count - rowIds.length, ROW_ID_RESERVE);
        const counter = await ctx.dynamodb.updateItem(
          {
            table: MVCC_TABLES.autoIncrement,
            key: { table_uuid: { S: table.table_uuid } },
            expression:
              'SET #next_id = if_not_exists(#next_id, :start) + :increment',
            names: { '#next_id': 'next_id' },
            values: {
              ':start': { N: '1' },
              ':increment': { N: String(increment) },
            },
            returnValues: 'ALL_NEW',
          },
          signal
        );
        const high = readAttr(
          counter,
          MVCC_TABLES.autoIncrement,
          'next_id',
          'N'
        );
        range.next = high - increment;
        range.end = high - 1;
      }
      while (rowIds.length < count) {
        rowIds.push(range.next);
        range.next += 1;
      }
      ranges.set(rangeKey, range);
      rowIdTableUuid = table.table_uuid;
    }

    const engineColumns = toTableInfo(table).column_list;
    const equalers = createEqualers(engineColumns, session, signal);
    const pending = new Map<string, PendingRow>();
    const owners = new Map<string, string>();
    const reads: PlanRead[] = [];
    const pkVersions = new Map<string, ItemRecord | undefined>();
    const uniqueVersions = new Map<string, ItemRecord | undefined>();

    async function fetchPk(
      lookups: { name: string; attr: AttributeValue }[]
    ): Promise<void> {
      const missing = new Map<string, { name: string; attr: AttributeValue }>();
      for (const lookup of lookups) {
        const rowId = physicalId(table.dynamodb_table, {
          [lookup.name]: lookup.attr,
        });
        if (!pkVersions.has(rowId)) {
          missing.set(rowId, lookup);
        }
      }
      if (missing.size === 0) {
        return;
      }
      const batch = [...missing];
      const versions = await readVersions({
        ctx,
        signal,
        snapshot: current,
        table,
        lookups: batch.map(([, lookup]) => lookup),
      });
      for (const [index, [rowId]] of batch.entries()) {
        pkVersions.set(rowId, versions[index]);
      }
    }

    async function fetchUnique(checks: UniqueCheck[]): Promise<void> {
      const missing = new Map<string, UniqueCheck>();
      for (const check of checks) {
        const tuple = physicalId(check.read.dynamodbTable, check.read.pk);
        if (!uniqueVersions.has(tuple)) {
          missing.set(tuple, check);
        }
      }
      if (missing.size === 0) {
        return;
      }
      const batch = [...missing];
      const versions = await parallelLimit(
        batch,
        ROW_READ_CONCURRENCY,
        async ([, check]) => firstVisibleVersion(ctx, current, check.query),
        signal
      );
      for (const [index, [tuple]] of batch.entries()) {
        uniqueVersions.set(tuple, versions[index]);
      }
    }

    function claim(
      rowId: string,
      previous: Image | undefined,
      next: Image | undefined
    ): void {
      for (const check of previous === undefined
        ? []
        : uniqueChecksOf(table, current, encoders, tx, previous)) {
        const tuple = physicalId(check.read.dynamodbTable, check.read.pk);
        if (owners.get(tuple) === rowId) {
          owners.delete(tuple);
        }
      }
      for (const check of next === undefined
        ? []
        : uniqueChecksOf(table, current, encoders, tx, next)) {
        owners.set(physicalId(check.read.dynamodbTable, check.read.pk), rowId);
      }
    }

    function setImage(rowId: string, image: Image | undefined): void {
      const entry = pending.get(rowId);
      claim(rowId, entry?.image, image);
      pending.set(rowId, { existing: entry?.existing, image, touched: true });
    }

    async function loadRow(
      name: string,
      attr: AttributeValue
    ): Promise<string> {
      const rowId = physicalId(table.dynamodb_table, { [name]: attr });
      if (pending.has(rowId)) {
        return rowId;
      }
      await fetchPk([{ name, attr }]);
      const version = pkVersions.get(rowId);
      const existing =
        version !== undefined && version.DELETED?.BOOL !== true
          ? version
          : undefined;
      const image =
        existing === undefined
          ? undefined
          : {
              key: declaredDataKey(encoders, existing),
              item: stripTxId(existing),
            };
      pending.set(rowId, { existing, image, touched: false });
      claim(rowId, undefined, image);
      return rowId;
    }

    async function findConflicts(image: Image): Promise<Conflict[]> {
      const conflictsByRow = new Map<string, Conflict>();
      function note(
        rowId: string | undefined,
        keyName: string,
        keyValue: string
      ): void {
        const live =
          rowId === undefined ? undefined : pending.get(rowId)?.image;
        if (
          rowId !== undefined &&
          live !== undefined &&
          !conflictsByRow.has(rowId)
        ) {
          conflictsByRow.set(rowId, { rowId, keyName, keyValue, image: live });
        }
      }
      if (declared.length > 0) {
        const attr = image.key.attr;
        const keyValue =
          attr.B === undefined
            ? String(attr.S ?? attr.N)
            : Buffer.from(attr.B).toString('hex');
        const rowId = await loadRow(image.key.name, attr);
        reads.push({
          dynamodbTable: table.dynamodb_table,
          pk: { [image.key.name]: attr },
        });
        note(rowId, 'PRIMARY', keyValue);
      }
      const primary = encoders.primary.key.name;
      for (const check of uniqueChecksOf(table, current, encoders, tx, image)) {
        reads.push(check.read);
        const tuple = physicalId(check.read.dynamodbTable, check.read.pk);
        if (!owners.has(tuple)) {
          await fetchUnique([check]);
          const version = uniqueVersions.get(tuple);
          const target =
            version?.DELETED?.BOOL === true ? undefined : version?.[primary];
          if (target !== undefined) {
            await loadRow(primary, target);
          }
        }
        note(owners.get(tuple), check.keyName, check.keyValue);
      }
      return [...conflictsByRow.values()];
    }

    const built: Built[] = [];
    for (const [index, givenRow] of params.list.entries()) {
      const given = lowerKeys(givenRow);
      const cellRow: CellRow = {};
      for (const column of engineColumns) {
        const value = given[column.name.toLowerCase()];
        const mvccColumn = table.columns.find(
          (col) => col.column_name === column.name
        );
        if (
          value !== undefined &&
          mvccColumn !== undefined &&
          mvccColumn.mysql_type === 'DECIMAL' &&
          fitsDecimalExactly(mvccColumn, value)
        ) {
          cellRow[column.name] = String(value);
        } else if (value !== undefined) {
          cellRow[column.name] = convertAssigned(value, column, {
            strict: session.strictMode,
            singleRow: params.single_row ?? false,
            ignore: params.is_ignore ?? false,
            timeZone:
              column.mysqlType === 'DATETIME' ? 'UTC' : session.timeZone,
          });
        } else if (column.default !== undefined) {
          cellRow[column.name] = cellConvert(column.default, column, {
            strict: true,
            singleRow: true,
            ignore: false,
            timeZone:
              column.mysqlType === 'DATETIME' ? 'UTC' : session.timeZone,
          });
        } else if (column.nullable) {
          cellRow[column.name] = null;
        } else {
          throw new SQLError({
            err: 'ER_NO_DEFAULT_FOR_FIELD',
            args: [column.name],
          });
        }
      }
      const row = encodeRow(table, cellRow);

      let key: DataKey;
      if (encoders.primary.encode === undefined) {
        const rowId = rowIds[index];
        if (rowId === undefined) {
          throw new Error(
            `mvcc insert has no generated row id for row ${index}`
          );
        }
        key = {
          name: 'DB_ROW_ID',
          attr: { N: String(rowId) },
          encoded: BigInt(rowId),
        };
      } else {
        key = declaredDataKey(encoders, row);
      }
      if (isEmptyKey(key.attr)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE', args: [key.name] });
      }

      const image: Image = { key, item: { ...row, [key.name]: key.attr } };
      built.push({
        cellRow,
        image,
        rowId: physicalId(table.dynamodb_table, { [key.name]: key.attr }),
      });
    }

    const prefetchChecks = built.flatMap(({ image }) =>
      uniqueChecksOf(table, current, encoders, tx, image)
    );
    await Promise.all([
      declared.length > 0
        ? fetchPk(built.map(({ image }) => image.key))
        : undefined,
      fetchUnique(prefetchChecks),
    ]);
    const primary = encoders.primary.key.name;
    const targets: { name: string; attr: AttributeValue }[] = [];
    for (const check of prefetchChecks) {
      const version = uniqueVersions.get(
        physicalId(check.read.dynamodbTable, check.read.pk)
      );
      const target =
        version?.DELETED?.BOOL === true ? undefined : version?.[primary];
      if (target !== undefined) {
        targets.push({ name: primary, attr: target });
      }
    }
    await fetchPk(targets);
    let duplicatePlan: DuplicateUpdatePlan | undefined;
    for (const { cellRow, image, rowId } of built) {
      const conflicts = await findConflicts(image);
      if (conflicts.length === 0) {
        setImage(rowId, image);
        affectedRows += 1;
        continue;
      }
      const first = conflicts[0];
      if (first === undefined) {
        throw new Error('mvcc insert conflict list is empty');
      }

      if (params.duplicate_mode === 'ignore') {
        continue;
      }
      if (
        params.duplicate_mode === 'update' &&
        params.on_duplicate_update !== undefined
      ) {
        const oldRow = decodeRow(table, first.image.item);
        const convertFlags = {
          strict: session.strictMode,
          singleRow: params.single_row ?? false,
          ignore: Boolean(params.is_ignore),
          timeZone: session.timeZone,
        };
        duplicatePlan ??= prepareDuplicateUpdate({
          session,
          signal,
          set: params.on_duplicate_update,
          columns: engineColumns,
          isIgnore: params.is_ignore,
        });
        const evaluated = duplicatePlan.evaluate(oldRow, cellRow);
        const sets = evaluated instanceof Promise ? await evaluated : evaluated;
        const newRow: CellRow = { ...oldRow };
        const assigned = new Set<string>();
        for (const { column, value } of sets) {
          const engineColumn = engineColumns.find(
            (col) => col.name.toLowerCase() === column.toLowerCase()
          );
          if (engineColumn === undefined) {
            throw new SQLError({ err: 'column_not_found', args: [column] });
          }
          newRow[engineColumn.name] = convertAssigned(
            value,
            engineColumn,
            convertFlags
          );
          assigned.add(engineColumn.name);
        }
        const assignedChanged = [...assigned].some((name) => {
          const equal = equalers.get(name);
          const a = oldRow[name];
          const b = newRow[name];
          return equal === undefined ? a !== b : !equal(a, b);
        });
        if (assignedChanged) {
          for (const column of engineColumns) {
            if (column.onUpdateNow && !assigned.has(column.name)) {
              newRow[column.name] = statementTimeCell({
                column,
                session,
                convertFlags,
              });
            }
          }
        }
        const changed = changedRow(
          table,
          first.image.item,
          oldRow,
          newRow,
          equalers
        );
        if (changed === undefined) {
          affectedRows += 1;
          continue;
        }
        const updatedKey =
          declared.length === 0
            ? first.image.key
            : declaredDataKey(encoders, changed.newItem);
        if (isEmptyKey(updatedKey.attr)) {
          throw new SQLError({
            err: 'ER_DATA_OUT_OF_RANGE',
            args: [updatedKey.name],
          });
        }
        const updated: Image = {
          key: updatedKey,
          item: {
            ...stripTxId(changed.newItem),
            [updatedKey.name]: updatedKey.attr,
          },
        };
        setImage(first.rowId, undefined);
        const clash = (await findConflicts(updated))[0];
        if (clash !== undefined) {
          if (params.is_ignore) {
            setImage(first.rowId, first.image);
            affectedRows += 1;
            continue;
          }
          throw duplicateError(clash);
        }
        setImage(
          physicalId(table.dynamodb_table, {
            [updatedKey.name]: updatedKey.attr,
          }),
          updated
        );
        affectedRows += 2;
        continue;
      }
      if (params.duplicate_mode !== 'replace') {
        throw duplicateError(first);
      }

      const oldRow = decodeRow(table, first.image.item);
      const keyCount =
        (declared.length > 0 ? 1 : 0) +
        encoders.secondary.filter((encoder) => encoder.index.unique).length;
      const same =
        keyCount === 1 &&
        Object.keys(oldRow).every((name) => {
          const equal = equalers.get(name);
          const a = oldRow[name];
          const b = cellRow[name];
          return equal === undefined ? a === b : equal(a, b);
        });
      const victims = new Set(conflicts.map((conflict) => conflict.rowId));
      for (const victim of victims) {
        setImage(victim, undefined);
      }
      setImage(rowId, image);
      affectedRows += victims.size - 1 + (same ? 1 : 2);
    }

    const statement = newStatementState(ordinals);
    const removals = { ordinals, uniqueTuples: new Map<string, Set<string>>() };
    const entries: PlanEntry[] = [];
    for (const row of pending.values()) {
      if (!row.touched || row.existing === undefined) {
        continue;
      }
      if (row.image === undefined) {
        const removal = deleteRowWrites(
          table,
          current,
          encoders,
          row.existing,
          tx,
          removals
        );
        entries.push(...removal.entries);
        reads.push(...removal.reads);
        continue;
      }
      const removed = secondaryWrites(
        table,
        current,
        changedEncoders(encoders, row.existing, row.image.item),
        row.existing,
        tx,
        row.image.key,
        'delete',
        removals
      );
      entries.push(...removed.entries);
      reads.push(...removed.uniqueChecks.map((check) => check.read));
    }
    for (const row of pending.values()) {
      if (!row.touched || row.image === undefined) {
        continue;
      }
      const { key, item } = row.image;
      const base = {
        table: `_${table.dynamodb_table}`,
        tableDef: table,
        dynamodbTable: table.dynamodb_table,
        pk: { [key.name]: key.attr },
      };
      if (row.existing === undefined) {
        const writes = secondaryWrites(
          table,
          current,
          encoders,
          item,
          tx,
          key,
          'insert',
          statement
        );
        reads.push(...writes.uniqueChecks.map((check) => check.read));
        entries.push(
          {
            ...base,
            item: { ...item, TX_ID: { N: String(tx) } },
            kind: 'insert',
            values: item,
          },
          ...writes.entries
        );
        continue;
      }
      const added = secondaryWrites(
        table,
        current,
        changedEncoders(encoders, row.existing, item),
        item,
        tx,
        key,
        'insert',
        statement
      );
      reads.push(...added.uniqueChecks.map((check) => check.read));
      entries.push(
        {
          ...base,
          item: { ...item, TX_ID: { N: String(tx) } },
          kind: 'update',
          values: item,
        },
        ...added.entries
      );
    }
    if (entries.length === 0) {
      outcome.planEmpty = true;
      return undefined;
    }
    const lastIndex = new Map<string, number>();
    for (const [index, entry] of entries.entries()) {
      lastIndex.set(physicalId(entry.dynamodbTable, entry.pk), index);
    }
    const coalesced = entries.filter(
      (entry, index) =>
        lastIndex.get(physicalId(entry.dynamodbTable, entry.pk)) === index
    );
    return { snapshot: current, entries: coalesced, reads };
  }

  const messages = {
    verb: 'insert' as const,
    conflict: CONFLICT_MESSAGE,
    unresolved: UNRESOLVED_MESSAGE,
  };
  const committed = transaction.autoCommit
    ? await commitPinnedWrite(ctx, transaction, messages, planner)
    : await stageStatement(ctx, transaction, planner);
  if (committed) {
    tableIoFor(database, params.table, 'MVCC').insert += affectedRows;
  }
  return { affectedRows: committed || outcome.planEmpty ? affectedRows : 0 };
}
