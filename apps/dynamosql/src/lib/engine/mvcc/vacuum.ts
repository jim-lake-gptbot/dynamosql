import { vacuumByDomain } from '@/lib/perf';
import type { VacuumStats } from '@/lib/perf';
import type { TransactWriteEntry } from '@/tools/dynamodb';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { parallelLimit } from '@/tools/parallel_limit';

import { ExpressionNames } from './helpers/expression';
import {
  BTREE_SUFFIX_BYTES,
  changeIdentity,
  decodePayload,
  dedupeChanges,
  identityTargets,
  keyOf,
  physicalId,
  scopeOf,
  scopeText,
  textsOf,
} from './identity';
import {
  MVCC_TABLES,
  domainKey,
  isConditionFailed,
  readAttr,
  readSnapshot,
} from './storage';

import type { Change, Scope, Target } from './identity';
import type { MvccContext } from './storage';

const STALE_SECONDS = 600;
const PAGE_SIZE = 500;
const VACUUM_CONCURRENCY = 64;
const DELETE_KEYS_PER_REQUEST = 25;
const FENCE_BATCH = 99;
const MAX_RUN_ATTEMPTS = 10;
const MAX_ORDINAL = 0xffffffff;

const runs = new Map<string, Promise<void>>();

interface TxRow {
  parent: number;
  lastAlive: number;
  invalidated: boolean;
  changes: Change[];
}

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
  const leaseName = MVCC_TABLES.readerLease;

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
        const scan = new ExpressionNames();
        const scanCondition = `${scan.name('tx_domain')} = ${scan.str(domain)}`;
        for await (const page of ctx.dynamodb.queryIter({
          table: leaseName,
          keyCondition: scanCondition,
          names: scan.names,
          values: scan.values,
          consistent: true,
          limit: PAGE_SIZE,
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
            let expires = lease.expires;
            let live = expires > now;
            while (!live) {
              ctx.signal.throwIfAborted();
              try {
                const del = new ExpressionNames();
                await ctx.dynamodb.transactWriteItems(
                  [
                    {
                      delete: {
                        table: leaseName,
                        key: {
                          tx_domain: { S: domain },
                          lease_key: { S: lease.key },
                        },
                        condition: `${del.name('expires_at')} = ${del.num(expires)}`,
                        names: del.names,
                        values: del.values,
                      },
                    },
                  ],
                  ctx.signal
                );
                break;
              } catch (err) {
                if (!isConditionFailed(err)) {
                  throw err;
                }
              }
              const reread = new ExpressionNames();
              const [row] = await ctx.dynamodb.queryFirst({
                table: leaseName,
                keyCondition: `${reread.name('tx_domain')} = ${reread.str(domain)} AND ${reread.name('lease_key')} = ${reread.str(lease.key)}`,
                names: reread.names,
                values: reread.values,
                consistent: true,
                limit: 1,
                signal: ctx.signal,
              });
              if (row === undefined) {
                break;
              }
              expires = readAttr(row, leaseName, 'expires_at', 'N');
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
        const txScan = new ExpressionNames();
        const txCondition = `${txScan.name('tx_domain')} = ${txScan.str(domain)} AND ${txScan.name('tx_id')} BETWEEN ${txScan.num(floor)} AND ${txScan.num(highest)}`;
        const txProjection = txScan.projection([
          'tx_id',
          'parent_tx_id',
          'last_alive',
          'invalidated',
          'payload_zstd',
        ]);
        for await (const page of ctx.dynamodb.queryIter({
          table: MVCC_TABLES.transaction,
          keyCondition: txCondition,
          projection: txProjection,
          names: txScan.names,
          values: txScan.values,
          consistent: true,
          limit: PAGE_SIZE,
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
            const spill = new ExpressionNames();
            const spillCondition = `${spill.name('tx_id')} = ${spill.num(txId)}`;
            for await (const page of ctx.dynamodb.queryIter({
              table: MVCC_TABLES.spill,
              keyCondition: spillCondition,
              names: spill.names,
              values: spill.values,
              consistent: true,
              limit: PAGE_SIZE,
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
        const stateNames = new ExpressionNames();
        const floorValue = stateNames.num(floor);
        const headValue = stateNames.num(head);
        const highestValue = stateNames.num(highest);
        const entries: TransactWriteEntry[] = [
          {
            update: {
              table: MVCC_TABLES.state,
              key: { tx_domain: { S: domain } },
              expression: `SET ${stateNames.name('compacted_below_tx_id')} = ${floorValue}`,
              condition: `${stateNames.name('head_tx_id')} = ${headValue} AND ${stateNames.name('highest_committed_tx_id')} = ${highestValue} AND ${stateNames.name('compacted_below_tx_id')} = ${floorValue}`,
              names: stateNames.names,
              values: stateNames.values,
            },
          },
        ];
        for (const [id, row] of batch) {
          const txNames = new ExpressionNames();
          entries.push({
            update: {
              table: MVCC_TABLES.transaction,
              key: { tx_domain: { S: domain }, tx_id: { N: String(id) } },
              expression: `SET ${txNames.name('invalidated')} = ${txNames.value({ BOOL: true })}`,
              condition: `${txNames.name('last_alive')} = ${txNames.num(row.lastAlive)} AND attribute_not_exists(${txNames.name('invalidated')})`,
              names: txNames.names,
              values: txNames.values,
            },
          });
        }
        await ctx.dynamodb.transactWriteItems(entries, ctx.signal);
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

    const targets = identityTargets(snapshot.catalog);
    for (const tx of txs.values()) {
      tx.changes = dedupeChanges(targets, tx.changes);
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
        const identity = changeIdentity(target, change.pk, change.values);
        if (identity === undefined) {
          continue;
        }
        const entry: Entry = {
          position: pos,
          deleted: change.deleted,
          key: keyOf(target, {
            ...change.pk,
            TX_ID: { N: String(change.txId) },
            INDEX_PARTITION: { S: 'ALL' },
          }),
        };
        let group = groups.get(identity.id);
        if (group === undefined) {
          group = {
            target,
            scope: identity.scope,
            texts: identity.texts,
            entries: [],
          };
          groups.set(identity.id, group);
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

    await parallelLimit(
      [...buckets.values()],
      VACUUM_CONCURRENCY,
      async ({ target, scope, unique, texts: allowed }) => {
        if (floor === 0) {
          return;
        }
        const scopeKey = scopeText(scope);
        const sweep = new ExpressionNames();
        const keyCondition =
          scope.kind === 'partition'
            ? target.family === 'sequence'
              ? `${sweep.name(target.partName)} = ${sweep.value(scope.attr)} AND ${sweep.name('INDEX_TX_ID')} < ${sweep.value({ B: ordinalSuffix(floor, 0) })}`
              : `${sweep.name(target.partName)} = ${sweep.value(scope.attr)} AND ${sweep.name('TX_ID')} < ${sweep.num(floor)}`
            : `${sweep.name('INDEX_PARTITION')} = ${sweep.str('ALL')} AND ${sweep.name('INDEX_TX_ID')} BETWEEN ${sweep.value({ B: Buffer.concat([scope.bytes, ordinalSuffix(0, 0)]) })} AND ${sweep.value({ B: Buffer.concat([scope.bytes, ordinalSuffix(floor - 1, MAX_ORDINAL)]) })}`;
        try {
          for await (const page of ctx.dynamodb.queryIter({
            table: target.table,
            keyCondition,
            names: sweep.names,
            values: sweep.values,
            consistent: true,
            limit: PAGE_SIZE,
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
    try {
      const floorUpdate = new ExpressionNames();
      const compactedBelow = floorUpdate.name('compacted_below_tx_id');
      const removed = [...snapshot.dirty].filter(
        ([, dirtyTx]) => dirtyTx < cutoff
      );
      const paths = removed.map(
        ([table]) =>
          `${floorUpdate.name('dirty_tx_ids')}.${floorUpdate.name(table)}`
      );
      const observed = removed.map(
        ([, dirtyTx], index) => `${paths[index]} = ${floorUpdate.num(dirtyTx)}`
      );
      const remove = paths.length === 0 ? '' : ` REMOVE ${paths.join(', ')}`;
      await ctx.dynamodb.updateItem(
        {
          table: MVCC_TABLES.state,
          key: { tx_domain: { S: domain } },
          expression: `SET ${compactedBelow} = ${floorUpdate.num(cutoff)}${remove}`,
          condition: [
            `${compactedBelow} < ${floorUpdate.num(cutoff)}`,
            ...observed,
          ].join(' AND '),
          names: floorUpdate.names,
          values: floorUpdate.values,
        },
        ctx.signal
      );
    } catch (err) {
      if (!isConditionFailed(err)) {
        throw err;
      }
    }
    stats.totalVersionsRemoved += stats.lastVersionsRemoved;
    stats.lastFloor = BigInt(cutoff);
    return;
  }
}

function stage(
  keys: Map<string, PhysicalKey>,
  table: string,
  key: ItemRecord
): void {
  keys.set(physicalId(table, key), { table, key });
}

function ordinalSuffix(txId: number, ordinal: number): Buffer {
  const suffix = Buffer.alloc(BTREE_SUFFIX_BYTES);
  suffix.writeBigUInt64BE(BigInt(txId), 0);
  suffix.writeUInt32BE(ordinal, 8);
  return suffix;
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
