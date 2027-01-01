import { FAMILY_BY_MYSQL_TYPE, INTEGER_FAMILIES } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import {
  decimalFromValue,
  MAX_NARROW_PRECISION,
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
  return (
    infos.every((info) => {
      const family = FAMILY_BY_MYSQL_TYPE[info.type];
      return (
        family !== undefined &&
        (family === 'decimal' || INTEGER_FAMILIES.has(family))
      );
    }) && infos.some(isWideDecimal)
  );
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
  return value.coefficient * 10n ** BigInt(scale - value.scale);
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

export function decimalUnits(
  value: MysqlValue,
  argInfo: MysqlTypeInfo
): number | bigint | null {
  const scale = argInfo.scale ?? 0;
  if (argInfo.type === 'DECIMAL' && !isWideDecimal(argInfo)) {
    const num = convertNum(value);
    return num === null ? null : Math.round(num * 10 ** scale);
  }
  const exact = toExact(value, argInfo);
  return exact === null ? null : alignTo(exact, scale);
}

export function createDecimalTotal(argInfo: MysqlTypeInfo) {
  const precision = argInfo.precision ?? MAX_NARROW_PRECISION;
  const batchLimit = Math.floor(Number.MAX_SAFE_INTEGER / (10 ** precision - 1));
  let total = 0n;
  let subtotal = 0;
  let pending = 0;
  function apply(units: number | bigint, sign: 1 | -1): void {
    if (typeof units === 'bigint') {
      total += sign === 1 ? units : -units;
      return;
    }
    subtotal += sign * units;
    pending++;
    if (pending === batchLimit) {
      total += BigInt(subtotal);
      subtotal = 0;
      pending = 0;
    }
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

export function exactOperation(
  expr: Binary,
  state: CompileState,
  combine: (a: SQLDecimal, b: SQLDecimal) => MysqlValue
): GetValueResult {
  const leftInfo = getExprMysqlType(expr.left, state);
  const rightInfo = getExprMysqlType(expr.right, state);
  const left = numericOperandValue(expr.left, state, 'DOUBLE');
  const right = numericOperandValue(expr.right, state, 'DOUBLE');
  function apply(a: MysqlValue, b: MysqlValue): MysqlValue {
    const x = toExact(a, leftInfo);
    const y = toExact(b, rightInfo);
    return x === null || y === null ? null : combine(x, y);
  }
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
