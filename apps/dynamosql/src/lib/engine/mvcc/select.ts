import { zstdDecompressSync } from 'node:zlib';

import { SQLError } from '@/error';
import { isColumnRef } from '@/lib/helpers/ast_helper';
import { countReads, tableIoFor } from '@/lib/perf';
import { SQLDate } from '@/lib/types/sql_date';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import { SQLTime } from '@/lib/types/sql_time';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { parallelLimit } from '@/tools/parallel_limit';

import { ROW_KEY } from '../index';

import { findTable, primaryColumnsOf, toTableInfo } from './catalog';
import { ExpressionNames } from './helpers/expression';
import { pushdownFilter } from './helpers/pushdown';
import { leaseLive, startLease } from './reader_lease';
import {
  cachedSnapshot,
  firstVisibleVersion,
  isVisible,
  readAttr,
  readSnapshot,
  tableEncoders,
} from './storage';
import { txStateFor } from './transaction';
import {
  decimalText,
  decodeDecimalCoefficient,
  doubleFromOrderedBytes,
} from './values';
import {
  MAX_CHANGE_ORDINAL,
  declaredDataKey,
  encoderValues,
  exactKeyItem,
  isEmptyKey,
  keyAttr,
  keyLiteral,
  keyText,
} from './write';

import type {
  CellRow,
  CellValue,
  FromJoin,
  RowListParams,
  RowListResult,
} from '../index';
import type { MvccContext, Snapshot } from './storage';
import type { KeyLiteral } from './write';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';

const BATCH_SIZE = 100;
const SCAN_PAGE_SIZE = 1000;
const ROW_READ_CONCURRENCY = 16;
const SECONDS_PER_DAY = 86400;
const MICROS_PER_SECOND = 1000000n;
const MAX_TIME_MICROS = 3020399000000n;
const MIN_YEAR = 1901;
const MAX_YEAR = 2155;
const SCHEMA_CHANGED_MESSAGE =
  'mvcc table definition changed during the read; retry the statement';
const MAX_READ_ATTEMPTS = 10;
// Lookup values are never NULL, so the hash encoder never reads the primary-key suffix.
const NO_NULL_PRIMARY_KEY = 0;

export async function getRowList(
  params: RowListParams
): Promise<RowListResult> {
  const { transaction } = params;
  const pinsAutocommit =
    transaction !== null &&
    !transaction.readOnly &&
    params.list.some((from) => params.rowKeyFroms?.has(from) === true);
  if (transaction === null || (transaction.autoCommit && !pinsAutocommit)) {
    return openRowList(params, undefined);
  }
  const ctx: MvccContext = {
    dynamodb: params.dynamodb,
    session: params.session,
    signal: params.signal,
  };
  const state = txStateFor(ctx, transaction);
  if (state.lease !== undefined && !leaseLive(state.lease)) {
    throw new SQLError('ER_LOCK_DEADLOCK');
  }
  let leased: Promise<Snapshot> | undefined;
  let launch: Snapshot;
  const pinned = state.tx !== undefined || state.reads.size > 0;
  if (state.lease === undefined) {
    const cached = pinned ? undefined : cachedSnapshot(ctx);
    launch =
      state.tx?.view ??
      (cached !== undefined &&
      params.list.every(
        (from) =>
          findTable(cached.catalog, from.db ?? '', from.table) !== undefined
      )
        ? cached
        : await state.ready);
    const started = startLease(ctx, transaction, Promise.resolve(launch));
    state.lease = started.lease;
    leased = started.leased;
    if (!pinned) {
      state.ready = leased;
    }
  } else {
    launch = state.tx?.view ?? (await state.ready);
  }
  const lease = state.lease;
  const result = await openRowList(params, launch);
  if (leased === undefined) {
    return result;
  }
  const leasedSnapshot = leased;
  for (const [from, source] of result.sourceMap) {
    result.sourceMap.set(
      from,
      (async function* (): AsyncIterable<CellRow[]> {
        let iterator = source[Symbol.asyncIterator]();
        let pending: Promise<IteratorResult<CellRow[]>> | undefined =
          iterator.next();
        pending.catch(() => undefined);
        let snapshot: Snapshot;
        try {
          snapshot = await leasedSnapshot;
        } catch (err) {
          void iterator.return?.();
          if (state.lease === lease) {
            state.lease = undefined;
          }
          throw err;
        }
        if (snapshot.head !== launch.head) {
          void iterator.return?.();
          if (pinned) {
            throw new SQLError('ER_LOCK_DEADLOCK');
          }
          const next = (await openRowList(params, snapshot)).sourceMap.get(
            from
          );
          if (next === undefined) {
            throw new Error(SCHEMA_CHANGED_MESSAGE);
          }
          iterator = next[Symbol.asyncIterator]();
          pending = undefined;
        }
        let exhausted = false;
        try {
          for (
            let page = await (pending ?? iterator.next());
            page.done !== true;
            page = await iterator.next()
          ) {
            yield page.value;
          }
          exhausted = true;
        } finally {
          if (!exhausted) {
            await iterator.return?.();
          }
        }
      })()
    );
  }
  return result;
}

async function openRowList(
  params: RowListParams,
  pinned: Snapshot | undefined
): Promise<RowListResult> {
  const ctx: MvccContext = {
    dynamodb: params.dynamodb,
    session: params.session,
    signal: params.signal,
  };
  const cached = pinned ?? cachedSnapshot(ctx);
  const fresh: Promise<Snapshot | undefined> =
    pinned === undefined ? readSnapshot(ctx) : Promise.resolve(pinned);
  fresh.catch(() => undefined);
  let launch = cached ?? (await fresh);
  if (
    launch !== undefined &&
    launch === cached &&
    params.list.some(
      (from) =>
        findTable(cached.catalog, from.db ?? '', from.table) === undefined
    )
  ) {
    launch = await fresh;
  }
  if (launch === undefined) {
    throw new SQLError({
      err: 'table_not_found',
      args: [params.list[0]?.table ?? ''],
    });
  }
  const snapshot = fresh.then((resolved) => {
    if (resolved === undefined) {
      throw new SQLError({
        err: 'table_not_found',
        args: [params.list[0]?.table ?? ''],
      });
    }
    return resolved;
  });
  snapshot.catch(() => undefined);
  const sourceMap: RowListResult['sourceMap'] = new Map();
  const tableInfoMap: RowListResult['tableInfoMap'] = new Map();
  for (const from of params.list) {
    const def = findTable(launch.catalog, from.db ?? '', from.table);
    if (def === undefined) {
      throw new SQLError({ err: 'table_not_found', args: [from.table] });
    }
    const columns = toTableInfo(def).column_list.map((column) => ({
      ...column,
      name_lc: column.name.toLowerCase(),
    }));
    tableInfoMap.set(from, { isCaseSensitive: false, is_open: false, columns });
    const equalities = new Map<string, KeyLiteral>();
    let pushdown: Pushdown | undefined;
    if (
      !from.join?.includes('LEFT') &&
      params.nullableFroms?.has(from) !== true
    ) {
      collectEqualities(params, from, params.where, equalities);
      const transaction = params.transaction;
      pushdown = {
        from,
        where: params.where,
        columnRefMap: params.columnRefMap,
        clean: (current: Snapshot): boolean =>
          (current.dirty.get(def.dynamodb_table) ?? -1) < current.floor &&
          (transaction === null ||
            transaction.autoCommit ||
            ![...txStateFor(ctx, transaction).changes.values()].some(
              (change) => change.dynamodbTable === def.dynamodb_table
            )),
      };
    }
    sourceMap.set(
      from,
      countReads(
        rowBatches(
          ctx,
          from,
          def,
          launch,
          snapshot,
          equalities,
          pinned !== undefined,
          params.rowKeyFroms?.has(from) === true,
          pushdown,
          params.requestAll.get(from) === true
            ? undefined
            : params.requestSets.get(from)
        ),
        tableIoFor(
          from.db ?? params.session.getCurrentDatabase(),
          from.table,
          'MVCC'
        )
      )
    );
  }
  return { sourceMap, tableInfoMap, orderMap: new Map() };
}

function collectEqualities(
  params: RowListParams,
  from: FromJoin,
  expr: unknown,
  equalities: Map<string, KeyLiteral>
): void {
  if (
    typeof expr !== 'object' ||
    expr === null ||
    !('type' in expr) ||
    expr.type !== 'binary_expr' ||
    !('operator' in expr) ||
    !('left' in expr) ||
    !('right' in expr)
  ) {
    return;
  }
  if (expr.operator === 'AND') {
    collectEqualities(params, from, expr.left, equalities);
    collectEqualities(params, from, expr.right, equalities);
    return;
  }
  if (expr.operator !== '=') {
    return;
  }
  const ref = isColumnRef(expr.left) ? expr.left : expr.right;
  const literal = keyLiteral(ref === expr.left ? expr.right : expr.left);
  if (
    !isColumnRef(ref) ||
    literal === undefined ||
    typeof ref.column !== 'string' ||
    params.columnRefMap.get(ref)?.from !== from
  ) {
    return;
  }
  const name = ref.column.toLowerCase();
  if (!equalities.has(name)) {
    equalities.set(name, literal);
  }
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return (
    a.head === b.head &&
    a.highest === b.highest &&
    a.floor === b.floor &&
    a.schemaId === b.schemaId
  );
}

async function collectItems(
  pages: AsyncIterable<ItemRecord[]>
): Promise<ItemRecord[]> {
  const items: ItemRecord[] = [];
  for await (const page of pages) {
    items.push(...page);
  }
  return items;
}

type ReadPlan =
  | { kind: 'rows'; rows: CellRow[] }
  | { kind: 'scan'; pages: AsyncIterator<ItemRecord[]> };

interface Pushdown {
  from: FromJoin;
  where: RowListParams['where'];
  columnRefMap: RowListParams['columnRefMap'];
  clean: (snapshot: Snapshot) => boolean;
}

async function planRead(
  ctx: MvccContext,
  from: FromJoin,
  tableUuid: string,
  snapshot: Snapshot,
  equalities: Map<string, KeyLiteral>,
  keyed: boolean,
  pushdown: Pushdown | undefined,
  requested: Set<string> | undefined
): Promise<{
  def: TableDef;
  plan: ReadPlan;
  first?: IteratorResult<ItemRecord[]>;
}> {
  const def = findTable(snapshot.catalog, from.db ?? '', from.table);
  if (def === undefined || def.table_uuid !== tableUuid) {
    throw new Error(SCHEMA_CHANGED_MESSAGE);
  }
  const encoders = tableEncoders.get(def);
  if (encoders === undefined) {
    throw new Error(`mvcc table ${def.name} has no loaded index encoders`);
  }
  const dataTable = `_${def.dynamodb_table}`;
  const keyName = encoders.primary.key.name;
  const timeZone = ctx.session.timeZone;
  const wanted =
    requested === undefined
      ? undefined
      : new Set([...requested].map((name) => name.toLowerCase()));
  const requestedAttrs =
    wanted === undefined
      ? undefined
      : def.columns
          .filter((column) => wanted.has(column.column_name.toLowerCase()))
          .map((column) => column.dynamodb_name);
  function projectionFor(names: ExpressionNames): string | undefined {
    return requestedAttrs === undefined
      ? undefined
      : names.projection(['TX_ID', 'DELETED', keyName, ...requestedAttrs]);
  }
  const primaryColumns = primaryColumnsOf(def);
  const primaryItem =
    primaryColumns.length > 0
      ? exactKeyItem(def, primaryColumns, equalities, timeZone)
      : undefined;
  if (primaryItem !== undefined) {
    const lookup = declaredDataKey(encoders, primaryItem);
    if (isEmptyKey(lookup.attr)) {
      return { def, plan: { kind: 'rows', rows: [] } };
    }
    const names = new ExpressionNames();
    const version = await firstVisibleVersion(ctx, snapshot, {
      table: dataTable,
      keyCondition: `${names.name(lookup.name)} = ${names.value(lookup.attr)} AND ${names.name('TX_ID')} <= ${names.num(snapshot.ownTx ?? snapshot.highest)}`,
      projection: projectionFor(names),
      names: names.names,
      values: names.values,
    });
    const rows =
      version === undefined || version.DELETED?.BOOL === true
        ? []
        : [decodeRow(def, version, keyed ? lookup.attr : undefined)];
    return { def, plan: { kind: 'rows', rows } };
  }
  const ranked = [...encoders.secondary].sort(
    (a, b) => Number(b.index.unique) - Number(a.index.unique)
  );
  for (const encoder of ranked) {
    const item = exactKeyItem(def, encoder.columns, equalities, timeZone);
    if (item === undefined) {
      continue;
    }
    const values = encoderValues(encoder.columns, item);
    const indexTable = `_${encoder.index.dynamodb_table}`;
    let entries: ItemRecord[];
    if (encoder.indexType === 'BTREE') {
      const names = new ExpressionNames();
      entries = await collectItems(
        ctx.dynamodb.queryIter({
          table: indexTable,
          keyCondition: `${names.name('INDEX_PARTITION')} = ${names.str('ALL')} AND ${names.name('INDEX_TX_ID')} BETWEEN ${names.value({ B: encoder.encode(values, 0, 0)[1] })} AND ${names.value({ B: encoder.encode(values, snapshot.ownTx ?? snapshot.highest, MAX_CHANGE_ORDINAL)[1] })}`,
          names: names.names,
          values: names.values,
          forward: false,
          consistent: true,
          signal: ctx.signal,
        })
      );
    } else {
      const [hashKey, upper] = encoder.encode(
        values,
        snapshot.ownTx ?? snapshot.highest,
        MAX_CHANGE_ORDINAL,
        NO_NULL_PRIMARY_KEY
      );
      const partition = keyAttr(encoder.key.type, hashKey);
      if (isEmptyKey(partition)) {
        continue;
      }
      const names = new ExpressionNames();
      const partitionName = names.name(encoder.key.name);
      const partitionValue = names.value(partition);
      entries = await collectItems(
        ctx.dynamodb.queryIter({
          table: indexTable,
          keyCondition: encoder.unique
            ? `${partitionName} = ${partitionValue} AND ${names.name('TX_ID')} <= ${names.num(snapshot.ownTx ?? snapshot.highest)}`
            : `${partitionName} = ${partitionValue} AND ${names.name('INDEX_TX_ID')} <= ${names.value(typeof upper === 'object' ? { B: upper } : { N: String(upper) })}`,
          names: names.names,
          values: names.values,
          forward: false,
          consistent: true,
          signal: ctx.signal,
        })
      );
    }
    const resolved = new Set<string>();
    const targets: AttributeValue[] = [];
    for (const entry of entries) {
      const target = entry[keyName];
      if (target === undefined) {
        throw new Error(`mvcc ${indexTable} entry is missing ${keyName}`);
      }
      const identity = keyText(target);
      if (
        resolved.has(identity) ||
        !(await isVisible(
          ctx,
          snapshot,
          readAttr(entry, indexTable, 'TX_ID', 'N')
        ))
      ) {
        continue;
      }
      resolved.add(identity);
      if (entry.DELETED?.BOOL !== true) {
        targets.push(target);
      }
    }
    const versions = await parallelLimit(
      targets,
      ROW_READ_CONCURRENCY,
      async (target) => {
        const names = new ExpressionNames();
        return firstVisibleVersion(ctx, snapshot, {
          table: dataTable,
          keyCondition: `${names.name(keyName)} = ${names.value(target)} AND ${names.name('TX_ID')} <= ${names.num(snapshot.ownTx ?? snapshot.highest)}`,
          projection: projectionFor(names),
          names: names.names,
          values: names.values,
        });
      },
      ctx.signal
    );
    const rows = versions
      .filter(
        (version): version is ItemRecord =>
          version !== undefined && version.DELETED?.BOOL !== true
      )
      .map((version) =>
        decodeRow(def, version, keyed ? version[keyName] : undefined)
      );
    return { def, plan: { kind: 'rows', rows } };
  }
  const scanNames = new ExpressionNames();
  const snapshotCond = `${scanNames.name('TX_ID')} <= ${scanNames.num(snapshot.ownTx ?? snapshot.highest)}`;
  let filter = snapshotCond;
  if (pushdown?.clean(snapshot) === true) {
    const pushed = pushdownFilter({
      def,
      from: pushdown.from,
      where: pushdown.where,
      columnRefMap: pushdown.columnRefMap,
      names: scanNames,
      timeZone: ctx.session.timeZone,
    });
    if (pushed.filter !== undefined) {
      filter = `${snapshotCond} AND ${pushed.filter}`;
    }
  }
  const pages = ctx.dynamodb.scanIter({
    table: dataTable,
    filter,
    projection: projectionFor(scanNames),
    names: scanNames.names,
    values: scanNames.values,
    consistent: true,
    limit: SCAN_PAGE_SIZE,
    signal: ctx.signal,
  });
  return { def, plan: { kind: 'scan', pages }, first: await pages.next() };
}

async function* rowBatches(
  ctx: MvccContext,
  from: FromJoin,
  launchDef: TableDef,
  launch: Snapshot,
  fresh: Promise<Snapshot>,
  equalities: Map<string, KeyLiteral>,
  pinned: boolean,
  keyed: boolean,
  pushdown: Pushdown | undefined,
  requested: Set<string> | undefined
): AsyncIterable<CellRow[]> {
  const speculative = planRead(
    ctx,
    from,
    launchDef.table_uuid,
    launch,
    equalities,
    keyed,
    pushdown,
    requested
  );
  speculative.catch(() => undefined);
  let current = await fresh;
  let read = sameSnapshot(current, launch)
    ? await speculative
    : await planRead(
        ctx,
        from,
        launchDef.table_uuid,
        current,
        equalities,
        keyed,
        pushdown,
        requested
      );
  for (let attempt = 1; !pinned && read.plan.kind === 'rows'; attempt++) {
    const after = await readSnapshot(ctx, true);
    if (after === undefined) {
      throw new SQLError({ err: 'table_not_found', args: [from.table] });
    }
    if (after.floor === current.floor) {
      break;
    }
    if (attempt >= MAX_READ_ATTEMPTS) {
      throw new Error(SCHEMA_CHANGED_MESSAGE);
    }
    ctx.signal.throwIfAborted();
    current = after;
    read = await planRead(
      ctx,
      from,
      launchDef.table_uuid,
      current,
      equalities,
      keyed,
      pushdown,
      requested
    );
  }
  const { def, plan } = read;
  if (
    def !== launchDef &&
    JSON.stringify(def.columns) !== JSON.stringify(launchDef.columns)
  ) {
    throw new Error(SCHEMA_CHANGED_MESSAGE);
  }
  if (plan.kind === 'rows') {
    if (plan.rows.length > 0) {
      yield plan.rows;
    }
    return;
  }
  const encoders = tableEncoders.get(def);
  if (encoders === undefined) {
    throw new Error(`mvcc table ${def.name} has no loaded index encoders`);
  }
  const keyName = encoders.primary.key.name;
  let batch: CellRow[] = [];
  let group: ItemRecord[] = [];
  let groupKey: string | undefined;

  async function closeGroup(): Promise<void> {
    const versions = group.sort(
      (a, b) =>
        readAttr(b, def.dynamodb_table, 'TX_ID', 'N') -
        readAttr(a, def.dynamodb_table, 'TX_ID', 'N')
    );
    group = [];
    for (const version of versions) {
      const txId = readAttr(version, def.dynamodb_table, 'TX_ID', 'N');
      if (!(await isVisible(ctx, current, txId))) {
        continue;
      }
      if (version.DELETED?.BOOL !== true) {
        batch.push(
          decodeRow(def, version, keyed ? version[keyName] : undefined)
        );
      }
      return;
    }
  }

  for (
    let page = read.first;
    page !== undefined && page.done !== true;
    page = await plan.pages.next()
  ) {
    ctx.signal.throwIfAborted();
    for (const item of page.value) {
      const key = keyText(item[keyName]);
      if (key !== groupKey) {
        await closeGroup();
        groupKey = key;
      }
      group.push(item);
    }
    if (batch.length >= BATCH_SIZE) {
      yield batch;
      batch = [];
    }
  }
  await closeGroup();
  if (batch.length > 0) {
    yield batch;
  }
  if (pinned) {
    return;
  }
  const after = await readSnapshot(ctx, true);
  if (after === undefined || after.floor !== current.floor) {
    throw new Error(SCHEMA_CHANGED_MESSAGE);
  }
}

export function decodeRow(
  def: TableDef,
  version: ItemRecord,
  key?: AttributeValue
): CellRow {
  const row: CellRow = {};
  if (key !== undefined) {
    const text =
      key.B !== undefined
        ? Buffer.from(key.B).toString('latin1')
        : (key.S ?? key.N);
    if (text === undefined) {
      throw new Error(`mvcc ${def.dynamodb_table} row key has no value`);
    }
    row[ROW_KEY] = text;
  }
  for (const column of def.columns) {
    const attr = version[column.dynamodb_name];
    let value: CellValue;
    if (attr === undefined || attr.NULL === true) {
      value = null;
    } else if (attr.S !== undefined) {
      value = attr.S;
    } else if (attr.B !== undefined) {
      const bytes = attr.B;
      switch (column.mysql_type) {
        case 'DOUBLE':
        case 'FLOAT':
          value = doubleFromOrderedBytes(bytes);
          break;
        case 'DECIMAL':
          value = decimalText(column, decodeDecimalCoefficient(bytes));
          break;
        case 'JSON':
          value = zstdDecompressSync(bytes).toString('utf8');
          break;
        default:
          value = Buffer.from(bytes);
      }
    } else if (attr.N !== undefined) {
      const text = attr.N;
      switch (column.mysql_type) {
        case 'TINYINT':
        case 'SMALLINT':
        case 'MEDIUMINT':
        case 'INT':
        case 'BIGINT':
        case 'BIT': {
          if (!/^-?\d+$/.test(text)) {
            throw new SQLError({
              err: 'ER_DATA_OUT_OF_RANGE',
              args: [column.column_name],
            });
          }
          const big = BigInt(text);
          const safe = Number(big);
          if (Number.isSafeInteger(safe)) {
            value = safe;
          } else if (
            column.mysql_type === 'BIGINT' ||
            column.mysql_type === 'BIT'
          ) {
            value = big;
          } else {
            throw new SQLError({
              err: 'ER_DATA_OUT_OF_RANGE',
              args: [column.column_name],
            });
          }
          break;
        }
        case 'DECIMAL':
        case 'FLOAT':
        case 'DOUBLE': {
          value = Number(text);
          if (!Number.isFinite(value)) {
            throw new SQLError({
              err: 'ER_DATA_OUT_OF_RANGE',
              args: [column.column_name],
            });
          }
          break;
        }
        case 'YEAR': {
          const year = Number(text);
          if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
            throw new SQLError({
              err: 'ER_DATA_OUT_OF_RANGE',
              args: [column.column_name],
            });
          }
          value = year;
          break;
        }
        case 'DATE': {
          const days = Number(text);
          if (!Number.isInteger(days)) {
            throw new SQLError({
              err: 'ER_DATA_OUT_OF_RANGE',
              args: [column.column_name],
            });
          }
          value = new SQLDate({
            time: days * SECONDS_PER_DAY,
            timeZone: '+00:00',
          });
          break;
        }
        case 'DATETIME':
        case 'TIMESTAMP': {
          const micros = BigInt(text);
          const seconds =
            micros >= 0n
              ? micros / MICROS_PER_SECOND
              : (micros - MICROS_PER_SECOND + 1n) / MICROS_PER_SECOND;
          value = new SQLDateTime({
            time: Number(seconds),
            fraction: Number(micros - seconds * MICROS_PER_SECOND) / 1e6,
            decimals: declaredFsp(column),
          });
          break;
        }
        case 'TIME': {
          const micros = BigInt(text);
          if (micros > MAX_TIME_MICROS || micros < -MAX_TIME_MICROS) {
            throw new SQLError({
              err: 'ER_DATA_OUT_OF_RANGE',
              args: [column.column_name],
            });
          }
          value = new SQLTime({
            time: Number(micros) / 1e6,
            decimals: declaredFsp(column),
          });
          break;
        }
        default:
          throw new SQLError({
            err: 'ER_DATA_OUT_OF_RANGE',
            args: [column.column_name],
          });
      }
    } else {
      throw new SQLError({
        err: 'ER_DATA_OUT_OF_RANGE',
        args: [column.column_name],
      });
    }
    row[column.column_name] = value;
  }
  return row;
}

function declaredFsp(column: ColumnDef): number {
  if (column.fsp === null || column.fsp < 0 || column.fsp > 6) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return column.fsp;
}
