import { toBigInt } from '@/tools/safe_convert';

import { FIELD_FLAGS } from '../../constants/mysql';
import { Types } from '../../types';
import { SQLDate } from '../types/sql_date';
import { SQLDateTime } from '../types/sql_datetime';
import { SQLJson } from '../types/sql_json';
import { SQLTime } from '../types/sql_time';

import type { TypeCastOptions } from '../../session';
import type { FieldInfo } from '../../types';

export function typeCast(
  value: unknown,
  column: FieldInfo,
  options?: TypeCastOptions,
  timeZone?: string
): unknown {
  if (value === null || value === undefined) {
    return null;
  } else {
    switch (column.type) {
      case Types.NEWDECIMAL:
      case Types.DECIMAL:
        if (options?.decimalNumbers) {
          return _toNumber(value);
        } else if (
          typeof value === 'number' &&
          Number.isInteger(column.decimals) &&
          column.decimals >= 0 &&
          column.decimals <= 30
        ) {
          return value.toFixed(column.decimals);
        } else {
          return String(value);
        }
      case Types.TINY:
      case Types.SHORT:
      case Types.LONG:
      case Types.FLOAT:
      case Types.DOUBLE:
      case Types.INT24:
      case Types.YEAR:
        return _toNumber(value);
      case Types.BIT: {
        const bytes = Math.ceil(column.length / 8);
        const hex = BigInt(String(value))
          .toString(16)
          .padStart(bytes * 2, '0');
        return Buffer.from(hex.slice(hex.length - bytes * 2), 'hex');
      }
      case Types.LONGLONG:
        switch (options?.bigNumType ?? 'number') {
          case 'bigint':
            return toBigInt(value);
          case 'string':
            return String(value);
          case 'number|string': {
            const num = _toNumber(value);
            if (
              num > Number.MAX_SAFE_INTEGER ||
              num < Number.MIN_SAFE_INTEGER
            ) {
              return String(value);
            }
            return num;
          }
          case 'number':
            return _toNumber(value);
        }
        break;
      case Types.TIMESTAMP:
      case Types.DATETIME:
      case Types.DATE:
      case Types.NEWDATE:
        if (
          options?.dateStrings &&
          (value instanceof SQLDateTime || value instanceof SQLDate)
        ) {
          return value.toString({ timeZone });
        } else if (options?.dateStrings) {
          return String(value);
        } else if (value instanceof Date) {
          return value;
        } else if (value instanceof SQLDateTime || value instanceof SQLDate) {
          return value.toDate(timeZone);
        } else {
          return new Date(String(value));
        }
        break;
      case Types.TIME:
        if (value instanceof SQLTime) {
          return value.toString({ timeZone });
        } else {
          return String(value);
        }
      case Types.GEOMETRY:
        return String(value);
      case Types.VARCHAR:
      case Types.ENUM:
      case Types.SET:
      case Types.VAR_STRING:
      case Types.STRING:
        if (column.flags & FIELD_FLAGS.BINARY) {
          return Buffer.isBuffer(value) ? value : Buffer.from(String(value));
        } else {
          return String(value);
        }
        break;
      case Types.JSON:
        if (options?.jsonStrings) {
          if (value instanceof SQLJson) {
            return value.toString();
          } else if (typeof value === 'object') {
            return JSON.stringify(value);
          } else {
            return String(value);
          }
        } else if (value instanceof SQLJson) {
          return value.node;
        } else if (typeof value === 'object') {
          return value;
        } else {
          try {
            return JSON.parse(String(value)) as unknown;
          } catch {
            return String(value);
          }
        }
      case Types.TINY_BLOB:
      case Types.MEDIUM_BLOB:
      case Types.LONG_BLOB:
      case Types.BLOB:
        if (column.flags & FIELD_FLAGS.BINARY) {
          return Buffer.isBuffer(value) ? value : Buffer.from(String(value));
        } else {
          return String(value);
        }
      default:
      case Types.NULL:
        return null;
    }
  }
}
function _toNumber(value: unknown): number {
  if (typeof value === 'number') {
    return value;
  } else if (typeof value === 'string') {
    return parseFloat(value);
  } else {
    return parseFloat(String(value));
  }
}
