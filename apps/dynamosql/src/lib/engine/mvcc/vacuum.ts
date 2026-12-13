import { setTimeout as sleepMs } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';

import { escapeIdentifier, escapeValue } from '../../../tools/dynamodb_helper';
import { parallelLimit } from '../../../tools/parallel_limit';

import { keyText } from './select';
import {
  MVCC_TABLES,
  isConditionFailed,
  readAttr,
  readSnapshot,
  tableEncoders,
} from './storage';

import type { TransactionQLParams } from '../../../tools/dynamodb';
import type { ItemRecord } from '../../../tools/dynamodb_helper';
import type { DynamoDBClient } from '../../handler_types';
import type { MvccContext } from './storage';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';

type Statement = Exclude<TransactionQLParams['list'][number], string>;

const STALE_SECONDS = 600;
const PAGE_SIZE = 500;
const WINDOW_TXS = 100;
const QUERY_CONCURRENCY = 16;
const DELETE_BATCH = 100;
const FENCE_BATCH = 99;
const MAX_DELETE_ATTEMPTS = 10;
const MAX_RUN_ATTEMPTS = 10;
const BTREE_SUFFIX_BYTES = 12;
const MAX_ORDINAL = 0xffffffff;
const RETRYABLE_DELETE_ERRORS: ReadonlySet<string> = new Set([
  'TransactionCanceledException',
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
]);

const runs = new WeakMap<DynamoDBClient, Map<string, Promise<void>>>();

interface TxRow {
  parent: number;
  lastAlive: number;
  invalidated: boolean;
}

interface RawChange {
  kind: string;
  dynamodb_table: string;
  pk?: Record<string, unknown>;
  values?: Record<string, unknown>;
}

interface Change {
  txId: number;
  kind: 'row' | 'create_table' | 'retire_table';
  deleted: boolean;
  dynamodbTable: string;
  pk: ItemRecord;
  values: ItemRecord | undefined;
}

interface Target {
  table: string;
  family: 'partition' | 'prefix';
  partName: string;
  columns: string[];
  targets: string[];
  unique: boolean;
}

type Scope =
  | { kind: 'partition'; attr: AttributeValue }
  | { kind: 'prefix'; bytes: Uint8Array };

interface Entry {
  txId: number;
  deleted: boolean;
  key: ItemRecord;
}

interface Group {
  target: Target;
  scope: Scope;
  texts: string[] | undefined;
  entries: Entry[];
}

interface Bucket {
  target: Target;
  scope: Scope;
  unique: boolean;
  texts: Set<string>;
}

export function vacuum(ctx: MvccContext): Promise<void> {
  const domain = ctx.session.transactionDomain;
  let domains = runs.get(ctx.dynamodb);
  if (domains === undefined) {
    domains = new Map();
    runs.set(ctx.dynamodb, domains);
  }
  const active = domains;
  const existing = active.get(domain);
  if (existing !== undefined) {
    return existing;
  }
  const run = runVacuum(ctx).finally(() => {
    active.delete(domain);
  });
  active.set(domain, run);
  return run;
}

async function runVacuum(ctx: MvccContext): Promise<void> {
  const domain = ctx.session.transactionDomain;
  const dom = escapeValue(domain);
  const txTable = escapeIdentifier(MVCC_TABLES.transaction);
  const stateTable = escapeIdentifier(MVCC_TABLES.state);
  const leaseName = MVCC_TABLES.readerLease;
  const leaseTable = escapeIdentifier(leaseName);

  for (let attempt = 1; ; attempt++) {
    ctx.signal?.throwIfAborted();
    if (attempt > MAX_RUN_ATTEMPTS) {
      throw new Error('mvcc vacuum could not complete against a stable head');
    }
    const snapshot = await readSnapshot(ctx);
    if (snapshot === undefined) {
      return;
    }
    const { head, highest, floor } = snapshot;
    const now = Math.floor(Date.now() / 1000);

    const leases: { key: string; expires: number; head: number }[] = [];
    for await (const page of ctx.dynamodb.queryQLIter({
      sql: `SELECT * FROM ${leaseTable} WHERE tx_domain = ${dom}`,
      consistent: true,
      pageSize: PAGE_SIZE,
      signal: ctx.signal,
    })) {
      for (const item of page) {
        leases.push({
          key: readAttr(item, leaseName, 'lease_key', 'S'),
          expires: readAttr(item, leaseName, 'expires_at', 'N'),
          head: readAttr(item, leaseName, 'head_tx_id', 'N'),
        });
      }
    }

    const liveHeads: number[] = [];
    for (const lease of leases) {
      const keyCond = `tx_domain = ${dom} AND lease_key = ${escapeValue(lease.key)}`;
      let expires = lease.expires;
      let live = expires > now;
      while (!live) {
        ctx.signal?.throwIfAborted();
        try {
          await ctx.dynamodb.transactionQL({
            list: [
              {
                sql: `DELETE FROM ${leaseTable} WHERE ${keyCond} AND expires_at = ${expires}`,
              },
            ],
          });
          break;
        } catch (err) {
          if (!isConditionFailed(err)) {
            throw err;
          }
        }
        const [reread] = await ctx.dynamodb.queryQL({
          sql: `SELECT * FROM ${leaseTable} WHERE ${keyCond}`,
          consistent: true,
          limit: 1,
          signal: ctx.signal,
        });
        if (reread === undefined) {
          break;
        }
        expires = readAttr(reread, leaseName, 'expires_at', 'N');
        live = expires > now;
      }
      if (live) {
        liveHeads.push(lease.head);
      }
    }

    if (floor >= highest) {
      return;
    }

    const txs = new Map<number, TxRow>();
    for await (const page of ctx.dynamodb.queryQLIter({
      sql: `SELECT tx_id, parent_tx_id, last_alive, invalidated FROM ${txTable} WHERE tx_domain = ${dom} AND tx_id BETWEEN ${floor} AND ${highest}`,
      consistent: true,
      pageSize: PAGE_SIZE,
      signal: ctx.signal,
    })) {
      for (const row of page) {
        txs.set(readAttr(row, MVCC_TABLES.transaction, 'tx_id', 'N'), {
          parent: readAttr(row, MVCC_TABLES.transaction, 'parent_tx_id', 'N'),
          lastAlive: readAttr(row, MVCC_TABLES.transaction, 'last_alive', 'N'),
          invalidated: row.invalidated?.BOOL === true,
        });
      }
    }

    const chain = new Set<number>([head]);
    for (let cursor = head; cursor > floor;) {
      cursor = parentOf(txs, cursor);
      chain.add(cursor);
    }

    const stale = [...txs].filter(
      ([id, row]) =>
        id !== highest &&
        !chain.has(id) &&
        !row.invalidated &&
        row.lastAlive < now - STALE_SECONDS
    );
    let fenced = true;
    for (let start = 0; start < stale.length && fenced; start += FENCE_BATCH) {
      const batch = stale.slice(start, start + FENCE_BATCH);
      ctx.signal?.throwIfAborted();
      try {
        await ctx.dynamodb.transactionQL({
          list: [
            {
              sql: `UPDATE ${stateTable} SET none_uncommitted_below_tx_id = ${floor} WHERE tx_domain = ${dom} AND head_tx_id = ${head} AND highest_committed_tx_id = ${highest} AND none_uncommitted_below_tx_id = ${floor}`,
            },
            ...batch.map(([id, row]) => ({
              sql: `UPDATE ${txTable} SET invalidated = true WHERE tx_domain = ${dom} AND tx_id = ${id} AND last_alive = ${row.lastAlive} AND invalidated IS MISSING`,
            })),
          ],
        });
      } catch (err) {
        if (!isConditionFailed(err)) {
          throw err;
        }
        fenced = false;
      }
      if (fenced) {
        for (const [, row] of batch) {
          row.invalidated = true;
        }
      }
    }
    if (!fenced) {
      continue;
    }

    let cutoff = highest;
    for (const [id, row] of txs) {
      if (!chain.has(id) && !row.invalidated) {
        cutoff = Math.min(cutoff, id);
      }
    }
    for (const leaseHead of liveHeads) {
      if (leaseHead < floor) {
        throw new Error(
          `mvcc reader lease head ${leaseHead} is below the cleanup floor ${floor}`
        );
      }
      let cursor = head;
      while (cursor > leaseHead) {
        cursor = parentOf(txs, cursor);
      }
      if (cursor !== leaseHead) {
        throw new Error(
          `mvcc reader lease head ${leaseHead} is not on the committed chain of head ${head}`
        );
      }
      cutoff = Math.min(cutoff, leaseHead);
    }
    if (cutoff <= floor) {
      return;
    }

    const inUse = new Set<string>();
    for (const def of snapshot.catalog.databases.flatMap((db) => db.tables)) {
      inUse.add(def.dynamodb_table);
      for (const index of def.indexes) {
        if ('dynamodb_table' in index) {
          inUse.add(index.dynamodb_table);
        }
      }
    }
    const obsolete = new Set<string>();

    const fencedIds = [...txs]
      .filter(([id, row]) => id < cutoff && row.invalidated)
      .map(([id]) => id);
    await parallelLimit(fencedIds, QUERY_CONCURRENCY, async (id) => {
      const manifests = await readManifests(ctx, domain, id, id, () => true);
      const deletes = new Map<string, Statement>();
      for (const changes of manifests.values()) {
        for (const change of changes) {
          if (change.kind !== 'row') {
            if (
              change.kind === 'create_table' &&
              !inUse.has(change.dynamodbTable)
            ) {
              obsolete.add(change.dynamodbTable);
            }
            continue;
          }
          const indexTxId = change.pk.INDEX_TX_ID;
          const key: ItemRecord =
            indexTxId === undefined
              ? { ...change.pk, TX_ID: { N: String(change.txId) } }
              : { INDEX_PARTITION: { S: 'ALL' }, INDEX_TX_ID: indexTxId };
          stage(deletes, `_${change.dynamodbTable}`, key);
        }
      }
      await deleteStatements(ctx, [...deletes.values()]);
    });

    try {
      await ctx.dynamodb.transactionQL({
        list: [
          {
            sql: `UPDATE ${stateTable} SET none_uncommitted_below_tx_id = ${cutoff} WHERE tx_domain = ${dom} AND none_uncommitted_below_tx_id < ${cutoff}`,
          },
        ],
      });
    } catch (err) {
      if (!isConditionFailed(err)) {
        throw err;
      }
    }

    const targets = new Map<string, Target>();
    for (const def of snapshot.catalog.databases.flatMap((db) => db.tables)) {
      const encoders = tableEncoders.get(def);
      if (encoders === undefined) {
        throw new Error(`mvcc table ${def.name} has no loaded encoders`);
      }
      const declared = encoders.primary.columns.map((col) => col.dynamodb_name);
      const keyName = encoders.primary.key.name;
      const targetNames =
        declared.length === 0 ? ['DB_ROW_ID'] : [...declared, keyName];
      targets.set(def.dynamodb_table, {
        table: `_${def.dynamodb_table}`,
        family: 'partition',
        partName: keyName,
        columns: [],
        targets: [],
        unique: true,
      });
      for (const encoder of encoders.secondary) {
        const base = {
          table: `_${encoder.index.dynamodb_table}`,
          columns: encoder.columns.map((col) => col.dynamodb_name),
          targets: targetNames,
          unique: encoder.index.unique,
        };
        targets.set(
          encoder.index.dynamodb_table,
          encoder.indexType === 'BTREE'
            ? { ...base, family: 'prefix', partName: 'INDEX_TX_ID' }
            : { ...base, family: 'partition', partName: encoder.key.name }
        );
      }
    }

    for (let ws = floor; ws < cutoff; ws += WINDOW_TXS) {
      ctx.signal?.throwIfAborted();
      const we = Math.min(ws + WINDOW_TXS, cutoff);
      const manifests = await readManifests(ctx, domain, ws, we - 1, (id) => {
        return chain.has(id);
      });
      const groups = new Map<string, Group>();
      for (const changes of manifests.values()) {
        for (const change of changes) {
          if (change.kind !== 'row') {
            if (
              change.kind === 'retire_table' &&
              !inUse.has(change.dynamodbTable)
            ) {
              obsolete.add(change.dynamodbTable);
            }
            continue;
          }
          const target = targets.get(change.dynamodbTable);
          if (target === undefined) {
            continue;
          }
          const scope = scopeOf(target, change.pk);
          if (scope === undefined) {
            continue;
          }
          const nullable = target.columns.some(
            (name) => change.values?.[name]?.NULL === true
          );
          const unique = target.unique && !nullable;
          const texts = unique
            ? undefined
            : textsOf(target.targets, change.values);
          if (!unique && texts === undefined) {
            continue;
          }
          const identity = JSON.stringify([
            target.table,
            scopeText(scope),
            texts ?? null,
          ]);
          const entry: Entry = {
            txId: change.txId,
            deleted: change.deleted,
            key: keyOf(target, {
              ...change.pk,
              TX_ID: { N: String(change.txId) },
              INDEX_PARTITION: { S: 'ALL' },
            }),
          };
          let group = groups.get(identity);
          if (group === undefined) {
            group = { target, scope, texts, entries: [] };
            groups.set(identity, group);
          }
          group.entries.push(entry);
        }
      }

      const older = new Map<string, Statement>();
      const survivors = new Map<string, Statement>();
      const buckets = new Map<string, Bucket>();
      for (const group of groups.values()) {
        let newest = 0;
        for (const entry of group.entries) {
          newest = Math.max(newest, entry.txId);
        }
        const top = group.entries.filter((entry) => entry.txId === newest);
        for (const entry of group.entries) {
          if (entry.txId < newest) {
            stage(older, group.target.table, entry.key);
          }
        }
        if (top.every((entry) => entry.deleted)) {
          for (const entry of top) {
            stage(survivors, group.target.table, entry.key);
          }
        }
        const unique = group.texts === undefined;
        const bucketId = JSON.stringify([
          group.target.table,
          scopeText(group.scope),
          unique,
        ]);
        let bucket = buckets.get(bucketId);
        if (bucket === undefined) {
          bucket = {
            target: group.target,
            scope: group.scope,
            unique,
            texts: new Set(),
          };
          buckets.set(bucketId, bucket);
        }
        if (group.texts !== undefined) {
          bucket.texts.add(JSON.stringify(group.texts));
        }
      }

      await parallelLimit(
        [...buckets.values()],
        QUERY_CONCURRENCY,
        async ({ target, scope, unique, texts: allowed }) => {
          const scopeKey = scopeText(scope);
          const sql =
            target.family === 'partition'
              ? `SELECT * FROM ${escapeIdentifier(target.table)} WHERE ${escapeIdentifier(target.partName)} = ? AND TX_ID < ${ws}`
              : `SELECT * FROM ${escapeIdentifier(target.table)} WHERE INDEX_PARTITION = ? AND INDEX_TX_ID BETWEEN ? AND ?`;
          const bound: AttributeValue[] =
            scope.kind === 'partition'
              ? [scope.attr]
              : [
                  { S: 'ALL' },
                  { B: Buffer.concat([scope.bytes, ordinalSuffix(0, 0)]) },
                  {
                    B: Buffer.concat([
                      scope.bytes,
                      ordinalSuffix(Math.max(ws - 1, 0), MAX_ORDINAL),
                    ]),
                  },
                ];
          const pages = ctx.dynamodb.queryQLIter({
            sql,
            bound,
            consistent: true,
            pageSize: PAGE_SIZE,
            signal: ctx.signal,
          });
          try {
            for await (const page of pages) {
              for (const item of page) {
                const itemScope = scopeOf(target, item);
                if (
                  itemScope === undefined ||
                  scopeText(itemScope) !== scopeKey
                ) {
                  continue;
                }
                const itemTexts = textsOf(target.targets, item);
                if (
                  !unique &&
                  (itemTexts === undefined ||
                    !allowed.has(JSON.stringify(itemTexts)))
                ) {
                  continue;
                }
                stage(older, target.table, keyOf(target, item));
              }
            }
          } catch (err) {
            if (!isMissingTable(err)) {
              throw err;
            }
          }
        }
      );

      await deleteStatements(ctx, [...older.values()]);
      await deleteStatements(ctx, [...survivors.values()]);
    }
    await parallelLimit([...obsolete], QUERY_CONCURRENCY, async (name) => {
      ctx.signal?.throwIfAborted();
      try {
        await ctx.dynamodb.deleteTable(`_${name}`);
      } catch (err) {
        if (!isMissingTable(err)) {
          throw err;
        }
      }
    });
    return;
  }
}

function parentOf(txs: Map<number, TxRow>, txId: number): number {
  const row = txs.get(txId);
  if (row === undefined) {
    throw new Error(
      `mvcc ${MVCC_TABLES.transaction} has no row for tx ${txId}`
    );
  }
  return row.parent;
}

function scopeOf(target: Target, record: ItemRecord): Scope | undefined {
  const attr = record[target.partName];
  if (attr === undefined) {
    return undefined;
  }
  if (target.family === 'partition') {
    return { kind: 'partition', attr };
  }
  if (attr.B === undefined || attr.B.length < BTREE_SUFFIX_BYTES) {
    return undefined;
  }
  return {
    kind: 'prefix',
    bytes: attr.B.subarray(0, attr.B.length - BTREE_SUFFIX_BYTES),
  };
}

function scopeText(scope: Scope): string {
  return scope.kind === 'partition'
    ? keyText(scope.attr)
    : keyText({ B: scope.bytes });
}

function textsOf(
  names: string[],
  record: ItemRecord | undefined
): string[] | undefined {
  if (record === undefined) {
    return undefined;
  }
  const texts: string[] = [];
  for (const name of names) {
    const attr = record[name];
    if (attr === undefined) {
      return undefined;
    }
    texts.push(keyText(attr));
  }
  return texts;
}

function keyOf(target: Target, record: ItemRecord): ItemRecord {
  const names =
    target.family === 'prefix'
      ? ['INDEX_PARTITION', 'INDEX_TX_ID']
      : [target.partName, 'TX_ID'];
  const key: ItemRecord = {};
  for (const name of names) {
    const attr = record[name];
    if (attr === undefined) {
      throw new Error(`mvcc ${target.table} record is missing ${name}`);
    }
    key[name] = attr;
  }
  return key;
}

function stage(
  statements: Map<string, Statement>,
  table: string,
  key: ItemRecord
): void {
  const entries = Object.entries(key);
  const id = JSON.stringify([
    table,
    entries.map(([name, attr]) => [name, keyText(attr)]),
  ]);
  statements.set(id, {
    sql: `DELETE FROM ${escapeIdentifier(table)} WHERE ${entries
      .map(([name]) => `${escapeIdentifier(name)} = ?`)
      .join(' AND ')}`,
    bound: entries.map(([, attr]) => attr),
  });
}

function ordinalSuffix(txId: number, ordinal: number): Buffer {
  const suffix = Buffer.alloc(BTREE_SUFFIX_BYTES);
  suffix.writeBigUInt64BE(BigInt(txId), 0);
  suffix.writeUInt32BE(ordinal, 8);
  return suffix;
}

function decodeAttr(value: unknown): AttributeValue {
  if (value === null) {
    return { NULL: true };
  }
  if (typeof value === 'string') {
    return { S: value };
  }
  if (typeof value === 'boolean') {
    return { BOOL: value };
  }
  if (typeof value === 'object' && 'N' in value) {
    return { N: String(value.N) };
  }
  if (typeof value === 'object' && 'base64' in value) {
    return { B: Buffer.from(String(value.base64), 'base64') };
  }
  throw new Error('mvcc payload has an unsupported attribute value');
}

function decodeRecord(record: Record<string, unknown>): ItemRecord {
  const item: ItemRecord = {};
  for (const [name, value] of Object.entries(record)) {
    item[name] = decodeAttr(value);
  }
  return item;
}

function decodePayload(
  txId: number,
  bytes: Uint8Array
): { overflow: boolean; changes: Change[] } {
  const parsed: { overflow?: boolean; changes?: RawChange[] } = JSON.parse(
    zstdDecompressSync(bytes).toString('utf8'),
    (_key: string, value: unknown, context?: { source?: string }) => {
      return typeof value === 'number' && context?.source !== undefined
        ? { N: context.source }
        : value;
    }
  );
  const changes: Change[] = [];
  for (const raw of parsed.changes ?? []) {
    changes.push({
      txId,
      kind:
        raw.kind === 'create_table' || raw.kind === 'retire_table'
          ? raw.kind
          : 'row',
      deleted: raw.kind === 'delete',
      dynamodbTable: raw.dynamodb_table,
      pk: decodeRecord(raw.pk ?? {}),
      values: raw.values === undefined ? undefined : decodeRecord(raw.values),
    });
  }
  return { overflow: parsed.overflow === true, changes };
}

async function readManifests(
  ctx: MvccContext,
  domain: string,
  lo: number,
  hi: number,
  wanted: (txId: number) => boolean
): Promise<Map<number, Change[]>> {
  const payloads: { txId: number; bytes: Uint8Array }[] = [];
  for await (const page of ctx.dynamodb.queryQLIter({
    sql: `SELECT tx_id, payload_zstd FROM ${escapeIdentifier(MVCC_TABLES.transaction)} WHERE tx_domain = ${escapeValue(domain)} AND tx_id BETWEEN ${lo} AND ${hi}`,
    consistent: true,
    pageSize: PAGE_SIZE,
    signal: ctx.signal,
  })) {
    for (const row of page) {
      const txId = readAttr(row, MVCC_TABLES.transaction, 'tx_id', 'N');
      const bytes = row.payload_zstd?.B;
      if (bytes !== undefined && wanted(txId)) {
        payloads.push({ txId, bytes });
      }
    }
  }

  const manifests = new Map<number, Change[]>();
  for (const { txId, bytes } of payloads) {
    ctx.signal?.throwIfAborted();
    const { overflow, changes } = decodePayload(txId, bytes);
    if (overflow) {
      for await (const page of ctx.dynamodb.queryQLIter({
        sql: `SELECT * FROM ${escapeIdentifier(MVCC_TABLES.spill)} WHERE tx_id = ${txId}`,
        consistent: true,
        pageSize: PAGE_SIZE,
        signal: ctx.signal,
      })) {
        for (const item of page) {
          const spill = readAttr(item, MVCC_TABLES.spill, 'payload_zstd', 'B');
          for (const change of decodePayload(txId, spill).changes) {
            changes.push(change);
          }
        }
      }
    }
    manifests.set(txId, changes);
  }
  return manifests;
}

async function transactWithRetry(
  ctx: MvccContext,
  list: Statement[]
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    ctx.signal?.throwIfAborted();
    try {
      await ctx.dynamodb.transactionQL({ list });
      return;
    } catch (err) {
      const retryable =
        err instanceof Error &&
        RETRYABLE_DELETE_ERRORS.has(err.name) &&
        !isMissingTable(err);
      if (!retryable || attempt >= MAX_DELETE_ATTEMPTS) {
        throw err;
      }
      await sleepMs(Math.min(2 ** attempt * 50, 2000), undefined, {
        signal: ctx.signal,
      });
    }
  }
}

function isMissingTable(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const reasons = (err as { CancellationReasons?: { Code?: string }[] })
    .CancellationReasons;
  return (
    err.message === 'resource_not_found' ||
    (err.name === 'TransactionCanceledException' &&
      reasons?.some((reason) => reason.Code === 'ResourceNotFound') === true)
  );
}

async function deleteStatements(
  ctx: MvccContext,
  statements: Statement[]
): Promise<void> {
  for (let start = 0; start < statements.length; start += DELETE_BATCH) {
    const list = statements.slice(start, start + DELETE_BATCH);
    try {
      await transactWithRetry(ctx, list);
    } catch (err) {
      if (!isMissingTable(err)) {
        throw err;
      }
      for (const statement of list) {
        try {
          await transactWithRetry(ctx, [statement]);
        } catch (single) {
          if (!isMissingTable(single)) {
            throw single;
          }
        }
      }
    }
  }
}
