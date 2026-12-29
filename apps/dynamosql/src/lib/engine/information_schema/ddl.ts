import { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';

import {
  CATALOGS_INFO,
  SCHEMATA_INFO,
  TABLES_INFO,
  COLUMNS_INFO,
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
  switch (table.toLowerCase()) {
    case 'catalogs':
      return {
        table: 'CATALOGS',
        collation: null,
        primary_key: [],
        primaryType: null,
        column_list: CATALOGS_INFO.columns,
        indexList: [],
        is_open: false,
        rowCount: 0n,
        tableSize: 0n,
      };
    case 'schemata':
      return {
        table: 'SCHEMATA',
        collation: null,
        primary_key: [],
        primaryType: null,
        column_list: SCHEMATA_INFO.columns,
        indexList: [],
        is_open: false,
        rowCount: 0n,
        tableSize: 0n,
      };
    case 'tables':
      return {
        table: 'TABLES',
        collation: null,
        primary_key: [],
        primaryType: null,
        column_list: TABLES_INFO.columns,
        indexList: [],
        is_open: false,
        rowCount: 0n,
        tableSize: 0n,
      };
    case 'columns':
      return {
        table: 'COLUMNS',
        collation: null,
        primary_key: [],
        primaryType: null,
        column_list: COLUMNS_INFO.columns,
        indexList: [],
        is_open: false,
        rowCount: 0n,
        tableSize: 0n,
      };
  }
  throw new SQLError({ err: 'table_not_found', args: [table] });
}
export async function getTableList(
  _params: TableListParams
): Promise<TableList> {
  const list = ['CATALOGS', 'SCHEMATA', 'TABLES', 'COLUMNS'].map((table) => ({
    database: 'information_schema',
    table,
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
        database: 'information_schema',
        collation: COLLATIONS.UTF8MB4_0900_AI_CI,
      },
    ],
  };
}
