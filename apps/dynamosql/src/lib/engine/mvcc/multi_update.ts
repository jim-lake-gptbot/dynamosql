import { SQLError } from '@/error';
import { cellConvert, cellValueEqual } from '@/lib/engine/helpers/cell_convert';
import { tableIoFor } from '@/lib/perf';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import { primaryColumnsOf, toTableInfo } from './catalog';
import { deleteRowWrites } from './delete';
import { readVersions } from './helpers/match_rows';
import { physicalId } from './identity';
import { decodeRow } from './select';
import { firstVisibleVersion, tableEncoders } from './storage';
import { rowKeyAttr, stageStatement } from './transaction';
import { CONFLICT_MESSAGE, UNRESOLVED_MESSAGE } from './update';
import { encodeRow } from './values';
import {
  commitPinnedWrite,
  declaredDataKey,
  encoderValues,
  findCurrentTable,
  isEmptyKey,
  newStatementState,
  secondaryWrites,
} from './write';

import type {
  CellRow,
  ChangedResult,
  MultiUpdateParams,
  UpdateChange,
} from '../index';
import type { KeyLookup } from './helpers/match_rows';
import type { MvccContext, Snapshot } from './storage';
import type { PlanEntry, PlanRead, UniqueCheck } from './write';

interface Counts {
  matched: number;
  changed: number;
}

interface UniqueScope {
  ctx: MvccContext;
  snapshot: Snapshot;
  freedByRow: Set<string>;
  freed: Set<string>;
  live: Set<string>;
}

async function uniqueConflict(
  signal: AbortSignal,
  scope: UniqueScope,
  checks: UniqueCheck[]
): Promise<UniqueCheck | undefined> {
  for (const check of checks) {
    const id = physicalId(check.read.dynamodbTable, check.read.pk);
    if (scope.live.has(id)) {
      return check;
    }
    if (scope.freed.has(id) || scope.freedByRow.has(id)) {
      continue;
    }
    signal.throwIfAborted();
    const version = await firstVisibleVersion(scope.ctx, scope.snapshot, check);
    if (version !== undefined && version.DELETED?.BOOL !== true) {
      return check;
    }
  }
  return undefined;
}

export async function multipleUpdate(
  params: MultiUpdateParams
): Promise<ChangedResult> {
  const { dynamodb, session, signal, transaction, list, ignore } = params;
  const ctx: MvccContext = { dynamodb, session, signal };
  let perChange = new Map<UpdateChange, Counts>();
  const messages = {
    verb: 'update' as const,
    conflict: CONFLICT_MESSAGE,
    unresolved: UNRESOLVED_MESSAGE,
  };

  async function planUpdate(
    snapshot: Snapshot,
    tx: number,
    attempt: number,
    ordinals: Map<string, number>
  ) {
    signal.throwIfAborted();
    perChange = new Map();
    const statement = newStatementState(ordinals);
    const images = new Map<string, ItemRecord | null>();
    const freed = new Set<string>();
    const live = new Set<string>();
    const entries: PlanEntry[] = [];
    const reads: PlanRead[] = [];
    let current = snapshot;

    for (const change of list) {
      const found = await findCurrentTable(
        ctx,
        current,
        attempt,
        change.database,
        change.table
      );
      current = found.snapshot;
      const table = found.table;
      const encoders = tableEncoders.get(table);
      if (encoders === undefined) {
        throw new Error(
          `mvcc table ${table.name} has no loaded index encoders`
        );
      }
      const keyName = encoders.primary.key.name;
      const keyType = encoders.primary.key.type;
      const keyColumns = primaryColumnsOf(table);
      const engineColumns = toTableInfo(table).column_list;
      const dataTable = table.dynamodb_table;

      const lookups: KeyLookup[] = [];
      const queued = new Set<string>();
      for (const update of change.update_list) {
        const attr = rowKeyAttr(keyType, String(update.key));
        const id = physicalId(dataTable, { [keyName]: attr });
        if (!images.has(id) && !queued.has(id)) {
          queued.add(id);
          lookups.push({ name: keyName, attr });
        }
      }
      reads.push(
        ...lookups.map((lookup) => ({
          dynamodbTable: dataTable,
          pk: { [lookup.name]: lookup.attr },
        }))
      );
      const versions = await readVersions({
        ctx,
        signal,
        snapshot: current,
        table,
        lookups,
      });
      lookups.forEach((lookup, i) => {
        const version = versions[i];
        const id = physicalId(dataTable, { [lookup.name]: lookup.attr });
        const isLive = version !== undefined && version.DELETED?.BOOL !== true;
        images.set(id, isLive ? version : null);
      });

      const counts: Counts = { matched: 0, changed: 0 };
      perChange.set(change, counts);
      for (const update of change.update_list) {
        const attr = rowKeyAttr(keyType, String(update.key));
        const id = physicalId(dataTable, { [keyName]: attr });
        const version = images.get(id);
        if (!version) {
          continue;
        }
        counts.matched += 1;

        const row = decodeRow(table, version);
        const updatedRow: CellRow = { ...row };
        for (const set of update.set_list) {
          const column = table.columns.find(
            (col) => col.column_name.toLowerCase() === set.column.toLowerCase()
          );
          const engineColumn = engineColumns.find(
            (col) => col.name.toLowerCase() === set.column.toLowerCase()
          );
          if (column === undefined || engineColumn === undefined) {
            throw new SQLError({ err: 'column_not_found', args: [set.column] });
          }
          const converted = cellConvert(set.value, engineColumn, {
            strict: session.strictMode,
            singleRow: false,
            ignore: ignore ?? false,
            timeZone: session.timeZone,
          });
          if (
            converted === null &&
            set.value !== null &&
            session.strictMode &&
            !ignore
          ) {
            throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE' });
          }
          updatedRow[column.column_name] = converted;
        }
        const changedColumns = table.columns.filter(
          (col) =>
            !cellValueEqual(row[col.column_name], updatedRow[col.column_name])
        );
        if (changedColumns.length === 0) {
          continue;
        }

        const encodedUpdate = encodeRow(table, updatedRow);
        const newItem: ItemRecord = { ...version };
        for (const column of changedColumns) {
          newItem[column.dynamodb_name] = encodedUpdate[
            column.dynamodb_name
          ] ?? { NULL: true };
        }
        const oldKey = declaredDataKey(encoders, version);
        const keyChanged = changedColumns.some((col) =>
          keyColumns.some((key) => key.column_name === col.column_name)
        );

        if (!keyChanged) {
          const secondaryWithout = {
            ...encoders,
            secondary: encoders.secondary.filter(
              (encoder) =>
                JSON.stringify(
                  encoderValues(encoder.columns, version).map(String)
                ) !==
                JSON.stringify(
                  encoderValues(encoder.columns, newItem).map(String)
                )
            ),
          };
          const removed = secondaryWrites(
            table,
            current,
            secondaryWithout,
            version,
            tx,
            oldKey,
            'delete',
            newStatementState(statement.ordinals)
          );
          const added = secondaryWrites(
            table,
            current,
            secondaryWithout,
            newItem,
            tx,
            oldKey,
            'insert',
            newStatementState(statement.ordinals)
          );
          const scope: UniqueScope = {
            ctx,
            snapshot: current,
            freedByRow: new Set(
              removed.uniqueChecks.map((check) =>
                physicalId(check.read.dynamodbTable, check.read.pk)
              )
            ),
            freed,
            live,
          };
          const conflict = await uniqueConflict(
            signal,
            scope,
            added.uniqueChecks
          );
          if (conflict !== undefined) {
            if (!ignore) {
              throw new SQLError({
                err: 'dup_primary_key_entry',
                args: [conflict.keyValue, conflict.keyName],
              });
            }
            continue;
          }
          for (const check of removed.uniqueChecks) {
            freed.add(physicalId(check.read.dynamodbTable, check.read.pk));
          }
          for (const check of added.uniqueChecks) {
            live.add(physicalId(check.read.dynamodbTable, check.read.pk));
          }
          const image: ItemRecord = { ...newItem };
          delete image.TX_ID;
          images.set(id, newItem);
          entries.push(
            {
              table: `_${dataTable}`,
              item: { ...image, TX_ID: { N: String(tx) } },
              kind: 'update',
              tableDef: table,
              dynamodbTable: dataTable,
              pk: { [oldKey.name]: oldKey.attr },
              values: image,
            },
            ...removed.entries,
            ...added.entries
          );
          reads.push(
            ...removed.uniqueChecks.map((check) => check.read),
            ...added.uniqueChecks.map((check) => check.read)
          );
          counts.changed += 1;
          continue;
        }

        const newKey = declaredDataKey(encoders, newItem);
        if (isEmptyKey(newKey.attr)) {
          throw new SQLError({
            err: 'ER_DATA_OUT_OF_RANGE',
            args: [newKey.name],
          });
        }
        const newId = physicalId(dataTable, { [newKey.name]: newKey.attr });
        const overlay = images.get(newId);
        const newKeyRead: PlanRead = {
          dynamodbTable: dataTable,
          pk: { [newKey.name]: newKey.attr },
        };
        let occupied = overlay !== undefined && overlay !== null;
        if (overlay === undefined) {
          signal.throwIfAborted();
          const [visible] = await readVersions({
            ctx,
            signal,
            snapshot: current,
            table,
            lookups: [{ name: newKey.name, attr: newKey.attr }],
          });
          occupied = visible !== undefined && visible.DELETED?.BOOL !== true;
        }
        if (occupied) {
          if (!ignore) {
            throw new SQLError({
              err: 'dup_primary_key_entry',
              args: [
                newKey.attr.B === undefined
                  ? String(newKey.attr.S ?? newKey.attr.N)
                  : Buffer.from(newKey.attr.B).toString('hex'),
                'PRIMARY',
              ],
            });
          }
          continue;
        }

        const removed = deleteRowWrites(
          table,
          current,
          encoders,
          version,
          tx,
          newStatementState(statement.ordinals)
        );
        const added = secondaryWrites(
          table,
          current,
          encoders,
          newItem,
          tx,
          newKey,
          'insert',
          newStatementState(statement.ordinals)
        );
        const oldId = physicalId(dataTable, { [oldKey.name]: oldKey.attr });
        const scope: UniqueScope = {
          ctx,
          snapshot: current,
          freedByRow: new Set([
            oldId,
            ...removed.reads.map((read) =>
              physicalId(read.dynamodbTable, read.pk)
            ),
          ]),
          freed,
          live,
        };
        const conflict = await uniqueConflict(
          signal,
          scope,
          added.uniqueChecks
        );
        if (conflict !== undefined) {
          if (!ignore) {
            throw new SQLError({
              err: 'dup_primary_key_entry',
              args: [conflict.keyValue, conflict.keyName],
            });
          }
          continue;
        }

        freed.add(oldId);
        for (const read of removed.reads) {
          freed.add(physicalId(read.dynamodbTable, read.pk));
        }
        for (const check of added.uniqueChecks) {
          live.add(physicalId(check.read.dynamodbTable, check.read.pk));
        }
        const image: ItemRecord = { ...newItem, [newKey.name]: newKey.attr };
        delete image.TX_ID;
        images.set(oldId, null);
        images.set(newId, image);
        entries.push(
          ...removed.entries,
          {
            table: `_${dataTable}`,
            item: { ...image, TX_ID: { N: String(tx) } },
            kind: 'insert',
            tableDef: table,
            dynamodbTable: dataTable,
            pk: { [newKey.name]: newKey.attr },
            values: image,
          },
          ...added.entries
        );
        reads.push(
          newKeyRead,
          ...removed.reads,
          ...added.uniqueChecks.map((check) => check.read)
        );
        counts.changed += 1;
      }
    }

    const writes = new Map<string, PlanEntry>();
    for (const entry of entries) {
      writes.set(physicalId(entry.dynamodbTable, entry.pk), entry);
    }
    const readSet = new Map<string, PlanRead>();
    for (const read of reads) {
      readSet.set(physicalId(read.dynamodbTable, read.pk), read);
    }
    return {
      snapshot: current,
      entries: [...writes.values()],
      reads: [...readSet.values()],
    };
  }

  const committed = transaction.autoCommit
    ? await commitPinnedWrite(ctx, transaction, messages, planUpdate)
    : await stageStatement(ctx, transaction, planUpdate);
  let matchedRows = 0;
  let changedRows = 0;
  for (const [change, counts] of perChange) {
    matchedRows += counts.matched;
    if (committed) {
      changedRows += counts.changed;
      tableIoFor(change.database, change.table, 'MVCC').update +=
        counts.changed;
    }
  }
  return { affectedRows: matchedRows, changedRows };
}
