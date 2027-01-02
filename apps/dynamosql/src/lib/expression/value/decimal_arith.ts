import { FAMILY_BY_MYSQL_TYPE, INTEGER_FAMILIES } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import {
  decimalFromValue,
  MAX_NARROW_PRECISION,
  powerOfTen,
} from '@/lib/helpers/exact_decimal';
import { convertBigInt, convertNum } from '@/lib/helpers/sql_conversion';
import { SQLDate } from '@/lib/types/sql_date';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import { SQLTime } from '@/lib/types/sql_time';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprMysqlType } from '../mysql_type';

import { numericOperandValue } from './leaf_values';

import type { ExprArgument } from '../collation';
import type { GetValueResult } from '../evaluate';
import type { MysqlTypeInfo } from '../mysql_type/mysql_type_expression';
import type { CompileState } from './types';
import type { Binary } from 'node-sql-parser/build/mysql';

const MAX_EXACT_PRECISION = 65;
const MAX_EXACT_SCALE = 30;

export function usesExactDecimal(
  left: ExprArgument,
  right: ExprArgument,
  state: CompileState
): boolean {
  const hasInterval = [left, right].some(
    (expr) => typeof expr === 'object' && 'type' in expr && expr.type === 'interval'
  );
  if (hasInterval) {
    return false;
  }
  const infos = [getExprMysqlType(left, state), getExprMysqlType(right, state)];
  return infos.every(isExactFamily) && infos.some(isWideDecimal);
}

export function usesExactRemainder(
  left: ExprArgument,
  right: ExprArgument,
  state: CompileState
): boolean {
  const infos = [getExprMysqlType(left, state), getExprMysqlType(right, state)];
  return infos.every(isExactFamily) && infos.some((info) => info.type === 'DECIMAL');
}

export function isExactFamily(info: MysqlTypeInfo): boolean {
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  return family !== undefined && (family === 'decimal' || INTEGER_FAMILIES.has(family));
}

export function usesExactArithmetic(
  expr: Binary,
  state: CompileState
): boolean {
  return (
    usesExactDecimal(expr.left, expr.right, state) ||
    isWideDecimal(getExprMysqlType(expr, state))
  );
}

export function isWideDecimal(info: MysqlTypeInfo): boolean {
  return (
    info.type === 'DECIMAL' &&
    (info.precision === undefined || info.precision > MAX_NARROW_PRECISION)
  );
}

export function alignTo(value: SQLDecimal, scale: number): bigint {
  if (scale === value.scale) {
    return value.coefficient;
  }
  return value.coefficient * powerOfTen(scale - value.scale);
}

export function compareDecimals(a: SQLDecimal, b: SQLDecimal): number {
  const scale = Math.max(a.scale, b.scale);
  const x = alignTo(a, scale);
  const y = alignTo(b, scale);
  return x === y ? 0 : x < y ? -1 : 1;
}

export function toExact(
  value: MysqlValue,
  info: MysqlTypeInfo
): SQLDecimal | null {
  if (value === null) {
    return null;
  }
  if (value instanceof SQLDecimal) {
    return value;
  }
  if (
    value instanceof SQLDate ||
    value instanceof SQLDateTime ||
    value instanceof SQLTime
  ) {
    return decimalFromValue(value, MAX_EXACT_PRECISION, value.getDecimals(), false);
  }
  if (info.type === 'DECIMAL') {
    return decimalFromValue(
      value,
      info.precision ?? MAX_EXACT_PRECISION,
      info.scale ?? MAX_EXACT_SCALE,
      false
    );
  }
  const integer = convertBigInt(value);
  return integer === null ? null : new SQLDecimal(integer, 0);
}

export function createUnitReader(
  argInfo: MysqlTypeInfo
): (value: MysqlValue) => number | bigint | null {
  const scale = argInfo.scale ?? 0;
  if (argInfo.type === 'DECIMAL' && !isWideDecimal(argInfo)) {
    return (value) => {
      const num = convertNum(value);
      return num === null ? null : Math.round(num * 10 ** scale);
    };
  }
  function exactUnits(value: MysqlValue): bigint | null {
    const exact = toExact(value, argInfo);
    return exact === null ? null : alignTo(exact, scale);
  }
  const family = FAMILY_BY_MYSQL_TYPE[argInfo.type];
  if (family === undefined || !INTEGER_FAMILIES.has(family)) {
    return exactUnits;
  }
  return (value) => {
    if (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value))) {
      return value;
    }
    const units = exactUnits(value);
    if (units === null) {
      return null;
    }
    const num = Number(units);
    return Number.isSafeInteger(num) ? num : units;
  };
}

export function createUnitTotal() {
  let total = 0n;
  let subtotal = 0;
  function apply(units: number | bigint, sign: 1 | -1): void {
    if (typeof units === 'bigint') {
      total += sign === 1 ? units : -units;
      return;
    }
    const next = subtotal + sign * units;
    if (Number.isSafeInteger(next)) {
      subtotal = next;
      return;
    }
    total += BigInt(subtotal) + BigInt(sign * units);
    subtotal = 0;
  }
  return {
    add(units: number | bigint) {
      apply(units, 1);
    },
    remove(units: number | bigint) {
      apply(units, -1);
    },
    result(): bigint {
      return total + BigInt(subtotal);
    },
  };
}

export function divideHalfAway(numerator: bigint, divisor: bigint): bigint {
  const magnitude = numerator < 0n ? -numerator : numerator;
  const quotient = magnitude / divisor;
  const rounded =
    (magnitude % divisor) * 2n >= divisor ? quotient + 1n : quotient;
  return numerator < 0n ? -rounded : rounded;
}

export function roundToPlaces(
  value: SQLDecimal,
  places: number,
  half: boolean
): SQLDecimal {
  if (places >= value.scale) {
    return value;
  }
  const magnitude =
    value.coefficient < 0n ? -value.coefficient : value.coefficient;
  if (places < -magnitude.toString().length) {
    return new SQLDecimal(0n, 0);
  }
  const divisor = 10n ** BigInt(value.scale - places);
  const units = half
    ? divideHalfAway(value.coefficient, divisor)
    : value.coefficient / divisor;
  return places >= 0
    ? new SQLDecimal(units, places)
    : new SQLDecimal(units * 10n ** BigInt(-places), 0);
}

export function decimalMean(
  total: bigint,
  count: number,
  argInfo: MysqlTypeInfo,
  resultInfo: MysqlTypeInfo
): MysqlValue {
  const argScale = argInfo.scale ?? 0;
  const resultScale = resultInfo.scale ?? 0;
  const numerator = total * 10n ** BigInt(resultScale - argScale);
  const mean = new SQLDecimal(
    divideHalfAway(numerator, BigInt(count)),
    resultScale
  );
  return isWideDecimal(resultInfo) ? mean : mean.toNumber();
}

export function divisionByZero(failOnZero: boolean): null {
  if (failOnZero) {
    throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
  }
  return null;
}

export function exactRemainder(
  a: SQLDecimal,
  b: SQLDecimal,
  failOnZero: boolean,
  resultInfo: MysqlTypeInfo
): MysqlValue {
  const scale = Math.max(a.scale, b.scale);
  const divisor = alignTo(b, scale);
  if (divisor === 0n) {
    return divisionByZero(failOnZero);
  }
  const remainder = new SQLDecimal(alignTo(a, scale) % divisor, scale);
  return isWideDecimal(resultInfo) ? remainder : remainder.toNumber();
}

export function exactOperation(
  leftExpr: ExprArgument,
  rightExpr: ExprArgument,
  state: CompileState,
  combine: (a: SQLDecimal, b: SQLDecimal) => MysqlValue
): GetValueResult {
  const leftInfo = getExprMysqlType(leftExpr, state);
  const rightInfo = getExprMysqlType(rightExpr, state);
  return pairOperation(leftExpr, rightExpr, state, (a, b) => {
    const x = toExact(a, leftInfo);
    const y = toExact(b, rightInfo);
    return x === null || y === null ? null : combine(x, y);
  });
}

export function pairOperation(
  leftExpr: ExprArgument,
  rightExpr: ExprArgument,
  state: CompileState,
  apply: (a: MysqlValue, b: MysqlValue) => MysqlValue
): GetValueResult {
  const left = numericOperandValue(leftExpr, state, 'DOUBLE');
  const right = numericOperandValue(rightExpr, state, 'DOUBLE');
  if (left.kind === 'static') {
    if (right.kind === 'static') {
      try {
        return { kind: 'static', value: apply(left.value, right.value) };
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
    return {
      kind: 'row',
      func: (runState, row) => apply(left.value, right.func(runState, row)),
    };
  }
  if (right.kind === 'static') {
    return {
      kind: 'row',
      func: (runState, row) => apply(left.func(runState, row), right.value),
    };
  }
  return {
    kind: 'row',
    func: (runState, row) =>
      apply(left.func(runState, row), right.func(runState, row)),
  };
}
