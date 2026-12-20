import type { Session } from '@/session';

import ConvertExpression from './convert_expression';

import type { ColumnRefInfo } from '../column_ref_helper';
import type { ExpressionBuilder } from './builder';
import type {
  ColumnRef,
  ExprList,
  ExpressionValue,
  ExtractFunc,
  From,
  FulltextSearch,
  Interval,
} from 'node-sql-parser/build/mysql';

export type SqlNode =
  ExpressionValue | ExtractFunc | ExprList | Interval | FulltextSearch;

export interface ConvertConditionState {
  session: Session;
  signal: AbortSignal;
  from: From;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  builder: ExpressionBuilder;
  isWrite?: boolean;
}

export interface ConvertConditionResult {
  err: string | null;
  value: string | null;
}

export function convertCondition(
  expr: SqlNode | null | undefined,
  state: ConvertConditionState
): ConvertConditionResult {
  if (!expr || !('type' in expr) || expr.type !== 'binary_expr') {
    return { err: 'unsupported', value: null };
  }
  const func = ConvertExpression[expr.operator.toLowerCase()];
  if (!func) {
    return { err: 'unsupported', value: null };
  }
  return func(expr, state);
}

export function convertConjuncts(
  list: SqlNode[],
  state: ConvertConditionState
): ConvertConditionResult {
  const parts: string[] = [];
  for (const expr of list) {
    const result = convertCondition(expr, state);
    if (result.err || !result.value) {
      return { err: result.err ?? 'unsupported', value: null };
    }
    parts.push(`(${result.value})`);
  }
  return { err: null, value: parts.length > 0 ? parts.join(' AND ') : null };
}
