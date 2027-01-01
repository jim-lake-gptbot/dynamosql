import {
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_FAMILIES,
  NUMERIC_FAMILIES,
  TEMPORAL_FAMILIES,
} from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { getFunctionName } from '@/lib/helpers/ast_helper';
import { isCaseInsensitive, stringCompare } from '@/lib/helpers/collation';
import { jsonCompare } from '@/lib/helpers/json_compare';
import { TEXT_FAMILIES } from '@/lib/helpers/json_helper';
import { likeToRegExp } from '@/lib/helpers/like_helper';
import {
  convertBigInt,
  convertBooleanValue,
  convertDateTimeOrDate,
  numericConverter,
  convertString,
  convertTime,
  convertTruthValue,
} from '@/lib/helpers/sql_conversion';
import type { SQLDate } from '@/lib/types/sql_date';
import type { SQLDateTime } from '@/lib/types/sql_datetime';
import { SQLJson } from '@/lib/types/sql_json';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCollation } from '../collation';
import { isStrictWrite } from '../evaluate';
import { getExprMysqlType } from '../mysql_type';

import {
  alignTo,
  isWideDecimal,
  toExact,
  usesExactDecimal,
} from './decimal_arith';
import { getValue } from './get_value';
import { numericOperandValue } from './leaf_values';

import type { ExprArgument } from '../collation';
import type { GetValueResult } from '../evaluate';
import type { MysqlTypeInfo } from '../mysql_type/mysql_type_expression';
import type { CompileState, SyncGetValueResult } from './types';
import type {
  Binary,
  ConvertDataType,
  Unary,
  Values,
} from 'node-sql-parser/build/mysql';

type Compare = (a: MysqlValue, b: MysqlValue) => number | null;
type Family = (typeof FAMILY_BY_MYSQL_TYPE)[string];
type Apply = (left: MysqlValue, right: MysqlValue) => MysqlValue;

const COMPARE_FAMILY_BY_TYPE: Record<string, Family> = {
  ...FAMILY_BY_MYSQL_TYPE,
  FLOAT: 'double',
  ENUM: 'varchar',
  SET: 'varchar',
};

function familyOf(expr: ExprArgument, state: CompileState): Family | 'null' {
  const info = getExprMysqlType(expr, state);
  if (info.type === 'NULL') {
    return 'null';
  }
  const family = COMPARE_FAMILY_BY_TYPE[info.type];
  if (family === undefined) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  return family;
}

function toUTC(value: SQLDateTime | SQLDate): number {
  return value.getTime() + value.getFraction();
}

function sign(difference: number): number {
  return difference < 0 ? -1 : difference > 0 ? 1 : 0;
}

function chooseTemporalCompare(
  leftFamily: Family,
  rightFamily: Family,
  collation: ReturnType<typeof getExprCollation>,
  timeZone: string,
  timeColumnScale: number | undefined
): Compare {
  const leftTime = leftFamily === 'time';
  const rightTime = rightFamily === 'time';
  const leftDate = leftFamily === 'date' || leftFamily === 'datetime';
  const rightDate = rightFamily === 'date' || rightFamily === 'datetime';
  if ((leftTime || rightTime) && !leftDate && !rightDate) {
    if (leftTime && rightTime) {
      return (a, b) => {
        const left = convertTime({ value: a });
        const right = convertTime({ value: b });
        if (left === null || right === null) {
          return null;
        }
        return sign(left.getTime() - right.getTime());
      };
    }
    function compareAsText(a: MysqlValue, b: MysqlValue): number | null {
      const left = convertString({ value: a, timeZone });
      const right = convertString({ value: b, timeZone });
      return left === null || right === null
        ? null
        : stringCompare(left, right, collation);
    }
    if (timeColumnScale === undefined) {
      return compareAsText;
    }
    return (a, b) => {
      const left = convertTime({ value: a, decimals: timeColumnScale });
      const right = convertTime({ value: b, decimals: timeColumnScale });
      if (left === null || right === null) {
        return compareAsText(a, b);
      }
      return sign(left.getTime() - right.getTime());
    };
  }
  return (a, b) => {
    const left = convertDateTimeOrDate({ value: a, timeZone });
    const right = convertDateTimeOrDate({ value: b, timeZone });
    if (left === null || right === null) {
      return null;
    }
    return sign(toUTC(left) - toUTC(right));
  };
}

function _jsonNode(value: unknown): unknown {
  return value instanceof SQLJson ? value.node : value;
}

const TEXT_AS_DECIMAL: MysqlTypeInfo = { type: 'DECIMAL' };

export function chooseCompare(
  leftExpr: ExprArgument,
  rightExpr: ExprArgument,
  state: CompileState
): Compare {
  const leftFamily = familyOf(leftExpr, state);
  const rightFamily = familyOf(rightExpr, state);
  if (leftFamily === 'null' || rightFamily === 'null') {
    return () => null;
  }
  if (leftFamily === 'json' || rightFamily === 'json') {
    if (TEXT_FAMILIES.has(leftFamily) || TEXT_FAMILIES.has(rightFamily)) {
      getExprCollation([leftExpr, rightExpr], state);
    }
    function toBoolean(value: MysqlValue): boolean {
      return convertBooleanValue(value) === 1;
    }
    const toLeft = getExprMysqlType(leftExpr, state).isBoolean
      ? toBoolean
      : _jsonNode;
    const toRight = getExprMysqlType(rightExpr, state).isBoolean
      ? toBoolean
      : _jsonNode;
    return (a, b) => jsonCompare(toLeft(a), toRight(b));
  }
  if (INTEGER_FAMILIES.has(leftFamily) && INTEGER_FAMILIES.has(rightFamily)) {
    return (a, b) => {
      const left = convertBigInt(a);
      const right = convertBigInt(b);
      if (left === null || right === null) {
        return null;
      }
      return left === right ? 0 : left < right ? -1 : 1;
    };
  }
  const leftInfo = getExprMysqlType(leftExpr, state);
  const rightInfo = getExprMysqlType(rightExpr, state);
  const wideAgainstText =
    (isWideDecimal(leftInfo) && TEXT_FAMILIES.has(rightFamily)) ||
    (isWideDecimal(rightInfo) && TEXT_FAMILIES.has(leftFamily));
  if (usesExactDecimal(leftExpr, rightExpr, state) || wideAgainstText) {
    const leftExact = TEXT_FAMILIES.has(leftFamily) ? TEXT_AS_DECIMAL : leftInfo;
    const rightExact = TEXT_FAMILIES.has(rightFamily) ? TEXT_AS_DECIMAL : rightInfo;
    return (a, b) => {
      const left = toExact(a, leftExact);
      const right = toExact(b, rightExact);
      if (left === null || right === null) {
        return null;
      }
      const scale = Math.max(left.scale, right.scale);
      const x = alignTo(left, scale);
      const y = alignTo(right, scale);
      return x === y ? 0 : x < y ? -1 : 1;
    };
  }
  if (NUMERIC_FAMILIES.has(leftFamily) || NUMERIC_FAMILIES.has(rightFamily)) {
    const convertArg = numericConverter(isStrictWrite(state), 'DOUBLE');
    return (a, b) => {
      const left = convertArg(a);
      const right = convertArg(b);
      return left === null || right === null ? null : sign(left - right);
    };
  }
  const collation = getExprCollation([leftExpr, rightExpr], state);
  if (TEMPORAL_FAMILIES.has(leftFamily) || TEMPORAL_FAMILIES.has(rightFamily)) {
    const timeColumn =
      leftFamily === 'time' &&
      (leftExpr as { type?: string }).type === 'column_ref'
        ? leftExpr
        : rightFamily === 'time' &&
            (rightExpr as { type?: string }).type === 'column_ref'
          ? rightExpr
          : null;
    const timeColumnScale =
      timeColumn === null
        ? undefined
        : getExprMysqlType(timeColumn, state).scale;
    return chooseTemporalCompare(
      leftFamily,
      rightFamily,
      collation,
      state.session.timeZone,
      timeColumnScale
    );
  }
  return (a, b) => stringCompare(String(a), String(b), collation);
}

function compileOperands(
  expr: Binary,
  state: CompileState,
  apply: Apply,
  readOperand: (
    expr: unknown,
    state: CompileState
  ) => SyncGetValueResult = getValue
): GetValueResult {
  const left = readOperand(expr.left, state);
  const right = readOperand(expr.right, state);
  if (left.kind === 'static' && right.kind === 'static') {
    return { kind: 'static', value: apply(left.value, right.value) };
  }
  if (left.kind === 'static') {
    const leftValue = left.value;
    const rightFunc = right.kind === 'row' ? right.func : () => null;
    return {
      kind: 'row',
      func: (runState, row) => apply(leftValue, rightFunc(runState, row)),
    };
  }
  const leftFunc = left.func;
  if (right.kind === 'static') {
    const rightValue = right.value;
    return {
      kind: 'row',
      func: (runState, row) => apply(leftFunc(runState, row), rightValue),
    };
  }
  const rightFunc = right.func;
  return {
    kind: 'row',
    func: (runState, row) =>
      apply(leftFunc(runState, row), rightFunc(runState, row)),
  };
}

function operandReader(expr: Binary, state: CompileState): typeof getValue {
  const leftFamily = familyOf(expr.left, state);
  const rightFamily = familyOf(expr.right, state);
  const isNumeric =
    (leftFamily !== 'null' && NUMERIC_FAMILIES.has(leftFamily)) ||
    (rightFamily !== 'null' && NUMERIC_FAMILIES.has(rightFamily));
  return isNumeric
    ? (operand, operandState) =>
        numericOperandValue(operand, operandState, 'DOUBLE')
    : getValue;
}

function compileComparison(
  expr: Binary,
  state: CompileState,
  decide: (order: number) => number | null
): GetValueResult {
  const compare = chooseCompare(expr.left, expr.right, state);
  return compileOperands(
    expr,
    state,
    (left, right) => {
      if (left === null || right === null) {
        return null;
      }
      const order = compare(left, right);
      return order === null ? null : decide(order);
    },
    operandReader(expr, state)
  );
}

function rowElements(
  expr: Binary['left']
): (Binary['left'] | ConvertDataType | Values)[] | null {
  if (!('type' in expr)) {
    return null;
  }
  if (expr.type === 'expr_list') {
    return expr.value;
  }
  if (expr.type === 'function' && getFunctionName(expr.name) === 'ROW') {
    return expr.args?.value ?? null;
  }
  return null;
}

function compileRowComparison(
  expr: Binary,
  state: CompileState,
  operator: '=' | '<=>',
  negate: boolean
): GetValueResult {
  const leftList: (Binary['left'] | ConvertDataType | Values)[] = rowElements(
    expr.left
  ) ?? [expr.left];
  const rightList: (Binary['right'] | ConvertDataType | Values)[] = rowElements(
    expr.right
  ) ?? [expr.right];
  if (leftList.length !== rightList.length) {
    throw new SQLError({
      code: 'ER_OPERAND_COLUMNS',
      sqlMessage: `Operand should contain ${leftList.length} column(s)`,
    });
  }
  let conjunction: Binary | undefined;
  for (const [index, left] of leftList.entries()) {
    const right = rightList[index];
    if (
      !right ||
      ('type' in left &&
        (left.type === 'datatype' || left.type === 'values')) ||
      ('type' in right &&
        (right.type === 'datatype' || right.type === 'values'))
    ) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    const pair: Binary = { type: 'binary_expr', operator, left, right };
    conjunction = conjunction
      ? { type: 'binary_expr', operator: 'AND', left: conjunction, right: pair }
      : pair;
  }
  if (!conjunction) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const tree: Binary | Unary = negate
    ? { type: 'unary_expr', operator: 'NOT', expr: conjunction }
    : conjunction;
  return getValue(tree, state);
}

function isRowOperand(expr: Binary): boolean {
  return rowElements(expr.left) !== null || rowElements(expr.right) !== null;
}

export function equalsOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  if (isRowOperand(expr)) {
    return compileRowComparison(expr, state, '=', false);
  }
  return compileComparison(expr, state, (order) => (order === 0 ? 1 : 0));
}

export function notEqualsOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  if (isRowOperand(expr)) {
    return compileRowComparison(expr, state, '=', true);
  }
  return compileComparison(expr, state, (order) => (order === 0 ? 0 : 1));
}

export function lessOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileComparison(expr, state, (order) => (order < 0 ? 1 : 0));
}

export function lessEqualOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileComparison(expr, state, (order) => (order <= 0 ? 1 : 0));
}

export function greaterOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileComparison(expr, state, (order) => (order > 0 ? 1 : 0));
}

export function greaterEqualOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileComparison(expr, state, (order) => (order >= 0 ? 1 : 0));
}

export function nullSafeEqualsOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  if (isRowOperand(expr)) {
    return compileRowComparison(expr, state, '<=>', false);
  }
  const compare = chooseCompare(expr.left, expr.right, state);
  return compileOperands(
    expr,
    state,
    (left, right) => {
      if (left === null || right === null) {
        return left === right ? 1 : 0;
      }
      return compare(left, right) === 0 ? 1 : 0;
    },
    operandReader(expr, state)
  );
}

export function xorOperator(expr: Binary, state: CompileState): GetValueResult {
  return compileOperands(
    expr,
    state,
    (left, right) => {
      const leftTruth = convertTruthValue(left);
      const rightTruth = convertTruthValue(right);
      if (leftTruth === null || rightTruth === null) {
        return null;
      }
      return leftTruth === rightTruth ? 0 : 1;
    },
    (operand, operandState) =>
      numericOperandValue(operand, operandState, 'DOUBLE')
  );
}

export function likeOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileLike(expr, state, false);
}

export function notLikeOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileLike(expr, state, true);
}

function compileLike(
  expr: Binary,
  state: CompileState,
  negate: boolean
): GetValueResult {
  const caseInsensitive = isCaseInsensitive(
    getExprCollation([expr.left, expr.right], state)
  );
  const escape = 'escape' in expr.right ? expr.right.escape : undefined;
  let escapeChar: string | null = '\\';
  if (escape && escape.value.type !== 'null') {
    const text = escape.value.value;
    if (Array.from(text).length > 1) {
      throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['ESCAPE'] });
    }
    escapeChar = text === '' ? null : text;
  }
  const subject = getValue(expr.left, state);
  const pattern = getValue(expr.right, state);
  if (pattern.kind === 'static') {
    const regex =
      pattern.value === null
        ? null
        : likeToRegExp(String(pattern.value), caseInsensitive, escapeChar);
    if (subject.kind === 'static') {
      return {
        kind: 'static',
        value: matchLikeRegex(subject.value, regex, negate),
      };
    }
    const subjectFunc = subject.func;
    return {
      kind: 'row',
      func: (runState, row) =>
        matchLikeRegex(subjectFunc(runState, row), regex, negate),
    };
  }
  const patternFunc = pattern.func;
  const subjectFunc =
    subject.kind === 'row' ? subject.func : () => subject.value;
  return {
    kind: 'row',
    func: (runState, row) => {
      const subjectValue = subjectFunc(runState, row);
      const patternValue = patternFunc(runState, row);
      if (subjectValue === null || patternValue === null) {
        return null;
      }
      const regex = likeToRegExp(
        String(patternValue),
        caseInsensitive,
        escapeChar
      );
      return regex.test(String(subjectValue)) !== negate ? 1 : 0;
    },
  };
}

function matchLikeRegex(
  subjectValue: MysqlValue,
  regex: RegExp | null,
  negate: boolean
): MysqlValue {
  if (subjectValue === null || regex === null) {
    return null;
  }
  return regex.test(String(subjectValue)) !== negate ? 1 : 0;
}

function compileBetween(
  expr: Binary,
  state: CompileState,
  negate: boolean
): GetValueResult {
  const list = expr.right as { type?: string; value?: ExprArgument[] };
  if (
    list.type !== 'expr_list' ||
    !Array.isArray(list.value) ||
    list.value.length !== 2
  ) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const [minExpr, maxExpr] = list.value;
  if (minExpr === undefined || maxExpr === undefined) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const value = getValue(expr.left, state);
  const min = getValue(minExpr, state);
  const max = getValue(maxExpr, state);
  let partner: ExprArgument | undefined;
  let partnerRank = Infinity;
  for (const bound of [minExpr, maxExpr]) {
    const family = familyOf(bound, state);
    if (family === 'null') {
      continue;
    }
    const rank =
      family === 'json'
        ? 0
        : NUMERIC_FAMILIES.has(family)
          ? 1
          : TEMPORAL_FAMILIES.has(family)
            ? 2
            : 3;
    if (rank < partnerRank) {
      partner = bound;
      partnerRank = rank;
    }
  }
  const compare: Compare =
    partner === undefined
      ? () => null
      : chooseCompare(expr.left, partner, state);
  function between(v: MysqlValue, lo: MysqlValue, hi: MysqlValue): MysqlValue {
    if (v === null) {
      return null;
    }
    const low = lo === null ? null : compare(v, lo);
    const high = hi === null ? null : compare(v, hi);
    if ((low !== null && low < 0) || (high !== null && high > 0)) {
      return negate ? 1 : 0;
    }
    if (low === null || high === null) {
      return null;
    }
    return negate ? 0 : 1;
  }
  if (
    value.kind === 'static' &&
    min.kind === 'static' &&
    max.kind === 'static'
  ) {
    try {
      return {
        kind: 'static',
        value: between(value.value, min.value, max.value),
      };
    } catch (err) {
      if (!(err instanceof SQLError)) {
        throw err;
      }
      return {
        kind: 'row',
        func: () => {
          throw err;
        },
      };
    }
  }
  const valueFunc = value.kind === 'static' ? () => value.value : value.func;
  const minFunc = min.kind === 'static' ? () => min.value : min.func;
  const maxFunc = max.kind === 'static' ? () => max.value : max.func;
  return {
    kind: 'row',
    func: (runState, row) =>
      between(
        valueFunc(runState, row),
        minFunc(runState, row),
        maxFunc(runState, row)
      ),
  };
}

export function betweenOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileBetween(expr, state, false);
}

export function notBetweenOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileBetween(expr, state, true);
}
