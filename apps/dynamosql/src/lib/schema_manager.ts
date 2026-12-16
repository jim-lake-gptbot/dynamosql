import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../constants/mysql';
import { DdlConflict, SQLError } from '../error';

import * as Engine from './engine';
import * as TransactionManager from './transaction_manager';

import type { Session } from '../session';
import type {
  Engine as EngineType,
  CreateTableParams as EngineCreateTableParams,
  TableListEntry,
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
  signal?: AbortSignal;
}
interface DatabaseParams extends SyncParams {
  database: string;
}

const BUILT_IN_DATABASES = new Set(['_dynamodb', 'information_schema']);
const ENGINE_NAMES = ['raw', 'information_schema', 'memory', 'mvcc'];
const SYNC_ATTEMPTS = 5;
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
]);
let g_changeCounter = 0;

interface SeenDatabase {
  database: string;
  tables: Map<string, TableEntry>;
}

async function syncSchema(params: SyncParams): Promise<void> {
  const { dynamodb, session, signal } = params;
  attempt: for (let attempt = 0; attempt < SYNC_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    const startCounter = g_changeCounter;
    const seen = new Map<string, SeenDatabase>();
    for (const engineName of ENGINE_NAMES) {
      const entries: TableListEntry[] = await Engine.getEngineByName(
        engineName
      ).getTableList({ dynamodb, session, signal });
      for (const { database, table } of entries) {
        const database_lc = database.toLowerCase();
        let group = seen.get(database_lc);
        if (group === undefined) {
          group = { database, tables: new Map() };
          seen.set(database_lc, group);
        }
        group.tables.set(table.toLowerCase(), {
          table,
          tableEngine: engineName,
        });
      }
    }

    const collations = new Map<string, COLLATIONS>();
    for (const [database_lc, group] of seen) {
      const [first] = group.tables.values();
      if (!g_schemaMap.has(database_lc) && first !== undefined) {
        const engine = Engine.getEngineByName(first.tableEngine);
        let info;
        try {
          info = await engine.getTableInfo({
            dynamodb,
            database: group.database,
            table: first.table,
            session,
            signal,
          });
        } catch (err) {
          if (startCounter === g_changeCounter) {
            throw err;
          }
          continue attempt;
        }
        collations.set(
          database_lc,
          info.collation ?? COLLATIONS.UTF8MB4_0900_AI_CI
        );
      }
    }

    if (startCounter !== g_changeCounter) {
      continue;
    }
    for (const [database_lc, schema] of g_schemaMap) {
      schema.tables = seen.get(database_lc)?.tables ?? new Map();
      if (schema.tables.size === 0 && !schema.createdLocal) {
        g_schemaMap.delete(database_lc);
      }
    }
    for (const [database_lc, group] of seen) {
      if (!g_schemaMap.has(database_lc)) {
        g_schemaMap.set(database_lc, {
          database: group.database,
          collation:
            collations.get(database_lc) ?? COLLATIONS.UTF8MB4_0900_AI_CI,
          createdLocal: false,
          tables: group.tables,
        });
      }
    }
    return;
  }
  throw new Error('schema sync kept racing with local schema changes');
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
  } else if (!database) {
    return Engine.getDatabaseError('');
  }
  let schema_table = g_schemaMap
    .get(database_lc ?? '')
    ?.tables.get(table_lc ?? '');
  if (schema_table === undefined) {
    await syncSchema({ dynamodb, session, signal });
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
  await syncSchema(params);
  return [...g_schemaMap.values()].map((d) => d.database);
}

export async function getDatabase(params: DatabaseParams) {
  const database_lc = params.database.toLowerCase();
  if (!g_schemaMap.has(database_lc)) {
    await syncSchema(params);
  }
  const schema = g_schemaMap.get(database_lc);
  if (schema) {
    return { database: schema.database, collation: schema.collation };
  }
  return null;
}

export async function getTableList(params: DatabaseParams): Promise<string[]> {
  await syncSchema(params);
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
    await syncSchema({ dynamodb, session, signal });
  }
  if (g_schemaMap.has(database_lc)) {
    return false;
  }
  g_changeCounter++;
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
  await syncSchema({ dynamodb, session, signal });
  const schema = g_schemaMap.get(database_lc);
  if (!schema) {
    if (ifExists) {
      return 0;
    }
    throw new SQLError({ err: 'db_drop_not_found', args: [database] });
  }
  session.deleteTempTablesForDatabase(database_lc);
  const table_count = schema.tables.size;
  for (const [table_lc, entry] of schema.tables) {
    try {
      await Engine.getEngineByName(entry.tableEngine).dropTable({
        ...params,
        table: entry.table,
      });
      g_changeCounter++;
      schema.tables.delete(table_lc);
    } catch (err) {
      logger.error('dropDatabase: table:', table_lc, 'drop err:', err);
      throw err;
    }
  }
  g_changeCounter++;
  g_schemaMap.delete(database_lc);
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

  await syncSchema({ dynamodb, session, signal });
  const schema = g_schemaMap.get(database_lc);

  if (!schema) {
    throw new SQLError({ err: 'db_not_found', args: [database] });
  } else if (
    session.getTempTable(database_lc, table_lc) ||
    (!is_temp && schema.tables.has(table_lc))
  ) {
    throw new SQLError({ err: 'table_exists', args: [table] });
  } else if (is_temp) {
    await Engine.getEngineByName('memory').createTable(params);
  } else if (
    database_lc === '_dynamodb' &&
    tableEngine &&
    tableEngine !== 'raw'
  ) {
    throw new SQLError('access_denied');
  } else if (database_lc === '_dynamodb') {
    await Engine.getEngineByName('raw').createTable(params);
    g_changeCounter++;
  } else if (tableEngine === 'raw') {
    throw new SQLError('access_denied');
  } else if (tableEngine) {
    await Engine.getEngineByName(tableEngine).createTable(params);
    g_changeCounter++;
    schema.tables.set(table_lc, { tableEngine, table });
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
    await Engine.getEngineByName('raw').dropTable(params);
    g_changeCounter++;
  } else {
    let schema = g_schemaMap.get(database_lc);
    if (!schema?.tables.has(table_lc)) {
      await syncSchema({ dynamodb, session, signal });
      schema = g_schemaMap.get(database_lc);
    }
    const entry = schema?.tables.get(table_lc);
    if (!schema || !entry) {
      throw new SQLError('resource_not_found');
    }
    g_changeCounter++;
    try {
      await Engine.getEngineByName(entry.tableEngine).dropTable(params);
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
  await syncSchema({ dynamodb, session, signal });
  const schema = g_schemaMap.get(database_lc);
  const newSchema = g_schemaMap.get(newDatabase_lc);
  const entry = schema?.tables.get(table_lc);
  if (!schema || !entry) {
    if (newSchema?.tables.has(newTable_lc)) {
      return;
    }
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
  g_changeCounter++;
  schema.tables.delete(table_lc);
  newSchema.tables.set(newTable_lc, {
    tableEngine: entry.tableEngine,
    table: newTable,
  });
}
