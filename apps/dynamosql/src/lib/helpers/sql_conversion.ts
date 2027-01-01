import { SQLError } from '@/error';
import { toBigInt } from '@/tools/safe_convert';

import { SQLDate } from '../types/sql_date';
import { SQLDateTime } from '../types/sql_datetime';
import { SQLJson } from '../types/sql_json';
import { createSQLTime, MAX_TIME_SECONDS, SQLTime } from '../types/sql_time';

import type { MysqlValue } from '../types/value_type';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface ConvertTimeResult {
  time: number;
  fraction?: number;
  type?: string;
}
export interface ConvertStringParams {
  value: MysqlValue;
  decimals?: number;
  timeZone: string;
}
export function convertString(params: ConvertStringParams): string | null {
  const { value, decimals, timeZone } = params;
  if (value === null) {
    return null;
  }
  if (
    value instanceof SQLDateTime ||
    value instanceof SQLDate ||
    value instanceof SQLTime
  ) {
    return value.toString({ decimals, timeZone });
  }
  if (typeof value === 'number' && decimals !== undefined) {
    return value.toFixed(decimals);
  }
  return String(value);
}
export const NUMERIC_STRING = /^ *([+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)? *$/;
export const NUMERIC_PREFIX = /^ *[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/;
export function numericConverter(
  failOnTruncation: boolean,
  type: string,
  failOnNoPrefix = false
): (value: MysqlValue | undefined) => number | null {
  if (!failOnTruncation) {
    return convertNum;
  }
  return (value) => {
    if (typeof value === 'string' && !NUMERIC_STRING.test(value)) {
      const hasPrefix = NUMERIC_PREFIX.test(value);
      if (hasPrefix || failOnNoPrefix) {
        throw new SQLError({
          err: 'ER_TRUNCATED_WRONG_VALUE',
          args: [type, value],
        });
      }
    }
    return convertNum(value);
  };
}
export function convertNum(value: MysqlValue | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  } else if (typeof value === 'number') {
    return value;
  } else if (typeof value === 'bigint') {
    return Number(value);
  } else if (value === '') {
    return 0;
  } else if (Buffer.isBuffer(value)) {
    return convertNum(value.toString());
  } else if (typeof value === 'string') {
    const ret = parseFloat(value);
    return isNaN(ret) ? 0 : ret;
  } else if (_isToNumber(value)) {
    return value.toNumber();
  } else if (value instanceof SQLJson) {
    return convertNum(_jsonNodeToScalar(value.node));
  }
  return null;
}
const DECIMAL_COEFFICIENT = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
export function exactDecimalCoefficient(
  text: string,
  precision: number,
  scale: number
): bigint | null {
  const match = DECIMAL_COEFFICIENT.exec(text.trim());
  if (!match || !/\d/.test(`${match[2]}${match[3]}`)) {
    return null;
  }
  const [, sign = '', whole = '', fraction = '', exp = ''] = match;
  const significant = `${whole}${fraction}`.replace(/^0+/, '');
  if (significant === '') {
    return 0n;
  }
  const exponent = exp === '' ? 0 : Number(exp);
  const shift = exponent - fraction.length + scale;
  if (shift < 0 || !Number.isSafeInteger(shift)) {
    return null;
  }
  if (significant.length + shift > precision) {
    return null;
  }
  const magnitude = BigInt(significant) * 10n ** BigInt(shift);
  return sign === '-' ? -magnitude : magnitude;
}
export function exactDecimalText(coefficient: bigint, scale: number): string {
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient)
    .toString()
    .padStart(scale + 1, '0');
  const split = digits.length - scale;
  const body =
    scale === 0 ? digits : `${digits.slice(0, split)}.${digits.slice(split)}`;
  return (negative ? '-' : '') + body;
}
export function roundDecimalText(value: number, scale: number): number {
  if (value === 0 || !Number.isFinite(value)) {
    return value;
  }
  const [mantissa = '', exponentText = '0'] = Math.abs(value)
    .toExponential()
    .split('e');
  const digits = mantissa.replace('.', '');
  const keep = Number(exponentText) + 1 + scale;
  if (keep < 0) {
    return 0;
  }
  let units = BigInt(digits.padEnd(keep, '0').slice(0, keep) || '0');
  if (keep < digits.length && digits.charAt(keep) >= '5') {
    units += 1n;
  }
  const sign = value < 0 ? '-' : '';
  return Number(`${sign}${units}e-${scale}`);
}
export function truncateDecimalText(value: number, scale: number): number {
  const [whole = '0', digits = ''] = String(value).split('.');
  return Number(
    scale > 0 ? `${whole}.${digits.slice(0, scale) || '0'}` : whole
  );
}
export function convertBigInt(value: MysqlValue | undefined): bigint | null {
  if (value === null || value === undefined) {
    return null;
  } else if (typeof value === 'bigint') {
    return value;
  } else if (typeof value === 'number') {
    return BigInt(Math.floor(value));
  } else if (value === '') {
    return 0n;
  } else if (Buffer.isBuffer(value)) {
    return convertBigInt(value.toString());
  } else if (typeof value === 'string') {
    const s = value.match(/-?\d*/)?.[0] ?? '';
    return toBigInt(s) ?? 0n;
  } else if (value instanceof SQLJson) {
    return convertBigInt(_jsonNodeToScalar(value.node));
  } else if (_isToNumber(value)) {
    return BigInt(Math.trunc(value.toNumber()));
  }
  return null;
}
export function convertBooleanValue(
  value: MysqlValue | undefined
): number | null {
  if (value === null) {
    return null;
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    return value ? 1 : 0;
  } else {
    return convertNum(value) ? 1 : 0;
  }
}
export function convertTruthValue(value: MysqlValue): number | null {
  if (value instanceof SQLJson) {
    return typeof value.node === 'number' ? (value.node ? 1 : 0) : 1;
  }
  return convertBooleanValue(value);
}

const SEP = `[-^\\][!@#$%&*()_+={}\\|/\\\\<>,.:;"']+`;
const DATE_RS = `^([0-9]{1,4})${SEP}0*([0-2]?[0-9])${SEP}0*([0-3]?[0-9])`;
const DEC_RS = `(\\.[0-9]+)?`;
const DIGIT_RS = `(${SEP}([0-5]?[0-9]))?`;
const DT_RS = `${DATE_RS}(\\s+|T)([0-2]?[0-9])${DIGIT_RS}${DIGIT_RS}${DEC_RS}`;
const DATE4_RS = `^([0-9]{4})([0-1][0-9])([0-3][0-9])`;
const DATETIME4_RS = `${DATE4_RS}([0-2][0-9])([0-5][0-9])(([0-5][0-9])${DEC_RS})?`;
const DATE2_RS = `^([0-9]{2})([0-1][0-9])([0-3][0-9])`;
const DATETIME2_RS = `${DATE2_RS}([0-2][0-9])([0-5][0-9])(([0-5][0-9])${DEC_RS})?`;

const DATE_REGEX = new RegExp(DATE_RS + '(?![\\d.:/\\-])');
const DATETIME_REGEX = new RegExp(DT_RS);
const DATE4_REGEX = new RegExp(DATE4_RS);
const DATETIME4_REGEX = new RegExp(DATETIME4_RS);
const DATE2_REGEX = new RegExp(DATE2_RS);
const DATETIME2_REGEX = new RegExp(DATETIME2_RS);

export interface ConvertDateTimeParams {
  value: MysqlValue;
  decimals?: number;
  timeZone: string;
}
export function convertDateTimeOrDate(
  params: ConvertDateTimeParams
): SQLDateTime | SQLDate | null {
  const { decimals, timeZone } = params;
  const value = _coerceTemporalOperand(params.value);
  if (value === null || value === undefined) {
    return null;
  } else if (value instanceof SQLDateTime) {
    return value.clone({ decimals });
  } else if (value instanceof SQLTime) {
    return value.toSQLDateTime(decimals);
  } else if (value instanceof SQLDate) {
    return value;
  } else {
    let convert_result: ConvertTimeResult | undefined;
    if (typeof value === 'string') {
      if (
        params.value instanceof SQLJson &&
        !_isFullTemporalText(value, JSON_DATE_FULL)
      ) {
        return null;
      }
      convert_result = _stringToDateTime(value);
      if (convert_result === undefined) {
        convert_result = _stringToDate(value);
        if (convert_result !== undefined) {
          return new SQLDate({ time: convert_result.time, timeZone });
        }
        convert_result = _numToDateTime(value);
      }
    } else if (typeof value === 'number') {
      convert_result = _numToDateTime(value);
    }
    if (convert_result) {
      const { type, ...time_fraction } = convert_result;
      if (type === 'date') {
        return new SQLDate({ ...time_fraction, timeZone });
      } else {
        return new SQLDateTime({ ...time_fraction, decimals, timeZone });
      }
    }
  }
  return null;
}
export function convertDateTime(params: ConvertDateTimeParams) {
  const { decimals, timeZone } = params;
  const value = _coerceTemporalOperand(params.value);
  if (value === null || value === undefined) {
    return null;
  } else if (value instanceof SQLDateTime) {
    return value.clone({ decimals });
  } else if (value instanceof SQLDate) {
    return new SQLDateTime({ time: value.getTime(), decimals });
  } else if (value instanceof SQLTime) {
    return value.toSQLDateTime(decimals);
  } else {
    let convert_result: ConvertTimeResult | undefined;
    if (typeof value === 'string') {
      if (
        params.value instanceof SQLJson &&
        !_isFullTemporalText(value, JSON_DATE_FULL)
      ) {
        return null;
      }
      convert_result =
        _stringToDateTime(value) ??
        _stringToDate(value) ??
        _numToDateTime(value);
    } else if (typeof value === 'number') {
      convert_result = _numToDateTime(value);
    }
    if (convert_result) {
      return new SQLDateTime({ ...convert_result, decimals, timeZone });
    }
  }
  return null;
}
export interface ConvertDateParams {
  value: MysqlValue;
  timeZone: string;
}
export function convertDate(params: ConvertDateParams): SQLDate | null {
  const { timeZone } = params;
  const value = _coerceTemporalOperand(params.value);
  if (value === null || value === undefined) {
    return null;
  } else if (value instanceof SQLDate) {
    return value;
  } else if (value instanceof SQLDateTime) {
    return new SQLDate({ time: value.getTime(), timeZone });
  } else if (value instanceof SQLTime) {
    return new SQLDate({ time: Date.now() / 1000, timeZone });
  } else {
    let convert_result: ConvertTimeResult | undefined;
    if (typeof value === 'string') {
      if (
        params.value instanceof SQLJson &&
        !_isFullTemporalText(value, JSON_DATE_FULL)
      ) {
        return null;
      }
      convert_result =
        _stringToDateTime(value) ??
        _stringToDate(value) ??
        _numToDateTime(value);
    } else if (typeof value === 'number') {
      convert_result = _numToDateTime(value);
    }
    if (convert_result) {
      return new SQLDate({ time: convert_result.time, timeZone });
    }
  }
  return null;
}

const DAY_TIME_REGEX =
  /^(-)?([0-9]+)\s+([0-9]*)(:([0-9]{1,2}))?(:([0-9]{1,2}))?(\.[0-9]+)?/;
const TIME_REGEX = /^(-)?([0-9]*):([0-9]{1,2})(:([0-9]{1,2}))?(\.[0-9]+)?/;

const JSON_TIME_FULL = [
  new RegExp(TIME_REGEX.source + '$'),
  new RegExp(DAY_TIME_REGEX.source + '$'),
  new RegExp(DT_RS + '$'),
  new RegExp(DATETIME4_RS + '$'),
  new RegExp(DATETIME2_RS + '$'),
];
const JSON_DATE_FULL = [
  new RegExp(DATE_RS + '$'),
  new RegExp(DATE4_RS + '$'),
  new RegExp(DATE2_RS + '$'),
  new RegExp(DT_RS + '$'),
  new RegExp(DATETIME4_RS + '$'),
  new RegExp(DATETIME2_RS + '$'),
];
function _isFullTemporalText(text: string, list: RegExp[]): boolean {
  const trimmed = text.trim();
  return list.some((re) => re.test(trimmed));
}

export interface ConvertTimeParams {
  value: MysqlValue;
  decimals?: number;
  timeZone?: string;
  strict?: boolean;
}
export function convertTime(params: ConvertTimeParams): SQLTime | null {
  const value = _coerceTemporalOperand(params.value);
  let { decimals } = params;
  if (value instanceof SQLTime) {
    if (decimals === undefined || value.getDecimals() === decimals) {
      return value;
    } else {
      return new SQLTime({ time: value.getTime(), decimals });
    }
  } else if (value instanceof SQLDateTime) {
    const time = (value.getTime() % DAY) + value.getFraction();
    return createSQLTime({ time, decimals: value.getDecimals() });
  } else if (typeof value === 'string') {
    const json = params.value instanceof SQLJson;
    if (json && !_isFullTemporalText(value, JSON_TIME_FULL)) {
      return null;
    }
    let time = stringToTime(value);
    if (time === undefined) {
      const result = _stringToDateTime(value);
      if (result !== undefined) {
        time = (result.time % DAY) + (result.fraction ?? 0);
      }
    }
    if (time === undefined && !json) {
      const num = parseFloat(value);
      if (!isNaN(num)) {
        time = _numToTime(num, true);
      }
    }

    if (time === undefined || (json && Math.abs(time) > MAX_TIME_SECONDS)) {
      return null;
    } else {
      _assertTimeInRange(time, params.strict);
      return createSQLTime({
        time,
        decimals: decimals ?? getDecimals(value, 6),
      });
    }
  } else if (typeof value === 'number') {
    const time = _numToTime(value, params.strict !== undefined);
    if (time === undefined) {
      return null;
    }
    _assertTimeInRange(time, params.strict);
    decimals ??= getDecimals(value, 6);
    return createSQLTime({ time, decimals });
  }
  return null;
}
function _assertTimeInRange(time: number, strict: boolean | undefined): void {
  if (strict && Math.abs(roundDecimalText(time, 6)) > MAX_TIME_SECONDS) {
    throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE' });
  }
}
export function stringToTime(value: string): number | undefined {
  let ret;
  value = value.trim();
  let match = value.match(DAY_TIME_REGEX);
  if (match && match[2] && match[3]) {
    const negative = match[1];
    const days = parseInt(match[2]);
    const hours = parseInt(match[3]);
    const mins = parseInt(match[5] ?? '0');
    const secs = parseInt(match[7] ?? '0');
    const fraction = parseFloat('0' + (match[8] ?? ''));
    if (mins > 59 || secs >= 60) {
      return NaN;
    }
    ret = days * DAY + hours * HOUR + mins * MINUTE + secs + fraction;
    if (negative) {
      ret = -ret;
    }
  }
  if (ret === undefined) {
    match = value.match(TIME_REGEX);
    if (match && match[2] && match[3]) {
      const negative = match[1];
      const hours = parseInt(match[2]);
      const mins = parseInt(match[3]);
      const secs = parseInt(match[5] ?? '0');
      const fraction = parseFloat('0' + (match[6] ?? ''));
      if (mins > 59 || secs >= 60) {
        return NaN;
      }
      ret = hours * HOUR + mins * MINUTE + secs + fraction;
      if (negative) {
        ret = -ret;
      }
    }
  }
  return ret;
}
function _stringToDate(value: string): ConvertTimeResult | undefined {
  let ret;
  const match = value.trim().match(DATE_REGEX);
  if (match && match[1] && match[2] && match[3]) {
    const year = _fix2year(match[1]);
    const month = match[2];
    const day = match[3];
    ret = _partsToTime('date', year, month, day, 0, 0, 0);
  }
  return ret;
}
function _stringToDateTime(value: string): ConvertTimeResult | undefined {
  let ret;
  const match = value.trim().match(DATETIME_REGEX);
  if (match && match[1] && match[2] && match[3] && match[5]) {
    const year = _fix2year(match[1]);
    const month = match[2];
    const day = match[3];
    const hour = match[5];
    const min = match[7] ?? '0';
    const sec = match[9] ?? '0';
    const fraction = parseFloat('0' + match[10]);
    ret = _partsToTime('datetime', year, month, day, hour, min, sec, fraction);
  }
  return ret;
}
function _numToDateTime(number: unknown): ConvertTimeResult | undefined {
  let ret;
  let s = String(number);

  // Pad short numbers to 6 digits for YYMMDD format
  if (/^[0-9]+$/.test(s) && s.length < 6) {
    s = s.padStart(6, '0');
  }

  let match = s.match(DATETIME4_REGEX);
  if (match && match[1] && match[2] && match[3] && match[4] && match[5]) {
    const year = match[1];
    const month = match[2];
    const day = match[3];
    const hour = match[4];
    const min = match[5];
    const sec = match[7] ?? '0';
    const fraction = parseFloat('0' + match[8]);
    ret = _partsToTime('datetime', year, month, day, hour, min, sec, fraction);
  }
  if (ret === undefined) {
    match = s.match(DATETIME2_REGEX);
    if (match && match[1] && match[2] && match[3] && match[4] && match[5]) {
      const year = _fix2year(match[1]);
      const month = match[2];
      const day = match[3];
      const hour = match[4];
      const min = match[5];
      const sec = match[7] ?? '0';
      const fraction = parseFloat('0' + match[8]);
      ret = _partsToTime(
        'datetime',
        year,
        month,
        day,
        hour,
        min,
        sec,
        fraction
      );
    }
  }
  if (ret === undefined) {
    match = s.match(DATE4_REGEX);
    if (match && match[1] && match[2] && match[3]) {
      const year = match[1];
      const month = match[2];
      const day = match[3];
      ret = _partsToTime('date', year, month, day, 0, 0, 0);
    }
  }
  if (ret === undefined) {
    match = s.match(DATE2_REGEX);
    if (match && match[1] && match[2] && match[3]) {
      const year = _fix2year(match[1]);
      const month = match[2];
      const day = match[3];
      ret = _partsToTime('date', year, month, day, 0, 0, 0);
    }
  }
  return ret;
}
function _numToTime(
  number: number,
  allowOverflow: boolean
): number | undefined {
  const negative = number < 0;
  let rest = Math.abs(number);
  const hours = Math.floor(rest / 10000);
  rest -= hours * 10000;
  const minutes = Math.floor(rest / 100);
  rest -= minutes * 100;
  if (
    minutes > 59 ||
    rest >= 60 ||
    (!allowOverflow && hours > MAX_TIME_SECONDS / HOUR)
  ) {
    return undefined;
  }
  const time = hours * HOUR + minutes * MINUTE + rest;
  return negative ? -time : time;
}
export function getDecimals(value: MysqlValue, max?: number): number {
  let ret = 0;
  if (typeof value === 'number') {
    ret = String(value).split('.')[1]?.length ?? 0;
  } else if (typeof value === 'string') {
    ret = value.split('.')[1]?.length ?? 0;
  }
  if (max !== undefined) {
    ret = Math.min(max, ret);
  }
  return ret;
}
function _pad2(num: unknown): string {
  return String(num).padStart(2, '0');
}
function _pad4(num: unknown): string {
  return String(num).padStart(4, '0');
}
function _fix2year(num: unknown): string | number {
  if (typeof num === 'string' && num.length <= 2) {
    const parsed = parseInt(num, 10);
    if (parsed >= 0 && parsed <= 69) {
      return parsed + 2000;
    } else if (parsed >= 70 && parsed <= 99) {
      return parsed + 1900;
    }
  }
  // Return as-is if not a 2-digit string
  return typeof num === 'string' || typeof num === 'number' ? num : String(num);
}
function _partsToTime(
  type: string,
  year: string | number,
  month: string | number,
  day: string | number,
  hour: string | number,
  min: string | number,
  sec: string | number,
  fraction?: number
): ConvertTimeResult | undefined {
  const iso = `${_pad4(year)}-${_pad2(month)}-${_pad2(day)}T${_pad2(
    hour
  )}:${_pad2(min)}:${_pad2(sec)}Z`;
  const time = Date.parse(iso);
  let ret: ConvertTimeResult | undefined;
  if (!isNaN(time) && new Date(time).getUTCDate() === Number(day)) {
    ret = { type, time: time / 1000, fraction };
  }
  return ret;
}
interface ToNumber {
  toNumber(): number | null;
}
function _isToNumber(value: unknown): value is ToNumber {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'toNumber' in value &&
    typeof value.toNumber === 'function'
  );
}
function _coerceTemporalOperand(value: MysqlValue): MysqlValue | undefined {
  if (Buffer.isBuffer(value)) {
    return value.toString();
  }
  if (value instanceof SQLJson) {
    return typeof value.node === 'string' ? value.node : undefined;
  }
  return value;
}
function _jsonNodeToScalar(node: unknown): MysqlValue {
  if (typeof node === 'boolean') {
    return node ? 1 : 0;
  } else if (
    typeof node === 'string' ||
    typeof node === 'number' ||
    typeof node === 'bigint'
  ) {
    return node;
  } else if (node === undefined) {
    return null;
  }
  return 0;
}

export function isParsableDateTimeString(value: string): boolean {
  return (
    _stringToDateTime(value) !== undefined || _stringToDate(value) !== undefined
  );
}
