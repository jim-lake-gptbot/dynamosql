import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { createIndexEncoder } from '@dynamosql/mvcc-index-encode';

import type { DynamoDBClient } from '@/lib/handler_types';
import type { Session } from '@/session';
import type { KeyDefinition } from '@/tools/dynamodb';
import { escapeIdentifier, escapeValue } from '@/tools/dynamodb_helper';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import {
  indexColumnsFor,
  keyFor,
  primaryColumnsOf,
  resolveColumns,
} from './catalog';

import type { AttributeValue } from '@aws-sdk/client-dynamodb';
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
  signal?: AbortSignal;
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
  schemaId: number;
  catalog: SchemaCatalog;
}

const bootstrapped = new WeakMap<DynamoDBClient, Set<string>>();
export const snapshotCache = new WeakMap<
  DynamoDBClient,
  Map<string, Snapshot>
>();
export const txGuesses = new WeakMap<DynamoDBClient, Map<string, number>>();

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

export function rememberSnapshot(ctx: MvccContext, snapshot: Snapshot): void {
  for (const db of snapshot.catalog.databases) {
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
            ...rest.map((col): NotNullColumn => ({ ...col, nullable: false })),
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
          .filter((index): index is SecondaryIndexDef => 'index_uuid' in index)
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
  let domains = snapshotCache.get(ctx.dynamodb);
  if (domains === undefined) {
    domains = new Map<string, Snapshot>();
    snapshotCache.set(ctx.dynamodb, domains);
  }
  domains.set(ctx.session.transactionDomain, snapshot);
}

export function rememberTxGuess(ctx: MvccContext, tx: number): void {
  let guesses = txGuesses.get(ctx.dynamodb);
  if (guesses === undefined) {
    guesses = new Map<string, number>();
    txGuesses.set(ctx.dynamodb, guesses);
  }
  guesses.set(ctx.session.transactionDomain, tx + 1);
}

export async function bootstrap(ctx: MvccContext): Promise<void> {
  let domains = bootstrapped.get(ctx.dynamodb);
  if (domains === undefined) {
    domains = new Set<string>();
    bootstrapped.set(ctx.dynamodb, domains);
  }
  const domain = ctx.session.transactionDomain;
  if (domains.has(domain)) {
    return;
  }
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
      none_uncommitted_below_tx_id: { N: '0' },
    });
  } catch (err) {
    if (!isConditionFailed(err)) {
      throw err;
    }
  }
  domains.add(domain);
}

export async function createTableAndWait(
  ctx: MvccContext,
  table: string,
  keys: KeyDefinition[]
): Promise<void> {
  try {
    await ctx.dynamodb.createTable({ table, primary_key: keys });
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

export async function readSnapshot(
  ctx: MvccContext
): Promise<Snapshot | undefined> {
  const domain = ctx.session.transactionDomain;
  let state: ItemRecord | undefined;
  try {
    [state] = await ctx.dynamodb.queryQL({
      sql: `SELECT * FROM ${escapeIdentifier(MVCC_TABLES.state)} WHERE tx_domain = ${escapeValue(domain)}`,
      consistent: true,
      limit: 1,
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
  const cached = snapshotCache.get(ctx.dynamodb)?.get(domain);
  let catalog: SchemaCatalog;
  if (cached !== undefined && cached.schemaId === schemaId) {
    catalog = cached.catalog;
  } else {
    catalog = await loadSchema(ctx, schemaId);
  }
  const snapshot: Snapshot = {
    head: readAttr(state, MVCC_TABLES.state, 'head_tx_id', 'N'),
    highest: readAttr(state, MVCC_TABLES.state, 'highest_committed_tx_id', 'N'),
    floor: readAttr(
      state,
      MVCC_TABLES.state,
      'none_uncommitted_below_tx_id',
      'N'
    ),
    schemaId,
    catalog,
  };
  rememberSnapshot(ctx, snapshot);
  return snapshot;
}

export async function loadSchema(
  ctx: MvccContext,
  schemaId: number
): Promise<SchemaCatalog> {
  const domain = ctx.session.transactionDomain;
  if (schemaId === 0) {
    return { tx_domain: domain, databases: [], schema_id: 0 };
  }
  const [schema] = await ctx.dynamodb.queryQL({
    sql: `SELECT * FROM ${escapeIdentifier(MVCC_TABLES.schema)} WHERE tx_domain = ${escapeValue(domain)} AND schema_id = ${schemaId}`,
    consistent: true,
    limit: 1,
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
  floor: number;
  high: number;
  pending: Promise<void>;
}

const committedChains = new WeakMap<
  DynamoDBClient,
  Map<string, CommittedChain>
>();

function chainFor(ctx: MvccContext): CommittedChain {
  const domain = ctx.session.transactionDomain;
  let domains = committedChains.get(ctx.dynamodb);
  if (domains === undefined) {
    domains = new Map();
    committedChains.set(ctx.dynamodb, domains);
  }
  let chain = domains.get(domain);
  if (chain === undefined) {
    chain = {
      links: new Map(),
      order: new Map(),
      floor: Number.POSITIVE_INFINITY,
      high: -1,
      pending: Promise.resolve(),
    };
    domains.set(domain, chain);
  }
  return chain;
}

async function loadChain(
  ctx: MvccContext,
  chain: CommittedChain,
  head: number,
  floor: number,
  highest: number
): Promise<void> {
  const domain = ctx.session.transactionDomain;
  async function extend(): Promise<void> {
    if (floor < chain.floor) {
      chain.links.clear();
      chain.order.clear();
      chain.high = -1;
    } else if (head === 0 || chain.order.has(head)) {
      return;
    }
    const fetched = new Map<number, ItemRecord>();
    const segment: ChainLink[] = [];
    const seen = new Set<number>();
    let ranged = false;
    let connected: number | undefined;
    let cursor = head;
    while (cursor !== 0 && !seen.has(cursor)) {
      ctx.signal?.throwIfAborted();
      connected = chain.order.get(cursor);
      if (connected !== undefined) {
        break;
      }
      seen.add(cursor);
      if (!fetched.has(cursor) && !ranged && cursor >= floor) {
        ranged = true;
        const low = Math.max(floor, chain.high + 1);
        if (low <= highest) {
          for await (const page of ctx.dynamodb.queryQLIter({
            sql: `SELECT tx_id, parent_tx_id, schema_id FROM ${escapeIdentifier(MVCC_TABLES.transaction)} WHERE tx_domain = ${escapeValue(domain)} AND tx_id BETWEEN ${low} AND ${highest}`,
            consistent: true,
            signal: ctx.signal,
          })) {
            for (const row of page) {
              fetched.set(
                readAttr(row, MVCC_TABLES.transaction, 'tx_id', 'N'),
                row
              );
            }
          }
          chain.high = Math.max(chain.high, highest);
        }
      }
      let row = fetched.get(cursor);
      if (row === undefined) {
        if (cursor < floor) {
          break;
        }
        [row] = await ctx.dynamodb.queryQL({
          sql: `SELECT parent_tx_id, schema_id FROM ${escapeIdentifier(MVCC_TABLES.transaction)} WHERE tx_domain = ${escapeValue(domain)} AND tx_id = ${cursor}`,
          consistent: true,
          limit: 1,
          signal: ctx.signal,
        });
        if (row === undefined) {
          throw new Error(
            `mvcc ${MVCC_TABLES.transaction} has no row for tx ${cursor}`
          );
        }
      }
      const link: ChainLink = {
        tx_id: cursor,
        parent_tx_id: readAttr(
          row,
          MVCC_TABLES.transaction,
          'parent_tx_id',
          'N'
        ),
        schema_id: readAttr(row, MVCC_TABLES.transaction, 'schema_id', 'N'),
      };
      segment.push(link);
      cursor = link.parent_tx_id;
    }
    if (connected === undefined) {
      chain.links.clear();
      chain.order.clear();
      chain.floor = floor;
    }
    const base = connected === undefined ? 0 : connected + 1;
    segment.reverse();
    for (const [i, link] of segment.entries()) {
      chain.links.set(link.tx_id, link);
      chain.order.set(link.tx_id, base + i);
    }
  }
  if (floor < chain.floor || (head !== 0 && !chain.order.has(head))) {
    const run = chain.pending.then(extend);
    chain.pending = run.catch(() => undefined);
    await run;
  }
}

// Committed parent links from `snapshot.head` down to `stop`, exclusive; undefined when `stop` is not on that chain.
export async function walkTxChain(
  ctx: MvccContext,
  snapshot: Snapshot,
  stop: number
): Promise<ChainLink[] | undefined> {
  const chain = chainFor(ctx);
  await loadChain(
    ctx,
    chain,
    snapshot.head,
    Math.min(snapshot.floor, stop),
    snapshot.highest
  );
  const links: ChainLink[] = [];
  let cursor = snapshot.head;
  while (cursor !== stop) {
    const link = chain.links.get(cursor);
    if (link === undefined) {
      return undefined;
    }
    links.push(link);
    cursor = link.parent_tx_id;
  }
  return links;
}

export async function isVisible(
  ctx: MvccContext,
  snapshot: Snapshot,
  txId: number
): Promise<boolean> {
  if (txId > snapshot.highest) {
    return false;
  }
  if (txId < snapshot.floor || txId === snapshot.highest) {
    return true;
  }
  const chain = chainFor(ctx);
  await loadChain(ctx, chain, snapshot.head, snapshot.floor, snapshot.highest);
  const position = chain.order.get(txId);
  const top = chain.order.get(snapshot.head);
  return position !== undefined && top !== undefined && position <= top;
}

export async function firstVisibleVersion(
  ctx: MvccContext,
  snapshot: Snapshot | Promise<Snapshot>,
  query: { sql: string; bound: AttributeValue[] }
): Promise<ItemRecord | undefined> {
  const pages = ctx.dynamodb.queryQLIter({
    sql: query.sql,
    bound: query.bound,
    consistent: true,
    pageSize: VERSION_PAGE_SIZE,
    signal: ctx.signal,
  });
  const [resolved, first] = await Promise.all([snapshot, pages.next()]);
  for (let page = first; page.done !== true; page = await pages.next()) {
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

export async function insertIfAbsent(
  ctx: MvccContext,
  table: string,
  keyNames: string[],
  item: ItemRecord
): Promise<void> {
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
  for (let attempt = 1; ; attempt++) {
    ctx.signal?.throwIfAborted();
    try {
      await ctx.dynamodb.updateItem({
        table,
        key,
        expression: `SET ${assignments.join(', ')}`,
        names,
        values,
        condition: `attribute_not_exists(#${keyName})`,
      });
      return;
    } catch (err) {
      const conflict =
        err instanceof Error && err.name === 'TransactionConflictException';
      if (!conflict || attempt >= MAX_COMMIT_ATTEMPTS) {
        throw err;
      }
    }
  }
}

export async function allocateId(
  ctx: MvccContext,
  table: string,
  sortKey: string,
  item: (id: number) => ItemRecord,
  ownerUuid?: string
): Promise<number> {
  const domain = ctx.session.transactionDomain;
  for (;;) {
    ctx.signal?.throwIfAborted();
    const [latest] = await ctx.dynamodb.queryQL({
      sql: `SELECT ${escapeIdentifier(sortKey)} FROM ${escapeIdentifier(table)} WHERE tx_domain = ${escapeValue(domain)} ORDER BY ${escapeIdentifier(sortKey)} DESC`,
      consistent: true,
      limit: 1,
    });
    const id =
      (latest === undefined ? 0 : readAttr(latest, table, sortKey, 'N')) + 1;
    try {
      await insertIfAbsent(ctx, table, ['tx_domain', sortKey], item(id));
      return id;
    } catch (err) {
      if (isConditionFailed(err)) {
        continue;
      }
      if (ownerUuid === undefined) {
        throw err;
      }
      const [existing] = await ctx.dynamodb.queryQL({
        sql: `SELECT * FROM ${escapeIdentifier(table)} WHERE tx_domain = ${escapeValue(domain)} AND ${escapeIdentifier(sortKey)} = ${id}`,
        consistent: true,
        limit: 1,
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
