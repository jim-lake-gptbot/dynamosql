import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { normalizeFloat } from '@/lib/helpers/column_type_helper';
import {
  decimalFromValue,
  MAX_NARROW_PRECISION,
} from '@/lib/helpers/exact_decimal';
import { compileJsonText, TEXT_FAMILIES } from '@/lib/helpers/json_helper';
import {
  convertBigInt,
  convertDate,
  convertDateTime,
  convertNum,
  convertString,
  convertTime,
  NUMERIC_STRING,
  numericConverter,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import { SQLJson } from '@/lib/types/sql_json';
import type { MysqlValue } from '@/lib/types/value_type';

import { isStrictWrite } from '../evaluate';
import {
  getExprMysqlType,
  getUsingCharset,
} from '../mysql_type/mysql_type_expression';

import { roundToPlaces } from './decimal_arith';
import { compileNode } from './func_json_common';
import { bytesOf } from './func_string_encoding';
import { getValue } from './get_value';
import { numericOperandValue } from './leaf_values';

import type { ExprArgument } from '../collation';
import type { GetValueResult } from '../evaluate';
import type { CastTarget } from '../mysql_type/mysql_type_expression';
import type { CompileState } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

export interface CastNode {
  type: 'cast';
  expr: unknown;
  target: CastTarget[];
}

const INT_MIN = -9223372036854775808n;
const INT_MAX = 9223372036854775807n;
const UINT_MAX = 18446744073709551615n;
const MAX_FSP = 6;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

export function castHandler(
  expr: CastNode,
  state: CompileState
): GetValueResult {
  const info = getExprMysqlType(expr, state);
  const target = expr.target[0] && normalizeFloat(expr.target[0]);
  const operandInfo = getExprMysqlType(expr.expr, state);
  const operandFamily = FAMILY_BY_MYSQL_TYPE[operandInfo.type];
  const timeZone = state.session.timeZone;
  const fsp = target?.length ?? 0;
  let convert: (value: MysqlValue) => MysqlValue;
  const isTextOperand =
    operandFamily !== undefined && TEXT_FAMILIES.has(operandFamily);
  switch (info.type) {
    case 'BIGINT': {
      const unsigned = info.unsigned === true;
      function wrap(exact: bigint, top: bigint): bigint {
        const clamped = exact < INT_MIN ? INT_MIN : exact > top ? top : exact;
        return unsigned
          ? BigInt.asUintN(64, clamped)
          : BigInt.asIntN(64, clamped);
      }
      const overflow = unsigned ? UINT_MAX : INT_MAX;
      if (operandFamily !== undefined && TEXT_FAMILIES.has(operandFamily)) {
        const checkNumeric = numericConverter(
          isStrictWrite(state),
          'INTEGER',
          true
        );
        convert = (value) => {
          if (value === null) {
            return null;
          }
          checkNumeric(value);
          const exact = convertBigInt(String(value).trim());
          return exact === null ? null : wrap(exact, UINT_MAX);
        };
      } else if (
        operandFamily === 'int' ||
        operandFamily === 'bigint' ||
        operandFamily === 'year' ||
        operandFamily === 'bool'
      ) {
        convert = (value) => {
          const exact = convertBigInt(value);
          return exact === null
            ? null
            : wrap(exact > UINT_MAX ? overflow : exact, UINT_MAX);
        };
      } else {
        const isDouble = operandInfo.type === 'DOUBLE';
        const isJson = operandFamily === 'json';
        const top = isDouble || !unsigned ? INT_MAX : UINT_MAX;
        convert = (value) => {
          if (value === null) {
            return null;
          }
          if (
            isJson &&
            value instanceof SQLJson &&
            typeof value.node === 'string'
          ) {
            const exact = convertBigInt(value.node.trim());
            return exact === null ? null : wrap(exact, UINT_MAX);
          }
          if (value instanceof SQLDecimal) {
            return wrap(roundToPlaces(value, 0, true).coefficient, top);
          }
          const num = convertNum(value) ?? 0;
          if (isDouble && num < -9223372036854775808) {
            throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
          }
          const magnitude = Math.abs(num);
          const floor = Math.floor(magnitude);
          const isHalfToEven =
            (isDouble || isJson) && magnitude - floor === 0.5;
          const roundedMagnitude = isHalfToEven
            ? floor + (floor % 2)
            : Math.round(magnitude);
          return wrap(BigInt(Math.sign(num) * roundedMagnitude), top);
        };
      }
      break;
    }
    case 'DECIMAL': {
      const scale = info.scale ?? 0;
      const precision = info.precision ?? 0;
      const limit =
        Math.pow(10, (info.precision ?? 0) - scale) - Math.pow(10, -scale);
      const strict = isStrictWrite(state);
      convert = (value) => {
        if (value === null) {
          return null;
        }
        if (precision > MAX_NARROW_PRECISION) {
          return decimalFromValue(value, precision, scale, strict);
        }
        if (value instanceof SQLDecimal) {
          return decimalFromValue(value, precision, scale, strict).toNumber();
        }
        const text = typeof value === 'string' ? value.trim() : '';
        const isNumericText = text !== '' && NUMERIC_STRING.test(text);
        const parsed = isNumericText ? Number(text) : (convertNum(value) ?? 0);
        const num = isNumericText || Number.isFinite(parsed) ? parsed : 0;
        const rounded = roundDecimalText(num, scale);
        const clamped = Math.min(Math.max(rounded, -limit), limit);
        if (strict && clamped !== rounded) {
          const isPlainDigits = isNumericText && !/e/i.test(text);
          const integerDigits = text.match(/^[+-]?(\d*)/)?.[1]?.length ?? 0;
          const isWide = isPlainDigits
            ? integerDigits >= 82
            : Math.abs(num) >= 1e81;
          const err = isWide
            ? 'ER_TRUNCATED_WRONG_VALUE'
            : 'ER_WARN_DATA_OUT_OF_RANGE';
          throw new SQLError({ err });
        }
        return clamped;
      };
      break;
    }
    case 'FLOAT':
    case 'DOUBLE': {
      const isFloat = info.type === 'FLOAT';
      const convertNumber = numericConverter(
        isStrictWrite(state) && isTextOperand,
        'DOUBLE'
      );
      convert = (value) => {
        if (value === null) {
          return null;
        }
        const num = convertNumber(value) ?? 0;
        if (!isFloat) {
          return num;
        }
        const single = Math.fround(num);
        if (!Number.isFinite(single)) {
          throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
        }
        return Number(single.toPrecision(6));
      };
      break;
    }
    case 'YEAR': {
      const isText =
        operandFamily !== undefined && TEXT_FAMILIES.has(operandFamily);
      convert = (value) => {
        if (value === null) {
          return null;
        }
        const num = isText
          ? Math.trunc(parseFloat(String(value).trim()))
          : Math.round(convertNum(value) ?? 0);
        if (Number.isNaN(num)) {
          return null;
        }
        if (num >= 0 && num <= 99 && (isText || num > 0)) {
          return num >= 70 ? 1900 + num : 2000 + num;
        }
        if (num === 0 || (num >= 1901 && num <= 2155)) {
          return num;
        }
        return null;
      };
      break;
    }
    case 'VARBINARY': {
      const bytesLength = target?.length;
      const toBytes = bytesOf(expr.expr as ExprArgument, state);
      convert = (value) => {
        const bytes = toBytes(value);
        if (bytes === null || bytesLength === undefined) {
          return bytes;
        }
        const padded = Buffer.alloc(bytesLength);
        bytes.copy(padded, 0, 0, bytesLength);
        return padded;
      };
      break;
    }
    case 'VARCHAR':
    case 'LONGTEXT': {
      const length = info.type === 'VARCHAR' ? target?.length : undefined;
      const toBytes = bytesOf(expr.expr as ExprArgument, state);
      const toText: (value: MysqlValue) => string | null =
        operandFamily === 'binary'
          ? (value) => {
              const bytes = toBytes(value);
              try {
                return bytes === null ? null : STRICT_UTF8.decode(bytes);
              } catch {
                return null;
              }
            }
          : (value) => convertString({ value, timeZone });
      convert = (value) => {
        const text = toText(value);
        if (text === null || length === undefined) {
          return text;
        }
        return Array.from(text).slice(0, length).join('');
      };
      break;
    }
    case 'DATE':
      convert = (value) => convertDate({ value, timeZone });
      break;
    case 'DATETIME':
    case 'TIME': {
      if (fsp > MAX_FSP) {
        throw new SQLError({
          err: 'ER_TOO_BIG_PRECISION',
          args: [fsp, 'CAST'],
        });
      }
      convert =
        info.type === 'DATETIME'
          ? (value) => convertDateTime({ value, decimals: fsp, timeZone })
          : (value) => convertTime({ value, decimals: fsp });
      break;
    }
    case 'JSON': {
      if (operandFamily === 'json' || operandInfo.type === 'NULL') {
        convert = (value) => value;
      } else {
        const toNode =
          operandFamily !== undefined && TEXT_FAMILIES.has(operandFamily)
            ? compileJsonText(operandInfo, 'cast_as_json', 1)
            : compileNode(operandInfo, timeZone);
        convert = (value) =>
          value === null ? null : new SQLJson(toNode(value));
      }
      break;
    }
    default:
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const castLabel =
    info.type === 'BIGINT'
      ? 'INTEGER'
      : info.type === 'DECIMAL'
        ? 'DECIMAL'
        : info.type === 'DOUBLE'
          ? 'DOUBLE'
          : undefined;
  const operand =
    info.type === 'JSON' ||
    info.type === 'VARCHAR' ||
    info.type === 'LONGTEXT' ||
    info.type === 'VARBINARY' ||
    info.type === 'DATE' ||
    info.type === 'DATETIME' ||
    info.type === 'TIME'
      ? getValue(expr.expr, state)
      : numericOperandValue(expr.expr, state, castLabel);
  if (operand.kind === 'static') {
    try {
      return { kind: 'static', value: convert(operand.value) };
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
  return { kind: 'row', func: (runState, row) => convert(func(runState, row)) };
}

export function convertHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  const args = expr.args?.value ?? [];
  if (args.length === 1) {
    return convertUsingHandler(args[0], state);
  }
  assertArgCount(expr, 2);
  const [valueArg, typeArg] = args;
  const cast: CastNode = {
    type: 'cast',
    expr: valueArg,
    target: [typeArg as CastTarget],
  };
  return castHandler(cast, state);
}

function convertUsingHandler(
  operandExpr: unknown,
  state: CompileState
): GetValueResult {
  const charset = getUsingCharset(operandExpr);
  const operand = getValue(operandExpr, state);
  const convert = usingConverter(
    charset,
    state.session.timeZone,
    operandExpr,
    state
  );
  if (operand.kind === 'static') {
    return { kind: 'static', value: convert(operand.value) };
  }
  const { func } = operand;
  return { kind: 'row', func: (runState, row) => convert(func(runState, row)) };
}

function usingConverter(
  charset: string,
  timeZone: string,
  operandExpr: unknown,
  state: CompileState
): (value: MysqlValue) => MysqlValue {
  if (charset === 'BINARY') {
    return bytesOf(operandExpr as ExprArgument, state);
  }
  return (value) => {
    const text = convertString({ value, timeZone });
    if (text === null || charset !== 'ASCII') {
      return text;
    }
    return text.replaceAll(/[^\x00-\x7f]/gu, '?');
  };
}
