import { setTimeout as sleepMs } from 'node:timers/promises';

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
import type { MvccContext } from './storage';

type Statement = Exclude<TransactionQLParams['list'][number], string>;

const STALE_SECONDS = 600;
const PAGE_SIZE = 500;
const TABLE_CONCURRENCY = 4;
const DELETE_BATCH = 100;
const FENCE_BATCH = 99;
const MAX_DELETE_ATTEMPTS = 10;
const MAX_RUN_ATTEMPTS = 10;
const BTREE_SUFFIX_BYTES = 12;
const RETRYABLE_DELETE_ERRORS: ReadonlySet<string> = new Set([
  'TransactionCanceledException',
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
]);

const runs = new Map<string, Promise<void>>();

interface TxRow {
  parent: number;
  lastAlive: number;
  invalidated: boolean;
}

interface ScanTarget {
  table: string;
  identityOf: (record: ItemRecord) => string;
  subKeyOf: (record: ItemRecord) => string;
  deleteKeys: string[];
  sql: string;
  bound?: Statement['bound'];
}

export function vacuum(ctx: MvccContext): Promise<void> {
  const domain = ctx.session.transactionDomain;
  const existing = runs.get(domain);
  if (existing !== undefined) {
    return existing;
  }
  const run = runVacuum(ctx).finally(() => {
    runs.delete(domain);
  });
  runs.set(domain, run);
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
    const { head, highest, floor, catalog } = snapshot;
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
      let child = head;
      let cursor = head;
      while (cursor > leaseHead) {
        child = cursor;
        cursor = parentOf(txs, cursor);
      }
      if (cursor !== leaseHead) {
        throw new Error(
          `mvcc reader lease head ${leaseHead} is not on the committed chain of head ${head}`
        );
      }
      if (child !== leaseHead) {
        cutoff = Math.min(cutoff, child);
      }
    }
    if (cutoff <= floor) {
      return;
    }

    const targets: ScanTarget[] = [];
    for (const def of catalog.databases.flatMap((db) => db.tables)) {
      const encoders = tableEncoders.get(def);
      if (encoders === undefined) {
        throw new Error(`mvcc table ${def.name} has no loaded encoders`);
      }
      const keyName = encoders.primary.key.name;
      const data = `_${def.dynamodb_table}`;
      targets.push({
        table: data,
        identityOf: (record) => keyText(record[keyName]),
        subKeyOf: () => '',
        deleteKeys: [keyName, 'TX_ID'],
        sql: `SELECT * FROM ${escapeIdentifier(data)}`,
      });
      const declared = encoders.primary.columns.map((col) => col.dynamodb_name);
      for (const encoder of encoders.secondary) {
        const table = `_${encoder.index.dynamodb_table}`;
        const targetKeys =
          declared.length === 0 ? ['DB_ROW_ID'] : [...declared, keyName];
        function subKeyOf(record: ItemRecord): string {
          const nullable = encoder.columns.some(
            (col) => record[col.dynamodb_name]?.NULL === true
          );
          if (encoder.index.unique && !nullable) {
            return '';
          }
          return targetKeys.map((key) => keyText(record[key])).join('|');
        }
        if (encoder.indexType === 'BTREE') {
          targets.push({
            table,
            identityOf: (record) =>
              Buffer.from(readAttr(record, table, 'INDEX_TX_ID', 'B'))
                .subarray(0, -BTREE_SUFFIX_BYTES)
                .toString('hex'),
            subKeyOf,
            deleteKeys: ['INDEX_PARTITION', 'INDEX_TX_ID'],
            sql: `SELECT * FROM ${escapeIdentifier(table)} WHERE INDEX_PARTITION = ?`,
            bound: [{ S: 'ALL' }],
          });
        } else {
          targets.push({
            table,
            identityOf: (record) => keyText(record[encoder.key.name]),
            subKeyOf,
            deleteKeys: [encoder.key.name, 'TX_ID'],
            sql: `SELECT * FROM ${escapeIdentifier(table)}`,
          });
        }
      }
    }

    await parallelLimit(targets, TABLE_CONCURRENCY, async (target) => {
      const older: Statement[] = [];
      const tombstones: Statement[] = [];
      let group = new Map<string, ItemRecord[]>();
      let identity: string | undefined;

      function statementOf(record: ItemRecord): Statement {
        return {
          sql: `DELETE FROM ${escapeIdentifier(target.table)} WHERE ${target.deleteKeys
            .map((key) => `${escapeIdentifier(key)} = ?`)
            .join(' AND ')}`,
          bound: target.deleteKeys.map((key) => {
            const attr = record[key];
            if (attr === undefined) {
              throw new Error(`mvcc ${target.table} record is missing ${key}`);
            }
            return attr;
          }),
        };
      }

      function closeGroup(): void {
        for (const versions of group.values()) {
          versions.sort(
            (a, b) =>
              readAttr(b, target.table, 'TX_ID', 'N') -
              readAttr(a, target.table, 'TX_ID', 'N')
          );
          let retained: ItemRecord | undefined;
          for (const version of versions) {
            const txId = readAttr(version, target.table, 'TX_ID', 'N');
            if (txId >= cutoff) {
              continue;
            }
            if (retained === undefined && (txId < floor || chain.has(txId))) {
              retained = version;
              continue;
            }
            older.push(statementOf(version));
          }
          if (retained?.DELETED?.BOOL === true) {
            tombstones.push(statementOf(retained));
          }
        }
        group = new Map();
      }

      for await (const page of ctx.dynamodb.queryQLIter({
        sql: target.sql,
        bound: target.bound,
        consistent: true,
        pageSize: PAGE_SIZE,
        signal: ctx.signal,
      })) {
        ctx.signal?.throwIfAborted();
        for (const record of page) {
          const text = target.identityOf(record);
          if (text !== identity) {
            closeGroup();
            identity = text;
          }
          const subKey = target.subKeyOf(record);
          const members = group.get(subKey) ?? [];
          members.push(record);
          group.set(subKey, members);
        }
        if (older.length >= DELETE_BATCH) {
          await deleteStatements(ctx, older.splice(0));
        }
      }
      closeGroup();
      await deleteStatements(ctx, older.splice(0));
      await deleteStatements(ctx, tombstones.splice(0));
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

async function deleteStatements(
  ctx: MvccContext,
  statements: Statement[]
): Promise<void> {
  for (let start = 0; start < statements.length; start += DELETE_BATCH) {
    const list = statements.slice(start, start + DELETE_BATCH);
    for (let attempt = 1; ; attempt++) {
      ctx.signal?.throwIfAborted();
      try {
        await ctx.dynamodb.transactionQL({ list });
        break;
      } catch (err) {
        const retryable =
          err instanceof Error && RETRYABLE_DELETE_ERRORS.has(err.name);
        if (!retryable || attempt >= MAX_DELETE_ATTEMPTS) {
          throw err;
        }
        await sleepMs(Math.min(2 ** attempt * 50, 2000), undefined, {
          signal: ctx.signal,
        });
      }
    }
  }
}
