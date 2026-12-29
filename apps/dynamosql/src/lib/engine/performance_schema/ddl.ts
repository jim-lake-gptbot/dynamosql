import { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';

import {
  PERFORMANCE_SCHEMA_TABLES,
  TABLE_COLUMNS,
  isPerformanceSchemaTable,
} from './schema';

import type {
  TableInfoParams,
  TableInfo,
  TableListParams,
  TableList,
  DatabaseList,
} from '../index';

export async function getTableInfo(
  params: TableInfoParams
): Promise<TableInfo> {
  const { table } = params;
  const name = table.toLowerCase();
  if (!isPerformanceSchemaTable(name)) {
    throw new SQLError({ err: 'table_not_found', args: [table] });
  }
  return {
    table: name.toUpperCase(),
    collation: null,
    primary_key: [],
    primaryType: null,
    column_list: TABLE_COLUMNS[name],
    indexList: [],
    is_open: false,
    rowCount: 0n,
    tableSize: 0n,
  };
}
export async function getTableList(
  _params: TableListParams
): Promise<TableList> {
  const list = PERFORMANCE_SCHEMA_TABLES.map((table) => ({
    database: 'performance_schema',
    table: table.toUpperCase(),
  }));
  return { version: 0, list };
}
export async function getDatabaseList(
  _params: TableListParams
): Promise<DatabaseList> {
  return {
    version: 0,
    list: [
      {
        database: 'performance_schema',
        collation: COLLATIONS.UTF8MB4_0900_AI_CI,
      },
    ],
  };
}
