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
  let catalog: SchemaCatalog = {
    tx_domain: domain,
    databases: [],
    schema_id: 0,
  };
  if (cached !== undefined && cached.schemaId === schemaId) {
    catalog = cached.catalog;
  } else if (schemaId !== 0) {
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
    catalog = JSON.parse(zstdDecompressSync(bytes).toString('utf8'));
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

interface ChainWalk {
  ids: Set<number>;
  cursor: number;
  pending: Promise<void>;
}

const chainWalks = new WeakMap<Snapshot, ChainWalk>();
const committedLinks = new WeakMap<
  DynamoDBClient,
  Map<string, Map<number, number>>
>();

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
  let walk = chainWalks.get(snapshot);
  if (walk === undefined) {
    walk = {
      ids: new Set<number>([snapshot.head]),
      cursor: snapshot.head,
      pending: Promise.resolve(),
    };
    chainWalks.set(snapshot, walk);
  }
  const domain = ctx.session.transactionDomain;
  let domains = committedLinks.get(ctx.dynamodb);
  if (domains === undefined) {
    domains = new Map();
    committedLinks.set(ctx.dynamodb, domains);
  }
  let links = domains.get(domain);
  if (links === undefined) {
    links = new Map();
    domains.set(domain, links);
  }
  const chain = walk;
  const linkMap = links;
  async function advance(): Promise<void> {
    let fetched = new Map<number, number>();
    while (chain.cursor > txId) {
      ctx.signal?.throwIfAborted();
      let parent = linkMap.get(chain.cursor) ?? fetched.get(chain.cursor);
      if (parent === undefined) {
        const rows = await ctx.dynamodb.queryQL({
          sql: `SELECT tx_id, parent_tx_id FROM ${escapeIdentifier(MVCC_TABLES.transaction)} WHERE tx_domain = ${escapeValue(domain)} AND tx_id BETWEEN ${txId} AND ${chain.cursor}`,
          consistent: true,
          signal: ctx.signal,
        });
        fetched = new Map(
          rows.map((row) => [
            readAttr(row, MVCC_TABLES.transaction, 'tx_id', 'N'),
            readAttr(row, MVCC_TABLES.transaction, 'parent_tx_id', 'N'),
          ])
        );
        parent = fetched.get(chain.cursor);
        if (parent === undefined) {
          throw new Error(
            `mvcc ${MVCC_TABLES.transaction} has no row for tx ${chain.cursor}`
          );
        }
      }
      linkMap.set(chain.cursor, parent);
      chain.cursor = parent;
      chain.ids.add(chain.cursor);
    }
  }
  if (chain.cursor > txId) {
    const run = chain.pending.then(advance);
    chain.pending = run.catch(() => undefined);
    await run;
  }
  return chain.ids.has(txId);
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

const MAX_INSERT_IF_ABSENT_ATTEMPTS = 20;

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
      if (!conflict || attempt >= MAX_INSERT_IF_ABSENT_ATTEMPTS) {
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
