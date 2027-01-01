import { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';
import { foldString } from '@/lib/helpers/collation';
import {
  decimalFromValue,
  MAX_NARROW_PRECISION,
} from '@/lib/helpers/exact_decimal';
import {
  convertDate,
  convertDateTime,
  convertTime,
} from '@/lib/helpers/sql_conversion';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import { SQLJson } from '@/lib/types/sql_json';
import { SQLTime } from '@/lib/types/sql_time';
import type { MysqlType } from '@/lib/types/value_type';

import type { CellValue, ColumnDef } from '../index';

export interface CellConvertFlags {
  strict: boolean;
  singleRow: boolean;
  ignore: boolean;
  timeZone: string;
}

interface NumericParts {
  negative: boolean;
  digits: string;
  exponent: number;
  complete: boolean;
}

const INT_RANGE = {
  TINYINT: [-128n, 127n],
  BOOL: [-128n, 127n],
  BOOLEAN: [-128n, 127n],
  SMALLINT: [-32768n, 32767n],
  MEDIUMINT: [-8388608n, 8388607n],
  INT: [-2147483648n, 2147483647n],
  INTEGER: [-2147483648n, 2147483647n],
  BIGINT: [-(2n ** 63n), 2n ** 63n - 1n],
} as const;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const OVERFLOW_DIGITS = 80;
const OVERFLOW = 10n ** BigInt(OVERFLOW_DIGITS);
const FLOAT_MAX = 3.4028234663852886e38;
const TIMESTAMP_MIN_SECONDS = 1;
const TIMESTAMP_MAX_SECONDS = 2147483647;
const DATETIME_MAX_SECONDS = 253402300799;
export const NON_STRING_TYPES = new Set<MysqlType>([
  'TINYINT',
  'BOOL',
  'BOOLEAN',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'INTEGER',
  'BIGINT',
  'YEAR',
  'TIMESTAMP',
  'DATETIME',
  'DATE',
  'TIME',
  'DECIMAL',
  'NUMERIC',
  'DOUBLE',
  'FLOAT',
  'REAL',
  'JSON',
  'NULL',
]);
const NUMERIC_PREFIX = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?/;

export function cellConvert(
  result: CellValue,
  column: ColumnDef,
  flags: CellConvertFlags
): CellValue {
  let value = result;
  const strict = flags.strict && !flags.ignore;
  const { mysqlType } = column;
  if (value === null && !column.nullable) {
    if (flags.ignore || (!flags.strict && !flags.singleRow)) {
      value = !NON_STRING_TYPES.has(mysqlType)
        ? ''
        : mysqlType === 'JSON'
          ? 'null'
          : 0;
    } else {
      throw new SQLError({ err: 'ER_BAD_NULL_ERROR' });
    }
  }
  if (value === null) {
    return null;
  }
  switch (mysqlType) {
    case 'TINYINT':
    case 'BOOL':
    case 'BOOLEAN':
    case 'SMALLINT':
    case 'MEDIUMINT':
    case 'INT':
    case 'INTEGER':
    case 'BIGINT': {
      if (value instanceof SQLJson) {
        const node = value.node;
        if (typeof node === 'number') {
          value = node;
        } else if (typeof node === 'boolean') {
          value = node ? 1 : 0;
        } else if (typeof node === 'string') {
          value = node;
        }
      }
      const [signedMin, signedMax] = INT_RANGE[mysqlType];
      const min = column.unsigned ? 0n : signedMin;
      const max = column.unsigned ? signedMax * 2n + 1n : signedMax;
      if (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= Number(min) &&
        value <= Number(max)
      ) {
        return value || 0;
      }
      const n = _clampInteger(
        _scaledInteger(value, 0, strict, 'WARN_DATA_TRUNCATED'),
        min,
        max,
        strict
      );
      const small = n >= -MAX_SAFE_BIG && n <= MAX_SAFE_BIG;
      return small ? Number(n) : n;
    }
    case 'DATE': {
      return convertDate({ value, timeZone: flags.timeZone });
    }
    case 'DATETIME':
    case 'TIMESTAMP': {
      const fsp = column.fsp ?? 0;
      const dateTime = convertDateTime({
        value,
        decimals: fsp,
        timeZone: flags.timeZone,
      });
      if (dateTime === null || !(dateTime instanceof SQLDateTime)) {
        return dateTime;
      }
      const seconds = dateTime.getTime();
      const inRange =
        mysqlType === 'TIMESTAMP'
          ? seconds >= TIMESTAMP_MIN_SECONDS && seconds <= TIMESTAMP_MAX_SECONDS
          : seconds <= DATETIME_MAX_SECONDS;
      if (inRange) {
        return dateTime;
      }
      if (!strict) {
        return null;
      }
      throw new SQLError({
        code:
          mysqlType === 'TIMESTAMP'
            ? 'ER_TRUNCATED_WRONG_VALUE'
            : 'ER_DATETIME_FUNCTION_OVERFLOW',
      });
    }
    case 'TIME': {
      const fsp = column.fsp ?? 0;
      if (
        (typeof value === 'string' || Buffer.isBuffer(value)) &&
        String(value).trim() === ''
      ) {
        return new SQLTime({ time: 0, decimals: fsp });
      }
      const time = convertTime({
        value,
        decimals: fsp,
        timeZone: flags.timeZone,
        strict,
      });
      if (time === null) {
        if (value instanceof SQLJson) {
          return null;
        }
        if (strict) {
          throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE' });
        }
        return new SQLTime({ time: 0, decimals: fsp });
      }
      return time;
    }
    case 'DECIMAL':
    case 'NUMERIC': {
      if (value instanceof SQLJson) {
        const node = value.node;
        if (typeof node === 'number') {
          value = node;
        } else if (typeof node === 'boolean') {
          value = node ? 1 : 0;
        } else if (typeof node === 'string') {
          value = node.trim();
        }
      }
      const precision = column.precision ?? 10;
      const scale = column.scale ?? 0;
      const signedParts = column.unsigned ? _numericParts(String(value)) : null;
      if (signedParts?.negative && signedParts.digits !== '') {
        if (strict) {
          throw new SQLError({ err: 'ER_WARN_DATA_OUT_OF_RANGE' });
        }
        return precision > MAX_NARROW_PRECISION ? new SQLDecimal(0n, scale) : 0;
      }
      if (precision > MAX_NARROW_PRECISION) {
        return decimalFromValue(value, precision, scale, strict);
      }
      if (
        typeof value === 'number' &&
        Math.abs(value) < 10 ** (precision - scale)
      ) {
        const text = String(value);
        const dot = text.indexOf('.');
        if (
          !text.includes('e') &&
          (dot < 0 || text.length - dot - 1 <= scale)
        ) {
          return value || 0;
        }
      }
      const max = 10n ** BigInt(precision) - 1n;
      const n = _clampInteger(
        _scaledInteger(
          value,
          scale,
          strict,
          'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD'
        ),
        -max,
        max,
        strict
      );
      return Number(`${n}e-${scale}`);
    }
    case 'DOUBLE':
    case 'FLOAT':
    case 'REAL': {
      if (value instanceof SQLJson) {
        const node = value.node;
        if (typeof node === 'boolean') {
          value = node ? 1 : 0;
        } else if (node === '') {
          value = 0;
        } else if (typeof node !== 'number' && typeof node !== 'string') {
          return 0;
        }
      }
      let double: number;
      if (typeof value === 'number') {
        double = value;
      } else {
        const jsonText =
          value instanceof SQLJson && typeof value.node === 'string'
            ? value.node
            : undefined;
        const parts = _numericParts(jsonText ?? String(value));
        const truncatedErr =
          jsonText === undefined
            ? 'WARN_DATA_TRUNCATED'
            : 'ER_INVALID_JSON_VALUE_FOR_CAST';
        if (!parts) {
          if (strict) {
            throw new SQLError({ err: truncatedErr });
          }
          return value instanceof SQLJson ? 0 : column.nullable ? null : 0;
        }
        if (!parts.complete && strict) {
          throw new SQLError({ err: truncatedErr });
        }
        const { negative, digits, exponent } = parts;
        const text = `${negative ? '-' : ''}${digits || '0'}e${exponent}`;
        double = Number(text);
        if (!Number.isFinite(double)) {
          double = negative ? -Number.MAX_VALUE : Number.MAX_VALUE;
          if (strict) {
            throw new SQLError({ err: 'ER_WARN_DATA_OUT_OF_RANGE' });
          }
        }
      }
      if (mysqlType !== 'FLOAT') {
        return double;
      }
      const single = Math.fround(double);
      if (Number.isFinite(single)) {
        return single;
      }
      if (strict) {
        throw new SQLError({ err: 'ER_WARN_DATA_OUT_OF_RANGE' });
      }
      return double < 0 ? -FLOAT_MAX : FLOAT_MAX;
    }
    case 'JSON': {
      if (value instanceof SQLJson) {
        return value;
      }
      if (typeof value !== 'string' && !Buffer.isBuffer(value)) {
        throw new SQLError({ err: 'ER_INVALID_JSON_TEXT' });
      }
      try {
        const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
        return new SQLJson(JSON.parse(text));
      } catch {
        throw new SQLError({ err: 'ER_INVALID_JSON_TEXT' });
      }
    }
    case 'YEAR': {
      if (!_numericParts(String(value))) {
        if (strict) {
          throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' });
        }
        return 0;
      }
      const year = _scaledInteger(value, 0, strict, 'WARN_DATA_TRUNCATED');
      const isTwoDigit =
        year >= 0n &&
        year < 100n &&
        (year > 0n || typeof value === 'string' || value instanceof SQLJson);
      if (isTwoDigit) {
        return Number(year) + (year < 70n ? 2000 : 1900);
      }
      if (year === 0n || (year >= 1901n && year <= 2155n)) {
        return Number(year);
      }
      if (strict) {
        throw new SQLError({ err: 'ER_WARN_DATA_OUT_OF_RANGE' });
      }
      return 0;
    }
    case 'BIT': {
      const bitCount = typeof column.length === 'number' ? column.length : 1;
      const maxBits = 2n ** BigInt(bitCount) - 1n;
      let bits: bigint;
      if (typeof value === 'string' || value instanceof SQLJson) {
        bits = BigInt(`0x${Buffer.from(String(value)).toString('hex') || '0'}`);
      } else if (Buffer.isBuffer(value)) {
        bits = BigInt(`0x${value.toString('hex') || '0'}`);
      } else {
        bits = _scaledInteger(value, 0, strict, 'WARN_DATA_TRUNCATED');
      }
      if (bits >= 0n && bits <= maxBits) {
        return bits <= MAX_SAFE_BIG ? Number(bits) : bits;
      }
      if (strict) {
        throw new SQLError({ err: 'ER_DATA_TOO_LONG' });
      }
      return maxBits <= MAX_SAFE_BIG ? Number(maxBits) : maxBits;
    }
    case 'ENUM': {
      const members = column.members ?? [];
      const collation = column.collation ?? COLLATIONS.UTF8MB4_0900_AI_CI;
      const text = (
        Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
      ).replace(/ +$/, '');
      const isRawNumber =
        typeof value === 'number' || typeof value === 'bigint';
      if (!isRawNumber) {
        const folded = foldString(text, collation);
        const match = members.find(
          (member) => foldString(member, collation) === folded
        );
        if (match !== undefined) {
          return match;
        }
      }
      let position: number | null = null;
      if (typeof value === 'number') {
        position = Math.trunc(value);
      } else if (typeof value === 'bigint') {
        position = Number(value);
      } else if (/^\s*\d+\s*$/.test(text)) {
        position = Number(text);
      }
      const byPosition = position === null ? undefined : members[position - 1];
      if (byPosition !== undefined) {
        return byPosition;
      }
      if (strict) {
        throw new SQLError({ err: 'WARN_DATA_TRUNCATED' });
      }
      return '';
    }
    case 'SET': {
      const members = column.members ?? [];
      const collation = column.collation ?? COLLATIONS.UTF8MB4_0900_AI_CI;
      const picked = new Set<number>();
      let bitmask: number | null = null;
      if (typeof value === 'number') {
        bitmask = Math.trunc(value);
      } else if (typeof value === 'bigint') {
        bitmask = Number(value);
      }
      if (bitmask === null) {
        const text = Buffer.isBuffer(value)
          ? value.toString('utf8')
          : String(value);
        const parts = text === '' ? [] : text.split(',');
        const indices = parts.map((part) => {
          const folded = foldString(part.replace(/ +$/, ''), collation);
          return members.findIndex(
            (member) => foldString(member, collation) === folded
          );
        });
        if (indices.every((index) => index >= 0)) {
          for (const index of indices) {
            picked.add(index);
          }
        } else if (/^\d+$/.test(text)) {
          bitmask = Number(text);
        } else {
          for (const index of indices) {
            if (index >= 0) {
              picked.add(index);
            }
          }
          if (strict) {
            throw new SQLError({ err: 'WARN_DATA_TRUNCATED' });
          }
        }
      }
      if (bitmask !== null) {
        let mask = bitmask;
        const limit = 2 ** members.length;
        if (mask < 0 || mask >= limit) {
          if (strict) {
            throw new SQLError({ err: 'WARN_DATA_TRUNCATED' });
          }
          // MySQL saturates out-of-double-range values to BIGINT before masking
          mask = Number.isSafeInteger(mask)
            ? ((mask % limit) + limit) % limit
            : Number(
                (((mask > 0 ? 2n ** 63n - 1n : -(2n ** 63n)) % BigInt(limit)) +
                  BigInt(limit)) %
                  BigInt(limit)
              );
        }
        members.forEach((_member, index) => {
          if (Math.floor(mask / 2 ** index) % 2 === 1) {
            picked.add(index);
          }
        });
      }
      return members.filter((_member, index) => picked.has(index)).join(',');
    }
    case 'NULL':
      return value;
    case 'BINARY': {
      const { length } = column;
      if (typeof length !== 'number') {
        return value;
      }
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      if (bytes.length > length) {
        if (strict && bytes.subarray(length).some((byte) => byte !== 0)) {
          throw new SQLError({ err: 'ER_DATA_TOO_LONG' });
        }
        return bytes.subarray(0, length);
      }
      return Buffer.concat([bytes, Buffer.alloc(length - bytes.length)]);
    }
    default: {
      const { length } = column;
      if (value instanceof SQLJson) {
        value = String(value);
      }
      const isNumeric = typeof value === 'number' || typeof value === 'bigint';
      if (typeof length !== 'number') {
        return isNumeric ? String(value) : value;
      }
      const isChar = mysqlType === 'CHAR';
      let text = String(value);
      if (text.length <= length) {
        if (!isChar || !text.endsWith(' ')) {
          return isNumeric ? text : value;
        }
        return text.trimEnd();
      }
      if (strict && text.slice(length).trimEnd() !== '') {
        throw new SQLError({ err: 'ER_DATA_TOO_LONG' });
      }
      text = text.slice(0, length);
      return isChar ? text.trimEnd() : text;
    }
  }
}

function _numericParts(text: string): NumericParts | null {
  const [prefix = '', sign = '', int = '', frac = '', exp] =
    NUMERIC_PREFIX.exec(text) ?? [];
  if (int === '' && frac === '') {
    return null;
  }
  return {
    negative: sign === '-',
    digits: (int + frac).replace(/^0+/, ''),
    exponent: (exp ? Number(exp) : 0) - frac.length,
    complete: text.slice(prefix.length).trim() === '',
  };
}

function _scaledInteger(
  value: unknown,
  scale: number,
  strict: boolean,
  incompleteErr: string
): bigint {
  if (typeof value === 'bigint' && scale === 0) {
    return value;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    if (Number.isNaN(value)) {
      if (strict) {
        throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' });
      }
      return 0n;
    }
    return value > 0 ? OVERFLOW : -OVERFLOW;
  }
  const parts = _numericParts(String(value));
  if (!parts) {
    if (strict) {
      throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' });
    }
    return 0n;
  }
  if (!parts.complete && strict) {
    throw new SQLError({ err: incompleteErr });
  }
  const { negative, digits, exponent } = parts;
  if (digits === '') {
    return 0n;
  }
  const shift = exponent + scale;
  let magnitude: bigint;
  if (digits.length + shift > OVERFLOW_DIGITS) {
    magnitude = OVERFLOW;
  } else if (shift >= 0) {
    magnitude = BigInt(digits + '0'.repeat(shift));
  } else {
    const kept = digits.length + shift;
    const roundUp = digits.charCodeAt(kept) >= 53 ? 1n : 0n;
    magnitude = kept < 0 ? 0n : BigInt(digits.slice(0, kept) || '0') + roundUp;
  }
  return negative ? -magnitude : magnitude;
}

function _clampInteger(
  n: bigint,
  min: bigint,
  max: bigint,
  strict: boolean
): bigint {
  if (n >= min && n <= max) {
    return n;
  }
  if (strict) {
    throw new SQLError({ err: 'ER_WARN_DATA_OUT_OF_RANGE' });
  }
  return n < min ? min : max;
}
