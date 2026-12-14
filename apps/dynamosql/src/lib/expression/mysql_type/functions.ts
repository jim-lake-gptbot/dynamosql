import {
  EXACT_FAMILIES,
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_FAMILIES,
  INTEGER_RANK,
  MAX_DECIMAL_PRECISION,
  MAX_DECIMAL_SCALE,
  MAX_JSON_BYTES,
  MAX_LONGBLOB_BYTES,
  NUMERIC_FAMILIES,
  NUMERIC_TEXT_TYPES,
  STRING_FAMILIES,
  TEMPORAL_FAMILIES,
} from '@/constants/mysql_type';
import type { Family } from '@/constants/mysql_type';
import { MAX_PACKET_BYTES, MAX_STRING_BYTES } from '@/constants/string_limits';
import {
  concatPartLength,
  decimalPrecision,
  integerDigits,
  integerInfo,
  mergeTypes,
  widestIntegerType,
} from '@/lib/helpers/merge_types';
import { isParsableDateTimeString } from '@/lib/helpers/sql_conversion';
import {
  strToDateLiteralFormat,
  strToDateShape,
  tokenizeStrToDateFormat,
} from '@/lib/helpers/str_to_date';
import type { MysqlType } from '@/lib/types/value_type';

import {
  binaryLiteralAsNumber,
  getExprMysqlType,
  intervalArithmeticType,
  isBinaryLiteral,
  isNullLiteral,
  targetMysqlType,
} from './mysql_type_expression';
import { MiscRules } from './rules_misc';
import { StringARules } from './rules_string_a';
import { StringBRules } from './rules_string_b';
import { ValuesRules } from './rules_values';

import type { EvaluationState } from '../evaluate';
import type { CastTarget, MysqlTypeInfo } from './mysql_type_expression';
import type { Interval } from 'node-sql-parser/build/mysql';

export type FunctionRule = (
  args: unknown[],
  state: EvaluationState,
  returning?: CastTarget
) => MysqlTypeInfo | null;

const NULLIF_RESULT: Record<Family, MysqlType> = {
  int: 'INT',
  bigint: 'BIGINT',
  year: 'VARCHAR',
  bool: 'TINYINT',
  decimal: 'DECIMAL',
  double: 'DOUBLE',
  char: 'CHAR',
  varchar: 'VARCHAR',
  binary: 'VARCHAR',
  text: 'TEXT',
  json: 'JSON',
  date: 'VARCHAR',
  datetime: 'VARCHAR',
  time: 'VARCHAR',
};

function familyOf(expr: unknown, state: EvaluationState): Family | undefined {
  const info = getExprMysqlType(expr, state);
  return FAMILY_BY_MYSQL_TYPE[info.type];
}

function familiesOf(args: unknown[], state: EvaluationState): Family[] | null {
  const families = args.map((arg) => familyOf(arg, state));
  return families.every((f): f is Family => f !== undefined) ? families : null;
}

function preserveNumericRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo {
  if (isNullLiteral(args[0])) {
    return { type: 'DOUBLE' };
  }
  const info = getExprMysqlType(args[0], state);
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (family === 'decimal') {
    return { type: 'DECIMAL', precision: info.precision, scale: info.scale };
  }
  if (family && INTEGER_FAMILIES.has(family)) {
    return integerInfo(info.length, info.unsigned);
  }
  return { type: 'DOUBLE', unsigned: info.unsigned };
}

function absRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  if (isBinaryLiteral(args[0])) {
    const literal = args[0] as { type: string };
    const unsigned = literal.type === 'bit_string' ? undefined : true;
    return { type: 'DOUBLE', unsigned };
  }
  const family = familyOf(args[0], state);
  if (family && TEMPORAL_FAMILIES.has(family)) {
    return getExprMysqlType(
      { type: 'unary_expr', operator: '-', expr: args[0] },
      state
    );
  }
  return preserveNumericRule(args, state);
}

function roundRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  if (isNullLiteral(args[0])) {
    return { type: 'DOUBLE' };
  }
  const info = preserveNumericRule(args, state);
  if (INTEGER_RANK.includes(info.type)) {
    return { type: 'BIGINT', length: 21 };
  }
  return reducedScaleInfo(info, args[1], 1);
}

function reducedScaleInfo(
  info: MysqlTypeInfo,
  digits: unknown,
  carryDigits: number
): MysqlTypeInfo {
  const literal = digits as { type?: string; value?: unknown } | undefined;
  const isLiteralDigits =
    literal === undefined ||
    literal.type === 'number' ||
    isNullLiteral(literal);
  if (
    info.type !== 'DECIMAL' ||
    info.precision === undefined ||
    info.scale === undefined ||
    !isLiteralDigits
  ) {
    return info;
  }
  const target = Math.max(Math.round(Number(literal?.value ?? 0)), 0);
  if (target >= info.scale) {
    return info;
  }
  return {
    type: 'DECIMAL',
    precision: info.precision - info.scale + carryDigits + target,
    scale: target,
  };
}

function integerResultRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo | null {
  if (isNullLiteral(args[0])) {
    return { type: 'DOUBLE' };
  }
  const info = getExprMysqlType(args[0], state);
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (!family) {
    return null;
  }
  if (family === 'decimal' && info.precision !== undefined) {
    const scale = info.scale ?? 0;
    const precision = info.precision - scale + (scale > 0 ? 1 : 0);
    if (precision > MAX_BIGINT_DIGITS) {
      return { type: 'DECIMAL', precision, scale: 0 };
    }
  }
  return { type: EXACT_FAMILIES.has(family) ? 'BIGINT' : 'DOUBLE', length: 21 };
}

const MAX_BIGINT_DIGITS = 18;

function coalesceRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo | null {
  const infos = args
    .filter((arg) => !isNullLiteral(arg))
    .map((arg) => bareTextWire(arg, getExprMysqlType(arg, state)));
  return mergeTypes(infos);
}

function bareTextWire(arg: unknown, info: MysqlTypeInfo): MysqlTypeInfo {
  const isBareColumn = (arg as { type?: string }).type === 'column_ref';
  if (isBareColumn && FAMILY_BY_MYSQL_TYPE[info.type] === 'text') {
    return { ...info, wireType: 'TEXT' };
  }
  return info;
}

const SUM_PRECISION_INCREMENT = 22;

export const aggregateRules: Record<string, FunctionRule> = {
  count: bigintRule(21),
  sum: (args, state) => {
    if (isNullLiteral(args[0])) {
      return { type: 'DOUBLE' };
    }
    const raw = getExprMysqlType(args[0], state);
    const info = binaryLiteralAsNumber(args[0], raw);
    const family = FAMILY_BY_MYSQL_TYPE[info.type];
    if (!family) {
      return null;
    }
    if (!EXACT_FAMILIES.has(family)) {
      return { type: 'DOUBLE' };
    }
    const precision = isBinaryLiteral(args[0])
      ? info.length
      : integerDigits(info);

    return {
      type: 'DECIMAL',
      precision:
        precision === undefined
          ? undefined
          : Math.min(
              MAX_DECIMAL_PRECISION,
              precision + SUM_PRECISION_INCREMENT
            ),
      scale: info.scale ?? 0,
    };
  },
  avg: (args, state) => {
    if (isNullLiteral(args[0])) {
      return { type: 'DOUBLE' };
    }
    const info = getExprMysqlType(args[0], state);
    const family = FAMILY_BY_MYSQL_TYPE[info.type];
    if (!family) {
      return null;
    }
    if (!EXACT_FAMILIES.has(family)) {
      return { type: 'DOUBLE' };
    }
    const increment = state.session.divPrecisionIncrement;
    const precision = integerDigits(info);
    return {
      type: 'DECIMAL',
      precision:
        precision === undefined
          ? undefined
          : Math.min(MAX_DECIMAL_PRECISION, precision + increment),
      scale: Math.min(MAX_DECIMAL_SCALE, (info.scale ?? 0) + increment),
    };
  },
  max: minMaxRule,
  min: minMaxRule,
  bit_and: unsignedBigintRule(21),
  bit_or: unsignedBigintRule(21),
  bit_xor: unsignedBigintRule(21),
  group_concat: (_args, state) => {
    const maxLen = state.session.groupConcatMaxLen;
    if (maxLen <= 512) {
      return { type: 'VARCHAR', length: maxLen * 4 };
    }
    return { type: 'LONGTEXT', length: maxLen * 64, wireType: 'LONGTEXT' };
  },
  std: returnsDouble,
  stddev: returnsDouble,
  stddev_pop: returnsDouble,
  stddev_samp: returnsDouble,
  variance: returnsDouble,
  var_pop: returnsDouble,
  var_samp: returnsDouble,
  json_arrayagg: returnsJson,
  json_objectagg: returnsJson,
};

function minMaxRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  const info = bareTextWire(args[0], getExprMysqlType(args[0], state));
  if (!INTEGER_RANK.includes(info.type)) {
    return info;
  }
  return { ...info, type: widestIntegerType([info]), wireType: undefined };
}

function fspRule(type: MysqlType): FunctionRule {
  return (args) => {
    const arg = args[0] as { type?: string; value?: unknown } | undefined;
    const fsp = arg?.type === 'number' ? Math.round(Number(arg.value)) : 0;
    return { type, scale: fsp };
  };
}

function bigintRule(length: number): FunctionRule {
  return () => integerInfo(length);
}

function unsignedBigintRule(length: number): FunctionRule {
  return () => integerInfo(length, true);
}

function _isLiteralCount(arg: { type?: string } | undefined): boolean {
  return (
    arg?.type === 'number' ||
    arg?.type === 'bool' ||
    arg?.type === 'double_quote_string' ||
    arg?.type === 'single_quote_string'
  );
}

function returnsPaddedString(args: unknown[]): MysqlTypeInfo {
  const count = args[1] as { type?: string; value?: unknown };
  if (!isNullLiteral(args[0])) {
    return { type: 'VARCHAR', length: paddedCountBytes(count) };
  }
  if (_isLiteralCount(count) && Math.round(Number(count.value) || 0) >= 0) {
    return { type: 'VARBINARY', length: Math.round(Number(count.value) || 0) };
  }
  return { type: 'LONGBLOB', length: 4194304, wireType: 'VARCHAR' };
}

function returnsSpace(args: unknown[]): MysqlTypeInfo {
  if (isNullLiteral(args[0])) {
    return { type: 'VARCHAR', length: 0 };
  }
  const count = args[0] as { type?: string; value?: unknown };
  if (_isLiteralCount(count) && Number(count.value) < 0) {
    return { type: 'VARCHAR', length: 0 };
  }
  return { type: 'VARCHAR', length: paddedCountBytes(count) };
}

function paddedCountBytes(count: { type?: string; value?: unknown }): number {
  if (!_isLiteralCount(count)) {
    return MAX_PACKET_BYTES;
  }
  const n = Math.round(Number(count.value) || 0);
  if (n < 0) {
    return MAX_PACKET_BYTES / 4;
  }
  return Math.min(n * 4, MAX_STRING_BYTES);
}

function hexRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  if (isNullLiteral(args[0])) {
    return { type: 'VARCHAR', length: 0 };
  }
  const info = getExprMysqlType(args[0], state);
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (info.type === 'JSON') {
    return { type: 'VARCHAR', length: MAX_LONGBLOB_BYTES };
  }
  if (family && TEMPORAL_FAMILIES.has(family)) {
    return { type: 'VARCHAR', length: HEX_TEMPORAL_LENGTH[info.type] };
  }
  if (family && NUMERIC_FAMILIES.has(family)) {
    return { type: 'VARCHAR', length: 64 };
  }
  return info.length === undefined
    ? returnsVarchar()
    : { type: 'VARCHAR', length: info.length * 8 };
}

const HEX_TEMPORAL_LENGTH: Partial<Record<MysqlType, number>> = {
  DATE: 80,
  DATETIME: 152,
  TIME: 80,
};

function baseConversionRule(): MysqlTypeInfo {
  return { type: 'VARCHAR', length: BASE_CONVERSION_CHARS * 4 };
}

const BASE_CONVERSION_CHARS = 65;

function identifierVarchar(): MysqlTypeInfo {
  return { type: 'VARCHAR', length: 64 * 4 };
}

function userVarchar(): MysqlTypeInfo {
  return { type: 'VARCHAR', length: 288 * 4 };
}

function returnsVarchar(): MysqlTypeInfo {
  return { type: 'VARCHAR' };
}

function returnsDouble(): MysqlTypeInfo {
  return { type: 'DOUBLE' };
}

function returnsJson(): MysqlTypeInfo {
  return { type: 'JSON', length: MAX_JSON_BYTES };
}

function ifnullRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo | null {
  const info = coalesceRule(args, state);
  const values = args.filter(
    (arg) => !isNullLiteral(arg) && getExprMysqlType(arg, state).type !== 'NULL'
  );
  const families = familiesOf(values, state);
  if (
    !info ||
    !families ||
    values.length === 0 ||
    info.type === 'DECIMAL' ||
    !families.every((f) => f === 'int' || f === 'bigint')
  ) {
    return info;
  }
  return {
    ...info,
    type: widestIntegerType(values.map((arg) => getExprMysqlType(arg, state))),
    wireType: undefined,
  };
}

function greatestLeastRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo | null {
  if (args.every((arg) => isNullLiteral(arg))) {
    return { type: 'NULL' };
  }
  const values = args.filter((arg) => !isNullLiteral(arg));
  const infos = values.map((arg) => getExprMysqlType(arg, state));
  const families = infos.map((info) => FAMILY_BY_MYSQL_TYPE[info.type]);
  const isMixedTemporal =
    families.some((family) => family === 'datetime' || family === 'time') &&
    families.some((family) => !family || !TEMPORAL_FAMILIES.has(family));
  if (!isMixedTemporal) {
    const merged = mergeTypes(infos);
    return merged?.type === 'JSON'
      ? { type: 'LONGTEXT', length: MAX_JSON_BYTES, wireType: 'VARCHAR' }
      : merged;
  }
  const temporalFamily = families.includes('datetime')
    ? 'datetime'
    : families.includes('date')
      ? 'date'
      : 'time';
  const scale =
    temporalFamily === 'date'
      ? 0
      : Math.max(
          0,
          ...values.map((arg) => {
            const literal = arg as { type?: string; value?: unknown };
            const isStringLiteral =
              literal.type === 'single_quote_string' ||
              literal.type === 'double_quote_string';
            if (!isStringLiteral) {
              return temporalArgumentScale(arg, state);
            }
            const text = String(literal.value ?? '');
            const fraction = /\.(\d+)/.exec(text)?.[1] ?? '';
            return isParsableDateTimeString(text)
              ? Math.min(fraction.length, 6)
              : 6;
          })
        );
  const merged = mergeTypes(
    infos.map((info, index) =>
      families[index] === 'datetime' || families[index] === 'time'
        ? { ...info, scale }
        : info
    )
  );
  return merged && { ...merged, scale };
}

const DATETIME_PREFIX =
  /^(\d{4}-\d{1,2}-\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?)(\.\d+)?/;
const TIME_INTEGER = /^\d+:\d{2}:\d{2}(?:$|[^\d.]|\.\d0*$|\.\d\D)/;

const DATE_ARITHMETIC_CHAR: MysqlTypeInfo = {
  type: 'VARCHAR',
  length: 116,
  wireType: 'CHAR',
};

export function temporalArgumentScale(
  arg: unknown,
  state: EvaluationState
): number {
  const literal = arg as { type?: string; value?: unknown } | undefined;
  if (
    literal?.type === 'single_quote_string' ||
    literal?.type === 'double_quote_string'
  ) {
    const text = String(literal.value ?? '');
    const fraction = /\.(\d+)/.exec(text)?.[1] ?? '';
    return /^[\d\s:.-]+$/.test(text) ? Math.min(fraction.length, 6) : 6;
  }
  const info = getExprMysqlType(arg, state);
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (!family || INTEGER_FAMILIES.has(family) || family === 'date') {
    return 0;
  }
  return family === 'decimal' || TEMPORAL_FAMILIES.has(family)
    ? Math.min(info.scale ?? 0, 6)
    : 6;
}

function dateArithmeticRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo | null {
  if (isNullLiteral(args[0])) {
    return DATE_ARITHMETIC_CHAR;
  }
  const second = args[1] as { type?: string } | undefined;
  const interval = (
    second === undefined || second.type === 'interval'
      ? second
      : { type: 'interval', expr: second, unit: 'day' }
  ) as Interval | undefined;
  const result =
    interval?.type === 'interval'
      ? intervalArithmeticType(
          interval,
          getExprMysqlType(args[0], state),
          state
        )
      : null;
  return !result || result.type === 'CHAR' ? DATE_ARITHMETIC_CHAR : result;
}

function maxTemporalScale(args: unknown[], state: EvaluationState): number {
  return Math.max(...args.map((arg) => temporalArgumentScale(arg, state)));
}

function secondsScale(arg: unknown, state: EvaluationState): number {
  const info = getExprMysqlType(arg, state);
  if (info.type === 'NULL') {
    return 0;
  }
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (family === 'decimal') {
    return Math.min(info.scale ?? 0, 6);
  }
  return family !== undefined && INTEGER_FAMILIES.has(family) ? 0 : 6;
}

function addTimeRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  if (isNullLiteral(args[0])) {
    return DATE_ARITHMETIC_CHAR;
  }
  const scale = maxTemporalScale(args, state);
  const base = getExprMysqlType(args[0], state).type;
  if (base === 'TIME') {
    return { type: 'TIME', scale };
  }
  if (base === 'DATE' || base === 'DATETIME' || base === 'TIMESTAMP') {
    return { type: 'DATETIME', scale };
  }
  return DATE_ARITHMETIC_CHAR;
}

function timestampAddRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo | null {
  const unit = args[0] as { value?: unknown };
  const interval = {
    type: 'interval',
    expr: args[1],
    unit: String(unit.value).toLowerCase(),
  } as Interval;
  return dateArithmeticRule([args[2], interval], state);
}

const BLOB_TEXT_TYPES: ReadonlySet<MysqlType> = new Set<MysqlType>([
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'JSON',
]);

function sameLengthVarchar(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo {
  const info = getExprMysqlType(args[0], state);
  if (BLOB_TEXT_TYPES.has(info.type)) {
    const bytes = info.length ?? MAX_LONGBLOB_BYTES;
    return { type: 'LONGTEXT', length: bytes };
  }
  if (info.type === 'NULL') {
    return { type: 'VARBINARY', length: 0 };
  }
  return { type: 'VARCHAR', length: concatPartLength(info) };
}

function substringRule(
  args: unknown[],
  state: EvaluationState,
  countIndex: number
): MysqlTypeInfo {
  const info = sameLengthVarchar(args, state);
  const count = args[countIndex] as { type?: string; value?: unknown };
  if (info.length === undefined || info.type === 'VARBINARY') {
    return info;
  }
  if (info.type !== 'VARCHAR') {
    if (!_isLiteralCount(count)) {
      return info;
    }
    const bytes = Math.max(Math.round(Number(count.value) || 0), 0) * 4;
    return bytes < info.length ? { type: 'VARCHAR', length: bytes } : info;
  }
  let chars = info.length / 4;
  const start = args[1] as { type?: string; value?: unknown };
  if (countIndex === 2 && _isLiteralCount(start)) {
    const pos = Math.round(Number(start.value) || 0);
    chars =
      pos === 0
        ? 0
        : pos < 0
          ? Math.min(-pos, chars)
          : chars - Math.min(pos - 1, chars);
  }
  if (_isLiteralCount(count)) {
    chars = Math.min(chars, Math.max(Math.round(Number(count.value) || 0), 0));
  }
  return { type: 'VARCHAR', length: Math.max(chars, 0) * 4 };
}

function replaceRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  const info = sameLengthVarchar(args, state);
  const toLength = concatPartLength(getExprMysqlType(args[2], state));
  if (
    info.type !== 'VARCHAR' ||
    info.length === undefined ||
    toLength === undefined
  ) {
    return info;
  }
  return {
    type: 'VARCHAR',
    length: Math.max(info.length, info.length * (toLength / 4 - 1)),
  };
}

const DATE_FORMAT_EXPANSION = 10;

const DATE_FORMAT_WIDTHS: Record<string, number> = {
  M: 64,
  W: 64,
  D: 4,
  Y: 4,
  x: 4,
  X: 4,
  a: 32,
  b: 32,
  j: 3,
  k: 7,
  H: 7,
  r: 11,
  T: 8,
  f: 6,
  w: 1,
  '%': 1,
};

function dateFormatRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo {
  const format = args[1] as { type?: string; value?: unknown } | undefined;
  if (format === undefined) {
    return returnsVarchar();
  }
  if (
    format.type !== 'single_quote_string' &&
    format.type !== 'double_quote_string'
  ) {
    const bytes = concatPartLength(getExprMysqlType(format, state));
    return bytes === undefined
      ? returnsVarchar()
      : { type: 'VARCHAR', length: bytes * DATE_FORMAT_EXPANSION };
  }
  const text = String(format.value ?? '');
  let chars = 0;
  for (let i = 0; i < text.length; i++) {
    const spec = text[i] === '%' ? text[i + 1] : undefined;
    if (spec === undefined) {
      chars++;
    } else {
      chars += DATE_FORMAT_WIDTHS[spec] ?? (/[A-Za-z]/.test(spec) ? 2 : 1);
      i++;
    }
  }
  return { type: 'VARCHAR', length: chars * 4 };
}

const TIME_FORMAT_WIDTHS: Record<string, number> = {
  H: 7,
  k: 7,
  f: 6,
  r: 11,
  T: 8,
  Y: 4,
  h: 2,
  I: 2,
  l: 2,
  i: 2,
  s: 2,
  S: 2,
  p: 2,
  y: 2,
  m: 2,
  c: 2,
  d: 2,
  e: 2,
};

function strToDateRule(args: unknown[]): MysqlTypeInfo {
  const format = strToDateLiteralFormat(args[1]);
  const tokens = format === undefined ? null : tokenizeStrToDateFormat(format);
  if (tokens === null) {
    return { type: 'DATETIME', scale: 6 };
  }
  const shape = strToDateShape(tokens);
  if (shape.kind === 'DATE') {
    return { type: 'DATE' };
  }
  if (shape.kind === 'TIME') {
    return { type: 'TIME', scale: shape.hasFraction ? 6 : 0 };
  }
  return { type: 'DATETIME', scale: shape.hasFraction ? 6 : 0 };
}

function timeFormatRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo {
  const format = args[1] as { type?: string; value?: unknown } | undefined;
  if (
    format?.type !== 'single_quote_string' &&
    format?.type !== 'double_quote_string'
  ) {
    const bytes = concatPartLength(getExprMysqlType(format, state));
    return bytes === undefined
      ? returnsVarchar()
      : { type: 'VARCHAR', length: bytes * DATE_FORMAT_EXPANSION };
  }
  const text = String(format.value ?? '');
  let chars = 0;
  for (let i = 0; i < text.length; i++) {
    const spec = text[i] === '%' ? text[i + 1] : undefined;
    if (spec === undefined) {
      chars++;
    } else {
      chars += TIME_FORMAT_WIDTHS[spec] ?? 1;
      i++;
    }
  }
  return { type: 'VARCHAR', length: chars * 4 };
}

function concatRule(
  args: unknown[],
  state: EvaluationState,
  separated: boolean
): MysqlTypeInfo {
  const infos = args.map((arg) => getExprMysqlType(arg, state));
  const values = separated ? infos.slice(1) : infos;
  if (!separated && values.every((info) => info.type === 'NULL')) {
    return { type: 'VARBINARY', length: 0 };
  }
  const separatorBytes = separated
    ? (concatPartLength(infos[0] ?? null) ?? 0) * Math.max(values.length - 1, 0)
    : 0;
  const hasBlob = values.some((info) => BLOB_TEXT_TYPES.has(info.type));
  if (hasBlob) {
    const total = values.reduce<number>((sum, info) => {
      const bytes = BLOB_TEXT_TYPES.has(info.type)
        ? (info.length ?? MAX_LONGBLOB_BYTES)
        : (concatPartLength(info) ?? 0);
      return sum + bytes;
    }, separatorBytes);
    return { type: 'LONGTEXT', length: total };
  }
  const lengths = values.map(concatPartLength);
  if (lengths.some((len) => len === undefined)) {
    return { type: 'VARCHAR', length: undefined };
  }
  const total = lengths.reduce<number>(
    (sum, len) => sum + (len ?? 0),
    separatorBytes
  );
  return { type: 'VARCHAR', length: total };
}

export function lagLeadRule(
  args: unknown[],
  state: EvaluationState
): MysqlTypeInfo | null {
  const isWithDefault = args.length >= 3;
  const info = isWithDefault
    ? coalesceRule([args[0], args[2]], state)
    : getExprMysqlType(args[0], state);
  if (!info || !INTEGER_RANK.includes(info.type)) {
    return info;
  }
  return { type: 'BIGINT', length: info.length, unsigned: info.unsigned };
}

export const functionRules: Record<string, FunctionRule> = {
  ...MiscRules,
  ...StringARules,
  ...StringBRules,
  ...ValuesRules,
  lower: sameLengthVarchar,
  lcase: sameLengthVarchar,
  upper: sameLengthVarchar,
  ucase: sameLengthVarchar,
  date: () => ({ type: 'DATE' }),
  date_add: dateArithmeticRule,
  date_sub: dateArithmeticRule,
  adddate: dateArithmeticRule,
  subdate: dateArithmeticRule,
  addtime: addTimeRule,
  subtime: addTimeRule,
  timediff: (args, state) => ({
    type: 'TIME',
    scale: maxTemporalScale(args, state),
  }),
  timestamp: (args, state) => ({
    type: 'DATETIME',
    scale: maxTemporalScale(args, state),
  }),
  timestampadd: timestampAddRule,
  time: (args, state) => {
    return { type: 'TIME', scale: temporalArgumentScale(args[0], state) };
  },
  unix_timestamp: (args, state) => {
    const arg = args[0] as { type?: string; value?: unknown } | undefined;
    const isStringArg =
      arg?.type === 'single_quote_string' ||
      arg?.type === 'double_quote_string';
    if (arg === undefined) {
      return { type: 'BIGINT', length: 21 };
    }
    if (isStringArg) {
      const text = String(arg.value ?? '');
      const datetime = DATETIME_PREFIX.exec(text);
      if (datetime && isParsableDateTimeString(datetime[1] ?? '')) {
        const fraction = datetime[2];
        if (!fraction) {
          return { type: 'BIGINT', length: 21 };
        }
        const scale = Math.min(fraction.length - 1, 6);
        return { type: 'DECIMAL', precision: 11 + scale, scale };
      }
      if (TIME_INTEGER.test(text)) {
        return { type: 'BIGINT', length: 21 };
      }
      return { type: 'DECIMAL', precision: 17, scale: 6 };
    }
    const scale = temporalArgumentScale(arg, state);
    return scale > 0
      ? { type: 'DECIMAL', precision: 11 + scale, scale }
      : { type: 'BIGINT', length: 21 };
  },
  bit_length: bigintRule(10),
  bit_count: bigintRule(21),
  crc32: unsignedBigintRule(10),
  find_in_set: bigintRule(3),
  field: bigintRule(3),
  interval: bigintRule(2),
  inet_aton: unsignedBigintRule(21),
  is_uuid: bigintRule(1),
  regexp_like: bigintRule(1),
  regexp_instr: bigintRule(21),
  regexp_substr: sameLengthVarchar,
  regexp_replace: () => ({ type: 'LONGTEXT', length: 67108864 }),
  statement_digest: () => ({ type: 'VARCHAR', length: 256 }),
  statement_digest_text: () => ({ type: 'LONGTEXT', length: 67108864 }),
  to_days: bigintRule(8),
  to_seconds: bigintRule(21),
  period_add: bigintRule(21),
  period_diff: bigintRule(21),
  time_to_sec: bigintRule(10),
  sleep: bigintRule(21),
  makedate: () => ({ type: 'DATE' }),
  from_days: () => ({ type: 'DATE' }),
  sec_to_time: (args, state) => ({
    type: 'TIME',
    scale: secondsScale(args[0], state),
  }),
  maketime: (args, state) => ({
    type: 'TIME',
    scale: secondsScale(args[2], state),
  }),
  length: bigintRule(10),
  char_length: bigintRule(10),
  character_length: bigintRule(10),
  row_number: unsignedBigintRule(21),
  lag: lagLeadRule,
  lead: lagLeadRule,
  first_value: lagLeadRule,
  last_value: lagLeadRule,
  nth_value: lagLeadRule,
  rank: unsignedBigintRule(21),
  dense_rank: unsignedBigintRule(21),
  ntile: unsignedBigintRule(21),
  percent_rank: returnsDouble,
  cume_dist: returnsDouble,
  concat: (args, state) => concatRule(args, state, false),
  concat_ws: (args, state) => concatRule(args, state, true),
  left: (args, state) => substringRule(args, state, 1),
  right: (args, state) => substringRule(args, state, 1),
  trim: (args, state) => {
    const fromIndex = args.findIndex(
      (arg) =>
        (arg as { type?: string; value?: unknown }).type === 'origin' &&
        String((arg as { value?: unknown }).value).toUpperCase() === 'FROM'
    );
    return sameLengthVarchar(
      fromIndex === -1 ? args : args.slice(fromIndex + 1),
      state
    );
  },
  reverse: sameLengthVarchar,
  replace: replaceRule,
  substring: (args, state) => substringRule(args, state, 2),
  lpad: returnsPaddedString,
  repeat: (args, state) => {
    const count = args[1] as { type?: string; value?: unknown } | undefined;
    if (isNullLiteral(args[0])) {
      return _isLiteralCount(count)
        ? { type: 'VARBINARY', length: 0 }
        : returnsPaddedString(args);
    }
    const info = getExprMysqlType(args[0], state);
    const strLength = concatPartLength(info);
    const n = Math.round(Number(count?.value) || 0);
    if (info.type === 'JSON' && _isLiteralCount(count)) {
      return { type: 'LONGTEXT', length: n === 0 ? 0 : MAX_STRING_BYTES };
    }
    if (!_isLiteralCount(count) || strLength === undefined) {
      return returnsPaddedString(args);
    }
    if (n < 0 && strLength > 0) {
      return returnsPaddedString(args);
    }
    return {
      type: 'VARCHAR',
      length: Math.min(strLength * Math.max(n, 0), MAX_STRING_BYTES),
    };
  },
  abs: absRule,
  round: roundRule,
  floor: integerResultRule,
  ceil: integerResultRule,
  ceiling: integerResultRule,
  sqrt: returnsDouble,
  pow: returnsDouble,
  power: returnsDouble,
  exp: returnsDouble,
  ln: returnsDouble,
  degrees: returnsDouble,
  sign: bigintRule(21),
  ascii: bigintRule(3),
  ord: bigintRule(21),
  month: bigintRule(3),
  quarter: bigintRule(2),
  year: () => ({ type: 'YEAR', length: 4, unsigned: true }),
  hex: hexRule,
  oct: baseConversionRule,
  dayname: () => ({ type: 'VARCHAR', length: 9 * 4 }),
  monthname: () => ({ type: 'VARCHAR', length: 9 * 4 }),
  ltrim: sameLengthVarchar,
  rtrim: sameLengthVarchar,
  bin: baseConversionRule,
  space: returnsSpace,
  rpad: returnsPaddedString,
  substring_index: sameLengthVarchar,
  strcmp: bigintRule(2),
  hour: bigintRule(4),
  minute: bigintRule(3),
  second: bigintRule(3),
  datediff: bigintRule(9),
  day: bigintRule(3),
  dayofweek: bigintRule(2),
  dayofyear: bigintRule(4),
  dayofmonth: bigintRule(3),
  microsecond: bigintRule(21),
  json_valid: bigintRule(21),
  json_depth: bigintRule(21),
  json_length: bigintRule(21),
  json_type: () => ({ type: 'VARCHAR', length: 17 * 4 }),
  json_unquote: (args, state) => {
    const arg = getExprMysqlType(args[0], state);
    return arg.type === 'JSON'
      ? { type: 'LONGTEXT', length: MAX_LONGBLOB_BYTES }
      : { type: 'VARCHAR', length: arg.length ?? 0 };
  },
  json_quote: (args, state) => {
    if (isNullLiteral(args[0])) {
      return { type: 'VARCHAR', length: 2 * 4 };
    }
    const bytes = concatPartLength(getExprMysqlType(args[0], state));
    return bytes === undefined
      ? returnsVarchar()
      : { type: 'VARCHAR', length: ((bytes / 4) * 6 + 2) * 4 };
  },
  json_array: returnsJson,
  json_object: returnsJson,
  json_extract: returnsJson,
  json_keys: returnsJson,
  json_contains: bigintRule(21),
  json_contains_path: bigintRule(21),
  json_set: returnsJson,
  json_insert: returnsJson,
  json_replace: returnsJson,
  json_remove: returnsJson,
  json_array_append: returnsJson,
  json_array_insert: returnsJson,
  json_merge: returnsJson,
  json_merge_patch: returnsJson,
  json_merge_preserve: returnsJson,
  json_pretty: () => ({ type: 'LONGTEXT', length: 268435456 }),
  json_schema_validation_report: (args) =>
    isNullLiteral(args[0]) ? { type: 'NULL' } : returnsJson(),
  json_search: returnsJson,
  json_overlaps: bigintRule(1),
  json_schema_valid: (args) =>
    isNullLiteral(args[0]) ? { type: 'NULL' } : integerInfo(1),
  json_storage_size: bigintRule(21),
  json_storage_free: bigintRule(21),
  json_value: (args, state, returning) => {
    if (returning?.dataType.toUpperCase() === 'YEAR') {
      return { type: 'YEAR' };
    }
    if (returning?.dataType.toUpperCase() === 'CHAR') {
      return returning.length === undefined
        ? { type: 'LONGTEXT', length: MAX_LONGBLOB_BYTES }
        : { type: 'VARCHAR', length: returning.length * 4 };
    }
    return returning
      ? targetMysqlType(returning)
      : { type: 'VARCHAR', length: 512 * 4 };
  },
  coercibility: bigintRule(10),
  collation: identifierVarchar,
  charset: identifierVarchar,
  database: identifierVarchar,
  schema: identifierVarchar,
  user: userVarchar,
  current_user: userVarchar,
  current_role: () => ({
    type: 'LONGTEXT',
    length: MAX_LONGBLOB_BYTES,
    wireType: 'LONGTEXT',
  }),
  last_insert_id: unsignedBigintRule(21),
  row_count: bigintRule(21),
  benchmark: bigintRule(1),
  session_user: userVarchar,
  system_user: userVarchar,
  unhex: (args, state) => {
    if (isNullLiteral(args[0])) {
      return { type: 'VARBINARY', length: 0 };
    }
    const info = getExprMysqlType(args[0], state);
    const bytes = concatPartLength(info);
    const isNumeric = NUMERIC_TEXT_TYPES.has(info.type);
    return {
      type: 'VARBINARY',
      length:
        bytes === undefined
          ? undefined
          : Math.ceil((isNumeric ? bytes / 4 : bytes) / 2),
    };
  },
  greatest: greatestLeastRule,
  least: greatestLeastRule,
  if: (args, state) => {
    return coalesceRule(args.slice(1), state);
  },
  weekday: bigintRule(2),
  not: bigintRule(1),
  last_day: () => ({ type: 'DATE' }),
  octet_length: bigintRule(10),
  position: bigintRule(11),
  mid: (args, state) => substringRule(args, state, 2),
  date_format: dateFormatRule,
  time_format: timeFormatRule,
  convert_tz: (args, state) => ({
    type: 'DATETIME',
    scale: temporalArgumentScale(args[0], state),
  }),
  str_to_date: strToDateRule,
  from_unixtime: (args, state) => {
    if (args.length > 1) {
      return dateFormatRule(args, state);
    }
    const info = getExprMysqlType(args[0], state);
    const scale =
      info.type === 'DECIMAL'
        ? Math.min(info.scale ?? 0, 6)
        : info.type === 'DOUBLE'
          ? 6
          : 0;
    return { type: 'DATETIME', scale };
  },
  now: fspRule('DATETIME'),
  sysdate: fspRule('DATETIME'),
  current_timestamp: fspRule('DATETIME'),
  localtime: fspRule('DATETIME'),
  localtimestamp: fspRule('DATETIME'),
  curdate: () => ({ type: 'DATE' }),
  current_date: () => ({ type: 'DATE' }),
  curtime: fspRule('TIME'),
  utc_timestamp: fspRule('DATETIME'),
  utc_date: () => ({ type: 'DATE' }),
  utc_time: fspRule('TIME'),
  current_time: fspRule('TIME'),
  substr: (args, state) => substringRule(args, state, 2),
  week: bigintRule(3),
  weekofyear: bigintRule(3),
  yearweek: bigintRule(7),
  timestampdiff: bigintRule(21),
  isnull: bigintRule(1),
  exists: bigintRule(1),
  get_lock: bigintRule(1),
  release_lock: bigintRule(1),
  is_free_lock: bigintRule(1),
  is_used_lock: unsignedBigintRule(21),
  release_all_locks: unsignedBigintRule(21),
  log: returnsDouble,
  cos: returnsDouble,
  sin: returnsDouble,
  tan: returnsDouble,
  acos: returnsDouble,
  asin: returnsDouble,
  atan: returnsDouble,
  atan2: returnsDouble,
  cot: returnsDouble,
  log2: returnsDouble,
  log10: returnsDouble,
  pi: () => ({ type: 'DOUBLE' }),
  radians: returnsDouble,
  instr: bigintRule(11),
  locate: bigintRule(11),
  mod: (args, state) => {
    if (args.some((arg) => isNullLiteral(arg))) {
      return { type: 'DOUBLE' };
    }
    const families = familiesOf(args, state);
    if (!families) {
      return null;
    }
    if (families.some((f) => f === 'double' || STRING_FAMILIES.has(f))) {
      return { type: 'DOUBLE' };
    }
    const infos = args.map((arg) => getExprMysqlType(arg, state));
    if (!families.includes('decimal')) {
      return integerInfo(
        Math.max(0, ...infos.map((info) => info.length ?? 21)),
        infos[0]?.unsigned
      );
    }
    return {
      type: 'DECIMAL',
      precision: Math.max(
        1,
        ...infos.map((info) => decimalPrecision(info) ?? 0)
      ),
      scale: Math.max(0, ...infos.map((info) => info.scale ?? 0)),
    };
  },
  truncate: (args, state) => {
    if (isNullLiteral(args[0])) {
      return { type: 'DOUBLE' };
    }
    const families = familiesOf([args[0]], state);
    if (!families) {
      return null;
    }
    if (families.some((f) => f === 'double' || STRING_FAMILIES.has(f))) {
      return { type: 'DOUBLE' };
    }
    if (!families.includes('decimal')) {
      return { type: 'BIGINT' };
    }
    return reducedScaleInfo(preserveNumericRule(args, state), args[1], 0);
  },
  ifnull: ifnullRule,
  coalesce: coalesceRule,
  any_value: (args, state) => getExprMysqlType(args[0], state),
  name_const: (args, state) => getExprMysqlType(args[1], state),
  nullif: (args, state) => {
    if (isNullLiteral(args[0])) {
      return { type: 'NULL' };
    }
    const info = getExprMysqlType(args[0], state);
    const family = FAMILY_BY_MYSQL_TYPE[info.type];
    if (!family) {
      return null;
    }
    if (family === 'int' || family === 'bigint') {
      const result = integerInfo(info.length, info.unsigned);
      const wire = widestIntegerType([info]);
      return { ...result, wireType: wire === result.type ? undefined : wire };
    }
    if (family === 'decimal') {
      return { type: 'DECIMAL', precision: info.precision, scale: info.scale };
    }
    return {
      type: NULLIF_RESULT[family],
      length:
        NULLIF_RESULT[family] === 'VARCHAR'
          ? concatPartLength(info)
          : undefined,
    };
  },
};
