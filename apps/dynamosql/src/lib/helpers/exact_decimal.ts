import { SQLError } from '@/error';

import { SQLDate } from '../types/sql_date';
import { SQLDateTime } from '../types/sql_datetime';
import { SQLDecimal } from '../types/sql_decimal';
import { SQLTime } from '../types/sql_time';

import { convertNum } from './sql_conversion';

import type { MysqlValue } from '../types/value_type';


export const MAX_NARROW_PRECISION = 15;

const MAX_EXPONENT = 400;
const DECIMAL_PREFIX = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?/;
const POWERS_OF_TEN: bigint[] = Array.from(
  { length: 101 },
  (_, exponent) => 10n ** BigInt(exponent)
);

export function powerOfTen(exponent: number): bigint {
  return POWERS_OF_TEN[exponent] ?? 10n ** BigInt(exponent);
}

export function exactCoefficient(
  value: MysqlValue,
  precision: number,
  scale: number
): bigint {
  if (value instanceof SQLDecimal && value.scale === scale) {
    const limit = powerOfTen(precision) - 1n;
    if (value.coefficient <= limit && value.coefficient >= -limit) {
      return value.coefficient;
    }
  }
  return decimalFromValue(value, precision, scale, false).coefficient;
}

export function decimalFromValue(
  value: MysqlValue,
  precision: number,
  scale: number,
  strict: boolean
): SQLDecimal {
  if (
    typeof value === 'number' &&
    precision <= MAX_NARROW_PRECISION &&
    scale <= precision
  ) {
    const units = Math.round(value * 10 ** scale);
    const isExact =
      Number.isSafeInteger(units) &&
      Math.abs(units) < 10 ** precision &&
      units / 10 ** scale === value;
    if (isExact) {
      return new SQLDecimal(BigInt(units), scale);
    }
  }
  const isExactText =
    value instanceof SQLDecimal ||
    typeof value === 'string' ||
    typeof value === 'bigint';
  let text: string;
  if (
    value instanceof SQLDate ||
    value instanceof SQLDateTime ||
    value instanceof SQLTime
  ) {
    const formatted = value.toString({ decimals: value.getDecimals() });
    const digits = formatted.replaceAll(/[^\d.]/g, '');
    text = formatted.startsWith('-') ? `-${digits}` : digits;
  } else {
    text = isExactText ? String(value) : String(convertNum(value) ?? 0);
  }
  const match = DECIMAL_PREFIX.exec(text);
  const hasDigits = match !== null && /\d/.test(`${match[2]}${match[3] ?? ''}`);
  if (!match || !hasDigits) {
    if (strict) {
      throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' });
    }
    return new SQLDecimal(0n, scale);
  }
  const [, sign = '', whole = '', fraction = '', exp = '0'] = match;
  const complete = text.slice(match[0].length).trim() === '';
  if (strict && !complete) {
    throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' });
  }
  const exponent = Math.min(MAX_EXPONENT, Math.max(-MAX_EXPONENT, Number(exp)));
  const sourceScale = Math.max(fraction.length - exponent, 0);
  const digits = BigInt(`${whole}${fraction}`);
  const sourceUnits =
    fraction.length - exponent < 0
      ? digits * 10n ** BigInt(exponent - fraction.length)
      : digits;
  let coefficient = sign === '-' ? -sourceUnits : sourceUnits;
  if (scale >= sourceScale) {
    coefficient *= 10n ** BigInt(scale - sourceScale);
  } else {
    const divisor = 10n ** BigInt(sourceScale - scale);
    const quotient = coefficient / divisor;
    const remainder = coefficient % divisor;
    const awayFromZero =
      (remainder < 0n ? -remainder : remainder) * 2n >= divisor;
    coefficient = awayFromZero
      ? quotient + (coefficient < 0n ? -1n : 1n)
      : quotient;
  }
  const limit = 10n ** BigInt(precision) - 1n;
  if (coefficient > limit || coefficient < -limit) {
    if (strict) {
      throw new SQLError({ err: 'ER_WARN_DATA_OUT_OF_RANGE' });
    }
    coefficient = coefficient < 0n ? -limit : limit;
  }
  return new SQLDecimal(coefficient, scale);
}
