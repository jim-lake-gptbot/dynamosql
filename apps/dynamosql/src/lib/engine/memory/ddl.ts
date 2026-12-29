import BTree from 'sorted-btree';

import { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';
import { foldString } from '@/lib/helpers/collation';
import { createConvertKey } from '@/lib/helpers/convert_key';
import { createConvertKeyNullable } from '@/lib/helpers/convert_key_nullable';
import { createHashNonuniqueMakeKey } from '@/lib/helpers/hash_nonunique_index';
import { createHashNullableMakeKey } from '@/lib/helpers/hash_nullable_index';
import { createHashUniqueMakeKey } from '@/lib/helpers/hash_unique_index';
import type {
  HashUniqueMakeKeyResult,
  HashUniquePrimaryKeyType,
} from '@/lib/helpers/hash_unique_index';
import { getKeyTypes, getPrimaryKeyType } from '@/lib/helpers/key_type_convert';
import {
  createOrderedNonuniqueKeyComparator,
  createOrderedNonuniqueMakeKey,
} from '@/lib/helpers/ordered_nonunique_index';
import {
  createOrderedNullableKeyComparator,
  createOrderedNullableMakeKey,
} from '@/lib/helpers/ordered_nullable_index';
import type { OrderedNullableKeyPart } from '@/lib/helpers/ordered_nullable_index';
import {
  createOrderedUniqueKeyComparator,
  createOrderedUniqueMakeKey,
} from '@/lib/helpers/ordered_unique_index';
import type { OrderedUniqueKey } from '@/lib/helpers/ordered_unique_index';
import { dropTableIo } from '@/lib/perf';
import type { MysqlValue } from '@/lib/types/value_type';

import { cellConvert } from '../helpers/cell_convert';

import * as DdlLock from './ddl_lock';
import * as Storage from './storage';

import type {
  ColumnDef,
  CellRow,
  CellValue,
  DatabaseList,
  TableInfoParams,
  TableInfo,
  TableListParams,
  TableList,
  CreateTableParams,
  DropTablesParams,
  IndexType,
  ColumnDefParam,
} from '../index';
import type {
  IndexKey,
  MemoryColumnDef,
  MemoryIndex,
  PrimaryKey,
  TableData,
} from './storage';

export async function getTableInfo(
  params: TableInfoParams
): Promise<TableInfo> {
  const { session, database, table } = params;
  const view = Storage.getView(
    database,
    table,
    session,
    session.getTransaction()
  );
  if (view) {
    const { data } = view;
    return {
      table,
      collation: data.collation,
      comment: data.comment,
      autoIncrement: data.column_list.some((col) => col.autoIncrement)
        ? BigInt(data.nextAutoIncrement)
        : undefined,
      primary_key: data.primary_key.columns,
      primaryType: data.primary_key.type,
      column_list: data.column_list,
      indexList: data.indexList.map((index) => ({
        name: index.name,
        unique: index.unique,
        column_list: index.column_list,
        type: index.type,
      })),
      is_open: false,
      rowCount: BigInt(Storage.viewSize(view)),
      tableSize: 0n,
    };
  }
  throw new SQLError({ err: 'table_not_found', args: [table] });
}
export async function getTableList(
  _params: TableListParams
): Promise<TableList> {
  const version = Storage.g_schemaVersion;
  const list = [...Storage.g_tableMap.values()].map(({ database, table }) => ({
    database,
    table,
  }));
  return { version, list };
}
export async function getDatabaseList(
  _params: TableListParams
): Promise<DatabaseList> {
  const collations = new Map<string, COLLATIONS>();
  for (const { database, collation } of Storage.g_tableMap.values()) {
    if (!collations.has(database)) {
      collations.set(database, collation);
    }
  }
  const list = [...collations].map(([database, collation]) => ({
    database,
    collation,
  }));
  return { version: Storage.g_schemaVersion, list };
}
export const MEMORY_ENGINE_COLLATIONS: ReadonlySet<COLLATIONS> = new Set([
  COLLATIONS.UTF8MB4_0900_AI_CI,
  COLLATIONS.UTF8MB4_0900_AS_CS,
  COLLATIONS.UTF8MB4_0900_BIN,
  COLLATIONS.UTF8_GENERAL_CI,
  COLLATIONS.BINARY,
]);
export async function createTable(params: CreateTableParams): Promise<void> {
  const { session, database, table, is_temp } = params;
  for (const col of params.column_list) {
    if (col.name.toLowerCase() === Storage.ROW_ID_NAME.toLowerCase()) {
      throw new SQLError({ err: 'ER_WRONG_COLUMN_NAME', args: [col.name] });
    }
    if (
      col.collation !== null &&
      !MEMORY_ENGINE_COLLATIONS.has(col.collation)
    ) {
      throw new SQLError({
        err: 'ER_UNSUPPORTED_ENGINE_COLLATION',
        args: [COLLATIONS[col.collation]],
      });
    }
  }
  if (params.primaryType === 'btree') {
    throw new SQLError({
      err: 'ER_PK_INDEX_TYPE_UNSUPPORTED',
      args: ['BTREE'],
    });
  }
  const primary_columns = params.primary_key.map((name) => name.toLowerCase());
  const column_list = params.column_list.map((col) =>
    toMemoryColumnDef(col, session.timeZone)
  );
  const { primary_key, primaryKeyType } = makePrimaryKey(
    column_list,
    primary_columns,
    params.primaryType
  );
  const data: TableData = {
    database,
    table,
    column_list,
    primary_key,

    collation: params.collation,
    comment: params.comment ?? '',
    row_map: new Map(),
    indexList: [],
    nextAutoIncrement: params.column_list.some(
      (col) => col.autoIncrement && col.mysqlType === 'BIGINT'
    )
      ? (params.autoIncrementStart ?? 1n)
      : Number(params.autoIncrementStart ?? 1n),
  };
  const indexDefs = [
    ...params.unique_list.map((def) => ({ ...def, unique: true })),
    ...params.index_list.map((def) => ({ ...def, unique: false })),
  ];
  for (const def of indexDefs) {
    if (data.indexList.some((index) => index.name === def.name)) {
      throw new SQLError({ err: 'ER_DUP_KEYNAME', args: [def.name] });
    }
    const keyColumnList = keyColumns(
      column_list,
      def.key_list.map((key) => key.name)
    );
    const { keyOf, map } = buildIndex(
      keyColumnList,
      primaryKeyType,
      def.unique,
      def.type
    );
    data.indexList.push({
      name: def.name,
      unique: def.unique,
      type: def.type,
      column_list: keyColumnList.map((col) => col.name_lc),
      keyOf,
      map,
    });
  }
  if (is_temp) {
    session.saveTempTable(database, table, data);
  } else {
    Storage.saveTable(database, table, data);
  }
}
export async function dropTables(params: DropTablesParams): Promise<void> {
  const { session, tables, signal } = params;
  const persistent: { database: string; table: string }[] = [];
  for (const { database, table } of tables) {
    dropTableIo(database, table);
    if (session.getTempTable(database, table)) {
      session.deleteTempTable(database, table);
    } else {
      persistent.push({ database, table });
    }
  }
  if (persistent.length > 0) {
    const keys = persistent.map(
      ({ database, table }) => `${database}.${table}`
    );
    await DdlLock.withWrite(keys, session, signal, async () => {
      for (const { database, table } of persistent) {
        Storage.deleteTable(database, table);
      }
    });
  }
}

export function makePrimaryKey(
  column_list: MemoryColumnDef[],
  columns: string[],
  type: PrimaryKey['type']
): { primary_key: PrimaryKey; primaryKeyType: HashUniquePrimaryKeyType } {
  const key_column_list = keyColumns(column_list, columns);
  const typed_columns = _keyTypeColumns(key_column_list);
  const key_types = getKeyTypes(typed_columns);
  if (columns.length === 0) {
    return {
      primary_key: { columns, type, makeKey: () => 0, convertKey: () => [] },
      primaryKeyType: 'string',
    };
  }
  return {
    primary_key: {
      columns,
      type,
      makeKey: createHashUniqueMakeKey(key_types),
      convertKey: _mapMemberKeys(
        key_column_list,
        createConvertKey(typed_columns, key_types)
      ),
    },
    primaryKeyType: getPrimaryKeyType(key_types),
  };
}
export function keyColumns(
  column_list: MemoryColumnDef[],
  names: string[]
): MemoryColumnDef[] {
  return names.map((name) => {
    const column = column_list.find(
      (col) => col.name_lc === name.toLowerCase()
    );
    if (!column) {
      throw new SQLError({ err: 'ER_KEY_COLUMN_DOES_NOT_EXITS', args: [name] });
    }
    return column;
  });
}
function _keyTypeColumns(columns: MemoryColumnDef[]): MemoryColumnDef[] {
  return columns.map((column) =>
    _isMemberType(column) || column.mysqlType === 'BIT'
      ? { ...column, mysqlType: 'BIGINT' as const }
      : column
  );
}
function _isMemberType(column: MemoryColumnDef): boolean {
  return column.mysqlType === 'ENUM' || column.mysqlType === 'SET';
}
function _mapMemberKeys<T>(
  columns: MemoryColumnDef[],
  convert: (values: unknown[]) => T
): (values: unknown[]) => T {
  return (values) =>
    convert(
      values.map((value, i) => {
        const column = columns[i];
        if (!column || !_isMemberType(column) || value === null) {
          return value;
        }
        if (typeof value === 'number' || typeof value === 'bigint') {
          return typeof value === 'number' && !Number.isInteger(value)
            ? -1n
            : BigInt(value);
        }
        const members = column.members ?? [];
        const collation = column.collation ?? COLLATIONS.UTF8MB4_0900_AI_CI;
        const text = (
          Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
        ).replace(/ +$/, '');
        if (column.mysqlType === 'ENUM') {
          const folded = foldString(text, collation);
          const index = members.findIndex(
            (member) => foldString(member, collation) === folded
          );
          if (index >= 0) {
            return BigInt(index + 1);
          }
          return text === '' ? 0n : -1n;
        }
        let bitmask = 0n;
        for (const part of text === '' ? [] : text.split(',')) {
          const folded = foldString(part.replace(/ +$/, ''), collation);
          const index = members.findIndex(
            (member) => foldString(member, collation) === folded
          );
          if (index < 0) {
            return -1n;
          }
          bitmask |= 1n << BigInt(index);
        }
        return bitmask;
      })
    );
}
export function buildIndex(
  keyColumnList: MemoryColumnDef[],
  primaryKeyType: HashUniquePrimaryKeyType,
  unique: boolean,
  type: IndexType
): Pick<MemoryIndex, 'keyOf' | 'map'> {
  const column_list = keyColumnList.map((col) => col.name_lc);
  const typed_columns = _keyTypeColumns(keyColumnList);
  const key_types = getKeyTypes(typed_columns);
  const useBtree = type === 'btree' || (type === null && !unique);
  const nullable = keyColumnList.some((col) => col.nullable);
  if (useBtree && unique && !nullable) {
    const makeKey = createOrderedUniqueMakeKey(key_types);
    const convertKey = _mapMemberKeys(
      keyColumnList,
      createConvertKey(typed_columns, key_types)
    );
    const compare = createOrderedUniqueKeyComparator(key_types);
    return {
      keyOf: (row) => makeKey(convertKey(_cellList(row, column_list))),
      map: new BTree<IndexKey, HashUniqueMakeKeyResult>(undefined, (a, b) =>
        compare(a as OrderedUniqueKey, b as OrderedUniqueKey)
      ),
    };
  }
  if (useBtree) {
    const makeKey = unique
      ? createOrderedNullableMakeKey(key_types)
      : createOrderedNonuniqueMakeKey(key_types);
    const compare = unique
      ? createOrderedNullableKeyComparator(key_types)
      : createOrderedNonuniqueKeyComparator(key_types);
    const convertKey = _mapMemberKeys(
      keyColumnList,
      createConvertKeyNullable(typed_columns, key_types)
    );
    return {
      keyOf: (row, pk) => makeKey(convertKey(_cellList(row, column_list)), pk),
      map: new BTree<IndexKey, HashUniqueMakeKeyResult>(undefined, (a, b) =>
        compare(a as OrderedNullableKeyPart[], b as OrderedNullableKeyPart[])
      ),
    };
  }
  if (unique && !nullable) {
    const makeKey = createHashUniqueMakeKey(key_types);
    const convertKey = _mapMemberKeys(
      keyColumnList,
      createConvertKey(typed_columns, key_types)
    );
    return {
      keyOf: (row) => makeKey(convertKey(_cellList(row, column_list))),
      map: new Map(),
    };
  }
  const makeKey = unique
    ? createHashNullableMakeKey(key_types, primaryKeyType)
    : createHashNonuniqueMakeKey(key_types, primaryKeyType);
  const convertKey = _mapMemberKeys(
    keyColumnList,
    createConvertKeyNullable(typed_columns, key_types)
  );
  return {
    keyOf: (row, pk) => makeKey(convertKey(_cellList(row, column_list)), pk),
    map: new Map(),
  };
}
function _cellList(row: CellRow, names: string[]): MysqlValue[] {
  return names.map((name) => row[name] ?? null);
}
export function toMemoryColumnDef(
  col: ColumnDefParam,
  timeZone: string
): MemoryColumnDef {
  const ret: MemoryColumnDef = {
    name: col.name,
    name_lc: col.name.toLowerCase(),
    mysqlType: col.mysqlType,
    nullable: col.nullable,
  };
  if (col.length !== null) {
    ret.length = col.length;
  }
  if (col.collation !== null) {
    ret.collation = col.collation;
  }
  if (col.members !== undefined) {
    ret.members = col.members;
  }
  if (col.precision !== null) {
    ret.precision = col.precision;
  }
  if (col.scale !== null) {
    ret.scale = col.scale;
  }
  if (col.fsp !== null) {
    ret.fsp = col.fsp;
  }
  if (col.unsigned) {
    ret.unsigned = col.unsigned;
  }
  if (col.comment) {
    ret.comment = col.comment;
  }
  if (col.default !== undefined) {
    ret.default = col.default;
  }
  if (col.defaultExpr !== undefined) {
    ret.defaultExpr = col.defaultExpr;
  }
  if (col.defaultNow) {
    ret.defaultNow = col.defaultNow;
  }
  if (col.onUpdateNow) {
    ret.onUpdateNow = col.onUpdateNow;
  }
  if (col.autoIncrement) {
    ret.autoIncrement = col.autoIncrement;
  }
  ret.defaultValue = getDefault(ret, timeZone);
  return ret;
}
export function getDefault(
  column: ColumnDef,
  timeZone: string
): CellValue | undefined {
  if (column.default === null) {
    return null;
  } else if (column.default !== undefined) {
    return cellConvert(column.default, column, {
      strict: true,
      singleRow: true,
      ignore: false,
      timeZone,
    });
  } else {
    return undefined;
  }
}
