import { SQLError } from '@/error';
import {
  convertBigInt,
  convertNum,
  convertTruthValue,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import type { MysqlValue } from '@/lib/types/value_type';

import { isStrictWrite } from '../evaluate';
import { getExprMysqlType } from '../mysql_type';

import { castHandler } from './cast';
import { isWideDecimal, toExact } from './decimal_arith';
import { getValue } from './get_value';
import { bitIntegerConverter, numericOperandValue } from './leaf_values';

import type { GetValueResult } from '../evaluate';
import type { CastNode } from './cast';
import type { CompileState } from './types';
import type { Binary, Unary } from 'node-sql-parser/build/mysql';

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

type IsTest = (value: MysqlValue) => boolean;

function isTestFor(expr: Binary): IsTest {
  const { right } = expr;
  if (
    'type' in right &&
    (right.type === 'null' ||
      (right.type === 'origin' &&
        String(right.value).toUpperCase() === 'UNKNOWN'))
  ) {
    return (value) => value === null;
  }
  if ('type' in right && right.type === 'bool' && 'value' in right) {
    const expected = right.value ? 1 : 0;
    return (value) => convertTruthValue(value) === expected;
  }
  throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
}

function compileIs(
  expr: Binary,
  state: CompileState,
  matched: 0 | 1
): GetValueResult {
  const test = isTestFor(expr);
  const isTruthTest = 'type' in expr.right && expr.right.type === 'bool';
  const operand = numericOperandValue(
    expr.left,
    state,
    isTruthTest ? 'DOUBLE' : undefined
  );
  if (operand.kind === 'static') {
    return {
      kind: 'static',
      value: test(operand.value) ? matched : 1 - matched,
    };
  }
  const { func } = operand;
  return {
    kind: 'row',
    func: (runState, row) =>
      test(func(runState, row)) ? matched : 1 - matched,
  };
}

export function isOperator(expr: Binary, state: CompileState): GetValueResult {
  return compileIs(expr, state, 1);
}

export function isNotOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return compileIs(expr, state, 0);
}

function notHandler(expr: Unary, state: CompileState): GetValueResult {
  const operand = numericOperandValue(expr.expr, state, 'DOUBLE');
  if (operand.kind === 'static') {
    const truth = convertTruthValue(operand.value);
    return { kind: 'static', value: truth === null ? null : truth ? 0 : 1 };
  }
  const { func } = operand;
  return {
    kind: 'row',
    func: (runState, row) => {
      const truth = convertTruthValue(func(runState, row));
      return truth === null ? null : truth ? 0 : 1;
    },
  };
}

function negateHandler(expr: Unary, state: CompileState): GetValueResult {
  const info = getExprMysqlType(expr, state);
  if (isWideDecimal(info)) {
    const operandInfo = getExprMysqlType(expr.expr, state);
    function negateExact(value: MysqlValue): MysqlValue {
      const exact = toExact(value, operandInfo);
      return exact === null
        ? null
        : new SQLDecimal(-exact.coefficient, exact.scale);
    }
    const operand = getValue(expr.expr, state);
    if (operand.kind === 'static') {
      return { kind: 'static', value: negateExact(operand.value) };
    }
    return {
      kind: 'row',
      func: (runState, row) => negateExact(operand.func(runState, row)),
    };
  }
  let negate: (value: MysqlValue) => MysqlValue;
  if (info.type === 'BIGINT') {
    negate = (value) => {
      const big = convertBigInt(value);
      if (big === null) {
        return null;
      }
      const result = -big;
      if (result < INT64_MIN || result > INT64_MAX) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return result;
    };
  } else {
    const scale = info.type === 'DECIMAL' ? info.scale : undefined;
    negate = (value) => {
      const num = convertNum(value);
      if (num === null) {
        return null;
      }
      return scale === undefined ? -num : roundDecimalText(-num, scale);
    };
  }
  const operand = numericOperandValue(expr.expr, state, 'DOUBLE');
  if (operand.kind === 'static') {
    try {
      return { kind: 'static', value: negate(operand.value) };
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
  const { func } = operand;
  return { kind: 'row', func: (runState, row) => negate(func(runState, row)) };
}

function bitwiseInvertHandler(
  expr: Unary,
  state: CompileState
): GetValueResult {
  const convert = bitIntegerConverter(
    getExprMysqlType(expr.expr, state).type,
    isStrictWrite(state)
  );
  const operand = numericOperandValue(expr.expr, state, 'INTEGER');
  if (operand.kind === 'static') {
    const value = convert(operand.value);
    return {
      kind: 'static',
      value: value === null ? null : BigInt.asUintN(64, ~value),
    };
  }
  const { func } = operand;
  return {
    kind: 'row',
    func: (runState, row) => {
      const value = convert(func(runState, row));
      return value === null ? null : BigInt.asUintN(64, ~value);
    },
  };
}

export function unaryHandler(expr: Unary, state: CompileState): GetValueResult {
  switch (String(expr.operator).toUpperCase()) {
    case 'NOT':
    case '!':
      return notHandler(expr, state);
    case 'NOT EXISTS': {
      const operand = getValue(expr.expr, state);
      if (operand.kind !== 'static') {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      return { kind: 'static', value: operand.value ? 0 : 1 };
    }
    case '-':
      return negateHandler(expr, state);
    case '+':
      return getValue(expr.expr, state);
    case '~':
      return bitwiseInvertHandler(expr, state);
    case 'BINARY':
      return castHandler(
        {
          type: 'cast',
          keyword: 'cast',
          expr: expr.expr,
          symbol: 'as',
          target: [{ dataType: 'BINARY' }],
        } as CastNode,
        state
      );
    default:
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
}
