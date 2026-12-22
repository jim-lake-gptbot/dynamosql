import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../constants/mysql';
import { DdlConflict, SQLError } from '../error';

import * as Engine from './engine';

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
}

export async function getEngine(params: GetEngineParams): Promise<EngineType> {
  const { dynamodb, session, database, table, signal } = params;
  const database_lc = database?.toLowerCase();
  const table_lc = table?.toLowerCase();
  const temp_table =
    database_lc && table_lc && session.getTempTable(database_lc, table_lc);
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
  const engineTables = new Map<string, { database: string; table: string }[]>();
  for (const entry of schema.tables.values()) {
    const list = engineTables.get(entry.tableEngine) ?? [];
    list.push({ database: schema.database, table: entry.table });
    engineTables.set(entry.tableEngine, list);
  }
  const dropped = new Set<string>();
  try {
    signal.throwIfAborted();
    const results = await Promise.allSettled(
      [...engineTables].map(async ([engineName, tables]) => {
        try {
          await Engine.getEngineByName(engineName).dropTables({
            dynamodb,
            session,
            tables,
            signal,
          });
        } catch (err) {
          logger.error('dropDatabase: engine:', engineName, 'drop err:', err);
          throw err;
        }
        dropped.add(engineName);
        for (const { table } of tables) {
          schema.tables.delete(table.toLowerCase());
        }
      })
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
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

interface TableName {
  database: string;
  table: string;
}

interface DropTablesParams extends SyncParams {
  tables: TableName[];
  is_temp: boolean;
  if_exists: boolean;
}

interface ResolvedTable extends TableName {
  tableEngine: string;
}

export async function dropTables(params: DropTablesParams): Promise<void> {
  const { dynamodb, session, tables, is_temp, if_exists, signal } = params;
  const unique = new Map<string, TableName>();
  for (const name of tables) {
    const key = `${name.database.toLowerCase()}.${name.table.toLowerCase()}`;
    if (!unique.has(key)) {
      unique.set(key, name);
    }
  }

  const deletedTemp = new Set<string>();
  const pending: [string, TableName][] = [];
  for (const [key, name] of unique) {
    const database_lc = name.database.toLowerCase();
    const table_lc = name.table.toLowerCase();
    if (session.getTempTable(database_lc, table_lc)) {
      session.deleteTempTable(database_lc, table_lc);
      deletedTemp.add(key);
    } else if (is_temp) {
      continue;
    } else if (database_lc === 'performance_schema') {
      throw new SQLError({
        code: 'ER_DBACCESS_DENIED_ERROR',
        args: ['user', 'performance_schema'],
      });
    } else {
      pending.push([key, name]);
    }
  }

  const found = new Map<string, ResolvedTable>();
  function locate(list: [string, TableName][]) {
    const unresolved: [string, TableName][] = [];
    for (const [key, name] of list) {
      const database_lc = name.database.toLowerCase();
      const schema = g_schemaMap.get(database_lc);
      const entry = schema?.tables.get(name.table.toLowerCase());
      if (schema && entry) {
        const tableEngine =
          database_lc === '_dynamodb' ? 'raw' : entry.tableEngine;
        found.set(key, {
          database: schema.database,
          table: entry.table,
          tableEngine,
        });
      } else {
        unresolved.push([key, name]);
      }
    }
    return unresolved;
  }
  const unresolved = locate(pending);
  if (unresolved.length > 0) {
    await syncEngines({ dynamodb, session, signal }, ENGINE_NAMES);
    locate(unresolved);
  }

  const byEngine = new Map<string, TableName[]>();
  for (const { database, table, tableEngine } of found.values()) {
    const list = byEngine.get(tableEngine) ?? [];
    list.push({ database, table });
    byEngine.set(tableEngine, list);
  }
  signal.throwIfAborted();
  const results = await Promise.allSettled(
    [...byEngine].map(async ([engineName, list]) => {
      try {
        await Engine.getEngineByName(engineName).dropTables({
          dynamodb,
          session,
          tables: list,
          signal,
        });
      } catch (err) {
        if (
          signal.aborted ||
          err instanceof DdlConflict ||
          (err instanceof SQLError && err.code === 'ER_LOCK_WAIT_TIMEOUT')
        ) {
          throw err;
        }
        logger.error(
          'SchemaManager.dropTables: drop error but deleting tables anyway: err:',
          err,
          list
        );
      }
      for (const { database, table } of list) {
        g_schemaMap
          .get(database.toLowerCase())
          ?.tables.delete(table.toLowerCase());
      }
      await syncAfterDdl({ dynamodb, session, signal }, engineName);
    })
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }

  const missing = [...unique]
    .filter(([key]) => !deletedTemp.has(key) && !found.has(key))
    .map(([, name]) => `${name.database}.${name.table}`);
  if (missing.length > 0 && !if_exists) {
    throw new SQLError({
      err: 'ER_BAD_TABLE_ERROR',
      args: [missing.join(',')],
    });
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
