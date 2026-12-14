import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../../../constants/mysql';
import { FAMILY_BY_MYSQL_TYPE } from '../../../constants/mysql_type';
import { SQLError } from '../../../error';
import { uniqueIndexName } from '../../helpers/unique_index';

import type { MysqlType } from '../../types/value_type';
import type {
  TableInfoParams,
  TableInfo,
  TableListParams,
  TableListEntry,
  CreateTableParams,
  DropTableParams,
  KeyDef,
  ModifyTableParams,
  ModifyTableResult,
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

export async function modifyTable(
  params: ModifyTableParams
): Promise<ModifyTableResult> {
  const { dynamodb, session, database, table, changes, signal } = params;
  const info = await getTableInfo({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const known_list = [
    ...info.column_list,
    ...changes.flatMap((change) =>
      change.type === 'addColumn' ? [change.column] : []
    ),
  ];

  const names = info.indexList.map((index) => index.name);
  const creates: { name: string; key_list: KeyDef[] }[] = [];
  const drops: string[] = [];
  for (const change of changes) {
    switch (change.type) {
      case 'addColumn':
        break;
      case 'addIndex': {
        if (change.index.kind === 'unique') {
          throw new SQLError({ err: 'unsupported' });
        }
        if (change.index.kind !== 'index') {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        const columns = change.index.key_list.map((part) => {
          if (!('column' in part) || part.prefixLength !== null) {
            throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
          }
          return part.column;
        });
        const name = uniqueIndexName(change.index.name, columns, names);
        if (names.includes(name)) {
          throw new SQLError({ err: 'ER_DUP_KEYNAME', args: [name] });
        }
        if (drops.includes(name)) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        names.push(name);
        const key_list = columns.map((column) => ({
          name: column,
          mysqlType:
            known_list.find((col) => col.name === column)?.mysqlType ??
            'VARCHAR',
        }));
        creates.push({ name, key_list });
        break;
      }
      case 'dropIndex': {
        const position = names.indexOf(change.name);
        if (position < 0) {
          throw new SQLError({
            err: 'ER_CANT_DROP_FIELD_OR_KEY',
            args: [change.name],
          });
        }
        names.splice(position, 1);
        drops.push(change.name);
        break;
      }
      case 'changeColumn':
      case 'renameColumn':
      case 'dropColumn':
      case 'setColumnDefault':
      case 'dropColumnDefault':
      case 'setColumnVisibility':
      case 'renameIndex':
      case 'setIndexVisibility':
      case 'addPrimaryKey':
      case 'dropPrimaryKey':
      case 'addForeignKey':
      case 'dropForeignKey':
      case 'addCheck':
      case 'dropCheck':
      case 'dropConstraint':
      case 'setConstraintEnforced':
      case 'renameTable':
      case 'setTableOptions':
      case 'convertCharset':
      case 'orderBy':
      case 'force':
      case 'toggleKeys':
      case 'setTablespaceImport':
      case 'setAlgorithm':
      case 'setLock':
      case 'setValidation':
      case 'partitionBy':
      case 'removePartitioning':
      case 'addPartition':
      case 'reorganizePartition':
      case 'coalescePartition':
      case 'exchangePartition':
      case 'partitionOperation': {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      default: {
        const _exhaustive: never = change;
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
    }
  }

  const created: string[] = [];
  for (const create of creates) {
    try {
      signal.throwIfAborted();
      await dynamodb.createIndex({
        table,
        index_name: create.name,
        key_list: create.key_list.map((key) => ({
          name: key.name,
          type: _dynamoKeyType(key.mysqlType),
        })),
      });
      created.push(create.name);
      await dynamodb.waitForTable(table, { index_name: create.name, signal });
    } catch (err: unknown) {
      for (const name of created.reverse()) {
        try {
          await dynamodb.deleteIndex({ table, index_name: name });
          await dynamodb.waitForTable(table, {
            index_name: name,
            index_deleted: true,
            signal,
          });
        } catch (cleanup_err: unknown) {
          logger.error('raw_engine.modifyTable: cleanup err:', cleanup_err);
        }
      }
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
      await dynamodb.deleteIndex({ table, index_name: name });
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
