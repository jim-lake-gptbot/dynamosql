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
import { SQLJson } from '@/lib/types/sql_json';
import type { Session } from '@/session';

import { cellConvert } from '../helpers/cell_convert';

import { recordRowTrack } from './row_track';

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

// Stored zero dates are plain strings; re-converting them yields null, so recognize every spelling before conversion.
const ZERO_TEXT_RE = /^0000-00-00([ T]00:00:00(\.0+)?)?$/;

function zeroCell(zero_value: string, column: ColumnDef): string {
  const fsp = column.fsp ?? 0;
  return fsp > 0 && column.mysqlType !== 'DATE'
    ? `${zero_value}.${'0'.repeat(fsp)}`
    : zero_value;
}

export function storeCell(
  cell: CellValue,
  column: ColumnDef,
  flags: CellConvertFlags
): CellValue {
  const zero_value = TEMPORAL_ZERO[column.mysqlType];
  if (
    zero_value !== undefined &&
    typeof cell === 'string' &&
    ZERO_TEXT_RE.test(cell)
  ) {
    return zeroCell(zero_value, column);
  }
  const converted = cellConvert(cell, column, flags);
  if (zero_value === undefined || converted !== null) {
    return converted;
  }
  if (cell === null || cell instanceof SQLJson) {
    return column.nullable ? null : zero_value;
  }
  if (flags.strict && !flags.ignore) {
    throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE' });
  }
  return zeroCell(zero_value, column);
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
export interface Delta {
  rows: Map<HashUniqueMakeKeyResult, CellRow>;
  removed: Set<HashUniqueMakeKeyResult>;
  indexList: MemoryIndex[];
}
export interface TableView {
  data: TableData;
  delta: Delta;
}
export interface TxData {
  database: string;
  table: string;
  delta: Delta;
}
export type TxMap = Record<string, TxData>;

export const g_tableMap = new Map<string, TableData>();
export let g_schemaVersion = 0;

export function getTable(
  database: string,
  table: string,
  session: Session
): TableData | null {
  return (
    session.getTempTable<TableData>(database, table) ??
    g_tableMap.get(`${database}.${table}`) ??
    null
  );
}
export function updateTableData(
  database: string,
  table: string,
  session: Session,
  updates: Partial<TableData>
): void {
  const data = getTable(database, table, session);
  if (data) {
    Object.assign(data, updates);
  }
}
export function emptyDelta(data: TableState): Delta {
  return {
    rows: new Map(),
    removed: new Set(),
    indexList: data.indexList.map((index) => ({
      ...index,
      map:
        index.map instanceof BTree
          ? new BTree<IndexKey, HashUniqueMakeKeyResult>(
              undefined,
              index.map._compare
            )
          : new Map(),
    })),
  };
}
export function getView(
  database: string,
  table: string,
  session: Session,
  transaction: Transaction | null
): TableView | null {
  const data = getTable(database, table, session);
  if (!data) {
    return null;
  }
  const delta =
    transaction?.getData<TxMap>('memory')?.[`${database}.${table}`]?.delta;
  return { data, delta: delta ?? emptyDelta(data) };
}
export function forkView(view: TableView): TableView {
  const { data, delta } = view;
  return {
    data,
    delta: {
      rows: new Map(delta.rows),
      removed: new Set(delta.removed),
      indexList: delta.indexList.map((index) => ({
        ...index,
        map:
          index.map instanceof BTree ? index.map.clone() : new Map(index.map),
      })),
    },
  };
}
export function saveView(
  database: string,
  table: string,
  transaction: Transaction | null,
  view: TableView
): void {
  if (transaction) {
    const existing = transaction.getData<TxMap>('memory') ?? {};
    existing[`${database}.${table}`] = { database, table, delta: view.delta };
    transaction.setData('memory', existing);
  }
}
export function saveTable(
  database: string,
  table: string,
  data: TableData
): void {
  g_tableMap.set(`${database}.${table}`, data);
  g_schemaVersion++;
}
export function deleteTable(database: string, table: string): void {
  g_tableMap.delete(`${database}.${table}`);
  g_schemaVersion++;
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
    const zero_value = TEMPORAL_ZERO[column.mysqlType];
    if (
      zero_value !== undefined &&
      typeof cell === 'string' &&
      ZERO_TEXT_RE.test(cell)
    ) {
      return zeroCell(zero_value, column);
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

export function viewGet(
  view: TableView,
  key: HashUniqueMakeKeyResult
): CellRow | undefined {
  const { data, delta } = view;
  const row = delta.rows.get(key);
  if (row) {
    return row;
  }
  if (delta.removed.has(key)) {
    return undefined;
  }
  return data.row_map.get(key);
}
export function viewSize(view: TableView): number {
  const { data, delta } = view;
  let size = data.row_map.size;
  for (const key of delta.removed) {
    if (data.row_map.has(key) && !delta.rows.has(key)) {
      size--;
    }
  }
  for (const key of delta.rows.keys()) {
    if (!data.row_map.has(key)) {
      size++;
    }
  }
  return size;
}
export function* viewEntries(
  view: TableView
): Iterable<[HashUniqueMakeKeyResult, CellRow]> {
  const { data, delta } = view;
  for (const [key, row] of data.row_map) {
    const own = delta.rows.get(key);
    if (own) {
      yield [key, own];
    } else if (!delta.removed.has(key)) {
      yield [key, row];
    }
  }
  for (const [key, row] of delta.rows) {
    if (!data.row_map.has(key)) {
      yield [key, row];
    }
  }
}
export function viewIndexFind(
  view: TableView,
  index: MemoryIndex,
  key: IndexKey
): HashUniqueMakeKeyResult | undefined {
  const { delta } = view;
  const deltaIndex = delta.indexList.find((item) => item.name === index.name);
  const own = deltaIndex ? indexFind(deltaIndex.map, key) : undefined;
  if (own !== undefined) {
    return own;
  }
  const shared = indexFind(index.map, key);
  if (
    shared !== undefined &&
    !delta.rows.has(shared) &&
    !delta.removed.has(shared)
  ) {
    return shared;
  }
  return undefined;
}
export function* viewOrderedEntries(
  view: TableView,
  index: MemoryIndex,
  desc: boolean
): Iterable<[HashUniqueMakeKeyResult, CellRow]> {
  const { data, delta } = view;
  const { map } = index;
  if (!(map instanceof BTree)) {
    return;
  }
  const deltaIndex = delta.indexList.find((item) => item.name === index.name);
  const deltaMap = deltaIndex?.map;
  const compare = map._compare;
  const shared = desc ? map.entriesReversed() : map.entries();
  let own: Iterator<[IndexKey, HashUniqueMakeKeyResult]> = [][
    Symbol.iterator
  ]();
  if (deltaMap instanceof BTree) {
    own = desc ? deltaMap.entriesReversed() : deltaMap.entries();
  }
  let sharedNext = shared.next();
  let ownNext = own.next();
  while (!sharedNext.done || !ownNext.done) {
    let takeOwn = ownNext.done !== true;
    if (!sharedNext.done && !ownNext.done) {
      const order = compare(sharedNext.value[0], ownNext.value[0]);
      takeOwn = desc ? order <= 0 : order >= 0;
    } else if (!sharedNext.done) {
      takeOwn = false;
    }
    if (takeOwn && !ownNext.done) {
      const key = ownNext.value[1];
      ownNext = own.next();
      const row = delta.rows.get(key);
      if (row) {
        yield [key, row];
      }
    } else if (!sharedNext.done) {
      const key = sharedNext.value[1];
      sharedNext = shared.next();
      const row = data.row_map.get(key);
      if (row && !delta.rows.has(key) && !delta.removed.has(key)) {
        yield [key, row];
      }
    }
  }
}

export function findConflicts(
  view: TableView,
  row: CellRow,
  primary_key: PrimaryKey,
  self?: HashUniqueMakeKeyResult
): HashUniqueMakeKeyResult[] {
  const keys = new Set<HashUniqueMakeKeyResult>();
  const pk = primaryKeyOf(primary_key, row);
  if (primary_key.columns.length > 0 && viewGet(view, pk) !== undefined) {
    keys.add(pk);
  }
  for (const index of view.data.indexList) {
    if (!index.unique) {
      continue;
    }
    const found = viewIndexFind(view, index, index.keyOf(row, pk));
    if (found !== undefined) {
      keys.add(found);
    }
  }
  return [...keys].filter((key) => key !== self);
}
export function duplicateEntryError(
  view: TableView,
  row: CellRow,
  primary_key: PrimaryKey
): SQLError {
  const pk = primaryKeyOf(primary_key, row);
  if (primary_key.columns.length === 0 || viewGet(view, pk) === undefined) {
    for (const index of view.data.indexList) {
      if (!index.unique) {
        continue;
      }
      if (viewIndexFind(view, index, index.keyOf(row, pk)) !== undefined) {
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
  view: TableView,
  row: CellRow,
  primary_key: PrimaryKey,
  key: HashUniqueMakeKeyResult = primaryKeyOf(primary_key, row)
): void {
  _setViewRow(view, key, row);
}
export function replaceRow(
  view: TableView,
  key: HashUniqueMakeKeyResult,
  row: CellRow,
  primary_key: PrimaryKey
): void {
  if (!viewGet(view, key)) {
    return;
  }
  const new_key =
    primary_key.columns.length === 0 ? key : primaryKeyOf(primary_key, row);
  if (new_key !== key) {
    removeRow(view, key);
  }
  _setViewRow(view, new_key, row);
}
export function removeRow(view: TableView, key: HashUniqueMakeKeyResult): void {
  const { data, delta } = view;
  const own = delta.rows.get(key);
  if (own) {
    _removeFromIndexes(delta.indexList, own, key);
    delta.rows.delete(key);
  }
  if (data.row_map.has(key)) {
    delta.removed.add(key);
  }
}
export function validateDelta(data: TableData, delta: Delta): void {
  const view: TableView = { data, delta: emptyDelta(data) };
  for (const [key, row] of delta.rows) {
    const conflicts = findConflicts(view, row, data.primary_key, key).filter(
      (other) => !delta.rows.has(other) && !delta.removed.has(other)
    );
    if (conflicts.length > 0) {
      throw duplicateEntryError(view, row, data.primary_key);
    }
  }
}
export function applyDelta(data: TableData, delta: Delta): void {
  for (const key of delta.removed) {
    const old = data.row_map.get(key);
    if (old && !delta.rows.has(key)) {
      _removeFromIndexes(data.indexList, old, key);
      data.row_map.delete(key);
    }
  }
  for (const [key, row] of delta.rows) {
    const old = data.row_map.get(key);
    if (old) {
      _removeFromIndexes(data.indexList, old, key);
    }
    data.row_map.set(key, row);
    _addToIndexes(data.indexList, row, key);
  }
  recordRowTrack(data, delta);
}

function _setViewRow(
  view: TableView,
  key: HashUniqueMakeKeyResult,
  row: CellRow
): void {
  const { delta } = view;
  const old = delta.rows.get(key);
  if (old) {
    _removeFromIndexes(delta.indexList, old, key);
  }
  delta.rows.set(key, row);
  _addToIndexes(delta.indexList, row, key);
}
function _addToIndexes(
  indexList: MemoryIndex[],
  row: CellRow,
  key: HashUniqueMakeKeyResult
): void {
  for (const index of indexList) {
    indexAdd(index.map, index.keyOf(row, key), key);
  }
}
function _removeFromIndexes(
  indexList: MemoryIndex[],
  row: CellRow,
  key: HashUniqueMakeKeyResult
): void {
  for (const index of indexList) {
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
