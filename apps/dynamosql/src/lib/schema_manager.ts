import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../constants/mysql';
import { DdlConflict, SQLError } from '../error';

import * as Engine from './engine';
import * as TransactionManager from './transaction_manager';

import type { Session } from '../session';
import type {
  Engine as EngineType,
  CreateTableParams as EngineCreateTableParams,
  TableList,
} from './engine';
import type { DynamoDBClient } from './handler_types';

interface TableEntry {
  table: string;
  tableEngine: string;
}
interface SchemaEntry {
  database: string;
  collation: COLLATIONS;
  createdLocal: boolean;
  tables: Map<string, TableEntry>;
}
interface SyncParams {
  dynamodb: DynamoDBClient;
  session: Session;
  signal: AbortSignal;
}
interface DatabaseParams extends SyncParams {
  database: string;
}

const BUILT_IN_DATABASES = new Set([
  '_dynamodb',
  'information_schema',
  'performance_schema',
]);
const ENGINE_NAMES = [
  'raw',
  'information_schema',
  'performance_schema',
  'memory',
  'mvcc',
];
const g_schemaMap = new Map<string, SchemaEntry>([
  [
    '_dynamodb',
    {
      database: '_dynamodb',
      collation: COLLATIONS.UTF8MB4_0900_BIN,
      createdLocal: true,
      tables: new Map(),
    },
  ],
  [
    'information_schema',
    {
      database: 'information_schema',
      collation: COLLATIONS.UTF8MB4_0900_AI_CI,
      createdLocal: true,
      tables: new Map(),
    },
  ],
  [
    'performance_schema',
    {
      database: 'performance_schema',
      collation: COLLATIONS.UTF8MB4_0900_AI_CI,
      createdLocal: true,
      tables: new Map(),
    },
  ],
]);
const g_engineVersion = new Map<string, number>();

async function syncEngines(
  params: SyncParams,
  engineNames: string[]
): Promise<void> {
  const { dynamodb, session, signal } = params;
  const lists = new Map<string, TableList>();
  for (const engineName of engineNames) {
    signal.throwIfAborted();
    const engine = Engine.getEngineByName(engineName);
    const tableList = await engine.getTableList({ dynamodb, session, signal });
    lists.set(engineName, tableList);
  }

  const collations = new Map<string, COLLATIONS>();
  for (const [engineName, tableList] of lists) {
    if (tableList.version <= (g_engineVersion.get(engineName) ?? -1)) {
      continue;
    }
    for (const { database, table } of tableList.list) {
      signal.throwIfAborted();
      const database_lc = database.toLowerCase();
      if (g_schemaMap.has(database_lc) || collations.has(database_lc)) {
        continue;
      }
      try {
        const info = await Engine.getEngineByName(engineName).getTableInfo({
          dynamodb,
          database,
          table,
          session,
          signal,
        });
        collations.set(
          database_lc,
          info.collation ?? COLLATIONS.UTF8MB4_0900_AI_CI
        );
      } catch (err) {
        if (!(err instanceof SQLError && err.code === 'ER_NO_SUCH_TABLE')) {
          throw err;
        }
        collations.set(database_lc, COLLATIONS.UTF8MB4_0900_AI_CI);
      }
    }
  }

  for (const [engineName, tableList] of lists) {
    if (tableList.version <= (g_engineVersion.get(engineName) ?? -1)) {
      continue;
    }
    for (const schema of g_schemaMap.values()) {
      for (const [table_lc, entry] of schema.tables) {
        if (entry.tableEngine === engineName) {
          schema.tables.delete(table_lc);
        }
      }
    }
    for (const { database, table } of tableList.list) {
      const database_lc = database.toLowerCase();
      let schema = g_schemaMap.get(database_lc);
      if (!schema) {
        schema = {
          database,
          collation:
            collations.get(database_lc) ?? COLLATIONS.UTF8MB4_0900_AI_CI,
          createdLocal: false,
          tables: new Map(),
        };
        g_schemaMap.set(database_lc, schema);
      }
      schema.tables.set(table.toLowerCase(), {
        table,
        tableEngine: engineName,
      });
    }
    g_engineVersion.set(engineName, tableList.version);
  }
  for (const [database_lc, schema] of g_schemaMap) {
    if (schema.tables.size === 0 && !schema.createdLocal) {
      g_schemaMap.delete(database_lc);
    }
  }
}

async function syncAfterDdl(
  params: SyncParams,
  engineName: string
): Promise<void> {
  await syncEngines(params, [engineName]).catch((err: unknown) => {
    logger.error('SchemaManager: post-DDL sync err:', err);
  });
}

interface GetEngineParams extends SyncParams {
  database: string | undefined;
  table: string | null | undefined;
  implicit_transaction?: ImplicitTransaction;
}

export type ImplicitTransaction = 'open' | 'open_unless_temp' | 'none';

export async function getEngine(params: GetEngineParams): Promise<EngineType> {
  const { dynamodb, session, database, table, signal } = params;
  const database_lc = database?.toLowerCase();
  const table_lc = table?.toLowerCase();
  const temp_table =
    database_lc && table_lc && session.getTempTable(database_lc, table_lc);
  const implicit = params.implicit_transaction ?? 'open';
  if (implicit === 'open' || (implicit === 'open_unless_temp' && !temp_table)) {
    TransactionManager.openImplicit(session);
  }
  if (temp_table !== undefined) {
    return Engine.getEngineByName('memory');
  } else if (database_lc === '_dynamodb') {
    return Engine.getEngineByName('raw');
  } else if (database_lc === 'information_schema') {
    return Engine.getEngineByName('information_schema');
  } else if (database_lc === 'performance_schema') {
    return Engine.getEngineByName('performance_schema');
  } else if (!database) {
    return Engine.getDatabaseError('');
  }
  let schema_table = g_schemaMap
    .get(database_lc ?? '')
    ?.tables.get(table_lc ?? '');
  if (schema_table === undefined) {
    await syncEngines({ dynamodb, session, signal }, ENGINE_NAMES);
    schema_table = g_schemaMap
      .get(database_lc ?? '')
      ?.tables.get(table_lc ?? '');
  }
  if (schema_table) {
    return Engine.getEngineByName(schema_table.tableEngine);
  } else if (!g_schemaMap.has(database_lc ?? '')) {
    return Engine.getDatabaseError(database);
  }
  return Engine.getTableError(table ?? '');
}

export async function getDatabaseList(params: SyncParams): Promise<string[]> {
  await syncEngines(params, ENGINE_NAMES);
  return [...g_schemaMap.values()].map((d) => d.database);
}

export async function getDatabase(params: DatabaseParams) {
  const database_lc = params.database.toLowerCase();
  if (!g_schemaMap.has(database_lc)) {
    await syncEngines(params, ENGINE_NAMES);
  }
  const schema = g_schemaMap.get(database_lc);
  if (schema) {
    return { database: schema.database, collation: schema.collation };
  }
  return null;
}

export async function getTableList(params: DatabaseParams): Promise<string[]> {
  await syncEngines(params, ENGINE_NAMES);
  const schema = g_schemaMap.get(params.database.toLowerCase());
  if (!schema) {
    throw new SQLError({ err: 'db_not_found', args: [params.database] });
  }
  return [...schema.tables.values()].map((t) => t.table);
}

interface CreateDatabaseParams extends SyncParams {
  database: string;
  collation: COLLATIONS;
}

export async function createDatabase(
  params: CreateDatabaseParams
): Promise<boolean> {
  const { database, collation, dynamodb, session, signal } = params;
  const database_lc = database.toLowerCase();
  if (!g_schemaMap.has(database_lc)) {
    await syncEngines({ dynamodb, session, signal }, ENGINE_NAMES);
  }
  if (g_schemaMap.has(database_lc)) {
    return false;
  }
  g_schemaMap.set(database_lc, {
    database,
    collation,
    createdLocal: true,
    tables: new Map(),
  });
  return true;
}

interface DropDatabaseParams extends Omit<SyncParams, 'signal'> {
  database: string;
  ifExists?: boolean;
  signal: AbortSignal;
}

export async function dropDatabase(
  params: DropDatabaseParams
): Promise<number> {
  const { session, database, ifExists, dynamodb, signal } = params;
  const database_lc = database.toLowerCase();
  if (BUILT_IN_DATABASES.has(database_lc)) {
    throw new SQLError('database_no_drop_builtin');
  }
  await syncEngines({ dynamodb, session, signal }, ENGINE_NAMES);
  const schema = g_schemaMap.get(database_lc);
  if (!schema) {
    if (ifExists) {
      return 0;
    }
    throw new SQLError({ err: 'db_drop_not_found', args: [database] });
  }
  session.deleteTempTablesForDatabase(database_lc);
  const table_count = schema.tables.size;
  const dropped = new Set<string>();
  try {
    for (const [table_lc, entry] of [...schema.tables]) {
      signal.throwIfAborted();
      try {
        await Engine.getEngineByName(entry.tableEngine).dropTable({
          ...params,
          table: entry.table,
        });
      } catch (err) {
        logger.error('dropDatabase: table:', table_lc, 'drop err:', err);
        throw err;
      }
      dropped.add(entry.tableEngine);
      schema.tables.delete(table_lc);
    }
    g_schemaMap.delete(database_lc);
  } finally {
    if (!signal.aborted) {
      for (const engineName of dropped) {
        await syncAfterDdl(params, engineName);
      }
    }
  }
  return table_count;
}

export interface CreateTableParams extends EngineCreateTableParams {
  database: string;
  table_engine?: string;
  session: Session;
}

export async function createTable(params: CreateTableParams): Promise<void> {
  const { dynamodb, session, database, table, is_temp, signal } = params;
  const database_lc = database.toLowerCase();
  const table_lc = table.toLowerCase();
  const tableEngine = params.table_engine?.toLowerCase();

  await syncEngines({ dynamodb, session, signal }, ENGINE_NAMES);
  const schema = g_schemaMap.get(database_lc);

  if (!schema) {
    throw new SQLError({ err: 'db_not_found', args: [database] });
  } else if (
    session.getTempTable(database_lc, table_lc) ||
    (!is_temp && schema.tables.has(table_lc))
  ) {
    throw new SQLError({ err: 'table_exists', args: [table] });
  } else if (database_lc === 'performance_schema') {
    throw new SQLError({
      code: 'ER_DBACCESS_DENIED_ERROR',
      args: ['user', 'performance_schema'],
    });
  } else if (is_temp) {
    await Engine.getEngineByName('memory').createTable(params);
  } else if (
    database_lc === '_dynamodb' &&
    tableEngine &&
    tableEngine !== 'raw'
  ) {
    throw new SQLError('access_denied');
  } else if (database_lc === '_dynamodb') {
    const raw = Engine.getEngineByName('raw');
    await raw.createTable(params);
    await syncAfterDdl(params, 'raw');
  } else if (tableEngine === 'raw') {
    throw new SQLError('access_denied');
  } else if (tableEngine) {
    const engine = Engine.getEngineByName(tableEngine);
    await engine.createTable(params);
    schema.tables.set(table_lc, { tableEngine, table });
    await syncAfterDdl(params, tableEngine);
  } else {
    throw new SQLError('access_denied');
  }
}

interface DropTableParams extends Omit<SyncParams, 'signal'> {
  database: string;
  table: string;
  is_temp: boolean;
  signal: AbortSignal;
}

export async function dropTable(params: DropTableParams): Promise<void> {
  const { session, database, table, is_temp, dynamodb, signal } = params;
  const database_lc = database.toLowerCase();
  const table_lc = table.toLowerCase();
  const temp_table =
    database_lc && table_lc && session.getTempTable(database_lc, table_lc);
  if (temp_table) {
    session.deleteTempTable(database_lc, table_lc);
  } else if (is_temp) {
    throw new SQLError('resource_not_found');
  } else if (database_lc === '_dynamodb') {
    const raw = Engine.getEngineByName('raw');
    await raw.dropTable(params);
    await syncAfterDdl(params, 'raw');
  } else if (database_lc === 'performance_schema') {
    throw new SQLError({
      code: 'ER_DBACCESS_DENIED_ERROR',
      args: ['user', 'performance_schema'],
    });
  } else {
    let schema = g_schemaMap.get(database_lc);
    if (!schema?.tables.has(table_lc)) {
      await syncEngines({ dynamodb, session, signal }, ENGINE_NAMES);
      schema = g_schemaMap.get(database_lc);
    }
    const entry = schema?.tables.get(table_lc);
    if (!schema || !entry) {
      throw new SQLError('resource_not_found');
    }
    const engine = Engine.getEngineByName(entry.tableEngine);
    try {
      await engine.dropTable(params);
    } catch (err) {
      if (
        signal.aborted ||
        err instanceof DdlConflict ||
        (err instanceof SQLError && err.code === 'ER_LOCK_WAIT_TIMEOUT')
      ) {
        throw err;
      }
      logger.error(
        'SchemaManager.dropTable: drop error but deleting table anyway: err:',
        err,
        database,
        table
      );
    }
    schema.tables.delete(table_lc);
    await syncAfterDdl(params, entry.tableEngine);
  }
}

interface RenameTableParams extends SyncParams {
  database: string;
  table: string;
  newDatabase: string;
  newTable: string;
}

export async function renameTable(params: RenameTableParams): Promise<void> {
  const { dynamodb, session, database, table, newDatabase, newTable, signal } =
    params;
  const database_lc = database.toLowerCase();
  const table_lc = table.toLowerCase();
  const newDatabase_lc = newDatabase.toLowerCase();
  const newTable_lc = newTable.toLowerCase();
  let schema = g_schemaMap.get(database_lc);
  let entry = schema?.tables.get(table_lc);
  let newSchema = g_schemaMap.get(newDatabase_lc);
  if (!entry || !newSchema) {
    await syncEngines({ dynamodb, session, signal }, ENGINE_NAMES);
    schema = g_schemaMap.get(database_lc);
    entry = schema?.tables.get(table_lc);
    newSchema = g_schemaMap.get(newDatabase_lc);
  }
  if (!schema || !entry) {
    throw new SQLError('resource_not_found');
  }
  if (!newSchema) {
    throw new SQLError({ err: 'db_not_found', args: [newDatabase] });
  }
  if (
    session.getTempTable(newDatabase_lc, newTable_lc) ||
    newSchema.tables.has(newTable_lc)
  ) {
    throw new SQLError({ err: 'table_exists', args: [newTable] });
  }
  schema.tables.delete(table_lc);
  newSchema.tables.set(newTable_lc, {
    tableEngine: entry.tableEngine,
    table: newTable,
  });
  await syncAfterDdl(params, entry.tableEngine);
}
