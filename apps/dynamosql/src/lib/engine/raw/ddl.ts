import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../../../constants/mysql';
import { FAMILY_BY_MYSQL_TYPE } from '../../../constants/mysql_type';
import { SQLError } from '../../../error';

import type { MysqlType } from '../../types/value_type';
import type {
  TableInfoParams,
  TableInfo,
  TableListParams,
  TableListEntry,
  CreateTableParams,
  DropTableParams,
  IndexParams,
  DeleteIndexParams,
  AddColumnParams,
  AffectedResult,
  ColumnDef,
} from '../index';
import type { TableDescription } from '@aws-sdk/client-dynamodb';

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
  const { dynamodb, table } = params;
  try {
    const data = await dynamodb.getTableCached(table);
    if (!data.Table?.AttributeDefinitions || !data.Table.KeySchema) {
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
): Promise<TableListEntry[]> {
  const { dynamodb } = params;

  try {
    const tables = await dynamodb.getTableListCached();
    return tables.map((table) => ({ database: '_dynamodb', table }));
  } catch (err) {
    logger.error('raw_engine.getTableList: err:', err);
    throw err;
  }
}
export async function createTable(params: CreateTableParams): Promise<void> {
  const { dynamodb, table, ...other } = params;
  if (params.primary_key.length === 0) {
    throw new SQLError('ER_REQUIRES_PRIMARY_KEY');
  }
  const primary_key = params.primary_key.map((name) => {
    const column = params.column_list.find((c) => c.name === name);
    if (!column) {
      throw new SQLError({ err: 'ER_KEY_COLUMN_DOES_NOT_EXITS', args: [name] });
    }
    return { name: column.name, type: _dynamoKeyType(column.mysqlType) };
  });
  const opts = { ...other, table, primary_key };
  try {
    await dynamodb.createTable(opts);
    await dynamodb.waitForTable(table, { signal: params.signal });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'resource_in_use') {
      throw new SQLError('table_exists');
    }
    logger.error('raw_engine.createTable: err:', err);
    throw err;
  }
}

export async function dropTable(params: DropTableParams): Promise<void> {
  const { dynamodb, table, signal } = params;

  try {
    await dynamodb.deleteTable(table);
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
}

export async function addColumn(_params: AddColumnParams): Promise<undefined> {
  return undefined;
}

export async function createIndex(
  params: IndexParams
): Promise<AffectedResult> {
  const { dynamodb, table, index_name } = params;
  if (params.is_unique) {
    throw new SQLError({ err: 'unsupported' });
  }
  const key_list = params.key_list.map((key) => {
    return { name: key.name, type: _dynamoKeyType(key.mysqlType) };
  });
  const opts = { table, index_name, key_list };
  try {
    await dynamodb.createIndex(opts);
    await dynamodb.waitForTable(table, { index_name, signal: params.signal });
    return { affectedRows: 0 };
  } catch (err: unknown) {
    if (err instanceof Error) {
      if (
        err.message === 'resource_in_use' ||
        err.message.indexOf('already exists') >= 0
      ) {
        throw new Error('index_exists', { cause: err });
      }
    }
    logger.error('raw_engine.createIndex: err:', err);
    throw err;
  }
}

export async function deleteIndex(
  params: DeleteIndexParams
): Promise<AffectedResult> {
  const { dynamodb, table, index_name, signal } = params;

  try {
    await dynamodb.deleteIndex({ table, index_name });
    await dynamodb.waitForTable(table, { index_name, signal });
    return { affectedRows: 0 };
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'resource_not_found') {
      throw new Error('index_not_found', { cause: err });
    }
    logger.error('raw_engine.deleteIndex: err:', err);
    throw err;
  }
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
