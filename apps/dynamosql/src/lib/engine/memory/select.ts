import BTree from 'sorted-btree';

import { SQLError } from '@/error';
import type { EvaluationState } from '@/lib/expression/evaluate';
import { staticCell } from '@/lib/helpers/run_value';
import { countReads, tableIoFor } from '@/lib/perf';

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
import type { FromJoin } from '../index';
import type { TableData, TableView } from './storage';
import type { ExpressionValue } from 'node-sql-parser/build/mysql';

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
    const found = _getFromTable({ ...params, from });
    const { tableInfo, order } = found;
    const keyed = params.rowKeyFroms?.has(from) ?? false;
    const stats = tableIoFor(
      from.db ?? params.session.getCurrentDatabase(),
      from.table,
      'MEMORY'
    );
    const batches = _mapToIterator(found.entries, keyed);
    sourceMap.set(from, countReads(batches, stats));
    tableInfoMap.set(from, tableInfo);
    if (order) {
      orderMap.set(from, order);
    }
  }
  return { sourceMap, tableInfoMap, orderMap };
}
interface FromTable {
  view: TableView;
  entries: Iterable<[RowKey, CellRow]>;
  tableInfo: QueryTableInfo;
  order?: OrderBySpec;
}

function _getFromTable(params: RowListParams & { from: FromJoin }): FromTable {
  const { session, signal, from, list, where, orderBy, transaction } = params;
  const { db, table } = from;
  const view = Storage.getView(db ?? '', table, session, transaction);
  if (!view) {
    throw new SQLError('table_not_found');
  }
  const { data } = view;
  const tableInfo: QueryTableInfo = {
    isCaseSensitive: false,
    is_open: false,
    columns: data.column_list,
  };
  const cells = new Map<string, CellValue>();
  if (list.length === 1 && where && 'type' in where) {
    const aliases = [table, from.as ?? table].map((name) => name.toLowerCase());
    _collectEquals(where, {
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
    const row = Storage.viewGet(view, key);
    return { view, entries: row ? [[key, row]] : [], tableInfo };
  }

  for (const index of data.indexList) {
    const indexRow = index.unique
      ? _probeRow(index.column_list, cells)
      : undefined;
    if (indexRow) {
      const key = Storage.viewIndexFind(view, index, index.keyOf(indexRow, ''));
      const row = key === undefined ? undefined : Storage.viewGet(view, key);
      return {
        view,
        entries: row && key !== undefined ? [[key, row]] : [],
        tableInfo,
      };
    }
  }
  const orderSpec = orderBy?.get(from);
  const sameDirection =
    orderSpec?.every((item) => item.direction === orderSpec[0]?.direction) ??
    false;
  const orderedIndex =
    orderSpec && sameDirection
      ? data.indexList.find(
          (index) =>
            index.map instanceof BTree &&
            orderSpec.length <= index.column_list.length &&
            orderSpec.every((item, i) => {
              const name = index.column_list[i];
              const column = data.column_list.find(
                (col) => col.name_lc === name
              );
              return (
                item.column.toLowerCase() === name &&
                ORDERED_COLUMN_TYPES.includes(column?.mysqlType ?? '')
              );
            })
        )
      : undefined;
  if (orderSpec && orderedIndex) {
    const desc = orderSpec[0]?.direction === 'DESC';
    return {
      view,
      entries: Storage.viewOrderedEntries(view, orderedIndex, desc),
      tableInfo,
      order: orderSpec,
    };
  }
  return { view, entries: Storage.viewEntries(view), tableInfo };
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
