import { zstdCompressSync } from 'node:zlib';

import { SQLError } from '@/error';
import {
  exactDecimalCoefficient,
  exactDecimalText,
} from '@/lib/helpers/sql_conversion';
import { SQLDate } from '@/lib/types/sql_date';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import { SQLTime } from '@/lib/types/sql_time';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import type { CellRow, CellValue } from '../index';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';

const MIN_DOUBLE_N = 1e-130;
const MAX_DOUBLE_N = 9.999999999999999248677616e125;
const MICROS_PER_SECOND = 1000000n;
const MAX_TIME_MICROS = 3020399000000n;
const MIN_YEAR = 1901;
const MAX_YEAR = 2155;
const SECONDS_PER_DAY = 86400;

export function encodeRow(table: TableDef, row: CellRow): ItemRecord {
  const item: ItemRecord = {};
  for (const column of table.columns) {
    const value = row[column.column_name] ?? null;
    item[column.dynamodb_name] =
      value === null ? { NULL: true } : encodeValue(column, value);
  }
  return item;
}

function encodeValue(
  column: ColumnDef,
  value: NonNullable<CellValue>
): AttributeValue {
  switch (column.mysql_type) {
    case 'TINYINT':
    case 'SMALLINT':
    case 'MEDIUMINT':
    case 'INT':
    case 'BIGINT':
    case 'BIT':
      return { N: integerText(column, value) };
    case 'DECIMAL':
      return decimalAttr(column, value instanceof SQLDecimal ? value : String(value));
    case 'FLOAT':
      return floatAttr(column, Number(value));
    case 'DOUBLE':
      return doubleAttr(column, Number(value));
    case 'CHAR':
    case 'VARCHAR':
    case 'TINYTEXT':
    case 'TEXT':
    case 'MEDIUMTEXT':
    case 'LONGTEXT':
      return { S: String(value) };
    case 'BINARY':
    case 'VARBINARY':
    case 'TINYBLOB':
    case 'BLOB':
    case 'MEDIUMBLOB':
    case 'LONGBLOB':
      return { B: Buffer.isBuffer(value) ? value : Buffer.from(String(value)) };
    case 'JSON':
      return { B: zstdCompressSync(Buffer.from(String(value), 'utf8')) };
    case 'DATE':
      return { N: String(dateDays(column, value)) };
    case 'DATETIME':
    case 'TIMESTAMP':
      if (!(value instanceof SQLDateTime)) {
        throw new SQLError({
          err: 'ER_DATA_OUT_OF_RANGE',
          args: [column.column_name],
        });
      }
      return { N: dateTimeToMicros(column, value).toString() };
    case 'TIME':
      return { N: timeMicros(column, value).toString() };
    case 'YEAR':
      return { N: String(yearValue(column, value)) };
  }
}

function integerText(column: ColumnDef, value: NonNullable<CellValue>): string {
  if (Buffer.isBuffer(value)) {
    return BigInt(`0x${value.toString('hex') || '0'}`).toString();
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    return value;
  }
  throw new SQLError({
    err: 'ER_DATA_OUT_OF_RANGE',
    args: [column.column_name],
  });
}

function floatAttr(column: ColumnDef, value: number): AttributeValue {
  const float = Math.fround(value);
  if (!Number.isFinite(float)) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return { N: String(float) };
}

function doubleAttr(column: ColumnDef, double: number): AttributeValue {
  if (!Number.isFinite(double)) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  const magnitude = Math.abs(double);
  if (
    double === 0 ||
    (magnitude >= MIN_DOUBLE_N && magnitude <= MAX_DOUBLE_N)
  ) {
    return { N: String(double === 0 ? 0 : double) };
  }
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(double);
  const negative = (bytes.readUInt8(0) & 0x80) !== 0;
  return {
    B: negative
      ? bytes.map((byte) => ~byte & 0xff)
      : bytes.map((byte, index) => (index === 0 ? byte ^ 0x80 : byte)),
  };
}

export function doubleFromOrderedBytes(bytes: Uint8Array): number {
  const restored = Buffer.from(bytes);
  if ((restored[0] ?? 0) & 0x80) {
    restored[0] = (restored[0] ?? 0) ^ 0x80;
  } else {
    for (let i = 0; i < restored.length; i++) {
      restored[i] = ~(restored[i] ?? 0) & 0xff;
    }
  }
  return restored.readDoubleBE(0);
}

function decimalAttr(
  column: ColumnDef,
  value: string | SQLDecimal
): AttributeValue {
  const coefficient = decimalCoefficient(column, value);
  if (declaredPrecision(column) <= 15) {
    return { N: decimalText(column, coefficient) };
  }
  return { B: encodeDecimalCoefficient(column, coefficient) };
}

export function fitsDecimalExactly(
  column: ColumnDef,
  value: CellValue
): boolean {
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    !(value instanceof SQLDecimal)
  ) {
    return false;
  }
  const precision = column.precision;
  const scale = column.scale;
  if (precision === null || scale === null) {
    return false;
  }
  return exactDecimalCoefficient(String(value), precision, scale) !== null;
}

function declaredPrecision(column: ColumnDef): number {
  if (column.precision === null) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return column.precision;
}

function declaredScale(column: ColumnDef): number {
  if (column.scale === null) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return column.scale;
}

function declaredFsp(column: ColumnDef): number {
  if (column.fsp === null || column.fsp < 0 || column.fsp > 6) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return column.fsp;
}

export function decimalCoefficient(
  column: ColumnDef,
  value: string | SQLDecimal
): bigint {
  const precision = declaredPrecision(column);
  const scale = declaredScale(column);
  if (value instanceof SQLDecimal && value.scale === scale) {
    const limit = 10n ** BigInt(precision) - 1n;
    if (value.coefficient > limit || value.coefficient < -limit) {
      throw new SQLError({
        err: 'ER_DATA_OUT_OF_RANGE',
        args: [column.column_name],
      });
    }
    return value.coefficient;
  }
  const coefficient = exactDecimalCoefficient(
    String(value),
    precision,
    scale
  );
  if (coefficient === null) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return coefficient;
}

export function decimalText(column: ColumnDef, coefficient: bigint): string {
  return exactDecimalText(coefficient, declaredScale(column));
}

export function decimalWidth(column: ColumnDef): number {
  const limit = 10n ** BigInt(declaredPrecision(column)) - 1n;
  let width = 1;
  while (2n ** BigInt(8 * width - 1) <= limit) {
    width++;
  }
  return width;
}

function encodeDecimalCoefficient(
  column: ColumnDef,
  coefficient: bigint
): Buffer {
  const width = decimalWidth(column);
  const bytes = Buffer.alloc(width);
  let rest = coefficient;
  for (let i = 0; i < width; i++) {
    bytes[i] = Number(BigInt.asUintN(8, rest));
    rest >>= 8n;
  }
  return bytes;
}

export function decodeDecimalCoefficient(bytes: Uint8Array): bigint {
  const bits = BigInt(bytes.length * 8);
  let unsigned = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    unsigned = (unsigned << 8n) | BigInt(bytes[i] ?? 0);
  }
  return unsigned >= 1n << (bits - 1n) ? unsigned - (1n << bits) : unsigned;
}

function dateDays(column: ColumnDef, value: CellValue): number {
  if (!(value instanceof SQLDate)) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return Math.floor(value.getTime() / SECONDS_PER_DAY);
}

function dateTimeToMicros(column: ColumnDef, value: SQLDateTime): bigint {
  const fraction = BigInt(Math.round(value.getFraction() * 1e6));
  return roundMicros(
    column,
    BigInt(Math.floor(value.getTime())) * MICROS_PER_SECOND + fraction
  );
}

function timeMicros(column: ColumnDef, value: CellValue): bigint {
  if (!(value instanceof SQLTime)) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  const micros = roundMicros(column, BigInt(Math.round(value.getTime() * 1e6)));
  if (micros > MAX_TIME_MICROS || micros < -MAX_TIME_MICROS) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return micros;
}

function yearValue(column: ColumnDef, value: CellValue): number {
  const year = Number(value);
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
    throw new SQLError({
      err: 'ER_DATA_OUT_OF_RANGE',
      args: [column.column_name],
    });
  }
  return year;
}

function roundMicros(column: ColumnDef, micros: bigint): bigint {
  const step = 10n ** BigInt(6 - declaredFsp(column));
  const remainder = ((micros % step) + step) % step;
  const down = micros - remainder;
  return remainder * 2n >= step ? down + step : down;
}

export function payloadJson(item: ItemRecord): string {
  const parts = Object.entries(item).map(([name, attr]) => {
    let text = 'null';
    if (attr.N !== undefined) {
      text = attr.N;
    } else if (attr.S !== undefined) {
      text = JSON.stringify(attr.S);
    } else if (attr.BOOL !== undefined) {
      text = String(attr.BOOL);
    } else if (attr.B !== undefined) {
      text = JSON.stringify({ base64: Buffer.from(attr.B).toString('base64') });
    }
    return `${JSON.stringify(name)}:${text}`;
  });
  return `{${parts.join(',')}}`;
}
