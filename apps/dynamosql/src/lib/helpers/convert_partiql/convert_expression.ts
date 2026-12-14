import {
  COERCIBILITY,
  getExprCoercibility,
  getExprCollation,
} from '@/lib/expression/collation';
import type { ExprArgument } from '@/lib/expression/collation';
import { isSelectSubquery } from '@/lib/expression/evaluate';

import { isCaseInsensitive, isPadCollation } from '../collation';
import { staticCell } from '../run_value';

import { convertValueExpression, convertWhere } from './convert_where';

import type { ConvertWhereState, ConvertResult } from './convert_where';
import type { ExpressionValue, Binary } from 'node-sql-parser/build/mysql';

type ConvertFunc = (
  expr: ExpressionValue,
  state: ConvertWhereState
) => ConvertResult;

function constantFixup(func: ConvertFunc): ConvertFunc {
  return (expr: ExpressionValue, state: ConvertWhereState): ConvertResult => {
    const result = staticCell(expr, state);
    if (!result) {
      return func(expr, state);
    }
    return {
      err: null,
      value:
        typeof result.value === 'string' ||
        typeof result.value === 'number' ||
        typeof result.value === 'boolean' ||
        result.value === null
          ? result.value
          : String(result.value),
    };
  };
}

function and(expr: Binary, state: ConvertWhereState): ConvertResult {
  const left = convertWhere(expr.left, state);
  const right = convertWhere(expr.right, state);
  if (left.err === 'unsupported' && state.default_true) {
    left.err = null;
    left.value = 1;
  }
  if (right.err === 'unsupported' && state.default_true) {
    right.err = null;
    right.value = 1;
  }

  const err = left.err ?? right.err;
  let value: string | number | boolean | null;
  if (!left.value || !right.value) {
    value = 0;
  } else if (left.value === 1 && right.value === 1) {
    value = 1;
  } else if (right.value === 1) {
    value = left.value;
  } else if (left.value === 1) {
    value = right.value;
  } else {
    value = `(${left.value}) AND (${right.value})`;
  }
  return { err, value };
}

function or(expr: Binary, state: ConvertWhereState): ConvertResult {
  const left = convertWhere(expr.left, state);
  const right = convertWhere(expr.right, state);
  let err = left.err ?? right.err;
  let value: string | number | boolean | null;
  if (err === 'unsupported' && state.default_true) {
    value = 1;
    err = null;
  } else if (!left.value && !right.value) {
    value = 0;
  } else if (left.value === 1 || right.value === 1) {
    value = 1;
  } else if (!right.value) {
    value = left.value;
  } else if (!left.value) {
    value = right.value;
  } else {
    value = `(${left.value}) OR (${right.value})`;
  }
  return { err, value };
}

function _in(expr: Binary, state: ConvertWhereState): ConvertResult {
  const left = convertValueExpression(expr.left, state);
  let err: string | null = null;
  let value: string | number | boolean | null = null;
  if (left.err) {
    err = left.err;
  } else if (left.value === null) {
    value = null;
  } else if ('type' in expr.right && expr.right.type === 'expr_list') {
    const rightExpr = expr.right;
    const rightValue = rightExpr.value;
    if (!rightValue) {
      err = 'unsupported';
    } else {
      const count = rightValue.length;
      const list: (string | number | boolean | null)[] = [];
      for (let i = 0; i < count; i++) {
        const item = rightValue[i];
        if (!item) {
          continue;
        }
        if (isSelectSubquery(item)) {
          err = 'unsupported';
          break;
        }
        const right = convertValueExpression(item, state);
        if (right.err) {
          err = right.err;
          break;
        } else if (right.value === null) {
          value = null;
          break;
        } else {
          list.push(right.value);
        }
      }
      if (
        !err &&
        hasExplicitCaseInsensitiveCollation([expr.left, ...rightValue], state)
      ) {
        err = 'unsupported';
      }
      value ??= `${left.value} IN (${list.join(',')})`;
    }
  }
  return { err, value };
}

function _comparator(
  expr: Binary,
  state: ConvertWhereState,
  op: string
): ConvertResult {
  const left = convertValueExpression(expr.left, state);
  const right = convertValueExpression(expr.right, state);
  const err = left.err ?? right.err;
  if (
    !err &&
    hasExplicitCaseInsensitiveCollation([expr.left, expr.right], state)
  ) {
    return unsupported();
  }
  const value = `${left.value} ${op} ${right.value}`;
  return { err, value };
}

function nullSafeEqual(expr: Binary, state: ConvertWhereState): ConvertResult {
  const left = convertValueExpression(expr.left, state);
  const right = convertValueExpression(expr.right, state);
  const err = left.err ?? right.err;
  if (
    !err &&
    hasExplicitCaseInsensitiveCollation([expr.left, expr.right], state)
  ) {
    return unsupported();
  }
  let value: string | null = null;
  if (!err) {
    const leftIsConstant = staticCell(expr.left, state) !== null;
    const rightIsConstant = staticCell(expr.right, state) !== null;
    if (left.value === null) {
      value = `(${right.value} IS NULL OR ${right.value} IS MISSING)`;
    } else if (right.value === null) {
      value = `(${left.value} IS NULL OR ${left.value} IS MISSING)`;
    } else if (leftIsConstant || rightIsConstant) {
      value = `(${left.value} = ${right.value})`;
    } else {
      value = `((${left.value} = ${right.value}) OR ((${left.value} IS NULL OR ${left.value} IS MISSING) AND (${right.value} IS NULL OR ${right.value} IS MISSING)))`;
    }
  }
  return { err, value };
}

function hasExplicitCaseInsensitiveCollation(
  operands: ExprArgument[],
  state: ConvertWhereState
): boolean {
  const collation = getExprCollation(operands, state);
  return (
    getExprCoercibility(operands, state) === COERCIBILITY.EXPLICIT &&
    (isCaseInsensitive(collation) || isPadCollation(collation))
  );
}

function equal(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _comparator(expr, state, '=');
}

function notEqual(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _comparator(expr, state, '!=');
}

function gt(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _comparator(expr, state, '>');
}

function lt(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _comparator(expr, state, '<');
}

function gte(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _comparator(expr, state, '>=');
}

function lte(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _comparator(expr, state, '<=');
}

function is(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _is(expr, state, 'IS');
}

function isNot(expr: Binary, state: ConvertWhereState): ConvertResult {
  return _is(expr, state, 'IS NOT');
}

function _is(
  expr: Binary,
  state: ConvertWhereState,
  op: string
): ConvertResult {
  const isTruthTest = 'type' in expr.right && expr.right.type === 'bool';
  const isBareColumn = 'type' in expr.left && expr.left.type === 'column_ref';
  if (isTruthTest && isBareColumn) {
    return { err: 'unsupported', value: null };
  }
  const left = isTruthTest
    ? convertWhere(expr.left, { ...state, default_true: false })
    : convertValueExpression(expr.left, state);
  let right: string | undefined;
  let err = left.err;
  if (!err) {
    const rightExpr = expr.right;
    if ('type' in rightExpr && rightExpr.type === 'null') {
      right = 'NULL';
    } else if (
      'type' in rightExpr &&
      rightExpr.type === 'origin' &&
      String(rightExpr.value).toUpperCase() === 'UNKNOWN'
    ) {
      right = 'NULL';
    } else if (
      'type' in rightExpr &&
      rightExpr.type === 'bool' &&
      'value' in rightExpr &&
      rightExpr.value
    ) {
      right = 'TRUE';
    } else if (
      'type' in rightExpr &&
      rightExpr.type === 'bool' &&
      'value' in rightExpr &&
      !rightExpr.value
    ) {
      right = 'FALSE';
    } else {
      err = 'syntax_err';
    }
  }
  const value =
    op === 'IS' && right === 'NULL'
      ? `(${left.value} IS NULL OR ${left.value} IS MISSING)`
      : `${left.value} ${op} ${right}`;
  return { err, value };
}

function not(expr: ExpressionValue, state: ConvertWhereState): ConvertResult {
  if (!('type' in expr) || expr.type !== 'unary_expr') {
    return { err: 'syntax_err', value: null };
  }
  const result = convertWhere(expr.expr, { ...state, default_true: false });
  if (!result.err) {
    result.value = 'NOT ' + result.value;
  }
  return result;
}

function minus(expr: ExpressionValue, state: ConvertWhereState): ConvertResult {
  if (!('type' in expr) || expr.type !== 'unary_expr') {
    return { err: 'syntax_err', value: null };
  }
  const result = convertValueExpression(expr.expr, state);
  if (!result.err) {
    result.value = '-' + result.value;
  }
  return result;
}

function unsupported(): ConvertResult {
  return { err: 'unsupported', value: null };
}

const _equal = constantFixup(equal as ConvertFunc);
const _notEqual = constantFixup(notEqual as ConvertFunc);
const _nullSafeEqual = constantFixup(nullSafeEqual as ConvertFunc);
const _gt = constantFixup(gt as ConvertFunc);
const _lt = constantFixup(lt as ConvertFunc);
const _gte = constantFixup(gte as ConvertFunc);
const _lte = constantFixup(lte as ConvertFunc);
const _and = constantFixup(and as ConvertFunc);
const _or = constantFixup(or as ConvertFunc);
const _inOp = constantFixup(_in as ConvertFunc);
const _isOp = constantFixup(is as ConvertFunc);
const _isNotOp = constantFixup(isNot as ConvertFunc);
const _between = constantFixup(unsupported);
const _not = constantFixup(not);
const _minus = constantFixup(minus);

export default {
  '=': _equal,
  '<=>': _nullSafeEqual,
  '!=': _notEqual,
  '<>': _notEqual,
  '>': _gt,
  '<': _lt,
  '>=': _gte,
  '<=': _lte,
  and: _and,
  or: _or,
  in: _inOp,
  is: _isOp,
  'is not': _isNotOp,
  between: _between,
  not: _not,
  '!': _not,
  '-': _minus,
} as Record<string, ConvertFunc | undefined>;
