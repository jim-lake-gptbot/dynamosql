import BTree from 'sorted-btree';

import type { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';
import type { ConvertKeyFunction } from '@/lib/helpers/convert_key';
import type {
  HashUniqueMakeKey,
  HashUniqueMakeKeyResult,
} from '@/lib/helpers/hash_unique_index';
import type { OrderedNullableKeyPart } from '@/lib/helpers/ordered_nullable_index';
import type { OrderedUniqueKey } from '@/lib/helpers/ordered_unique_index';
import type { Transaction } from '@/lib/transaction_manager';
import type { Session } from '@/session';

import { cellConvert } from '../helpers/cell_convert';

import type { CellConvertFlags } from '../helpers/cell_convert';
import type { CellValue, ColumnDef, CellRow } from '../index';

export interface MemoryColumnDef extends ColumnDef {
  name_lc: string;
}

export const ROW_ID_NAME = 'DB_ROW_ID';
let g_last_row_id = 0;
export function nextRowId(): number {
  return ++g_last_row_id;
}

const TEMPORAL_ZERO: Partial<Record<string, string>> = {
  DATE: '0000-00-00',
  DATETIME: '0000-00-00 00:00:00',
  TIMESTAMP: '0000-00-00 00:00:00',
};

export function storeCell(
  cell: CellValue,
  column: ColumnDef,
  flags: CellConvertFlags
): CellValue {
  const converted = cellConvert(cell, column, flags);
  const zero_value = TEMPORAL_ZERO[column.mysqlType];
  if (zero_value === undefined || converted !== null) {
    return converted;
  }
  if (cell === null) {
    return column.nullable ? null : zero_value;
  }
  if (flags.strict && !flags.ignore) {
    throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE' });
  }
  const fsp = column.fsp ?? 0;
  if (fsp > 0 && column.mysqlType !== 'DATE') {
    return `${zero_value}.${'0'.repeat(fsp)}`;
  }
  return zero_value;
}

export interface PrimaryKey {
  columns: string[];
  type: 'hash' | null;
  makeKey: HashUniqueMakeKey;
  convertKey: ConvertKeyFunction;
}
export type IndexKey =
  HashUniqueMakeKeyResult | OrderedUniqueKey | OrderedNullableKeyPart[];
export type IndexMap =
  | Map<IndexKey, HashUniqueMakeKeyResult[]>
  | BTree<IndexKey, HashUniqueMakeKeyResult>;
export interface MemoryIndex {
  name: string;
  unique: boolean;
  type: 'btree' | 'hash' | null;
  column_list: string[];
  keyOf: (row: CellRow, primaryKey: HashUniqueMakeKeyResult) => IndexKey;
  map: IndexMap;
}
export interface TableState {
  row_map: Map<HashUniqueMakeKeyResult, CellRow>;
  indexList: MemoryIndex[];
}
export interface TableData extends TableState {
  database: string;
  table: string;
  collation: COLLATIONS;
  comment: string;
  column_list: MemoryColumnDef[];
  primary_key: PrimaryKey;
  nextAutoIncrement: number | bigint;
}
export interface TxData {
  database: string;
  table: string;
  data: Partial<TableData>;
}
export type TxMap = Record<string, TxData>;

export const g_tableMap = new Map<string, TableData>();

export function getTable(
  database: string,
  table: string,
  session: Session,
  transaction: Transaction | null
): TableData | null {
  const data =
    session.getTempTable<TableData>(database, table) ??
    g_tableMap.get(`${database}.${table}`);
  if (data) {
    const updates =
      transaction?.getData<TxMap>('memory')?.[`${database}.${table}`]?.data;
    if (updates) {
      return Object.assign({}, data, updates);
    } else {
      return data;
    }
  }
  return null;
}
export function updateTableData(
  database: string,
  table: string,
  session: Session,
  updates: Partial<TableData>
): void {
  const data =
    session.getTempTable<TableData>(database, table) ??
    g_tableMap.get(`${database}.${table}`);
  if (data) {
    Object.assign(data, updates);
  }
}
export function txSaveData(
  database: string,
  table: string,
  transaction: Transaction | null,
  data: Partial<TableData>
): void {
  if (transaction) {
    const existing = transaction.getData<TxMap>('memory') ?? {};
    existing[`${database}.${table}`] = { database, table, data };
    transaction.setData('memory', existing);
  }
}
export function saveTable(
  database: string,
  table: string,
  data: TableData
): void {
  g_tableMap.set(`${database}.${table}`, data);
}
export function deleteTable(database: string, table: string): void {
  g_tableMap.delete(`${database}.${table}`);
}

export function cloneState(data: TableState): TableState {
  return {
    row_map: new Map(data.row_map),
    indexList: data.indexList.map((index) => ({
      ...index,
      map: index.map instanceof BTree ? index.map.clone() : new Map(index.map),
    })),
  };
}
export function primaryKeyOf(
  primary_key: PrimaryKey,
  row: CellRow
): HashUniqueMakeKeyResult {
  if (primary_key.columns.length === 0) {
    return nextRowId();
  }
  return primary_key.makeKey(
    primary_key.convertKey(primary_key.columns.map((name) => row[name] ?? null))
  );
}
export function lookupKeyOf(
  data: TableData,
  cells: CellValue[],
  timeZone: string
): HashUniqueMakeKeyResult {
  const { primary_key } = data;
  const normalized = cells.map((cell, index) => {
    const name = primary_key.columns[index]?.toLowerCase();
    const column = data.column_list.find((col) => col.name_lc === name);
    const temporal = ['DATE', 'DATETIME', 'TIMESTAMP', 'TIME'].includes(
      column?.mysqlType ?? ''
    );
    if (!column || !temporal || cell === null) {
      return cell;
    }
    return cellConvert(cell, column, {
      strict: false,
      singleRow: false,
      ignore: false,
      timeZone,
    });
  });
  return primary_key.makeKey(primary_key.convertKey(normalized));
}

export function indexFind(
  map: IndexMap,
  key: IndexKey
): HashUniqueMakeKeyResult | undefined {
  if (map instanceof BTree) {
    return map.get(key);
  }
  return map.get(key)?.[0];
}
export function indexAdd(
  map: IndexMap,
  key: IndexKey,
  primaryKey: HashUniqueMakeKeyResult
): void {
  if (map instanceof BTree) {
    map.set(key, primaryKey);
    return;
  }
  map.set(key, [...(map.get(key) ?? []), primaryKey]);
}

export function findConflicts(
  state: TableState,
  row: CellRow,
  primary_key: PrimaryKey,
  self?: HashUniqueMakeKeyResult
): HashUniqueMakeKeyResult[] {
  const keys = new Set<HashUniqueMakeKeyResult>();
  const pk = primaryKeyOf(primary_key, row);
  if (primary_key.columns.length > 0 && state.row_map.has(pk)) {
    keys.add(pk);
  }
  for (const index of state.indexList) {
    if (!index.unique) {
      continue;
    }
    const found = indexFind(index.map, index.keyOf(row, pk));
    if (found !== undefined) {
      keys.add(found);
    }
  }
  return [...keys].filter((key) => key !== self);
}
export function duplicateEntryError(
  state: TableState,
  row: CellRow,
  primary_key: PrimaryKey
): SQLError {
  const pk = primaryKeyOf(primary_key, row);
  if (primary_key.columns.length === 0 || !state.row_map.has(pk)) {
    for (const index of state.indexList) {
      if (!index.unique) {
        continue;
      }
      if (indexFind(index.map, index.keyOf(row, pk)) !== undefined) {
        const values = index.column_list.map((name) => row[name]);
        return new SQLError({
          err: 'dup_primary_key_entry',
          args: [index.name, values.join('-')],
        });
      }
    }
  }
  return new SQLError({
    err: 'dup_primary_key_entry',
    args: [primary_key.columns, pk],
  });
}
export function appendRow(
  state: TableState,
  row: CellRow,
  primary_key: PrimaryKey,
  key: HashUniqueMakeKeyResult = primaryKeyOf(primary_key, row)
): void {
  _setRow(state, key, row);
}
export function replaceRow(
  state: TableState,
  key: HashUniqueMakeKeyResult,
  row: CellRow,
  primary_key: PrimaryKey
): void {
  const old_row = state.row_map.get(key);
  if (!old_row) {
    return;
  }
  _unsetIndexes(state, old_row, key);
  const new_key =
    primary_key.columns.length === 0 ? key : primaryKeyOf(primary_key, row);
  if (new_key !== key) {
    state.row_map.delete(key);
  }
  _setRow(state, new_key, row);
}
export function removeRow(
  state: TableState,
  key: HashUniqueMakeKeyResult
): void {
  const old_row = state.row_map.get(key);
  if (old_row) {
    _unsetIndexes(state, old_row, key);
  }
  state.row_map.delete(key);
}

function _setRow(
  state: TableState,
  key: HashUniqueMakeKeyResult,
  row: CellRow
): void {
  state.row_map.set(key, row);
  for (const index of state.indexList) {
    indexAdd(index.map, index.keyOf(row, key), key);
  }
}
function _unsetIndexes(
  state: TableState,
  row: CellRow,
  key: HashUniqueMakeKeyResult
): void {
  for (const index of state.indexList) {
    const index_key = index.keyOf(row, key);
    if (index.map instanceof BTree) {
      index.map.delete(index_key);
    } else {
      const remaining = (index.map.get(index_key) ?? []).filter(
        (primaryKey) => primaryKey !== key
      );
      if (remaining.length) {
        index.map.set(index_key, remaining);
      } else {
        index.map.delete(index_key);
      }
    }
  }
}
