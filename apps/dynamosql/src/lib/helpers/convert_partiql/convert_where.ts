import type { SubqueryValues } from '@/lib/expression';
import type { BoundValueNode } from '@/lib/expression/value/leaf_values';
import type { Session } from '@/session';

import { getFunctionName, isSelectSubquery } from '../ast_helper';
import { staticCell } from '../run_value';

import ConvertExpression from './convert_expression';
import Functions from './functions';

import type { ColumnRefInfo } from '../column_ref_helper';
import type {
  ExpressionValue,
  Function as FunctionType,
  Binary,
  Unary,
  FulltextSearch,
  ExtractFunc,
  ExprList,
  ConvertDataType,
  ColumnRef,
  From,
  Interval,
} from 'node-sql-parser/build/mysql';

export interface ConvertWhereState {
  session: Session;
  signal: AbortSignal;
  from?: From;
  default_true?: boolean;
  columnRefMap?: Map<ColumnRef, ColumnRefInfo>;
  subqueryValues?: SubqueryValues;
}

export interface ConvertResult {
  err: string | null;
  value: string | number | boolean | null;
}
export function convertWhere(
  expr:
    | ExpressionValue
    | Binary
    | FunctionType
    | Unary
    | FulltextSearch
    | ExtractFunc
    | ExprList
    | ConvertDataType
    | Interval
    | null
    | undefined,
  state: ConvertWhereState
): ConvertResult {
  if (expr && 'type' in expr && expr.type === 'column_ref') {
    const col = String(expr.column);
    const refInfo = state.columnRefMap?.get(expr);
    if (state.from && refInfo?.from !== state.from) {
      return { err: 'unsupported', value: null };
    }
    return {
      err: null,
      value: `(${col} IS NOT NULL AND ${col} <> 0 AND ${col} <> '' AND ${col} <> false)`,
    };
  }
  if (expr && 'type' in expr && expr.type === 'bool' && 'value' in expr) {
    return { err: null, value: expr.value ? 1 : 0 };
  }
  return convertValueExpression(expr, state);
}
export function convertValueExpression(
  expr:
    | ExpressionValue
    | Binary
    | FunctionType
    | Unary
    | FulltextSearch
    | ExtractFunc
    | ExprList
    | ConvertDataType
    | Interval
    | null
    | undefined,
  state: ConvertWhereState
): ConvertResult {
  const { from } = state;
  let err: string | null = null;
  let value: string | number | boolean | null = null;

  if (isSelectSubquery(expr) && state.subqueryValues?.has(expr)) {
    const subquery = state.subqueryValues.get(expr)?.value;
    if (typeof subquery === 'number' || subquery === null) {
      value = subquery;
    } else {
      err = 'unsupported';
    }
  } else if (isSelectSubquery(expr)) {
    err = 'unsupported';
  } else if (expr && 'type' in expr) {
    const { type } = expr;
    if (type === 'number' && 'value' in expr) {
      value = expr.value;
    } else if (type === 'double_quote_string' && 'value' in expr) {
      value = `'${expr.value}'`;
    } else if (type === 'single_quote_string' && 'value' in expr) {
      value = `'${expr.value}'`;
    } else if ((type as string) === 'bound_value') {
      const bound = (expr as unknown as BoundValueNode).value;
      if (typeof bound === 'string') {
        value = `'${bound.replaceAll("'", "''")}'`;
      } else if (typeof bound === 'number' || bound === null) {
        value = bound;
      } else {
        err = 'unsupported';
      }
    } else if (type === 'null') {
      value = null;
    } else if (type === 'bool' && 'value' in expr) {
      value = expr.value;
    } else if (type === 'function') {
      const funcExpr = expr;
      const funcName = getFunctionName(funcExpr.name);
      const func = Functions[funcName.toLowerCase()];
      if (func) {
        const result = func(funcExpr, state);
        if (result.err) {
          err = result.err;
        } else {
          value = result.value;
        }
      } else {
        err = 'unsupported';
      }
    } else if (type === 'binary_expr' || type === 'unary_expr') {
      const opExpr = expr;
      const func = ConvertExpression[opExpr.operator.toLowerCase()];
      if (func) {
        const result = func(opExpr, state);
        if (result.err) {
          err = result.err;
        } else {
          value = result.value;
        }
      } else {
        err = 'unsupported';
      }
    } else if (type === 'column_ref') {
      const colRef = expr;
      const refInfo = state.columnRefMap?.get(colRef);
      if (refInfo?.from === from) {
        const col = colRef.column;
        value = String(col);
      } else {
        err = 'unsupported';
      }
    } else {
      const result = staticCell(expr, state);
      err = result ? null : 'unsupported';
      value =
        !result ||
        typeof result.value === 'string' ||
        typeof result.value === 'number' ||
        result.value === null
          ? ((result?.value as string | number | null | undefined) ?? null)
          : String(result.value);
    }
  }
  return { err, value };
}
