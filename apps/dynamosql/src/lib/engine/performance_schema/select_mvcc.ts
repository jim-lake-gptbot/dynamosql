import { ExpressionNames } from '@/lib/engine/mvcc/helpers/expression';
import {
  MVCC_TABLES,
  readAttr,
  readSnapshot,
  walkTxChain,
} from '@/lib/engine/mvcc/storage';
import type { MvccContext } from '@/lib/engine/mvcc/storage';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import type { Row } from '../index';

const PAGE_SIZE = 500;

async function* scanTable(
  ctx: MvccContext,
  table: string,
  byDomain: boolean,
  columns: string[]
): AsyncGenerator<ItemRecord[]> {
  const names = new ExpressionNames();
  const projection = names.projection(columns);
  const filter = byDomain
    ? `${names.name('tx_domain')} = ${names.str(ctx.session.transactionDomain)}`
    : undefined;
  try {
    for await (const page of ctx.dynamodb.scanIter({
      table,
      filter,
      projection,
      names: names.names,
      values: byDomain ? names.values : undefined,
      consistent: true,
      limit: PAGE_SIZE,
      signal: ctx.signal,
    })) {
      ctx.signal.throwIfAborted();
      yield page;
    }
  } catch (err: unknown) {
    if (!(err instanceof Error && err.message === 'resource_not_found')) {
      throw err;
    }
  }
}

export async function mvccStateRows(ctx: MvccContext): Promise<Row[]> {
  const snapshot = await readSnapshot(ctx);
  if (snapshot === undefined) {
    return [];
  }
  return [
    {
      tx_domain: ctx.session.transactionDomain,
      head_tx_id: BigInt(snapshot.head),
      highest_committed_tx_id: BigInt(snapshot.highest),
      compacted_below_tx_id: BigInt(snapshot.floor),
      schema_id: BigInt(snapshot.schemaId),
    },
  ];
}

export async function mvccTransactionRows(ctx: MvccContext): Promise<Row[]> {
  const snapshot = await readSnapshot(ctx);
  const links =
    snapshot === undefined
      ? undefined
      : await walkTxChain(ctx, snapshot, undefined, snapshot.floor);
  const committed = new Set((links ?? []).map((link) => link.tx_id));
  const now = Math.floor(Date.now() / 1000);
  const rows: Row[] = [];
  const txTable = MVCC_TABLES.transaction;
  for await (const page of scanTable(ctx, txTable, true, [
    'tx_id',
    'parent_tx_id',
    'schema_id',
    'last_alive',
    'invalidated',
  ])) {
    for (const item of page) {
      const txId = readAttr(item, txTable, 'tx_id', 'N');
      const lastAlive = Number(item.last_alive?.N ?? 0);
      const schemaId = item.schema_id?.N;
      const invalidated = item.invalidated?.BOOL === true;
      const parent = item.parent_tx_id?.N;
      let state = 'OPEN';
      if (invalidated) {
        state = 'INVALIDATED';
      } else if (committed.has(txId)) {
        state = 'COMMITTED';
      }
      rows.push({
        tx_domain: ctx.session.transactionDomain,
        tx_id: BigInt(txId),
        parent_tx_id: parent === undefined ? null : BigInt(parent),
        schema_id: schemaId === undefined ? null : BigInt(schemaId),
        last_alive: new SQLDateTime({ time: lastAlive, fraction: 0 }),
        invalidated: invalidated ? 'YES' : 'NO',
        state,
        age_seconds: BigInt(Math.max(0, now - lastAlive)),
      });
    }
  }
  return rows;
}

export async function mvccReaderLeaseRows(ctx: MvccContext): Promise<Row[]> {
  const rows: Row[] = [];
  const leaseTable = MVCC_TABLES.readerLease;
  for await (const page of scanTable(ctx, leaseTable, true, [
    'lease_key',
    'head_tx_id',
    'expires_at',
  ])) {
    for (const item of page) {
      const expires = readAttr(item, leaseTable, 'expires_at', 'N');
      rows.push({
        tx_domain: ctx.session.transactionDomain,
        lease_key: readAttr(item, leaseTable, 'lease_key', 'S'),
        head_tx_id: BigInt(readAttr(item, leaseTable, 'head_tx_id', 'N')),
        expires_at: new SQLDateTime({ time: expires, fraction: 0 }),
      });
    }
  }
  return rows;
}

export async function mvccTableRows(ctx: MvccContext): Promise<Row[]> {
  const snapshot = await readSnapshot(ctx);
  if (snapshot === undefined) {
    return [];
  }
  const counters = new Map<string, number>();
  const counterTable = MVCC_TABLES.autoIncrement;
  for await (const page of scanTable(ctx, counterTable, false, [
    'table_uuid',
    'next_id',
  ])) {
    for (const item of page) {
      counters.set(
        readAttr(item, counterTable, 'table_uuid', 'S'),
        readAttr(item, counterTable, 'next_id', 'N')
      );
    }
  }
  const rows: Row[] = [];
  for (const database of snapshot.catalog.databases) {
    for (const table of database.tables) {
      const next = counters.get(table.table_uuid);
      rows.push({
        tx_domain: ctx.session.transactionDomain,
        table_schema: database.name,
        table_name: table.name,
        schema_id: BigInt(snapshot.schemaId),
        index_count: BigInt(table.indexes.length),
        auto_increment: next === undefined ? null : BigInt(next),
      });
    }
  }
  return rows;
}
