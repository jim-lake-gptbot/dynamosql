import { setTimeout as sleepMs } from 'node:timers/promises';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { createIndexEncoder } from '@dynamosql/mvcc-index-encode';

import type { DynamoDBClient } from '@/lib/handler_types';
import type { Session } from '@/session';
import { RETRY_MAX_ATTEMPTS, backoffDelayMs } from '@/tools/backoff';
import type { KeyDefinition, TransactWriteEntry } from '@/tools/dynamodb';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { NEVER_ABORT } from '@/tools/never_abort';

import {
  indexColumnsFor,
  keyFor,
  primaryColumnsOf,
  resolveColumns,
} from './catalog';
import { ExpressionNames } from './helpers/expression';

import type { VersionQuery } from './helpers/expression';
import type {
  ColumnDef,
  SchemaCatalog,
  SecondaryIndexDef,
  TableDef,
} from '@dynamodb/mvcc-types';

const VERSION_PAGE_SIZE = 2;

export interface MvccContext {
  dynamodb: DynamoDBClient;
  session: Session;
  signal: AbortSignal;
}

export const MVCC_TABLES = {
  state: '__mvcc_state',
  transaction: '__mvcc_transaction',
  schema: '__mvcc_schema',
  readerLease: '__mvcc_reader_lease',
  spill: '__mvcc_tx_transaction_spill_D',
  autoIncrement: '__mvcc_auto_increment_D',
} as const;

export interface Snapshot {
  head: number;
  highest: number;
  floor: number;
  dirty: Map<string, number>;
  schemaId: number;
  catalog: SchemaCatalog;
  ownTx?: number;
}

const bootstrapped = new Set<string>();
const tips = new Map<string, Snapshot>();
export const txGuesses = new Map<string, number>();
const stateReads = new Map<string, StateReads>();
const observers = new Map<string, Promise<unknown>>();
const chains = new Map<string, CommittedChain>();
const privateVisible = new WeakMap<Snapshot, Set<number>>();
const schemaVersions = new Map<string, number>();
const snapshotVersions = new WeakMap<Snapshot, number>();
const MAX_CHAIN_LINKS = 4096;

interface StateReads {
  inFlight?: Promise<Snapshot | undefined>;
  followUp?: Promise<Snapshot | undefined>;
}

export function domainKey(ctx: MvccContext): string {
  return `${ctx.dynamodb.namespace}\u0000${ctx.session.transactionDomain}`;
}

export function cachedSnapshot(ctx: MvccContext): Snapshot | undefined {
  return tips.get(domainKey(ctx));
}

export const MAX_COMMIT_ATTEMPTS = 20;
export const MAX_COMMIT_CONFLICTS = MAX_COMMIT_ATTEMPTS * 10;

export type EncoderInput = number | bigint | string | Buffer | null;
export type EncodedKey = number | bigint | string | Buffer;
type Columns = ReturnType<typeof indexColumnsFor>;
type NotNullColumn = Columns[number] & { readonly nullable: false };
type BtreeEncode = ReturnType<
  typeof createIndexEncoder<{ indexType: 'BTREE'; columns: Columns }>
>;
type UniqueHashEncode = ReturnType<
  typeof createIndexEncoder<{
    indexType: 'HASH';
    unique: true;
    columns: Columns;
  }>
>;
type PrimaryEncode = ReturnType<
  typeof createIndexEncoder<{
    indexType: 'HASH';
    unique: true;
    columns: readonly [NotNullColumn, ...NotNullColumn[]];
  }>
>;
type NonUniqueHashEncode = ReturnType<
  typeof createIndexEncoder<{
    indexType: 'HASH';
    unique: false;
    columns: Columns;
  }>
>;

interface HashEncoderBase {
  index: SecondaryIndexDef;
  columns: ColumnDef[];
  indexType: 'HASH';
  key: KeyDefinition;
}

export type SecondaryEncoder =
  | {
      index: SecondaryIndexDef;
      columns: ColumnDef[];
      indexType: 'BTREE';
      encode: BtreeEncode;
    }
  | (HashEncoderBase & { unique: true; encode: UniqueHashEncode })
  | (HashEncoderBase & { unique: false; encode: NonUniqueHashEncode });

export interface TableEncoders {
  primary: {
    columns: ColumnDef[];
    key: KeyDefinition;
    encode: PrimaryEncode | undefined;
  };
  secondary: SecondaryEncoder[];
}

export const tableEncoders = new WeakMap<TableDef, TableEncoders>();

export function observe(
  ctx: MvccContext,
  snapshot: Snapshot,
  commit?: ChainLink
): Promise<Snapshot | undefined> {
  const key = domainKey(ctx);
  const detached: MvccContext = { ...ctx, signal: NEVER_ABORT };
  const run = (observers.get(key) ?? Promise.resolve()).then(async () => {
    const tip = tips.get(key);
    const chain = chainFor(detached);
    const headAt = chain.order.get(snapshot.head);
    const tipAt = tip === undefined ? undefined : chain.order.get(tip.head);
    const headBehindTip =
      headAt !== undefined && tipAt !== undefined && headAt <= tipAt;
    let accepted: Snapshot | undefined;
    if (tip === undefined) {
      appendLinks(
        chain,
        (await walkTxChain(detached, snapshot, undefined, snapshot.floor)) ?? []
      );
      chain.covered = Math.max(chain.covered, snapshot.highest);
      accepted = snapshot;
    } else if (
      commit !== undefined &&
      commit.parent_tx_id === tip.head &&
      commit.tx_id === snapshot.head
    ) {
      appendLinks(chain, [commit]);
      accepted = snapshot;
    } else if (snapshot.head === tip.head) {
      if (snapshot.floor > tip.floor) {
        accepted = snapshot;
      }
    } else if (snapshot.highest >= tip.highest && !headBehindTip) {
      const newer = await walkTxChain(detached, snapshot, tip.head, tip.floor);
      if (newer !== undefined) {
        appendLinks(chain, newer);
        chain.covered = Math.max(chain.covered, snapshot.highest);
        accepted = snapshot;
      }
    }
    if (accepted === undefined) {
      return tip;
    }
    const catalog =
      tip !== undefined && tip.schemaId === accepted.schemaId
        ? tip.catalog
        : accepted.catalog;
    for (const db of catalog.databases) {
      for (const def of db.tables) {
        if (tableEncoders.has(def)) {
          continue;
        }
        const primaryColumns = primaryColumnsOf(def);
        const primaryKey: KeyDefinition =
          primaryColumns.length === 0
            ? { name: 'DB_ROW_ID', type: 'N' }
            : keyFor(primaryColumns, 'DB_ROW_KEY');
        let primaryEncode: PrimaryEncode | undefined;
        if (primaryColumns.length > 0) {
          const [first, ...rest] = indexColumnsFor(primaryColumns);
          primaryEncode = createIndexEncoder({
            indexType: 'HASH',
            unique: true,
            columns: [
              { ...first, nullable: false },
              ...rest.map((col): NotNullColumn => ({
                ...col,
                nullable: false,
              })),
            ],
          });
        }
        tableEncoders.set(def, {
          primary: {
            columns: primaryColumns,
            key: primaryKey,
            encode: primaryEncode,
          },
          secondary: def.indexes
            .filter(
              (index): index is SecondaryIndexDef => 'index_uuid' in index
            )
            .map((index): SecondaryEncoder => {
              const columns = resolveColumns(def.columns, index.columns);
              const indexColumns = indexColumnsFor(columns);
              if (index.index_type === 'BTREE') {
                return {
                  index,
                  columns,
                  indexType: 'BTREE',
                  encode: createIndexEncoder({
                    indexType: 'BTREE',
                    columns: indexColumns,
                  }),
                };
              }
              const base: HashEncoderBase = {
                index,
                columns,
                indexType: 'HASH',
                key: keyFor(columns, 'INDEX_KEY'),
              };
              return index.unique
                ? {
                    ...base,
                    unique: true,
                    encode: createIndexEncoder({
                      indexType: 'HASH',
                      unique: true,
                      columns: indexColumns,
                    }),
                  }
                : {
                    ...base,
                    unique: false,
                    encode: createIndexEncoder({
                      indexType: 'HASH',
                      unique: false,
                      columns: indexColumns,
                    }),
                  };
            }),
        });
      }
    }
    const result: Snapshot = { ...accepted, catalog };
    if (tip?.schemaId !== result.schemaId) {
      schemaVersions.set(key, (schemaVersions.get(key) ?? 0) + 1);
    }
    snapshotVersions.set(result, schemaVersions.get(key) ?? 0);
    tips.set(key, result);
    chain.floor = Math.max(chain.floor, result.floor);
    if (chain.links.size > MAX_CHAIN_LINKS) {
      const oldestFirst = [...chain.order].sort((a, b) => a[1] - b[1]);
      for (const [txId] of oldestFirst.slice(
        0,
        chain.links.size - MAX_CHAIN_LINKS
      )) {
        chain.floor = Math.max(chain.floor, txId + 1);
      }
    }
    for (const txId of [...chain.links.keys()]) {
      if (txId < chain.floor) {
        chain.links.delete(txId);
        chain.order.delete(txId);
      }
    }
    return result;
  });
  observers.set(
    key,
    run.catch(() => undefined)
  );
  return run;
}

export function rememberTxGuess(ctx: MvccContext, tx: number): void {
  txGuesses.set(domainKey(ctx), tx + 1);
}

export async function bootstrap(ctx: MvccContext): Promise<void> {
  const key = domainKey(ctx);
  if (bootstrapped.has(key)) {
    return;
  }
  const domain = ctx.session.transactionDomain;
  await Promise.all([
    createTableAndWait(ctx, MVCC_TABLES.state, [
      { name: 'tx_domain', type: 'S' },
    ]),
    createTableAndWait(ctx, MVCC_TABLES.transaction, [
      { name: 'tx_domain', type: 'S' },
      { name: 'tx_id', type: 'N' },
    ]),
    createTableAndWait(ctx, MVCC_TABLES.schema, [
      { name: 'tx_domain', type: 'S' },
      { name: 'schema_id', type: 'N' },
    ]),
    createTableAndWait(ctx, MVCC_TABLES.readerLease, [
      { name: 'tx_domain', type: 'S' },
      { name: 'lease_key', type: 'S' },
    ]),
    createTableAndWait(ctx, MVCC_TABLES.spill, [
      { name: 'tx_id', type: 'N' },
      { name: 'spill_id', type: 'N' },
    ]),
    createTableAndWait(ctx, MVCC_TABLES.autoIncrement, [
      { name: 'table_uuid', type: 'S' },
    ]),
  ]);
  try {
    await insertIfAbsent(ctx, MVCC_TABLES.state, ['tx_domain'], {
      tx_domain: { S: domain },
      head_tx_id: { N: '0' },
      highest_committed_tx_id: { N: '0' },
      parent_tx_id: { N: '0' },
      schema_id: { N: '0' },
      compacted_below_tx_id: { N: '0' },
      dirty_tx_ids: { M: {} },
    });
  } catch (err) {
    if (!isConditionFailed(err)) {
      throw err;
    }
  }
  bootstrapped.add(key);
}

export async function createTableAndWait(
  ctx: MvccContext,
  table: string,
  keys: KeyDefinition[]
): Promise<void> {
  try {
    await ctx.dynamodb.createTable({ table, primary_key: keys }, ctx.signal);
  } catch (err) {
    if (!(err instanceof Error && err.message === 'resource_in_use')) {
      throw err;
    }
  }
  await ctx.dynamodb.waitForTable(table, {
    max_ms: 120_000,
    signal: ctx.signal,
  });
}

export function readAttr(
  item: ItemRecord | undefined,
  table: string,
  name: string,
  type: 'N'
): number;
export function readAttr(
  item: ItemRecord | undefined,
  table: string,
  name: string,
  type: 'S'
): string;
export function readAttr(
  item: ItemRecord | undefined,
  table: string,
  name: string,
  type: 'B'
): Uint8Array;
export function readAttr(
  item: ItemRecord | undefined,
  table: string,
  name: string,
  type: 'N' | 'S' | 'B'
): number | string | Uint8Array {
  const value = item?.[name]?.[type];
  if (value === undefined) {
    throw new Error(
      `mvcc ${table} attribute ${name} is missing or not ${type}`
    );
  }
  if (type === 'N') {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw new Error(`mvcc ${table} attribute ${name} is not a finite number`);
    }
    return num;
  }
  return value;
}

export function snapshotVersion(snapshot: Snapshot): number | undefined {
  return snapshotVersions.get(snapshot);
}

export function dirtiedTables(
  entries: Iterable<{
    kind: 'delete' | 'insert' | 'update';
    tableDef: TableDef;
    dynamodbTable: string;
  }>
): string[] {
  return [
    ...new Set(
      [...entries]
        .filter(
          (entry) =>
            entry.kind !== 'insert' &&
            entry.tableDef.dynamodb_table === entry.dynamodbTable
        )
        .map((entry) => entry.dynamodbTable)
    ),
  ];
}

export function dirtyAfter(
  base: Map<string, number>,
  tables: Iterable<string>,
  tx: number
): Map<string, number> {
  const dirty = new Map(base);
  for (const table of tables) {
    dirty.set(table, Math.max(base.get(table) ?? tx, tx));
  }
  return dirty;
}

export function dirtySetClauses(
  names: ExpressionNames,
  base: Map<string, number>,
  tables: Iterable<string>,
  tx: number
): string[] {
  // Commits land out of tx-id order, so keep the highest dirtying tx; the head condition pins `base`.
  return [...tables].map(
    (table) =>
      `${names.name('dirty_tx_ids')}.${names.name(table)} = ${names.num(Math.max(base.get(table) ?? tx, tx))}`
  );
}
export function readSnapshot(
  ctx: MvccContext,
  fresh = false
): Promise<Snapshot | undefined> {
  const key = domainKey(ctx);
  const detached: MvccContext = { ...ctx, signal: NEVER_ABORT };
  const reads: StateReads = stateReads.get(key) ?? {};
  stateReads.set(key, reads);
  const inFlight = reads.inFlight;
  let shared: Promise<Snapshot | undefined>;
  if (inFlight === undefined) {
    shared = (async (): Promise<Snapshot | undefined> => {
      const domain = detached.session.transactionDomain;
      let state: ItemRecord | undefined;
      try {
        const stateNames = new ExpressionNames();
        [state] = await detached.dynamodb.queryFirst({
          table: MVCC_TABLES.state,
          keyCondition: `${stateNames.name('tx_domain')} = ${stateNames.str(domain)}`,
          names: stateNames.names,
          values: stateNames.values,
          consistent: true,
          limit: 1,
          signal: detached.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.message === 'resource_not_found') {
          return undefined;
        }
        throw err;
      }
      if (state === undefined) {
        return undefined;
      }
      const schemaId = readAttr(state, MVCC_TABLES.state, 'schema_id', 'N');
      const cached = cachedSnapshot(detached);
      const catalog =
        cached !== undefined && cached.schemaId === schemaId
          ? cached.catalog
          : await loadSchema(detached, schemaId);
      return observe(detached, {
        head: readAttr(state, MVCC_TABLES.state, 'head_tx_id', 'N'),
        highest: readAttr(
          state,
          MVCC_TABLES.state,
          'highest_committed_tx_id',
          'N'
        ),
        floor: readAttr(state, MVCC_TABLES.state, 'compacted_below_tx_id', 'N'),
        dirty: new Map(
          Object.entries(state.dirty_tx_ids?.M ?? {}).map(([table, value]) => [
            table,
            Number(value.N),
          ])
        ),
        schemaId,
        catalog,
      });
    })();
    reads.inFlight = shared;
    function settle(): void {
      reads.inFlight = undefined;
    }
    shared.then(settle, settle);
  } else if (!fresh) {
    shared = inFlight;
  } else {
    reads.followUp ??= inFlight
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => {
        reads.followUp = undefined;
        return readSnapshot(detached);
      });
    shared = reads.followUp;
  }
  const callerSignal = ctx.signal;
  return new Promise((resolve, reject) => {
    callerSignal.throwIfAborted();
    function onAbort(): void {
      reject(
        callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error('aborted', { cause: callerSignal.reason })
      );
    }
    callerSignal.addEventListener('abort', onAbort, { once: true });
    shared.then(resolve, reject).finally(() => {
      callerSignal.removeEventListener('abort', onAbort);
    });
  });
}

export async function loadSchema(
  ctx: MvccContext,
  schemaId: number
): Promise<SchemaCatalog> {
  const domain = ctx.session.transactionDomain;
  if (schemaId === 0) {
    return { tx_domain: domain, databases: [], schema_id: 0 };
  }
  const schemaNames = new ExpressionNames();
  const [schema] = await ctx.dynamodb.queryFirst({
    table: MVCC_TABLES.schema,
    keyCondition: `${schemaNames.name('tx_domain')} = ${schemaNames.str(domain)} AND ${schemaNames.name('schema_id')} = ${schemaNames.num(schemaId)}`,
    names: schemaNames.names,
    values: schemaNames.values,
    consistent: true,
    limit: 1,
    signal: ctx.signal,
  });
  if (schema === undefined) {
    throw new Error(
      `mvcc schema ${schemaId} is missing from ${MVCC_TABLES.schema}`
    );
  }
  const bytes = readAttr(schema, MVCC_TABLES.schema, 'payload_zstd', 'B');
  const catalog: SchemaCatalog = JSON.parse(
    zstdDecompressSync(bytes).toString('utf8')
  );
  return catalog;
}

export interface ChainLink {
  tx_id: number;
  parent_tx_id: number;
  schema_id: number;
}

// The committed chain is linear, so `order` ranks every cached link by commit position.
interface CommittedChain {
  links: Map<number, ChainLink>;
  order: Map<number, number>;
  next: number;
  floor: number;
  covered: number;
}

function chainFor(ctx: MvccContext): CommittedChain {
  const key = domainKey(ctx);
  let chain = chains.get(key);
  if (chain === undefined) {
    chain = {
      links: new Map(),
      order: new Map(),
      next: 0,
      floor: 0,
      covered: -1,
    };
    chains.set(key, chain);
  }
  return chain;
}

function appendLinks(chain: CommittedChain, newestFirst: ChainLink[]): void {
  for (const link of newestFirst.reverse()) {
    chain.links.set(link.tx_id, link);
    chain.order.set(link.tx_id, chain.next++);
  }
}

type OptionalLink = Omit<ChainLink, 'schema_id'> & { schema_id?: number };

async function loadTxRange(
  ctx: MvccContext,
  into: Map<number, OptionalLink>,
  low: number,
  high: number
): Promise<void> {
  if (low > high) {
    return;
  }
  const domain = ctx.session.transactionDomain;
  const rangeNames = new ExpressionNames();
  for await (const page of ctx.dynamodb.queryIter({
    table: MVCC_TABLES.transaction,
    keyCondition: `${rangeNames.name('tx_domain')} = ${rangeNames.str(domain)} AND ${rangeNames.name('tx_id')} BETWEEN ${rangeNames.num(low)} AND ${rangeNames.num(high)}`,
    projection: rangeNames.projection(['tx_id', 'parent_tx_id', 'schema_id']),
    names: rangeNames.names,
    values: rangeNames.values,
    consistent: true,
    signal: ctx.signal,
  })) {
    for (const row of page) {
      const txId = readAttr(row, MVCC_TABLES.transaction, 'tx_id', 'N');
      into.set(txId, {
        tx_id: txId,
        parent_tx_id: readAttr(
          row,
          MVCC_TABLES.transaction,
          'parent_tx_id',
          'N'
        ),
        schema_id:
          row.schema_id?.N === undefined ? undefined : Number(row.schema_id.N),
      });
    }
  }
}

// Links from snapshot.head down to stop (exclusive). With stop undefined, every link at or above low.
export async function walkTxChain(
  ctx: MvccContext,
  snapshot: Snapshot,
  stop: number | undefined,
  low: number
): Promise<ChainLink[] | undefined> {
  const chain = chainFor(ctx);
  const domain = ctx.session.transactionDomain;
  const links: ChainLink[] = [];
  const prefetched = new Map<number, OptionalLink>();
  let loadedAbove = false;
  let loadedPruned = false;
  let cursor = snapshot.head;
  while (cursor !== stop && cursor !== 0 && cursor >= low) {
    ctx.signal.throwIfAborted();
    let link = chain.links.get(cursor);
    if (link === undefined && !loadedAbove && cursor > chain.covered) {
      loadedAbove = true;
      await loadTxRange(
        ctx,
        prefetched,
        Math.max(low - 1, chain.covered) + 1,
        snapshot.highest
      );
    } else if (link === undefined && !loadedPruned && cursor < chain.floor) {
      loadedPruned = true;
      await loadTxRange(ctx, prefetched, low, chain.floor - 1);
    }
    if (link === undefined) {
      const found = prefetched.get(cursor);
      if (found !== undefined && found.schema_id !== undefined) {
        link = { ...found, schema_id: found.schema_id };
      } else {
        const rowNames = new ExpressionNames();
        const [row] = await ctx.dynamodb.queryFirst({
          table: MVCC_TABLES.transaction,
          keyCondition: `${rowNames.name('tx_domain')} = ${rowNames.str(domain)} AND ${rowNames.name('tx_id')} = ${rowNames.num(cursor)}`,
          projection: rowNames.projection([
            'tx_id',
            'parent_tx_id',
            'schema_id',
          ]),
          names: rowNames.names,
          values: rowNames.values,
          consistent: true,
          limit: 1,
          signal: ctx.signal,
        });
        if (row === undefined) {
          throw new Error(
            `mvcc ${MVCC_TABLES.transaction} has no row for tx ${cursor}`
          );
        }
        const schemaId = row.schema_id?.N;
        if (schemaId === undefined) {
          throw new Error(
            `mvcc ${MVCC_TABLES.transaction} has no committed row for tx ${cursor}`
          );
        }
        link = {
          tx_id: cursor,
          parent_tx_id: readAttr(
            row,
            MVCC_TABLES.transaction,
            'parent_tx_id',
            'N'
          ),
          schema_id: Number(schemaId),
        };
      }
    }
    links.push(link);
    cursor = link.parent_tx_id;
  }
  return stop === undefined || cursor === stop ? links : undefined;
}

export async function isVisible(
  ctx: MvccContext,
  snapshot: Snapshot,
  txId: number
): Promise<boolean> {
  if (snapshot.ownTx !== undefined && txId === snapshot.ownTx) {
    return true;
  }
  if (txId > snapshot.highest) {
    return false;
  }
  if (txId < snapshot.floor || txId === snapshot.highest) {
    return true;
  }
  const chain = chainFor(ctx);
  const top = chain.order.get(snapshot.head);
  if (top !== undefined && snapshot.floor >= chain.floor) {
    const position = chain.order.get(txId);
    return position !== undefined && position <= top;
  }
  let visible = privateVisible.get(snapshot);
  if (visible === undefined) {
    const links =
      (await walkTxChain(ctx, snapshot, undefined, snapshot.floor)) ?? [];
    visible = new Set(links.map((link) => link.tx_id));
    privateVisible.set(snapshot, visible);
  }
  return visible.has(txId);
}

export async function firstVisibleVersion(
  ctx: MvccContext,
  snapshot: Snapshot | Promise<Snapshot>,
  query: VersionQuery
): Promise<ItemRecord | undefined> {
  const pages = ctx.dynamodb.queryIter({
    ...query,
    forward: query.forward ?? false,
    consistent: true,
    limit: VERSION_PAGE_SIZE,
    signal: ctx.signal,
  });
  const [resolved, first] = await Promise.all([snapshot, pages.next()]);
  for (let page = first; page.done !== true; page = await pages.next()) {
    ctx.signal.throwIfAborted();
    for (const item of page.value) {
      const txId = readAttr(item, 'version', 'TX_ID', 'N');
      if (await isVisible(ctx, resolved, txId)) {
        return item;
      }
    }
  }
  return undefined;
}

export function encodePayload(value: object): Buffer {
  return zstdCompressSync(Buffer.from(JSON.stringify(value)));
}

export function cancellationCodes(err: unknown): string[] {
  if (!(
    err instanceof Error &&
    err.name === 'TransactionCanceledException' &&
    'CancellationReasons' in err &&
    Array.isArray(err.CancellationReasons)
  )) {
    return [];
  }
  return err.CancellationReasons.map((reason: { Code?: string }) => {
    return reason.Code ?? '';
  });
}

export function isConditionFailed(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  if (err.name === 'TransactionCanceledException') {
    return cancellationCodes(err).includes('ConditionalCheckFailed');
  }
  return (
    err.name === 'ConditionalCheckFailedException' ||
    err.message === 'cond_fail'
  );
}

export interface InsertUpdate {
  table: string;
  key: ItemRecord;
  expression: string;
  names: Record<string, string>;
  values: ItemRecord;
  condition: string;
}

export function insertUpdate(
  table: string,
  keyNames: string[],
  item: ItemRecord
): InsertUpdate {
  const names: Record<string, string> = {};
  const values: ItemRecord = {};
  const assignments: string[] = [];
  const key: ItemRecord = {};
  Object.entries(item).forEach(([name, value], i) => {
    if (keyNames.includes(name)) {
      key[name] = value;
    } else {
      names[`#${name}`] = name;
      values[`:v${i}`] = value;
      assignments.push(`#${name} = :v${i}`);
    }
  });
  const [keyName = ''] = keyNames;
  names[`#${keyName}`] = keyName;
  return {
    table,
    key,
    expression: `SET ${assignments.join(', ')}`,
    names,
    values,
    condition: `attribute_not_exists(#${keyName})`,
  };
}

export async function insertIfAbsent(
  ctx: MvccContext,
  table: string,
  keyNames: string[],
  item: ItemRecord
): Promise<void> {
  const update = insertUpdate(table, keyNames, item);
  for (let attempt = 1; ; attempt++) {
    ctx.signal.throwIfAborted();
    try {
      await ctx.dynamodb.updateItem(update, ctx.signal);
      return;
    } catch (err) {
      const conflict =
        err instanceof Error && err.name === 'TransactionConflictException';
      if (!conflict || attempt >= RETRY_MAX_ATTEMPTS) {
        throw err;
      }
      await sleepMs(backoffDelayMs(attempt - 1), undefined, {
        signal: ctx.signal,
      });
    }
  }
}

export async function allocateId(
  ctx: MvccContext,
  table: string,
  sortKey: string,
  item: (id: number) => ItemRecord,
  ownerUuid?: string,
  extra?: (refresh: boolean) => Promise<TransactWriteEntry[]>
): Promise<number> {
  const domain = ctx.session.transactionDomain;
  let refresh = false;
  let refreshes = 0;
  let conflicts = 0;
  for (;;) {
    ctx.signal.throwIfAborted();
    const latestNames = new ExpressionNames();
    const [[latest], entries] = await Promise.all([
      ctx.dynamodb.queryFirst({
        table,
        keyCondition: `${latestNames.name('tx_domain')} = ${latestNames.str(domain)}`,
        projection: latestNames.projection([sortKey]),
        names: latestNames.names,
        values: latestNames.values,
        forward: false,
        consistent: true,
        limit: 1,
        signal: ctx.signal,
      }),
      extra?.(refresh),
    ]);
    const id =
      (latest === undefined ? 0 : readAttr(latest, table, sortKey, 'N')) + 1;
    try {
      if (entries === undefined) {
        await insertIfAbsent(ctx, table, ['tx_domain', sortKey], item(id));
      } else {
        await ctx.dynamodb.transactWriteItems(
          [
            { update: insertUpdate(table, ['tx_domain', sortKey], item(id)) },
            ...entries,
          ],
          ctx.signal
        );
      }
      return id;
    } catch (err) {
      const codes = cancellationCodes(err);
      if (entries !== undefined && codes.length > 0) {
        refresh =
          codes.at(-1) === 'ConditionalCheckFailed' ||
          codes.includes('TransactionConflict');
        if (codes.includes('TransactionConflict')) {
          await sleepMs(backoffDelayMs(conflicts), undefined, {
            signal: ctx.signal,
          });
          conflicts += 1;
        }
        if (
          (refresh || codes[0] === 'ConditionalCheckFailed') &&
          (!refresh || ++refreshes < MAX_COMMIT_ATTEMPTS)
        ) {
          continue;
        }
        throw err;
      }
      if (isConditionFailed(err)) {
        continue;
      }
      if (ownerUuid === undefined) {
        throw err;
      }
      const existingNames = new ExpressionNames();
      const [existing] = await ctx.dynamodb.queryFirst({
        table,
        keyCondition: `${existingNames.name('tx_domain')} = ${existingNames.str(domain)} AND ${existingNames.name(sortKey)} = ${existingNames.num(id)}`,
        names: existingNames.names,
        values: existingNames.values,
        consistent: true,
        limit: 1,
        signal: ctx.signal,
      });
      if (existing === undefined) {
        throw err;
      }
      if (readAttr(existing, table, 'tx_uuid', 'S') === ownerUuid) {
        return id;
      }
    }
  }
}
