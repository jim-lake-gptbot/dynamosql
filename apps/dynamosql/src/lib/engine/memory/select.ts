import BTree from 'sorted-btree';

import { SQLError } from '@/error';
import type { EvaluationState } from '@/lib/expression/evaluate';
import type { HashUniqueMakeKeyResult } from '@/lib/helpers/hash_unique_index';
import { staticCell } from '@/lib/helpers/run_value';

import { cellConvert } from '../helpers/cell_convert';
import { ROW_KEY } from '../index';

import * as Storage from './storage';

import type {
  QueryTableInfo,
  RowListParams,
  Row,
  RowKey,
  RowListResult,
  OrderBySpec,
  CellRow,
  CellValue,
} from '..';
import type { IndexKey, TableData } from './storage';
import type { BaseFrom, ExpressionValue } from 'node-sql-parser/build/mysql';

const BATCH_SIZE = 1000;
const PROBE_COLUMN_TYPES = [
  'TINYINT',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'INTEGER',
  'BIGINT',
  'DECIMAL',
  'NUMERIC',
];
const LITERAL_TYPES = ['number', 'bigint'];
const ORDERED_COLUMN_TYPES = [...PROBE_COLUMN_TYPES, 'DOUBLE', 'FLOAT', 'REAL'];

interface ProbeContext {
  data: TableData;
  aliases: string[];
  state: EvaluationState;
  cells: Map<string, CellValue>;
}

export async function getRowList(
  params: RowListParams
): Promise<RowListResult> {
  const { list } = params;
  const sourceMap: RowListResult['sourceMap'] = new Map();
  const tableInfoMap: RowListResult['tableInfoMap'] = new Map();
  const orderMap: RowListResult['orderMap'] = new Map();
  for (const from of list) {
    const { entries, tableInfo, order } = _getFromTable({ ...params, from });
    const keyed = params.rowKeyFroms?.has(from) ?? false;
    sourceMap.set(from, _mapToIterator(entries, keyed));
    tableInfoMap.set(from, tableInfo);
    if (order) {
      orderMap.set(from, order);
    }
  }
  return { sourceMap, tableInfoMap, orderMap };
}
function _getFromTable(params: RowListParams & { from: BaseFrom }): {
  entries: Iterable<[RowKey, CellRow]>;
  tableInfo: QueryTableInfo;
  order?: OrderBySpec;
} {
  const { session, signal, from, list, where, orderBy, transaction } = params;
  const { db, table } = from;
  const data = Storage.getTable(db ?? '', table, session, transaction);
  if (!data) {
    throw new SQLError('table_not_found');
  }
  const tableInfo: QueryTableInfo = {
    isCaseSensitive: false,
    is_open: false,
    columns: data.column_list,
  };
  const cells = new Map<string, CellValue>();
  if (list.length === 1 && where && 'type' in where) {
    const aliases = [table, from.as ?? table].map((name) => name.toLowerCase());
    _collectEquals(where as ExpressionValue, {
      data,
      aliases,
      state: { session, signal },
      cells,
    });
  }

  const pkNames = data.primary_key.columns.map((name) => name.toLowerCase());
  const pkRow = pkNames.length > 0 ? _probeRow(pkNames, cells) : undefined;
  if (pkRow) {
    const pkCells = pkNames.map((name) => pkRow[name] ?? null);
    const key = Storage.lookupKeyOf(data, pkCells, session.timeZone);
    const row = data.row_map.get(key);
    return { entries: row ? [[key, row]] : [], tableInfo };
  }

  for (const index of data.indexList) {
    const indexRow = index.unique
      ? _probeRow(index.column_list, cells)
      : undefined;
    if (indexRow) {
      const key = Storage.indexFind(index.map, index.keyOf(indexRow, ''));
      const row = key === undefined ? undefined : data.row_map.get(key);
      return {
        entries: row && key !== undefined ? [[key, row]] : [],
        tableInfo,
      };
    }
  }
  const orderSpec = orderBy?.get(from);
  const orderedMap = orderSpec ? _orderedMap(data, orderSpec) : undefined;
  if (orderSpec && orderedMap) {
    const desc = orderSpec[0]?.direction === 'DESC';
    return {
      entries: _indexRows(data, orderedMap, desc),
      tableInfo,
      order: orderSpec,
    };
  }
  return { entries: data.row_map.entries(), tableInfo };
}
function _orderedMap(
  data: TableData,
  spec: OrderBySpec
): BTree<IndexKey, HashUniqueMakeKeyResult> | undefined {
  if (spec.some((item) => item.direction !== spec[0]?.direction)) {
    return undefined;
  }
  for (const index of data.indexList) {
    if (
      index.map instanceof BTree &&
      spec.length <= index.column_list.length &&
      spec.every((item, i) => {
        const name = index.column_list[i];
        const column = data.column_list.find((col) => col.name_lc === name);
        return (
          item.column.toLowerCase() === name &&
          ORDERED_COLUMN_TYPES.includes(column?.mysqlType ?? '')
        );
      })
    ) {
      return index.map;
    }
  }
  return undefined;
}
function* _indexRows(
  data: TableData,
  map: BTree<IndexKey, HashUniqueMakeKeyResult>,
  desc: boolean
): Iterable<[RowKey, CellRow]> {
  const entries = desc ? map.entriesReversed() : map.entries();
  for (const [, key] of entries) {
    const row = data.row_map.get(key);
    if (row) {
      yield [key, row];
    }
  }
}
function _probeRow(
  names: string[],
  cells: Map<string, CellValue>
): CellRow | undefined {
  const row: CellRow = {};
  for (const name of names) {
    const cell = cells.get(name);
    if (!cell) {
      return undefined;
    }
    row[name] = cell;
  }
  return row;
}
function _collectEquals(expr: ExpressionValue, ctx: ProbeContext): void {
  if (!('type' in expr) || expr.type !== 'binary_expr') {
    return;
  }
  const { operator, left, right } = expr as {
    operator: string;
    left: ExpressionValue;
    right: ExpressionValue;
  };
  if (operator === 'AND') {
    _collectEquals(left, ctx);
    _collectEquals(right, ctx);
    return;
  }
  if (operator !== '=') {
    return;
  }
  const [ref, literal] =
    'type' in left && left.type === 'column_ref'
      ? [left, right]
      : [right, left];
  if (!('type' in ref) || ref.type !== 'column_ref') {
    return;
  }
  const { column, table } = ref as { column: string; table?: string | null };
  if (table && !ctx.aliases.includes(table.toLowerCase())) {
    return;
  }
  const name = column.toLowerCase();
  const columnDef = ctx.data.column_list.find((col) => col.name_lc === name);
  if (
    !columnDef ||
    !PROBE_COLUMN_TYPES.includes(columnDef.mysqlType) ||
    !('type' in literal) ||
    !LITERAL_TYPES.includes(literal.type)
  ) {
    return;
  }
  const result = staticCell(literal, ctx.state);
  if (
    !result ||
    (typeof result.value !== 'number' && typeof result.value !== 'bigint')
  ) {
    return;
  }
  const cell = cellConvert(result.value, columnDef, {
    strict: false,
    singleRow: false,
    ignore: false,
    timeZone: ctx.state.session.timeZone,
  });
  ctx.cells.set(name, cell);
}
async function* _mapToIterator(
  entries: Iterable<[RowKey, CellRow]>,
  keyed: boolean
) {
  let batch: Row[] = [];
  for (const [key, row] of entries) {
    batch.push(keyed ? { ...row, [ROW_KEY]: key } : row);
    if (batch.length === BATCH_SIZE) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) {
    yield batch;
  }
}
