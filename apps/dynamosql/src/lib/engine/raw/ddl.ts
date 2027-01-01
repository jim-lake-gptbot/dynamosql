import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '@/constants/mysql';
import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { isWideKeyColumn } from '@/lib/helpers/key_type_convert';
import type { MysqlType } from '@/lib/types/value_type';
import { NEVER_ABORT } from '@/tools/never_abort';

import type {
  TableInfoParams,
  TableInfo,
  TableListParams,
  TableList,
  DatabaseList,
  CreateTableParams,
  DropTablesParams,
  ModifyTableParams,
  ModifyTableResult,
  ColumnDef,
  IndexType,
  UniqueDefParam,
} from '../index';
import type { TableDescription } from '@aws-sdk/client-dynamodb';

let g_schemaVersion = 0;

type KeyRole = 'HASH' | 'RANGE';
const KEY_COLUMN_TYPE = {
  HASH: {
    N: { mysqlType: 'DOUBLE', length: undefined },
    S: { mysqlType: 'VARCHAR', length: 2048 },
    B: { mysqlType: 'VARBINARY', length: 2048 },
  },
  RANGE: {
    N: { mysqlType: 'DOUBLE', length: undefined },
    S: { mysqlType: 'VARCHAR', length: 1024 },
    B: { mysqlType: 'VARBINARY', length: 1024 },
  },
} as const;
const COLLATION_MAP = {
  S: COLLATIONS.UTF8MB4_0900_BIN,
  N: undefined,
  B: undefined,
} as const;

export function getKeyColumns(table: TableDescription): ColumnDef[] {
  const key_roles = new Map<string, KeyRole>();
  const index_keys = (table.GlobalSecondaryIndexes ?? []).flatMap(
    (index) => index.KeySchema ?? []
  );
  for (const key of [...index_keys, ...(table.KeySchema ?? [])]) {
    const role =
      key.KeyType === 'HASH' || key.KeyType === 'RANGE'
        ? key.KeyType
        : undefined;
    if (key.AttributeName && role) {
      key_roles.set(key.AttributeName, role);
    }
  }

  return (table.AttributeDefinitions ?? []).flatMap((def) => {
    if (!def.AttributeName || !def.AttributeType) {
      logger.error('raw_engine.getKeyColumns: malformed definition:', def);
      throw new Error('bad_data');
    }
    const role = key_roles.get(def.AttributeName);
    if (!role) {
      return [];
    }
    const key_type = KEY_COLUMN_TYPE[role][def.AttributeType];
    return [
      {
        name: def.AttributeName,
        mysqlType: key_type.mysqlType,
        length: key_type.length,
        collation: COLLATION_MAP[def.AttributeType],
      },
    ];
  });
}

export async function getTableInfo(
  params: TableInfoParams
): Promise<TableInfo> {
  ensureDynamodb(params);
  const { dynamodb, table, signal } = params;
  try {
    const data = await dynamodb.getTableCached(table, signal);
    if (!data.Table?.AttributeDefinitions || !data.Table.KeySchema) {
      logger.error(
        'raw_engine.getTableInfo: partial describe:',
        table,
        data.Table?.TableStatus
      );
      throw new Error('bad_data');
    }

    const column_list = getKeyColumns(data.Table);
    const primary_key = data.Table.KeySchema.map(
      (key) => key.AttributeName ?? ''
    );
    const indexList = (data.Table.GlobalSecondaryIndexes ?? []).map((index) => {
      const keys = (index.KeySchema ?? []).map(
        (key) => key.AttributeName ?? ''
      );
      return {
        name: index.IndexName ?? '',
        unique: false,
        column_list: keys,
        type: null,
      };
    });
    return {
      table,
      collation: COLLATIONS.UTF8MB4_0900_BIN,
      primary_key,
      primaryType: null,
      column_list,
      indexList,
      is_open: true,
      rowCount: BigInt(data.Table.ItemCount ?? 0),
      tableSize: BigInt(data.Table.TableSizeBytes ?? 0),
    };
  } catch (err) {
    if (err instanceof Error && err.message === 'resource_not_found') {
      throw new SQLError({ err: 'table_not_found', args: [table] });
    }
    logger.error('getTableInfo: err:', err, table);
    throw err;
  }
}
export async function getTableList(
  params: TableListParams
): Promise<TableList> {
  ensureDynamodb(params);
  const { dynamodb, signal } = params;
  const version = ++g_schemaVersion;
  try {
    const tables = await dynamodb.getTableListCached(signal);
    return {
      version,
      list: tables.map((table) => ({ database: '_dynamodb', table })),
    };
  } catch (err) {
    logger.error('raw_engine.getTableList: err:', err);
    throw err;
  }
}
export async function getDatabaseList(
  _params: TableListParams
): Promise<DatabaseList> {
  return {
    version: 0,
    list: [{ database: '_dynamodb', collation: COLLATIONS.UTF8MB4_0900_BIN }],
  };
}
export async function createTable(params: CreateTableParams): Promise<void> {
  ensureDynamodb(params);
  const { dynamodb, table, signal, ...other } = params;
  if (params.primary_key.length === 0) {
    throw new SQLError('ER_REQUIRES_PRIMARY_KEY');
  }
  const primary_key = params.primary_key.map((name) => {
    const column = params.column_list.find((c) => c.name === name);
    if (!column) {
      throw new SQLError({ err: 'ER_KEY_COLUMN_DOES_NOT_EXITS', args: [name] });
    }
    if (isWideKeyColumn(column)) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    return { name: column.name, type: _dynamoKeyType(column.mysqlType) };
  });
  const opts = { ...other, table, primary_key };
  try {
    await dynamodb.createTable(opts, signal);
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'resource_in_use') {
      throw new SQLError('table_exists');
    }
    logger.error('raw_engine.createTable: err:', err);
    throw err;
  }
  g_schemaVersion++;
  await dynamodb.waitForTable(table, { signal });
}

export async function dropTables(params: DropTablesParams): Promise<void> {
  ensureDynamodb(params);
  const { dynamodb, tables, signal } = params;

  const results = await Promise.allSettled(
    tables.map(async ({ table }) => {
      try {
        await dynamodb.deleteTable(table, signal);
        g_schemaVersion++;
      } catch (delete_err: unknown) {
        if (
          delete_err instanceof Error &&
          delete_err.name === 'ResourceNotFoundException'
        ) {
          throw new SQLError('table_not_found');
        }
        logger.error('raw_engine.dropTable: deleteTable err:', delete_err);
        throw delete_err;
      }

      try {
        await dynamodb.waitForTable(table, { signal });
      } catch (wait_err: unknown) {
        if (
          wait_err instanceof Error &&
          wait_err.message === 'resource_not_found'
        ) {
          return;
        }
        logger.error('raw_engine.dropTable: waitForTable err:', wait_err);
        throw wait_err;
      }
    })
  );

  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === 'rejected') {
      failures.push(result.reason);
    }
  }
  if (failures.length > 0) {
    throw (
      failures.find(
        (reason) =>
          reason !== signal.reason &&
          !(reason instanceof Error && reason.name === 'AbortError')
      ) ?? failures[0]
    );
  }
}

export async function modifyTable(
  params: ModifyTableParams
): Promise<ModifyTableResult> {
  ensureDynamodb(params);
  const { dynamodb, session, database, table, signal } = params;
  const info = await getTableInfo({
    dynamodb,
    session,
    database,
    table,
    signal,
  });

  const is_append =
    params.column_list.length >= info.column_list.length &&
    params.column_list.every((column, i) => {
      const existing = info.column_list[i];
      if (column.oldName !== undefined) {
        return false;
      }
      if (existing === undefined) {
        return true;
      }
      return (
        column.name === existing.name && column.mysqlType === existing.mysqlType
      );
    });
  if (
    !is_append ||
    (params.newTable !== undefined && params.newTable !== table) ||
    (params.newDatabase !== undefined && params.newDatabase !== database) ||
    params.comment !== info.comment ||
    params.collation !== info.collation ||
    params.autoIncrementStart !== undefined ||
    params.primary_key.join(',') !== info.primary_key.join(',') ||
    params.unique_list.length > 0
  ) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }

  const remaining = [...info.indexList];
  const creates: UniqueDefParam[] = [];
  for (const index of params.index_list) {
    const identity = _indexIdentity(
      false,
      index.type,
      index.key_list.map((key) => key.name)
    );
    const matchIndex = remaining.findIndex(
      (existing) =>
        _indexIdentity(existing.unique, existing.type, existing.column_list) ===
        identity
    );
    const match = remaining[matchIndex];
    if (match === undefined) {
      creates.push(index);
    } else {
      remaining.splice(matchIndex, 1);
      if (match.name.toLowerCase() !== index.name.toLowerCase()) {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
    }
  }
  const drops = remaining.map((index) => index.name);
  const dropNames = new Set(drops.map((name) => name.toLowerCase()));
  if (creates.some((create) => dropNames.has(create.name.toLowerCase()))) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }

  const created: string[] = [];
  for (const create of creates) {
    try {
      signal.throwIfAborted();
      await dynamodb.createIndex(
        {
          table,
          index_name: create.name,
          key_list: create.key_list.map((key) => ({
            name: key.name,
            type: _dynamoKeyType(key.mysqlType),
          })),
        },
        signal
      );
      created.push(create.name);
      await dynamodb.waitForTable(table, { index_name: create.name, signal });
    } catch (err: unknown) {
      if (signal.aborted) {
        throw err;
      }
      void Promise.allSettled(
        created.map(async (name) => {
          try {
            await dynamodb.deleteIndex(
              { table, index_name: name },
              NEVER_ABORT
            );
            await dynamodb.waitForTable(table, {
              index_name: name,
              index_deleted: true,
              signal: NEVER_ABORT,
            });
          } catch (cleanup_err: unknown) {
            logger.error('raw_engine.modifyTable: cleanup err:', cleanup_err);
          }
        })
      );
      if (
        err instanceof Error &&
        (err.message === 'resource_in_use' ||
          err.message.indexOf('already exists') >= 0)
      ) {
        throw new SQLError({ err: 'ER_DUP_KEYNAME', args: [create.name] });
      }
      logger.error('raw_engine.modifyTable: createIndex err:', err);
      throw err;
    }
  }

  for (const name of drops) {
    try {
      signal.throwIfAborted();
      await dynamodb.deleteIndex({ table, index_name: name }, signal);
      await dynamodb.waitForTable(table, {
        index_name: name,
        index_deleted: true,
        signal,
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'resource_not_found') {
        throw new SQLError({ err: 'ER_CANT_DROP_FIELD_OR_KEY', args: [name] });
      }
      logger.error('raw_engine.modifyTable: deleteIndex err:', err);
      throw err;
    }
  }
  return {};
}

function _indexIdentity(
  unique: boolean,
  type: IndexType,
  columnNames: readonly string[]
): string {
  return JSON.stringify([
    unique,
    type,
    columnNames.map((name) => name.toLowerCase()),
  ]);
}

function _dynamoKeyType(mysqlType: MysqlType): 'N' | 'B' | 'S' {
  switch (FAMILY_BY_MYSQL_TYPE[mysqlType]) {
    case 'int':
    case 'bigint':
    case 'year':
    case 'bool':
    case 'decimal':
    case 'double':
      return 'N';
    case 'binary':
      return 'B';
    default:
      return 'S';
  }
}
