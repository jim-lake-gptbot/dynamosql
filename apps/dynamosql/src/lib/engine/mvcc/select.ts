import { zstdDecompressSync } from 'node:zlib';

import { INDEX_TX_ID_BYTES } from '@dynamosql/mvcc-index-encode';

import { SQLError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { isColumnRef } from '@/lib/helpers/ast_helper';
import { countReads, tableIoFor } from '@/lib/perf';
import { SQLDate } from '@/lib/types/sql_date';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import { SQLJson } from '@/lib/types/sql_json';
import { SQLTime } from '@/lib/types/sql_time';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { parallelLimit } from '@/tools/parallel_limit';

import { ROW_KEY } from '../index';

import { findTable, primaryColumnsOf, toTableInfo } from './catalog';
import { ExpressionNames } from './helpers/expression';
import { pushdownFilter } from './helpers/pushdown';
import { fullBtreeRange, planBtreeRange } from './helpers/range_plan';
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
  OrderBySpec,
  RowListParams,
  RowListResult,
} from '../index';
import type {
  MvccContext,
  SecondaryEncoder,
  Snapshot,
  TableEncoders,
} from './storage';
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
  ensureDynamodb(params);
  const { transaction } = params;
  const pinsAutocommit =
    transaction !== null &&
    !transaction.readOnly &&
    params.list.some((from) => params.rowKeyFroms?.has(from) === true);
  if (transaction === null || (transaction.autoCommit && !pinsAutocommit)) {
    return openRowList(params, undefined, undefined);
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
  const result = await openRowList(params, launch, undefined);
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
          const next = (
            await openRowList(params, snapshot, result.promises)
          ).sourceMap.get(from);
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
  pinned: Snapshot | undefined,
  promised: Map<FromJoin, OrderPromise> | undefined
): Promise<RowListResult & { promises: Map<FromJoin, OrderPromise> }> {
  ensureDynamodb(params);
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
  const orderMap: RowListResult['orderMap'] = new Map();
  const promises = new Map<FromJoin, OrderPromise>();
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
    const requested =
      params.requestAll.get(from) === true
        ? undefined
        : params.requestSets.get(from);
    const orderSpec = params.orderBy?.get(from);
    const encoders = tableEncoders.get(def);
    if (encoders === undefined) {
      throw new Error(`mvcc table ${def.name} has no loaded index encoders`);
    }
    const choice = chooseReadPlan({
      def,
      encoders,
      equalities,
      pushdown,
      timeZone: params.session.timeZone,
      snapshotTx: launch.ownTx ?? launch.highest,
      requested,
      orderSpec,
    });
    const promise: OrderPromise | undefined =
      promised !== undefined
        ? promised.get(from)
        : choice.kind === 'stream'
          ? {
              indexUuid: choice.encoder.index.index_uuid,
              forward: choice.forward,
            }
          : undefined;
    if (promise !== undefined) {
      promises.set(from, promise);
    }
    if (promised === undefined && choice.kind === 'stream') {
      // orderMap states the stream's real order: a honored spec may skip equality-pinned columns, else it is the full index order
      const direction: OrderDirection = choice.forward ? 'ASC' : 'DESC';
      orderMap.set(
        from,
        choice.ordered === undefined || orderSpec === undefined
          ? choice.encoder.columns.map((column) => ({
              column: column.column_name,
              direction,
            }))
          : orderSpec
      );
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
          requested,
          orderSpec,
          promise
        ),
        tableIoFor(
          from.db ?? params.session.getCurrentDatabase(),
          from.table,
          'MVCC'
        )
      )
    );
  }
  return { sourceMap, tableInfoMap, orderMap, promises };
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

type ReadPlan =
  | { kind: 'rows'; rows: CellRow[] }
  | { kind: 'scan'; pages: AsyncIterator<ItemRecord[]> }
  | { kind: 'stream'; batches: AsyncIterable<CellRow[]> };

interface Pushdown {
  from: FromJoin;
  where: RowListParams['where'];
  columnRefMap: RowListParams['columnRefMap'];
  clean: (snapshot: Snapshot) => boolean;
}

interface OrderPromise {
  indexUuid: string;
  forward: boolean;
}

type BtreeEncoder = SecondaryEncoder & { indexType: 'BTREE' };
type OrderDirection = 'ASC' | 'DESC';

interface StreamChoice {
  kind: 'stream';
  encoder: BtreeEncoder;
  range: { low: Buffer; high: Buffer };
  covering: boolean;
  ordered: OrderDirection | undefined;
  forward: boolean;
}

type ReadChoice =
  | { kind: 'empty' }
  | { kind: 'primary'; lookup: ReturnType<typeof declaredDataKey> }
  | {
      kind: 'equality';
      encoder: SecondaryEncoder;
      values: ReturnType<typeof encoderValues>;
      covering: boolean;
    }
  | StreamChoice
  | { kind: 'scan' };

interface RangeCandidate {
  choice: StreamChoice;
  equalityColumns: number;
  rangeColumn: boolean;
}

interface ChooseInput {
  def: TableDef;
  encoders: TableEncoders;
  equalities: Map<string, KeyLiteral>;
  pushdown: Pushdown | undefined;
  timeZone: string;
  snapshotTx: number;
  requested: Set<string> | undefined;
  orderSpec: OrderBySpec | undefined;
}

function indexTxIdOf(entry: ItemRecord, table: string): Buffer {
  const bytes = entry.INDEX_TX_ID?.B;
  if (bytes === undefined) {
    throw new Error(`mvcc ${table} entry is missing INDEX_TX_ID`);
  }
  return Buffer.from(bytes);
}

function targetOf(
  entry: ItemRecord,
  keyName: string,
  table: string
): AttributeValue {
  const target = entry[keyName];
  if (target === undefined) {
    throw new Error(`mvcc ${table} entry is missing ${keyName}`);
  }
  return target;
}

function orderOf(
  encoder: BtreeEncoder,
  spec: OrderBySpec | undefined,
  equalityColumns: number
): OrderDirection | undefined {
  const [first] = spec ?? [];
  if (
    spec === undefined ||
    first === undefined ||
    spec.some((item) => item.direction !== first.direction)
  ) {
    return undefined;
  }
  const rest = encoder.columns.slice(equalityColumns);
  const matches =
    spec.length <= rest.length &&
    spec.every(
      (item, i) =>
        rest[i]?.column_name.toLowerCase() === item.column.toLowerCase()
    );
  return matches ? first.direction : undefined;
}

function rankRanges(a: RangeCandidate, b: RangeCandidate): number {
  const scoreA = 2 * a.equalityColumns + Number(a.rangeColumn);
  const scoreB = 2 * b.equalityColumns + Number(b.rangeColumn);
  return (
    scoreB - scoreA ||
    Number(b.choice.covering) - Number(a.choice.covering) ||
    Number(b.choice.ordered !== undefined) -
      Number(a.choice.ordered !== undefined)
  );
}

function chooseReadPlan(input: ChooseInput): ReadChoice {
  const {
    def,
    encoders,
    equalities,
    pushdown,
    timeZone,
    snapshotTx,
    requested,
    orderSpec,
  } = input;
  const primaryColumns = primaryColumnsOf(def);
  const primaryItem =
    primaryColumns.length > 0
      ? exactKeyItem(def, primaryColumns, equalities, timeZone)
      : undefined;
  if (primaryItem !== undefined) {
    const lookup = declaredDataKey(encoders, primaryItem);
    return isEmptyKey(lookup.attr)
      ? { kind: 'empty' }
      : { kind: 'primary', lookup };
  }
  const wanted =
    requested === undefined
      ? undefined
      : new Set([...requested].map((name) => name.toLowerCase()));
  const primaryNames = primaryColumns.map((column) =>
    column.column_name.toLowerCase()
  );
  const btrees = encoders.secondary.filter(
    (encoder): encoder is BtreeEncoder => encoder.indexType === 'BTREE'
  );

  function covers(encoder: SecondaryEncoder): boolean {
    if (wanted === undefined) {
      return false;
    }
    const indexNames = encoder.columns.map((column) =>
      column.column_name.toLowerCase()
    );
    return [...wanted].every(
      (name) => indexNames.includes(name) || primaryNames.includes(name)
    );
  }

  function equalityChoice(encoder: SecondaryEncoder): ReadChoice | undefined {
    const item = exactKeyItem(def, encoder.columns, equalities, timeZone);
    if (item === undefined) {
      return undefined;
    }
    const values = encoderValues(encoder.columns, item);
    const covering = covers(encoder);
    if (encoder.indexType === 'BTREE') {
      return { kind: 'equality', encoder, values, covering };
    }
    const [hashKey] = encoder.encode(
      values,
      snapshotTx,
      MAX_CHANGE_ORDINAL,
      NO_NULL_PRIMARY_KEY
    );
    return isEmptyKey(keyAttr(encoder.key.type, hashKey))
      ? undefined
      : { kind: 'equality', encoder, values, covering };
  }

  for (const encoder of encoders.secondary.filter(
    (item) => item.index.unique
  )) {
    const choice = equalityChoice(encoder);
    if (choice !== undefined) {
      return choice;
    }
  }

  const ranges: RangeCandidate[] = [];
  if (pushdown !== undefined) {
    for (const encoder of btrees) {
      const plan = planBtreeRange({
        def,
        from: pushdown.from,
        where: pushdown.where,
        columnRefMap: pushdown.columnRefMap,
        encoder,
        timeZone,
      });
      if (plan === null) {
        return { kind: 'empty' };
      }
      if (plan !== undefined) {
        const range = { low: plan.low, high: plan.high };
        ranges.push({
          choice: streamChoice(
            encoder,
            range,
            covers(encoder),
            orderOf(encoder, orderSpec, plan.equalityColumns)
          ),
          equalityColumns: plan.equalityColumns,
          rangeColumn: plan.rangeColumn,
        });
      }
    }
  }
  const strong = ranges
    .filter((candidate) => candidate.equalityColumns > 0)
    .sort(rankRanges);
  const weak = ranges
    .filter((candidate) => candidate.equalityColumns === 0)
    .sort(rankRanges);
  const [strongBest] = strong;
  if (strongBest !== undefined) {
    return strongBest.choice;
  }

  for (const encoder of encoders.secondary.filter(
    (item) => !item.index.unique
  )) {
    const choice = equalityChoice(encoder);
    if (choice !== undefined) {
      return choice;
    }
  }

  const [weakBest] = weak;
  if (weakBest !== undefined) {
    return weakBest.choice;
  }

  const full = btrees
    .filter((encoder) => covers(encoder))
    .map((encoder) => ({
      choice: streamChoice(
        encoder,
        fullBtreeRange(encoder),
        true,
        orderOf(encoder, orderSpec, 0)
      ),
      equalityColumns: 0,
      rangeColumn: false,
    }))
    .sort(
      (a, b) =>
        Number(b.choice.ordered !== undefined) -
          Number(a.choice.ordered !== undefined) ||
        a.choice.encoder.columns.length - b.choice.encoder.columns.length
    );
  const [fullBest] = full;
  if (fullBest !== undefined) {
    return fullBest.choice;
  }
  return { kind: 'scan' };
}

function streamChoice(
  encoder: BtreeEncoder,
  range: { low: Buffer; high: Buffer },
  covering: boolean,
  ordered: OrderDirection | undefined
): StreamChoice {
  return {
    kind: 'stream',
    encoder,
    range,
    covering,
    ordered,
    forward: ordered === 'ASC',
  };
}

function indexFilter(
  def: TableDef,
  encoder: SecondaryEncoder,
  pushdown: Pushdown | undefined,
  names: ExpressionNames,
  timeZone: string
): string | undefined {
  if (pushdown === undefined) {
    return undefined;
  }
  const keyName = encoder.indexType === 'HASH' ? encoder.key.name : undefined;
  // A unique tuple resolves across rows, so only values shared by all its entries may filter it.
  const columns = encoder.index.unique
    ? encoder.columns
    : [...encoder.columns, ...primaryColumnsOf(def)];
  const attrs = new Set(
    columns
      .map((column) => column.dynamodb_name)
      .filter((name) => name !== keyName)
  );
  return pushdownFilter({
    def,
    from: pushdown.from,
    where: pushdown.where,
    columnRefMap: pushdown.columnRefMap,
    names,
    timeZone,
    attrs,
  }).filter;
}

async function planRead(
  ctx: MvccContext,
  from: FromJoin,
  tableUuid: string,
  snapshot: Snapshot,
  equalities: Map<string, KeyLiteral>,
  keyed: boolean,
  pushdown: Pushdown | undefined,
  requested: Set<string> | undefined,
  orderSpec: OrderBySpec | undefined,
  promise: OrderPromise | undefined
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
  const snapshotTx = snapshot.ownTx ?? snapshot.highest;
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

  const choice = chooseReadPlan({
    def,
    encoders,
    equalities,
    pushdown,
    timeZone,
    snapshotTx,
    requested,
    orderSpec,
  });
  if (
    promise !== undefined &&
    (choice.kind !== 'stream' ||
      choice.encoder.index.index_uuid !== promise.indexUuid ||
      choice.forward !== promise.forward)
  ) {
    throw new Error(SCHEMA_CHANGED_MESSAGE);
  }

  if (choice.kind === 'empty') {
    return { def, plan: { kind: 'rows', rows: [] } };
  }

  if (choice.kind === 'primary') {
    const { lookup } = choice;
    const names = new ExpressionNames();
    const version = await firstVisibleVersion(ctx, snapshot, {
      table: dataTable,
      keyCondition: `${names.name(lookup.name)} = ${names.value(lookup.attr)} AND ${names.name('TX_ID')} <= ${names.num(snapshotTx)}`,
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

  async function materialize(
    table: TableDef,
    list: ItemRecord[],
    covering: boolean,
    indexTable: string
  ): Promise<CellRow[]> {
    if (covering) {
      return list.map((entry) =>
        decodeRow(table, entry, keyed ? entry[keyName] : undefined)
      );
    }
    const versions = await parallelLimit(
      list,
      ROW_READ_CONCURRENCY,
      async (entry) => {
        const names = new ExpressionNames();
        return firstVisibleVersion(ctx, snapshot, {
          table: dataTable,
          keyCondition: `${names.name(keyName)} = ${names.value(targetOf(entry, keyName, indexTable))} AND ${names.name('TX_ID')} <= ${names.num(snapshotTx)}`,
          projection: projectionFor(names),
          names: names.names,
          values: names.values,
        });
      },
      ctx.signal
    );
    return versions
      .filter(
        (version): version is ItemRecord =>
          version !== undefined && version.DELETED?.BOOL !== true
      )
      .map((version) =>
        decodeRow(table, version, keyed ? version[keyName] : undefined)
      );
  }

  if (choice.kind === 'stream') {
    const { encoder, range, covering, forward } = choice;
    const indexTable = `_${encoder.index.dynamodb_table}`;
    const indexAttrs = encoder.columns.map((column) => column.dynamodb_name);
    const table = def;
    const batches = (async function* (): AsyncGenerator<CellRow[]> {
      const indexNames = new ExpressionNames();
      const keyCondition = `${indexNames.name('INDEX_PARTITION')} = ${indexNames.str('ALL')} AND ${indexNames.name('INDEX_TX_ID')} BETWEEN ${indexNames.value({ B: range.low })} AND ${indexNames.value({ B: range.high })}`;
      const projection = indexNames.projection([
        'INDEX_TX_ID',
        'TX_ID',
        'DELETED',
        keyName,
        ...(encoder.index.unique ? indexAttrs : []),
        ...(covering ? (requestedAttrs ?? []) : []),
      ]);
      const filter = indexFilter(
        def,
        encoder,
        pushdown,
        indexNames,
        ctx.session.timeZone
      );
      const pages = ctx.dynamodb.queryIter({
        table: indexTable,
        keyCondition,
        filter,
        projection,
        names: indexNames.names,
        values: indexNames.values,
        forward,
        consistent: true,
        limit: SCAN_PAGE_SIZE,
        signal: ctx.signal,
      });

      let tuple: string | undefined;
      let seen = new Set<string>();
      let group: ItemRecord[] = [];
      let live: ItemRecord[] = [];
      async function decide(entry: ItemRecord): Promise<void> {
        // A unique tuple with no NULL has one holder: its newest visible entry decides, whatever the row.
        const identity =
          encoder.index.unique &&
          !indexAttrs.some((attr) => entry[attr]?.NULL === true)
            ? ''
            : keyText(targetOf(entry, keyName, indexTable));
        if (
          seen.has(identity) ||
          !(await isVisible(
            ctx,
            snapshot,
            readAttr(entry, indexTable, 'TX_ID', 'N')
          ))
        ) {
          return;
        }
        seen.add(identity);
        if (entry.DELETED?.BOOL !== true) {
          live.push(entry);
        }
      }
      async function closeTuple(): Promise<void> {
        // A forward scan reads a tuple oldest first, so its versions are decided at the tuple's end.
        for (const entry of group.reverse()) {
          await decide(entry);
        }
        group = [];
        seen = new Set();
      }
      async function* flush(): AsyncGenerator<CellRow[]> {
        if (live.length === 0) {
          return;
        }
        const rows = await materialize(table, live, covering, indexTable);
        live = [];
        if (rows.length > 0) {
          yield rows;
        }
      }

      try {
        for (
          let page = await pages.next();
          page.done !== true;
          page = await pages.next()
        ) {
          ctx.signal.throwIfAborted();
          for (const entry of page.value) {
            const current = keyText({
              B: indexTxIdOf(entry, indexTable).subarray(0, -INDEX_TX_ID_BYTES),
            });
            if (current !== tuple) {
              await closeTuple();
              tuple = current;
            }
            if (forward) {
              group.push(entry);
            } else {
              await decide(entry);
            }
            if (live.length >= BATCH_SIZE) {
              yield* flush();
            }
          }
          yield* flush();
        }
        await closeTuple();
        yield* flush();
      } finally {
        await pages.return?.();
      }
    })();
    return { def, plan: { kind: 'stream', batches } };
  }

  if (choice.kind === 'equality') {
    const { encoder, values, covering } = choice;
    const indexTable = `_${encoder.index.dynamodb_table}`;
    const unique = encoder.index.unique;
    const names = new ExpressionNames();
    let keyCondition: string;
    if (encoder.indexType === 'BTREE') {
      keyCondition = `${names.name('INDEX_PARTITION')} = ${names.str('ALL')} AND ${names.name('INDEX_TX_ID')} BETWEEN ${names.value({ B: encoder.encode(values, 0, 0)[1] })} AND ${names.value({ B: encoder.encode(values, snapshotTx, MAX_CHANGE_ORDINAL)[1] })}`;
    } else {
      const [hashKey, upper] = encoder.encode(
        values,
        snapshotTx,
        MAX_CHANGE_ORDINAL,
        NO_NULL_PRIMARY_KEY
      );
      const partition = `${names.name(encoder.key.name)} = ${names.value(keyAttr(encoder.key.type, hashKey))}`;
      keyCondition = unique
        ? `${partition} AND ${names.name('TX_ID')} <= ${names.num(snapshotTx)}`
        : `${partition} AND ${names.name('INDEX_TX_ID')} <= ${names.value(typeof upper === 'object' ? { B: upper } : { N: String(upper) })}`;
    }
    const filter = indexFilter(
      def,
      encoder,
      pushdown,
      names,
      ctx.session.timeZone
    );
    const pages = ctx.dynamodb.queryIter({
      table: indexTable,
      keyCondition,
      filter,
      projection: names.projection([
        'TX_ID',
        'DELETED',
        keyName,
        ...(covering ? (requestedAttrs ?? []) : []),
      ]),
      names: names.names,
      values: names.values,
      forward: false,
      consistent: true,
      limit: SCAN_PAGE_SIZE,
      signal: ctx.signal,
    });
    const batches = (async function* (): AsyncGenerator<CellRow[]> {
      const resolved = new Set<string>();
      let picked: ItemRecord[] = [];
      try {
        for (
          let page = await pages.next();
          page.done !== true;
          page = await pages.next()
        ) {
          ctx.signal.throwIfAborted();
          for (const entry of page.value) {
            const identity = keyText(targetOf(entry, keyName, indexTable));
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
            if (unique) {
              if (entry.DELETED?.BOOL !== true) {
                yield await materialize(def, [entry], covering, indexTable);
              }
              return;
            }
            resolved.add(identity);
            if (entry.DELETED?.BOOL !== true) {
              picked.push(entry);
            }
          }
          if (picked.length >= BATCH_SIZE) {
            const rows = await materialize(def, picked, covering, indexTable);
            picked = [];
            if (rows.length > 0) {
              yield rows;
            }
          }
        }
        if (picked.length > 0) {
          const rows = await materialize(def, picked, covering, indexTable);
          if (rows.length > 0) {
            yield rows;
          }
        }
      } finally {
        await pages.return?.();
      }
    })();
    if (!unique) {
      return { def, plan: { kind: 'stream', batches } };
    }
    const rows: CellRow[] = [];
    for await (const batch of batches) {
      rows.push(...batch);
    }
    return { def, plan: { kind: 'rows', rows } };
  }

  const scanNames = new ExpressionNames();
  const snapshotCond = `${scanNames.name('TX_ID')} <= ${scanNames.num(snapshotTx)}`;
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
  requested: Set<string> | undefined,
  orderSpec: OrderBySpec | undefined,
  promise: OrderPromise | undefined
): AsyncIterable<CellRow[]> {
  function readAt(snapshot: Snapshot): ReturnType<typeof planRead> {
    return planRead(
      ctx,
      from,
      launchDef.table_uuid,
      snapshot,
      equalities,
      keyed,
      pushdown,
      requested,
      orderSpec,
      promise
    );
  }
  const speculative = readAt(launch);
  speculative.catch(() => undefined);
  let current = await fresh;
  let read = sameSnapshot(current, launch)
    ? await speculative
    : await readAt(current);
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
    read = await readAt(current);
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
  if (plan.kind === 'stream') {
    yield* plan.batches;
  } else {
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
          value = new SQLDecimal(decodeDecimalCoefficient(bytes), column.scale ?? 0);
          break;
        case 'JSON': {
          const text = zstdDecompressSync(bytes).toString('utf8');
          try {
            value = new SQLJson(JSON.parse(text));
          } catch {
            throw new Error(
              `mvcc ${def.dynamodb_table} row column ${column.column_name} has invalid JSON`
            );
          }
          break;
        }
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
