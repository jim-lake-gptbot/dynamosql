import { randomUUID } from 'node:crypto';
import { setTimeout as sleepMs } from 'node:timers/promises';

import { logger } from '@dynamosql/shared';

import { DdlConflict, SQLError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { getCollation } from '@/lib/helpers/collation';
import { ddlCommitsByDomain, dropTableIo } from '@/lib/perf';
import { backoffDelayMs } from '@/tools/backoff';
import type { KeyDefinition } from '@/tools/dynamodb';
import { NEVER_ABORT } from '@/tools/never_abort';

import {
  addTable,
  buildTable,
  findTable,
  removeTable,
  toTableInfo,
} from './catalog';
import { ExpressionNames } from './helpers/expression';
import {
  MAX_COMMIT_ATTEMPTS,
  MAX_COMMIT_CONFLICTS,
  MVCC_TABLES,
  allocateId,
  cancellationCodes,
  createTableAndWait,
  encodePayload,
  isConditionFailed,
  loadSchema,
  cachedSnapshot,
  observe,
  readSnapshot,
  rememberTxGuess,
  snapshotVersion,
  walkTxChain,
} from './storage';

import type {
  CreateTableParams,
  DatabaseList,
  DropTablesParams,
  TableInfo,
  TableInfoParams,
  TableList,
  TableListParams,
} from '../index';
import type { MvccContext, Snapshot } from './storage';
import type { DdlChange, SchemaCatalog } from '@dynamodb/mvcc-types';

interface DdlPlan {
  intents: DdlChange[];
  catalog: SchemaCatalog;
  apply: (catalog: SchemaCatalog) => SchemaCatalog;
  names: string[];
  provision: { name: string; keys: KeyDefinition[] }[];
  retire: string[];
}

class UnresolvedCommit extends Error {}

const GAVE_UP_MESSAGE =
  'mvcc DDL gave up after repeated concurrent commits; retry the statement';
const CHAIN_MESSAGE =
  'mvcc DDL could not reconcile with the commits made since it started; retry the statement';
const SAME_TABLE_MESSAGE =
  'mvcc DDL conflicts with a concurrent commit on the same table; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc DDL commit outcome is unresolved; the table may still be published';

export async function createTable(params: CreateTableParams): Promise<void> {
  ensureDynamodb(params);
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
      apply: (current) => addTable(current, params.database, plan.def),
      names: [`${params.database}.${params.table}`],
      provision: plan.tables.map((table) => ({
        name: `_${table.dynamodb_table}`,
        keys: table.keys,
      })),
      retire: [],
    };
  });
}

export async function dropTables(params: DropTablesParams): Promise<void> {
  ensureDynamodb(params);
  const snapshot = await readSnapshot(params);
  if (snapshot === undefined) {
    throw new SQLError({
      err: 'table_not_found',
      args: [params.tables.map(({ table }) => table).join(',')],
    });
  }
  await runDdl(params, (catalog) => {
    const targets = params.tables.map(({ database, table }) => {
      const target = findTable(catalog, database, table);
      if (target === undefined) {
        throw new SQLError({ err: 'table_not_found', args: [table] });
      }
      return { database, target };
    });
    const retiring = targets.flatMap(({ target }) => [
      { table_uuid: target.table_uuid, dynamodb_table: target.dynamodb_table },
      ...target.indexes
        .filter((index) => 'index_uuid' in index)
        .map((index) => ({
          table_uuid: target.table_uuid,
          dynamodb_table: index.dynamodb_table,
        })),
    ]);
    function removeAll(base: SchemaCatalog): SchemaCatalog {
      return targets.reduce(
        (current, { database, target }) =>
          removeTable(current, database, target),
        base
      );
    }
    return {
      intents: retiring.map((table) => ({ kind: 'retire_table', ...table })),
      catalog: removeAll(catalog),
      apply: removeAll,
      names: params.tables.map(({ database, table }) => `${database}.${table}`),
      provision: [],
      retire: retiring.map((table) => `_${table.dynamodb_table}`),
    };
  });
  for (const { database, table } of params.tables) {
    dropTableIo(database, table);
  }
}

export async function getTableList(
  params: TableListParams
): Promise<TableList> {
  ensureDynamodb(params);
  const snapshot = await readSnapshot(params);
  if (snapshot === undefined) {
    return { version: 0, list: [] };
  }
  const version = snapshotVersion(snapshot);
  if (version === undefined) {
    throw new Error('mvcc getTableList: snapshot has no schema version');
  }
  const list = snapshot.catalog.databases.flatMap((db) =>
    db.tables.map((table) => ({ database: db.name, table: table.name }))
  );
  return { version, list };
}
export async function getDatabaseList(
  params: TableListParams
): Promise<DatabaseList> {
  ensureDynamodb(params);
  let snapshot = cachedSnapshot(params);
  snapshot ??= await readSnapshot(params);
  if (snapshot === undefined) {
    return { version: 0, list: [] };
  }
  const version = snapshotVersion(snapshot);
  if (version === undefined) {
    throw new Error('mvcc getDatabaseList: snapshot has no schema version');
  }
  const list = snapshot.catalog.databases.map((db) => ({
    database: db.name,
    collation: getCollation(db.collation),
  }));
  return { version, list };
}
export async function getTableInfo(
  params: TableInfoParams
): Promise<TableInfo> {
  ensureDynamodb(params);
  const cached = cachedSnapshot(params);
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
  return toTableInfo(table, params.session.timeZone);
}

async function runDdl(
  ctx: MvccContext,
  plan: (catalog: SchemaCatalog) => DdlPlan
): Promise<void> {
  const domain = ctx.session.transactionDomain;
  ctx.signal.throwIfAborted();
  const start = await readSnapshot(ctx);
  if (start === undefined) {
    throw new Error(`mvcc ${MVCC_TABLES.state} has no row for ${domain}`);
  }
  const next = plan(start.catalog);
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
      parent_tx_id: { N: String(start.head) },
      payload_zstd: {
        B: encodePayload({ overflow: false, changes: next.intents }),
      },
    }),
    txUuid
  );
  const provisioned = next.provision.map((table) => table.name);
  try {
    const created = await Promise.allSettled(
      next.provision.map((table) =>
        createTableAndWait(ctx, table.name, table.keys)
      )
    );
    const failure = created.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failure !== undefined) {
      throw failure.reason;
    }
  } catch (err) {
    if (!ctx.signal.aborted) {
      void abandonDdl(ctx, { tx, txUuid, provisioned });
    }
    throw err;
  }

  try {
    await commitDdl(ctx, { tx, txUuid, start, next });
  } catch (err) {
    if (!(err instanceof UnresolvedCommit) && !ctx.signal.aborted) {
      void abandonDdl(ctx, { tx, txUuid, provisioned });
    }
    throw err;
  }
  rememberTxGuess(ctx, tx);
  if (next.retire.length > 0) {
    void (async () => {
      try {
        const leaseNames = new ExpressionNames();
        const readers = await ctx.dynamodb.queryFirst({
          table: MVCC_TABLES.readerLease,
          keyCondition: `${leaseNames.name('tx_domain')} = ${leaseNames.str(domain)}`,
          filter: `${leaseNames.name('expires_at')} > ${leaseNames.num(Math.floor(Date.now() / 1000))}`,
          projection: leaseNames.projection(['lease_key']),
          names: leaseNames.names,
          values: leaseNames.values,
          consistent: true,
          limit: 1,
          signal: NEVER_ABORT,
        });
        if (readers.length === 0) {
          await deleteTables(ctx, next.retire, NEVER_ABORT);
        }
      } catch (err) {
        logger.error('mvcc DDL retire failed:', tx, err);
      }
    })();
  }
}

interface CommitInput {
  tx: number;
  txUuid: string;
  start: Snapshot;
  next: DdlPlan;
}

async function commitDdl(ctx: MvccContext, input: CommitInput): Promise<void> {
  const domain = ctx.session.transactionDomain;
  const { tx, txUuid, start, next } = input;
  let stats = ddlCommitsByDomain.get(domain);
  if (stats === undefined) {
    stats = { commits: 0, retries: 0, failed: 0, maxRetriesOneCommit: 0 };
    ddlCommitsByDomain.set(domain, stats);
  }
  let stateChanges = 0;
  let contention = 0;
  for (;;) {
    ctx.signal.throwIfAborted();
    const current = await readSnapshot(ctx, true);
    if (current === undefined) {
      throw new Error(`mvcc ${MVCC_TABLES.state} has no row for ${domain}`);
    }
    if ((await walkTxChain(ctx, current, tx, start.floor)) !== undefined) {
      stats.commits++;
      stats.maxRetriesOneCommit = Math.max(
        stats.maxRetriesOneCommit,
        stateChanges + contention
      );
      return;
    }
    let catalog = next.catalog;
    if (current.head !== start.head) {
      const chain = await walkTxChain(ctx, current, start.head, start.floor);
      if (chain === undefined) {
        throw new DdlConflict(CHAIN_MESSAGE);
      }
      const changed = new Set<string>();
      for (const [i, link] of chain.entries()) {
        const parentSchemaId = chain[i + 1]?.schema_id ?? start.schemaId;
        if (link.schema_id === parentSchemaId) {
          continue;
        }
        const before = new Set(
          tableNames(await loadSchema(ctx, parentSchemaId))
        );
        const after = new Set(
          tableNames(await loadSchema(ctx, link.schema_id))
        );
        for (const name of before) {
          if (!after.has(name)) {
            changed.add(name);
          }
        }
        for (const name of after) {
          if (!before.has(name)) {
            changed.add(name);
          }
        }
      }
      if (next.names.some((name) => changed.has(name.toLowerCase()))) {
        throw new DdlConflict(SAME_TABLE_MESSAGE);
      }
      catalog = next.apply(current.catalog);
    }
    const schemaId = await allocateId(
      ctx,
      MVCC_TABLES.schema,
      'schema_id',
      (id) => ({
        tx_domain: { S: domain },
        schema_id: { N: String(id) },
        payload_zstd: { B: encodePayload({ ...catalog, schema_id: id }) },
      })
    );
    const highest = Math.max(current.highest, tx);
    try {
      const stateNames = new ExpressionNames();
      const txNames = new ExpressionNames();
      await ctx.dynamodb.transactWriteItems(
        [
          {
            update: {
              table: MVCC_TABLES.state,
              key: { tx_domain: { S: domain } },
              expression: `SET ${stateNames.name('head_tx_id')} = ${stateNames.num(tx)}, ${stateNames.name('parent_tx_id')} = ${stateNames.num(current.head)}, ${stateNames.name('highest_committed_tx_id')} = ${stateNames.num(highest)}, ${stateNames.name('schema_id')} = ${stateNames.num(schemaId)}`,
              condition: `${stateNames.name('head_tx_id')} = ${stateNames.num(current.head)} AND ${stateNames.name('highest_committed_tx_id')} = ${stateNames.num(current.highest)} AND ${stateNames.name('compacted_below_tx_id')} = ${stateNames.num(current.floor)} AND ${stateNames.name('schema_id')} = ${stateNames.num(current.schemaId)} AND ${stateNames.num(tx)} >= ${stateNames.name('compacted_below_tx_id')}`,
              names: stateNames.names,
              values: stateNames.values,
            },
          },
          {
            update: {
              table: MVCC_TABLES.transaction,
              key: { tx_domain: { S: domain }, tx_id: { N: String(tx) } },
              expression: `SET ${txNames.name('parent_tx_id')} = ${txNames.num(current.head)}, ${txNames.name('schema_id')} = ${txNames.num(schemaId)}`,
              condition: `${txNames.name('tx_uuid')} = ${txNames.str(txUuid)} AND attribute_not_exists(${txNames.name('invalidated')})`,
              names: txNames.names,
              values: txNames.values,
            },
          },
        ],
        ctx.signal
      );
    } catch (err) {
      if (ctx.signal.aborted) {
        throw new UnresolvedCommit(UNRESOLVED_MESSAGE, { cause: err });
      }
      const codes = cancellationCodes(err);
      if (isConditionFailed(err)) {
        stateChanges++;
        if (stateChanges >= MAX_COMMIT_ATTEMPTS) {
          stats.failed++;
          throw new DdlConflict(GAVE_UP_MESSAGE);
        }
      } else if (codes.includes('TransactionConflict')) {
        contention++;
        if (contention >= MAX_COMMIT_CONFLICTS) {
          stats.failed++;
          throw new DdlConflict(GAVE_UP_MESSAGE);
        }
        await sleepMs(backoffDelayMs(contention - 1), undefined, {
          signal: ctx.signal,
        });
      } else {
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
        const state = await readSnapshot(ctx, true);
        if (state === undefined) {
          throw new UnresolvedCommit(UNRESOLVED_MESSAGE, { cause: err });
        }
        if ((await walkTxChain(ctx, state, tx, start.floor)) === undefined) {
          throw new UnresolvedCommit(UNRESOLVED_MESSAGE, { cause: err });
        }
        return;
      }
      stats.retries++;
      continue;
    }
    const committed: Snapshot = {
      head: tx,
      highest,
      floor: current.floor,
      dirty: current.dirty,
      schemaId,
      catalog,
    };
    await observe(ctx, committed, {
      tx_id: tx,
      parent_tx_id: current.head,
      schema_id: schemaId,
    }).catch(() => undefined);
    stats.commits++;
    stats.maxRetriesOneCommit = Math.max(
      stats.maxRetriesOneCommit,
      stateChanges + contention
    );
    return;
  }
}

function tableNames(schema: SchemaCatalog): string[] {
  return schema.databases.flatMap((db) =>
    db.tables.map((table) => `${db.name}.${table.name}`.toLowerCase())
  );
}

async function abandonDdl(
  ctx: MvccContext,
  input: { tx: number; txUuid: string; provisioned: string[] }
): Promise<void> {
  const { tx, txUuid, provisioned } = input;
  const domain = ctx.session.transactionDomain;
  try {
    const names = new ExpressionNames();
    await ctx.dynamodb.transactWriteItems(
      [
        {
          update: {
            table: MVCC_TABLES.transaction,
            key: { tx_domain: { S: domain }, tx_id: { N: String(tx) } },
            expression: `SET ${names.name('invalidated')} = ${names.value({ BOOL: true })}`,
            condition: `${names.name('tx_uuid')} = ${names.str(txUuid)} AND attribute_not_exists(${names.name('invalidated')})`,
            names: names.names,
            values: names.values,
          },
        },
      ],
      NEVER_ABORT
    );
    await deleteTables(ctx, provisioned, NEVER_ABORT);
  } catch (err) {
    logger.error('mvcc DDL abandon failed:', tx, err);
  }
}

async function deleteTables(
  ctx: MvccContext,
  names: string[],
  signal: AbortSignal
): Promise<void> {
  await Promise.allSettled(
    names.map(async (name) => {
      try {
        await ctx.dynamodb.deleteTable(name, signal);
      } catch (err) {
        if (!(err instanceof Error && err.message === 'resource_not_found')) {
          logger.error('mvcc deleteTable failed:', name, err);
        }
      }
    })
  );
}
