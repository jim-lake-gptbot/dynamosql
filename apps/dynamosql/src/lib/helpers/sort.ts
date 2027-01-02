import type { COLLATIONS } from '@/constants/mysql';
import { Types } from '@/types';
import type { FieldInfo } from '@/types';

import { compareDecimals } from '../expression/value/decimal_arith';
import { SQLDecimal } from '../types/sql_decimal';
import { SQLJson } from '../types/sql_json';

import { stringCompare } from './collation';
import { jsonCompare } from './json_compare';

import type { OrderBySpec } from '../engine';
import type { SourceRow } from '../handler_types';
import type { OrderBy } from 'node-sql-parser/build/mysql';

export interface SortKey {
  value: (row: SourceRow) => unknown;
  type: FieldInfo | string | undefined;
  collation: COLLATIONS;
  descending: boolean;
  members?: string[];
  memberType?: string;
}
export interface SortParams {
  iter: AsyncIterable<SourceRow[]>;
  orderby: OrderBy[];
  keys: SortKey[];
  iterOrder?: OrderBySpec;
}
export async function* sort(
  params: SortParams
): AsyncIterableIterator<SourceRow[]> {
  const { iter, orderby, keys, iterOrder } = params;
  if (iterOrder && _isSatisfiedBy(orderby, iterOrder)) {
    yield* iter;
    return;
  }
  const rows: SourceRow[] = [];
  for await (const batch of iter) {
    for (const row of batch) {
      rows.push(row);
    }
  }
  const keyed = rows.map((row) => ({
    row,
    values: keys.map((key) => _sortValue(key, key.value(row))),
  }));
  keyed.sort((a, b) => {
    for (const [index, key] of keys.entries()) {
      const valueA = a.values[index];
      const valueB = b.values[index];
      const result = key.descending
        ? ascCompare(valueB, valueA, key.type, key.collation)
        : ascCompare(valueA, valueB, key.type, key.collation);
      if (result !== 0) {
        return result;
      }
    }
    return 0;
  });
  yield keyed.map(({ row }) => row);
}

function _sortValue(key: SortKey, value: unknown): unknown {
  const { members, memberType } = key;
  if (members === undefined || value === null) {
    return value;
  }
  if (memberType === 'SET') {
    return String(value)
      .split(',')
      .filter((part) => part !== '')
      .reduce((bits, part) => bits + 2 ** members.indexOf(part), 0);
  }
  return members.indexOf(String(value)) + 1;
}

function _isSatisfiedBy(orderby: OrderBy[], iterOrder: OrderBySpec): boolean {
  if (orderby.length !== iterOrder.length) {
    return false;
  }
  return orderby.every((order, i) => {
    const expr = order.expr;
    const spec = iterOrder[i];
    const direction = order.type === 'DESC' ? 'DESC' : 'ASC';
    return (
      spec !== undefined &&
      'type' in expr &&
      expr.type === 'column_ref' &&
      typeof expr.column === 'string' &&
      expr.column.toLowerCase() === spec.column.toLowerCase() &&
      direction === spec.direction
    );
  });
}
export function ascCompare(
  a: unknown,
  b: unknown,
  column: FieldInfo | string | undefined,
  collation: COLLATIONS
): number {
  if (a === b) {
    return 0;
  } else if (a === null) {
    return -1;
  } else if (b === null) {
    return 1;
  } else if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  } else if (typeof a === 'bigint' && typeof b === 'bigint') {
    const delta = a - b;
    if (delta > 0n) {
      return 1;
    } else {
      return -1;
    }
  } else if (
    (typeof a === 'bigint' || Number.isInteger(a)) &&
    (typeof b === 'bigint' || Number.isInteger(b))
  ) {
    const delta = BigInt(a as number | bigint) - BigInt(b as number | bigint);
    if (delta > 0n) {
      return 1;
    } else {
      return delta < 0n ? -1 : 0;
    }
  } else if (a instanceof SQLJson && b instanceof SQLJson) {
    return jsonCompare(a.node, b.node);
  } else if (a instanceof SQLDecimal && b instanceof SQLDecimal) {
    return compareDecimals(a, b);
  } else if (
    (typeof column === 'object' && column.type === Types.NEWDECIMAL) ||
    column === 'number'
  ) {
    return _convertNum(a) - _convertNum(b);
  } else {
    const s_a = String(a);
    const s_b = String(b);
    return stringCompare(s_a, s_b, collation);
  }
}
function _convertNum(value: unknown): number {
  if (value === '') {
    return 0;
  } else if (typeof value === 'string') {
    const ret = parseFloat(value);
    return isNaN(ret) ? 0 : ret;
  } else if (typeof value === 'number') {
    return value;
  }
  return 0;
}
