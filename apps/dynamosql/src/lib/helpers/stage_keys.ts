import { COLLATIONS } from '@/constants/mysql';
import { compareDecimals } from '@/lib/expression/value/decimal_arith';

import { SQLDecimal } from '../types/sql_decimal';
import { SQLJson } from '../types/sql_json';

import { foldString, stringCompare } from './collation';
import { decimalFromValue } from './exact_decimal';
import { jsonCompare } from './json_compare';

import type { EvaluationState, GetValueResult } from '../expression';
import type { SourceRow } from '../handler_types';
import type { MysqlValue } from '../types/value_type';

const MAX_KEY_PRECISION = 65;
const MAX_KEY_SCALE = 30;

export interface StageKey {
  result: GetValueResult;
  collation: COLLATIONS;
}

export function evaluateKeys(
  keys: StageKey[],
  state: EvaluationState,
  row: SourceRow
): unknown[] | Promise<unknown[]> {
  if (keys.some(({ result }) => result.kind === 'async')) {
    return (async () => {
      const values: unknown[] = [];
      for (const { result } of keys) {
        values.push(
          result.kind === 'static'
            ? result.value
            : await result.func(state, row)
        );
      }
      return values;
    })();
  }
  return keys.map(({ result }) =>
    result.kind === 'static' ? result.value : result.func(state, row)
  );
}

export function keyString(values: unknown[], keys: StageKey[]): string {
  return values
    .map((value, index) => {
      if (value === null) {
        return '\u0001';
      }
      if (typeof value === 'string') {
        return foldString(value, keys[index]?.collation ?? COLLATIONS.BINARY);
      }
      if (value instanceof SQLDecimal) {
        const text = value.toString();
        return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
      }
      return String(value);
    })
    .join('\u0000');
}

export function compareKeyValues(
  a: unknown,
  b: unknown,
  collation: COLLATIONS
): number {
  if (a === null || b === null) {
    return a === b ? 0 : a === null ? -1 : 1;
  }
  if (a instanceof SQLJson && b instanceof SQLJson) {
    return jsonCompare(a.node, b.node);
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return stringCompare(a, b, collation);
  }
  if (a instanceof SQLDecimal || b instanceof SQLDecimal) {
    const left =
      a instanceof SQLDecimal
        ? a
        : decimalFromValue(a as MysqlValue, MAX_KEY_PRECISION, MAX_KEY_SCALE, false);
    const right =
      b instanceof SQLDecimal
        ? b
        : decimalFromValue(b as MysqlValue, MAX_KEY_PRECISION, MAX_KEY_SCALE, false);
    return compareDecimals(left, right);
  }
  const left = a as number | bigint;
  const right = b as number | bigint;
  return left < right ? -1 : left > right ? 1 : 0;
}
