import { zstdDecompressSync } from 'node:zlib';

import { vacuumByDomain } from '@/lib/perf';
import type { VacuumStats } from '@/lib/perf';
import { escapeIdentifier, escapeValue } from '@/tools/dynamodb_helper';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { parallelLimit } from '@/tools/parallel_limit';

import {
  MVCC_TABLES,
  domainKey,
  isConditionFailed,
  readAttr,
  readSnapshot,
  tableEncoders,
} from './storage';
import { keyText } from './write';

import type { MvccContext } from './storage';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';

const STALE_SECONDS = 600;
const PAGE_SIZE = 500;
const VACUUM_CONCURRENCY = 64;
const DELETE_KEYS_PER_REQUEST = 25;
const FENCE_BATCH = 99;
const MAX_RUN_ATTEMPTS = 10;
const BTREE_SUFFIX_BYTES = 12;
const MAX_ORDINAL = 0xffffffff;

const runs = new Map<string, Promise<void>>();

interface Change {
  txId: number;
  kind: 'row' | 'create_table' | 'retire_table';
  deleted: boolean;
  dynamodbTable: string;
  pk: ItemRecord;
  values: ItemRecord | undefined;
}

interface TxRow {
  parent: number;
  lastAlive: number;
  invalidated: boolean;
  changes: Change[];
}

interface Target {
  table: string;
  family: 'partition' | 'sequence' | 'prefix';
  partName: string;
  columns: string[];
  targets: string[];
  unique: boolean;
}

type Scope =
  | { kind: 'partition'; attr: AttributeValue }
  | { kind: 'prefix'; bytes: Uint8Array };

interface Entry {
  position: number;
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

interface PhysicalKey {
  table: string;
  key: ItemRecord;
}

export function vacuum(ctx: MvccContext): Promise<void> {
  const key = domainKey(ctx);
  const existing = runs.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const domain = ctx.session.transactionDomain;
  let stats = vacuumByDomain.get(domain);
  if (stats === undefined) {
    stats = {
      running: false,
      runCount: 0,
      lastStart: null,
      lastEnd: null,
      lastDurationNs: 0n,
      lastVersionsRemoved: 0,
      totalVersionsRemoved: 0,
      lastTxInvalidated: 0,
      lastFloor: null,
    };
    vacuumByDomain.set(domain, stats);
  }
  stats.running = true;
  stats.runCount++;
  stats.lastStart = Date.now();
  stats.lastVersionsRemoved = 0;
  stats.lastTxInvalidated = 0;
  const startedNs = process.hrtime.bigint();
  const run = runVacuum(ctx, stats).finally(() => {
    stats.running = false;
    stats.lastEnd = Date.now();
    stats.lastDurationNs = process.hrtime.bigint() - startedNs;
    runs.delete(key);
  });
  runs.set(key, run);
  return run;
}

async function runVacuum(ctx: MvccContext, stats: VacuumStats): Promise<void> {
  const domain = ctx.session.transactionDomain;
  const dom = escapeValue(domain);
  const txTable = escapeIdentifier(MVCC_TABLES.transaction);
  const stateTable = escapeIdentifier(MVCC_TABLES.state);
  const leaseName = MVCC_TABLES.readerLease;
  const leaseTable = escapeIdentifier(leaseName);

  for (let attempt = 1; ; attempt++) {
    ctx.signal.throwIfAborted();
    if (attempt > MAX_RUN_ATTEMPTS) {
      throw new Error('mvcc vacuum could not complete against a stable head');
    }
    const snapshot = await readSnapshot(ctx, true);
    if (snapshot === undefined) {
      return;
    }
    const { head, highest, floor } = snapshot;
    const now = Math.floor(Date.now() / 1000);

    const [liveHeads, txs] = await Promise.all([
      (async () => {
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
        const heads = await parallelLimit(
          leases,
          VACUUM_CONCURRENCY,
          async (lease) => {
            const keyCond = `tx_domain = ${dom} AND lease_key = ${escapeValue(lease.key)}`;
            let expires = lease.expires;
            let live = expires > now;
            while (!live) {
              ctx.signal.throwIfAborted();
              try {
                await ctx.dynamodb.transactionQL(
                  {
                    list: [
                      {
                        sql: `DELETE FROM ${leaseTable} WHERE ${keyCond} AND expires_at = ${expires}`,
                      },
                    ],
                  },
                  ctx.signal
                );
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
            return live ? lease.head : undefined;
          },
          ctx.signal
        );
        return heads.filter((leaseHead) => leaseHead !== undefined);
      })(),
      (async () => {
        const rows = new Map<number, TxRow>();
        if (floor >= highest) {
          return rows;
        }
        const overflowing: { txId: number; changes: Change[] }[] = [];
        for await (const page of ctx.dynamodb.queryQLIter({
          sql: `SELECT tx_id, parent_tx_id, last_alive, invalidated, payload_zstd FROM ${txTable} WHERE tx_domain = ${dom} AND tx_id BETWEEN ${floor} AND ${highest}`,
          consistent: true,
          pageSize: PAGE_SIZE,
          signal: ctx.signal,
        })) {
          for (const row of page) {
            const txId = readAttr(row, MVCC_TABLES.transaction, 'tx_id', 'N');
            const tx: TxRow = {
              parent: readAttr(
                row,
                MVCC_TABLES.transaction,
                'parent_tx_id',
                'N'
              ),
              lastAlive: readAttr(
                row,
                MVCC_TABLES.transaction,
                'last_alive',
                'N'
              ),
              invalidated: row.invalidated?.BOOL === true,
              changes: [],
            };
            const bytes = row.payload_zstd?.B;
            if (bytes !== undefined) {
              const decoded = decodePayload(txId, bytes);
              tx.changes = decoded.changes;
              if (decoded.overflow) {
                overflowing.push({ txId, changes: tx.changes });
              }
            }
            rows.set(txId, tx);
          }
        }
        await parallelLimit(
          overflowing,
          VACUUM_CONCURRENCY,
          async ({ txId, changes }) => {
            for await (const page of ctx.dynamodb.queryQLIter({
              sql: `SELECT * FROM ${escapeIdentifier(MVCC_TABLES.spill)} WHERE tx_id = ${txId}`,
              consistent: true,
              pageSize: PAGE_SIZE,
              signal: ctx.signal,
            })) {
              for (const item of page) {
                const bytes = readAttr(
                  item,
                  MVCC_TABLES.spill,
                  'payload_zstd',
                  'B'
                );
                for (const change of decodePayload(txId, bytes).changes) {
                  changes.push(change);
                }
              }
            }
          },
          ctx.signal
        );
        return rows;
      })(),
    ]);

    if (floor >= highest) {
      return;
    }

    const position = new Map<number, number>([[head, 0]]);
    let parent = txs.get(head)?.parent;
    while (parent !== undefined && txs.has(parent) && !position.has(parent)) {
      position.set(parent, position.size);
      parent = txs.get(parent)?.parent;
    }

    const stale = [...txs].filter(
      ([id, row]) =>
        id !== highest &&
        !position.has(id) &&
        !row.invalidated &&
        row.lastAlive < now - STALE_SECONDS
    );
    let fenced = true;
    for (let start = 0; start < stale.length && fenced; start += FENCE_BATCH) {
      const batch = stale.slice(start, start + FENCE_BATCH);
      ctx.signal.throwIfAborted();
      try {
        await ctx.dynamodb.transactionQL(
          {
            list: [
              {
                sql: `UPDATE ${stateTable} SET none_uncommitted_below_tx_id = ${floor} WHERE tx_domain = ${dom} AND head_tx_id = ${head} AND highest_committed_tx_id = ${highest} AND none_uncommitted_below_tx_id = ${floor}`,
              },
              ...batch.map(([id, row]) => ({
                sql: `UPDATE ${txTable} SET invalidated = true WHERE tx_domain = ${dom} AND tx_id = ${id} AND last_alive = ${row.lastAlive} AND invalidated IS MISSING`,
              })),
            ],
          },
          ctx.signal
        );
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
        stats.lastTxInvalidated += batch.length;
      }
    }
    if (!fenced) {
      continue;
    }

    let cutoff = highest;
    for (const [id, row] of txs) {
      if (!position.has(id) && !row.invalidated) {
        cutoff = Math.min(cutoff, id);
      }
    }
    let protectedPosition = 0;
    for (const leaseHead of liveHeads) {
      if (leaseHead < floor) {
        throw new Error(
          `mvcc reader lease head ${leaseHead} is below the cleanup floor ${floor}`
        );
      }
      const leasePosition = position.get(leaseHead);
      if (leasePosition === undefined) {
        throw new Error(
          `mvcc reader lease head ${leaseHead} is not on the committed chain of head ${head}`
        );
      }
      protectedPosition = Math.max(protectedPosition, leasePosition);
      cutoff = Math.min(cutoff, leaseHead);
    }
    const chain = [...position.keys()];
    const suffixMax: number[] = [];
    let runningMax = floor - 1;
    for (const id of [...chain].reverse()) {
      runningMax = Math.max(runningMax, id);
      suffixMax.push(runningMax);
    }
    suffixMax.reverse();
    let advance = floor;
    if (cutoff >= Math.max(floor, (suffixMax[0] ?? floor - 1) + 1)) {
      advance = cutoff;
    }
    let prefixMin = Number.POSITIVE_INFINITY;
    for (const [index, id] of chain.entries()) {
      prefixMin = Math.min(prefixMin, id);
      const upper = Math.min(prefixMin, cutoff);
      const lower = Math.max(floor, (suffixMax[index + 1] ?? floor - 1) + 1);
      if (upper >= lower) {
        advance = Math.max(advance, upper);
      }
    }
    cutoff = advance;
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
            : {
                ...base,
                family: encoder.unique ? 'partition' : 'sequence',
                partName: encoder.key.name,
              }
        );
      }
    }

    const fencedKeys = new Map<string, PhysicalKey>();
    for (const [id, row] of txs) {
      if (id >= cutoff || !row.invalidated) {
        continue;
      }
      for (const change of row.changes) {
        if (change.kind !== 'row') {
          if (
            change.kind === 'create_table' &&
            !inUse.has(change.dynamodbTable)
          ) {
            obsolete.add(change.dynamodbTable);
          }
          continue;
        }
        const target = targets.get(change.dynamodbTable);
        if (target === undefined || !inUse.has(change.dynamodbTable)) {
          continue;
        }
        stage(
          fencedKeys,
          target.table,
          keyOf(target, {
            ...change.pk,
            TX_ID: { N: String(change.txId) },
            INDEX_PARTITION: { S: 'ALL' },
          })
        );
      }
    }

    const groups = new Map<string, Group>();
    for (const [id, row] of txs) {
      const pos = position.get(id);
      if (pos === undefined || id > cutoff) {
        continue;
      }
      for (const change of row.changes) {
        if (change.kind !== 'row') {
          if (
            change.kind === 'retire_table' &&
            pos >= protectedPosition &&
            !inUse.has(change.dynamodbTable)
          ) {
            obsolete.add(change.dynamodbTable);
          }
          continue;
        }
        if (pos < protectedPosition || id >= cutoff) {
          continue;
        }
        const target = targets.get(change.dynamodbTable);
        if (target === undefined || !inUse.has(change.dynamodbTable)) {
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
          position: pos,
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

    const doomed = new Map<string, PhysicalKey>();
    const survivors = new Map<string, PhysicalKey>();
    const buckets = new Map<string, Bucket>();
    for (const group of groups.values()) {
      let newest = Number.POSITIVE_INFINITY;
      for (const entry of group.entries) {
        newest = Math.min(newest, entry.position);
      }
      const top = group.entries.filter((entry) => entry.position === newest);
      for (const entry of group.entries) {
        if (entry.position > newest) {
          stage(doomed, group.target.table, entry.key);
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

    const [fencedRemoved] = await Promise.all([
      deleteKeys(ctx, fencedKeys),
      parallelLimit(
        [...obsolete],
        VACUUM_CONCURRENCY,
        async (name) => {
          ctx.signal.throwIfAborted();
          try {
            await ctx.dynamodb.deleteTable(`_${name}`, ctx.signal);
          } catch (err) {
            if (!isMissingTable(err)) {
              throw err;
            }
          }
        },
        ctx.signal
      ),
    ]);

    try {
      await ctx.dynamodb.transactionQL(
        {
          list: [
            {
              sql: `UPDATE ${stateTable} SET none_uncommitted_below_tx_id = ${cutoff} WHERE tx_domain = ${dom} AND none_uncommitted_below_tx_id < ${cutoff}`,
            },
          ],
        },
        ctx.signal
      );
    } catch (err) {
      if (!isConditionFailed(err)) {
        throw err;
      }
    }

    await parallelLimit(
      [...buckets.values()],
      VACUUM_CONCURRENCY,
      async ({ target, scope, unique, texts: allowed }) => {
        if (floor === 0) {
          return;
        }
        const scopeKey = scopeText(scope);
        const table = escapeIdentifier(target.table);
        const partName = escapeIdentifier(target.partName);
        const sql =
          target.family === 'partition'
            ? `SELECT * FROM ${table} WHERE ${partName} = ? AND TX_ID < ${floor}`
            : target.family === 'sequence'
              ? `SELECT * FROM ${table} WHERE ${partName} = ? AND INDEX_TX_ID < ?`
              : `SELECT * FROM ${table} WHERE INDEX_PARTITION = ? AND INDEX_TX_ID BETWEEN ? AND ?`;
        const bound: AttributeValue[] =
          scope.kind === 'partition'
            ? target.family === 'sequence'
              ? [scope.attr, { B: ordinalSuffix(floor, 0) }]
              : [scope.attr]
            : [
                { S: 'ALL' },
                { B: Buffer.concat([scope.bytes, ordinalSuffix(0, 0)]) },
                {
                  B: Buffer.concat([
                    scope.bytes,
                    ordinalSuffix(floor - 1, MAX_ORDINAL),
                  ]),
                },
              ];
        try {
          for await (const page of ctx.dynamodb.queryQLIter({
            sql,
            bound,
            consistent: true,
            pageSize: PAGE_SIZE,
            signal: ctx.signal,
          })) {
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
              stage(doomed, target.table, keyOf(target, item));
            }
          }
        } catch (err) {
          if (!isMissingTable(err)) {
            throw err;
          }
        }
      },
      ctx.signal
    );
    stats.lastVersionsRemoved += fencedRemoved;
    stats.lastVersionsRemoved += await deleteKeys(ctx, doomed);
    stats.lastVersionsRemoved += await deleteKeys(ctx, survivors);
    stats.totalVersionsRemoved += stats.lastVersionsRemoved;
    stats.lastFloor = BigInt(cutoff);
    return;
  }
}

function scopeOf(target: Target, record: ItemRecord): Scope | undefined {
  const attr = record[target.partName];
  if (attr === undefined) {
    return undefined;
  }
  if (target.family !== 'prefix') {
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

function identityText(attr: AttributeValue): string {
  const match =
    attr.N === undefined
      ? null
      : /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(attr.N);
  if (match === null) {
    return keyText(attr);
  }
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match;
  let digits = `${whole}${fraction}`.replace(/^0+/, '');
  let scale = Number(exponent) - fraction.length;
  if (digits === '') {
    return 'N0';
  }
  while (digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    scale += 1;
  }
  return `N${sign === '-' ? '-' : ''}${digits}e${scale}`;
}

function scopeText(scope: Scope): string {
  return scope.kind === 'partition'
    ? identityText(scope.attr)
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
    texts.push(identityText(attr));
  }
  return texts;
}

function keyOf(target: Target, record: ItemRecord): ItemRecord {
  const names =
    target.family === 'prefix'
      ? ['INDEX_PARTITION', 'INDEX_TX_ID']
      : target.family === 'sequence'
        ? [target.partName, 'INDEX_TX_ID']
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
  keys: Map<string, PhysicalKey>,
  table: string,
  key: ItemRecord
): void {
  const id = JSON.stringify([
    table,
    Object.entries(key).map(([name, attr]) => [name, identityText(attr)]),
  ]);
  keys.set(id, { table, key });
}

function ordinalSuffix(txId: number, ordinal: number): Buffer {
  const suffix = Buffer.alloc(BTREE_SUFFIX_BYTES);
  suffix.writeBigUInt64BE(BigInt(txId), 0);
  suffix.writeUInt32BE(ordinal, 8);
  return suffix;
}

function decodePayload(
  txId: number,
  bytes: Uint8Array
): { overflow: boolean; changes: Change[] } {
  const parsed: {
    overflow?: boolean;
    changes?: {
      kind: string;
      dynamodb_table: string;
      pk?: Record<string, unknown>;
      values?: Record<string, unknown>;
    }[];
  } = JSON.parse(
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

function decodeRecord(record: Record<string, unknown>): ItemRecord {
  const item: ItemRecord = {};
  for (const [name, value] of Object.entries(record)) {
    if (value === null) {
      item[name] = { NULL: true };
    } else if (typeof value === 'string') {
      item[name] = { S: value };
    } else if (typeof value === 'boolean') {
      item[name] = { BOOL: value };
    } else if (typeof value === 'object' && 'N' in value) {
      item[name] = { N: String(value.N) };
    } else if (typeof value === 'object' && 'base64' in value) {
      item[name] = { B: Buffer.from(String(value.base64), 'base64') };
    } else {
      throw new Error('mvcc payload has an unsupported attribute value');
    }
  }
  return item;
}

function isMissingTable(err: unknown): boolean {
  return err instanceof Error && err.message === 'resource_not_found';
}

async function deleteKeys(
  ctx: MvccContext,
  keys: Map<string, PhysicalKey>
): Promise<number> {
  const byTable = new Map<string, ItemRecord[]>();
  for (const { table, key } of keys.values()) {
    const list = byTable.get(table) ?? [];
    list.push(key);
    byTable.set(table, list);
  }
  const chunks: { table: string; keys: ItemRecord[] }[] = [];
  for (const [table, list] of byTable) {
    for (let start = 0; start < list.length; start += DELETE_KEYS_PER_REQUEST) {
      chunks.push({
        table,
        keys: list.slice(start, start + DELETE_KEYS_PER_REQUEST),
      });
    }
  }
  let removed = 0;
  await parallelLimit(
    chunks,
    VACUUM_CONCURRENCY,
    async (chunk) => {
      try {
        await ctx.dynamodb.batchDeleteKeys({
          table: chunk.table,
          keys: chunk.keys,
          signal: ctx.signal,
        });
        removed += chunk.keys.length;
      } catch (err) {
        if (!isMissingTable(err)) {
          throw err;
        }
      }
    },
    ctx.signal
  );
  return removed;
}
