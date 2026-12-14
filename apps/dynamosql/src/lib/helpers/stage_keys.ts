import { COLLATIONS } from '@/constants/mysql';

import { SQLJson } from '../types/sql_json';

import { foldString, stringCompare } from './collation';
import { jsonCompare } from './json_compare';

import type { EvaluationState, GetValueResult } from '../expression';
import type { SourceRow } from '../handler_types';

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
    .map((value, index) =>
      value === null
        ? '\u0001'
        : typeof value === 'string'
          ? foldString(value, keys[index]?.collation ?? COLLATIONS.BINARY)
          : String(value)
    )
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
  const left = a as number | bigint;
  const right = b as number | bigint;
  return left < right ? -1 : left > right ? 1 : 0;
}
