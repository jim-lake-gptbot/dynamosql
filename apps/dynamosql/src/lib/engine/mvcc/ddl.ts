import { randomUUID } from 'node:crypto';

import { logger } from '@dynamosql/shared';

import { SQLError } from '../../../error';
import { escapeIdentifier, escapeValue } from '../../../tools/dynamodb_helper';

import { buildTable, findTable, removeTable, toTableInfo } from './catalog';
import {
  MVCC_TABLES,
  allocateId,
  cancellationCodes,
  createTableAndWait,
  encodePayload,
  isConditionFailed,
  readAttr,
  readSnapshot,
  snapshotCache,
  rememberSnapshot,
  rememberTxGuess,
} from './storage';

import type { KeyDefinition } from '../../../tools/dynamodb';
import type {
  CreateTableParams,
  DropTableParams,
  TableInfo,
  TableInfoParams,
  TableListEntry,
  TableListParams,
} from '../index';
import type { MvccContext } from './storage';
import type { DdlChange, SchemaCatalog } from '@dynamodb/mvcc-types';

interface DdlPlan {
  intents: DdlChange[];
  catalog: SchemaCatalog;
  provision: { name: string; keys: KeyDefinition[] }[];
  retire: string[];
}

class UnresolvedCommit extends Error {}

const MAX_ATTEMPTS = 20;
const CONFLICT_MESSAGE =
  'mvcc DDL kept conflicting with other commits; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc DDL commit outcome is unresolved; the table may still be published';

export async function createTable(params: CreateTableParams): Promise<void> {
  if (params.primaryType === 'btree') {
    throw new SQLError({
      err: 'ER_PK_INDEX_TYPE_UNSUPPORTED',
      args: ['BTREE'],
    });
  }
  await runDdl(params, (catalog) => {
    const plan = buildTable(params, catalog);
    return {
      intents: plan.tables.map((table) => ({
        kind: 'create_table',
        table_uuid: table.table_uuid,
        dynamodb_table: table.dynamodb_table,
      })),
      catalog: plan.catalog,
      provision: plan.tables.map((table) => ({
        name: `_${table.dynamodb_table}`,
        keys: table.keys,
      })),
      retire: [],
    };
  });
}

export async function dropTable(params: DropTableParams): Promise<void> {
  const snapshot = await readSnapshot(params);
  if (snapshot === undefined) {
    throw new SQLError({ err: 'table_not_found', args: [params.table] });
  }
  await runDdl(params, (catalog) => {
    const target = findTable(catalog, params.database, params.table);
    if (target === undefined) {
      throw new SQLError({ err: 'table_not_found', args: [params.table] });
    }
    const retiring = [
      { table_uuid: target.table_uuid, dynamodb_table: target.dynamodb_table },
      ...target.indexes
        .filter((index) => 'index_uuid' in index)
        .map((index) => ({
          table_uuid: target.table_uuid,
          dynamodb_table: index.dynamodb_table,
        })),
    ];
    return {
      intents: retiring.map((table) => ({ kind: 'retire_table', ...table })),
      catalog: removeTable(catalog, params.database, target),
      provision: [],
      retire: retiring.map((table) => `_${table.dynamodb_table}`),
    };
  });
}

export async function getTableList(
  params: TableListParams
): Promise<TableListEntry[]> {
  const snapshot = await readSnapshot(params);
  if (snapshot === undefined) {
    return [];
  }
  return snapshot.catalog.databases.flatMap((db) =>
    db.tables.map((table) => ({ database: db.name, table: table.name }))
  );
}

export async function getTableInfo(
  params: TableInfoParams
): Promise<TableInfo> {
  const cached = snapshotCache
    .get(params.dynamodb)
    ?.get(params.session.transactionDomain);
  let table =
    cached && findTable(cached.catalog, params.database, params.table);
  if (table === undefined) {
    const snapshot = await readSnapshot(params);
    table =
      snapshot && findTable(snapshot.catalog, params.database, params.table);
  }
  if (table === undefined) {
    throw new SQLError({ err: 'table_not_found', args: [params.table] });
  }
  return toTableInfo(table);
}

async function runDdl(
  ctx: MvccContext,
  plan: (catalog: SchemaCatalog) => DdlPlan
): Promise<void> {
  const domain = ctx.session.transactionDomain;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    ctx.signal?.throwIfAborted();
    const snapshot = await readSnapshot(ctx);
    if (snapshot === undefined) {
      throw new Error(`mvcc ${MVCC_TABLES.state} has no row for ${domain}`);
    }
    const next = plan(snapshot.catalog);
    const txUuid = randomUUID();
    const tx = await allocateId(
      ctx,
      MVCC_TABLES.transaction,
      'tx_id',
      (id) => ({
        tx_domain: { S: domain },
        tx_id: { N: String(id) },
        tx_uuid: { S: txUuid },
        last_alive: { N: String(Math.floor(Date.now() / 1000)) },
        parent_tx_id: { N: String(snapshot.head) },
        payload_zstd: {
          B: encodePayload({ overflow: false, changes: next.intents }),
        },
      }),
      txUuid
    );
    const provisioned = next.provision.map((table) => table.name);
    let schemaId: number;
    try {
      const created = await Promise.allSettled(
        next.provision.map((table) =>
          createTableAndWait(ctx, table.name, table.keys)
        )
      );
      const failure = created.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected'
      );
      if (failure !== undefined) {
        throw failure.reason;
      }
      schemaId = await allocateId(
        ctx,
        MVCC_TABLES.schema,
        'schema_id',
        (id) => ({
          tx_domain: { S: domain },
          schema_id: { N: String(id) },
          payload_zstd: {
            B: encodePayload({ ...next.catalog, schema_id: id }),
          },
        })
      );
    } catch (err) {
      await deleteTables(ctx, provisioned);
      throw err;
    }

    let committed: { highest: number; floor: number } | undefined;
    try {
      for (let publishAttempt = 0; ; publishAttempt++) {
        if (publishAttempt === MAX_ATTEMPTS) {
          throw new Error(CONFLICT_MESSAGE);
        }
        ctx.signal?.throwIfAborted();
        const current = await readSnapshot(ctx);
        if (current === undefined) {
          throw new Error(`mvcc ${MVCC_TABLES.state} has no row for ${domain}`);
        }
        if (current.schemaId !== snapshot.schemaId || tx < current.floor) {
          break;
        }
        const highest = Math.max(current.highest, tx);
        try {
          await ctx.dynamodb.transactionQL([
            `UPDATE ${escapeIdentifier(MVCC_TABLES.state)} SET head_tx_id = ${tx}, parent_tx_id = ${current.head}, highest_committed_tx_id = ${highest}, schema_id = ${schemaId} WHERE tx_domain = ${escapeValue(domain)} AND head_tx_id = ${current.head} AND highest_committed_tx_id = ${current.highest} AND none_uncommitted_below_tx_id = ${current.floor} AND schema_id = ${current.schemaId} AND ${tx} >= none_uncommitted_below_tx_id`,
            `UPDATE ${escapeIdentifier(MVCC_TABLES.transaction)} SET parent_tx_id = ${current.head}, schema_id = ${schemaId} WHERE tx_domain = ${escapeValue(domain)} AND tx_id = ${tx} AND tx_uuid = ${escapeValue(txUuid)} AND invalidated IS MISSING`,
          ]);
          committed = { highest, floor: current.floor };
          break;
        } catch (err) {
          if (
            isConditionFailed(err) ||
            cancellationCodes(err).includes('TransactionConflict')
          ) {
            continue;
          }
          const metadata =
            err instanceof Object && '$metadata' in err
              ? err.$metadata
              : undefined;
          const status =
            metadata instanceof Object && 'httpStatusCode' in metadata
              ? metadata.httpStatusCode
              : undefined;
          if (typeof status === 'number' && status >= 400 && status < 500) {
            throw err;
          }
          let cursor: number;
          try {
            const head = await readSnapshot(ctx);
            if (head === undefined) {
              throw new Error(
                `mvcc ${MVCC_TABLES.state} has no row for ${domain}`,
                { cause: err }
              );
            }
            cursor = head.head;
            while (cursor !== 0 && cursor !== tx) {
              ctx.signal?.throwIfAborted();
              const [link] = await ctx.dynamodb.queryQL({
                sql: `SELECT parent_tx_id FROM ${escapeIdentifier(MVCC_TABLES.transaction)} WHERE tx_domain = ${escapeValue(domain)} AND tx_id = ${cursor}`,
                consistent: true,
                limit: 1,
              });
              cursor = readAttr(
                link,
                MVCC_TABLES.transaction,
                'parent_tx_id',
                'N'
              );
            }
          } catch (walkErr: unknown) {
            throw new UnresolvedCommit(UNRESOLVED_MESSAGE, { cause: walkErr });
          }
          if (cursor !== tx) {
            throw new UnresolvedCommit(UNRESOLVED_MESSAGE, { cause: err });
          }
          committed = { highest, floor: current.floor };
          break;
        }
      }
    } catch (err) {
      if (!(err instanceof UnresolvedCommit)) {
        await deleteTables(ctx, provisioned);
      }
      throw err;
    }
    if (committed === undefined) {
      await deleteTables(ctx, provisioned);
      continue;
    }
    rememberSnapshot(ctx, {
      head: tx,
      highest: committed.highest,
      floor: committed.floor,
      schemaId,
      catalog: next.catalog,
    });
    rememberTxGuess(ctx, tx);
    if (next.retire.length > 0) {
      const readers = await ctx.dynamodb.queryQL({
        sql: `SELECT lease_key FROM ${escapeIdentifier(MVCC_TABLES.readerLease)} WHERE tx_domain = ${escapeValue(domain)} AND head_tx_id < ${tx} AND expires_at > ${Math.floor(Date.now() / 1000)}`,
        consistent: true,
        limit: 1,
      });
      if (readers.length === 0) {
        await deleteTables(ctx, next.retire);
      }
    }
    return;
  }
  throw new Error(CONFLICT_MESSAGE);
}

async function deleteTables(ctx: MvccContext, names: string[]): Promise<void> {
  await Promise.all(
    names.map(async (name) => {
      try {
        await ctx.dynamodb.deleteTable(name);
      } catch (err) {
        if (!(err instanceof Error && err.message === 'resource_not_found')) {
          logger.error('mvcc deleteTable failed:', name, err);
        }
      }
    })
  );
}
