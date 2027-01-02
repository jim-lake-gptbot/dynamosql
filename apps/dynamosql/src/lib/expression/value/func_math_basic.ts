import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import {
  convertBigInt,
  convertNum,
  numericConverter,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import type { MysqlValue } from '@/lib/types/value_type';

import { isStrictWrite } from '../evaluate';
import { getExprMysqlType } from '../mysql_type';

import {
  exactOperation,
  exactRemainder,
  isWideDecimal,
  roundToPlaces,
  toExact,
  usesExactRemainder,
} from './decimal_arith';
import { getValue } from './get_value';
import { numericOperandValue } from './leaf_values';

import type { GetValueResult } from '../evaluate';
import type {
  CompileState,
  FunctionHandler,
  SyncGetValueResult,
} from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;
const BIGINT_SHIFT_LIMIT = 20;

function foldStatic(compute: () => MysqlValue): GetValueResult {
  try {
    return { kind: 'static', value: compute() };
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

function compileUnary<T>(
  operand: SyncGetValueResult,
  convert: (value: MysqlValue | undefined) => T | null,
  compute: (value: T) => MysqlValue
): GetValueResult {
  if (operand.kind === 'static') {
    const value = convert(operand.value);
    if (value === null) {
      return { kind: 'static', value: null };
    }
    return foldStatic(() => compute(value));
  }
  const { func } = operand;
  return {
    kind: 'row',
    func: (runState, row) => {
      const value = convert(func(runState, row));
      return value === null ? null : compute(value);
    },
  };
}

function compileBinary<A, B>(
  left: SyncGetValueResult,
  right: SyncGetValueResult,
  convertLeft: (value: MysqlValue | undefined) => A | null,
  convertRight: (value: MysqlValue | undefined) => B | null,
  compute: (a: A, b: B) => MysqlValue
): GetValueResult {
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      if (b === null) {
        return { kind: 'static', value: null };
      }
      return foldStatic(() => compute(a, b));
    }
    const { func: rightFunc } = right;
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(rightFunc(runState, row));
        return b === null ? null : compute(a, b);
      },
    };
  }
  const { func: leftFunc } = left;
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(leftFunc(runState, row));
        return a === null ? null : compute(a, b);
      },
    };
  }
  const { func: rightFunc } = right;
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(leftFunc(runState, row));
      const b = convertRight(rightFunc(runState, row));
      return a === null || b === null ? null : compute(a, b);
    },
  };
}

function numericUnary(
  expr: FunctionExpr,
  state: CompileState,
  compute: (value: number) => MysqlValue
): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  return compileUnary(getValue(expr.args.value[0], state), convertNum, compute);
}

function checkedDouble(value: number): number {
  if (!Number.isFinite(value)) {
    throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
  }
  return value;
}

function divisionByZero(failOnZero: boolean): null {
  if (failOnZero) {
    throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
  }
  return null;
}

function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction !== 0.5) {
    return fraction < 0.5 ? floor : floor + 1;
  }
  return floor % 2 === 0 ? floor : floor + 1;
}

function absHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const info = getExprMysqlType(expr, state);
  const argInfo = getExprMysqlType(expr.args.value[0], state);
  const operand = numericOperandValue(expr.args.value[0], state, 'DOUBLE');
  if (isWideDecimal(argInfo)) {
    return compileUnary(
      operand,
      (value) => toExact(value ?? null, argInfo),
      (exact: SQLDecimal) =>
        new SQLDecimal(
          exact.coefficient < 0n ? -exact.coefficient : exact.coefficient,
          exact.scale
        )
    );
  }
  if (info.type === 'BIGINT') {
    const max = info.unsigned ? UINT64_MAX : INT64_MAX;
    return compileUnary(operand, convertBigInt, (value: bigint) => {
      const magnitude = value < 0n ? -value : value;
      if (magnitude > max) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return magnitude;
    });
  }
  return compileUnary(
    operand,
    numericConverter(isStrictWrite(state), 'DOUBLE'),
    Math.abs
  );
}

function compileIntegerRounding(
  expr: FunctionExpr,
  state: CompileState,
  direction: 'floor' | 'ceil'
): GetValueResult {
  assertArgCount(expr, 1);
  const info = getExprMysqlType(expr, state);
  const argInfo = getExprMysqlType(expr.args.value[0], state);
  const operand = getValue(expr.args.value[0], state);
  if (isWideDecimal(argInfo)) {
    return compileUnary(
      operand,
      (value) => toExact(value ?? null, argInfo),
      (exact: SQLDecimal) => {
        const divisor = 10n ** BigInt(exact.scale);
        const quotient = exact.coefficient / divisor;
        const hasFraction = exact.coefficient % divisor !== 0n;
        const isNegative = exact.coefficient < 0n;
        const needsAdjust =
          hasFraction && (direction === 'floor' ? isNegative : !isNegative);
        const integer = needsAdjust
          ? quotient + (direction === 'floor' ? -1n : 1n)
          : quotient;
        if (info.type === 'BIGINT') {
          return integer;
        }
        return new SQLDecimal(integer, 0);
      }
    );
  }
  function roundTo(value: number): number {
    return direction === 'floor' ? Math.floor(value) : Math.ceil(value);
  }
  if (info.type !== 'BIGINT') {
    return compileUnary(operand, convertNum, roundTo);
  }
  if (argInfo.type === 'DECIMAL') {
    return compileUnary(operand, convertNum, (value: number) =>
      BigInt(roundTo(value))
    );
  }
  return compileUnary(operand, convertBigInt, (value: bigint) => value);
}

function roundHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1, 2);
  const info = getExprMysqlType(expr, state);
  const operand = getValue(expr.args.value[0], state);
  const digits: SyncGetValueResult =
    expr.args.value.length === 2
      ? getValue(expr.args.value[1], state)
      : { kind: 'static', value: 0 };
  if (info.type === 'BIGINT') {
    const min = info.unsigned ? 0n : INT64_MIN;
    const max = info.unsigned ? UINT64_MAX : INT64_MAX;
    return compileBinary(
      operand,
      digits,
      convertBigInt,
      convertNum,
      (value: bigint, rawPlaces: number) => {
        const places = Math.round(rawPlaces);
        if (places >= 0) {
          return value;
        }
        const factor = 10n ** BigInt(Math.min(-places, BIGINT_SHIFT_LIMIT));
        const magnitude = value < 0n ? -value : value;
        const remainder = magnitude % factor;
        const half = remainder * 2n >= factor ? factor : 0n;
        const rounded = magnitude - remainder + half;
        const result = value < 0n ? -rounded : rounded;
        if (result < min || result > max) {
          throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
        }
        return result;
      }
    );
  }
  const argInfo = getExprMysqlType(expr.args.value[0], state);
  if (isWideDecimal(argInfo)) {
    return compileBinary(
      operand,
      digits,
      (value) => toExact(value ?? null, argInfo),
      convertNum,
      (value: SQLDecimal, rawPlaces: number) => {
        const rounded = roundToPlaces(value, Math.round(rawPlaces), true);
        return isWideDecimal(info) ? rounded : rounded.toNumber();
      }
    );
  }
  if (info.type === 'DECIMAL') {
    const scale = info.scale ?? 0;
    return compileBinary(
      operand,
      digits,
      convertNum,
      convertNum,
      (value: number, rawPlaces: number) => {
        const places = Math.round(rawPlaces);
        if (places >= 0) {
          return roundDecimalText(value, Math.min(places, scale));
        }
        const factor = 10 ** -places;
        if (!Number.isFinite(factor)) {
          return 0;
        }
        return Math.sign(value) * Math.round(Math.abs(value) / factor) * factor;
      }
    );
  }
  return compileBinary(
    operand,
    digits,
    convertNum,
    convertNum,
    (value: number, rawPlaces: number) => {
      const places = Math.round(rawPlaces);
      if (places >= 0) {
        const factor = 10 ** places;
        const scaled = value * factor;
        return Number.isFinite(scaled) ? roundHalfEven(scaled) / factor : value;
      }
      const factor = 10 ** -places;
      return Number.isFinite(factor)
        ? roundHalfEven(value / factor) * factor
        : 0;
    }
  );
}

function modHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2);
  const info = getExprMysqlType(expr, state);
  const failOnZero = isStrictWrite(state);
  const [leftExpr, rightExpr] = expr.args.value;
  if (usesExactRemainder(leftExpr, rightExpr, state)) {
    return exactOperation(leftExpr, rightExpr, state, (a, b) =>
      exactRemainder(a, b, failOnZero, info)
    );
  }
  const left = getValue(leftExpr, state);
  const right = getValue(rightExpr, state);
  if (info.type === 'BIGINT') {
    return compileBinary(
      left,
      right,
      convertBigInt,
      convertBigInt,
      (dividend: bigint, divisor: bigint) =>
        divisor === 0n ? divisionByZero(failOnZero) : dividend % divisor
    );
  }
  if (info.type === 'DECIMAL') {
    const scale = info.scale ?? 0;
    return compileBinary(
      left,
      right,
      convertNum,
      convertNum,
      (dividend: number, divisor: number) =>
        divisor === 0
          ? divisionByZero(failOnZero)
          : roundDecimalText(dividend % divisor, scale)
    );
  }
  return compileBinary(
    left,
    right,
    convertNum,
    convertNum,
    (dividend: number, divisor: number) =>
      divisor === 0 ? divisionByZero(failOnZero) : dividend % divisor
  );
}

function powHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2);
  getExprMysqlType(expr, state);
  const left = getValue(expr.args.value[0], state);
  const right = getValue(expr.args.value[1], state);
  return compileBinary(left, right, convertNum, convertNum, (base, exponent) =>
    checkedDouble(Math.pow(base, exponent))
  );
}

export const MathBasicFunctions: Record<string, FunctionHandler> = {
  abs: absHandler,
  ceil: (expr, state) => compileIntegerRounding(expr, state, 'ceil'),
  ceiling: (expr, state) => compileIntegerRounding(expr, state, 'ceil'),
  floor: (expr, state) => compileIntegerRounding(expr, state, 'floor'),
  round: roundHandler,
  mod: modHandler,
  pow: powHandler,
  power: powHandler,
  sqrt: (expr, state) =>
    numericUnary(expr, state, (value) => (value < 0 ? null : Math.sqrt(value))),
  sign: (expr, state) => numericUnary(expr, state, Math.sign),
  pi: (expr, state) => {
    assertArgCount(expr, 0);
    getExprMysqlType(expr, state);
    return { kind: 'static', value: Math.PI };
  },
  degrees: (expr, state) =>
    numericUnary(expr, state, (value) =>
      checkedDouble((value * 180) / Math.PI)
    ),
  radians: (expr, state) =>
    numericUnary(expr, state, (value) =>
      checkedDouble((value * Math.PI) / 180)
    ),
  exp: (expr, state) =>
    numericUnary(expr, state, (value) => checkedDouble(Math.exp(value))),
};
