import { COLLATION_NAMES, type CollationName } from './collations';
import type { IndexSpec } from './index';
import { getCanonicalBytes, getWeightStringBytes } from './max_bytes';

export type ColumnKind =
  | 'int'
  | 'bit'
  | 'decimalSmall'
  | 'decimalWide'
  | 'float'
  | 'double'
  | 'date'
  | 'time'
  | 'datetime'
  | 'timestamp'
  | 'year'
  | 'char'
  | 'binary';

export interface ColumnPlan {
  readonly kind: ColumnKind;
  readonly nullable: boolean;
  readonly signed: boolean;
  readonly width: number;
  readonly isBigint: boolean;
  readonly min: bigint;
  readonly max: bigint;
  readonly precision: number;
  readonly scale: number;
  readonly hashWidth: number;
  readonly btreeWidth: number;
  readonly btreeBias: bigint;
  readonly collation: CollationName | undefined;
  readonly length: number;
  readonly btreeMaxBytes: number;
}

export type HashKind = 'number' | 'bigint' | 'string' | 'buffer' | 'digest';

interface IndexPlanBase {
  readonly columns: readonly ColumnPlan[];
  readonly nullableCount: number;
  readonly hashKind: HashKind;
  readonly maxBytes: number;
  readonly tupleBytes: number;
}

export interface BtreePlan extends IndexPlanBase {
  readonly indexType: 'BTREE';
}

export interface HashPlan extends IndexPlanBase {
  readonly indexType: 'HASH';
  readonly unique: boolean;
}

export type IndexPlan = BtreePlan | HashPlan;

export const MAX_BTREE_TUPLE_BYTES = 1012;

const BTREE_SUFFIX_BYTES = 12;
const HASH_DIGEST_BYTES = 32;
const HASH_CHARACTER_LIMIT = 32;
const HASH_BINARY_LIMIT = 2048;
const BIT_BIGINT_THRESHOLD = 54;
const DECIMAL_SMALL_MAX_PRECISION = 15;

const INT32_MIN = -(2n ** 31n);
const INT32_MAX = 2n ** 31n - 1n;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const TIME_LIMIT = 3020399000000n;

const COLLATION_SET: ReadonlySet<string> = new Set<string>(COLLATION_NAMES);
const FIXED_TYPES: ReadonlySet<string> = new Set<string>([
  'FLOAT',
  'DOUBLE',
  'DOUBLE PRECISION',
  'REAL',
  'DATE',
  'TIME',
  'DATETIME',
  'TIMESTAMP',
  'YEAR',
]);
const OPTIONAL_FIELDS = [
  'collation',
  'length',
  'precision',
  'scale',
  'unsigned',
] as const;

type OptionalField = (typeof OPTIONAL_FIELDS)[number];
type ColumnFields = Partial<Omit<ColumnPlan, 'kind' | 'nullable'>>;

interface ColumnSource {
  readonly label: string;
  readonly record: Readonly<Record<string, unknown>>;
}

interface HashChoice {
  readonly hashKind: HashKind;
  readonly maxBytes: number;
}

const DIGEST_CHOICE: HashChoice = {
  hashKind: 'digest',
  maxBytes: HASH_DIGEST_BYTES,
};

export function planIndex(spec: IndexSpec): IndexPlan {
  const raw: unknown = spec;
  if (!isRecord(raw)) {
    throw new TypeError('Index spec must be an object');
  }
  const { indexType, columns: rawColumns } = raw;
  if (!isIndexType(indexType)) {
    throw new Error(`Unsupported index type: ${String(indexType)}`);
  }
  if (!isList(rawColumns) || rawColumns.length === 0) {
    throw new Error('Index spec requires a nonempty columns array');
  }
  const columns = rawColumns.map((column, position) =>
    planColumn(column, position)
  );
  const nullableCount = columns.filter((column) => column.nullable).length;
  if (indexType === 'HASH') {
    const unique = Boolean(raw.unique);
    const choice = hashChoice(columns, nullableCount);
    return {
      indexType,
      unique,
      columns,
      nullableCount,
      hashKind: choice.hashKind,
      maxBytes: choice.maxBytes,
      tupleBytes: 0,
    };
  }
  const tupleBytes = btreeTupleBytes(columns);
  return {
    indexType,
    columns,
    nullableCount,
    hashKind: 'digest',
    maxBytes: addSafe(tupleBytes, BTREE_SUFFIX_BYTES),
    tupleBytes,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isIndexType(value: unknown): value is IndexPlan['indexType'] {
  return value === 'BTREE' || value === 'HASH';
}

function isCollationName(value: string): value is CollationName {
  return COLLATION_SET.has(value);
}

function pow2(bits: number): bigint {
  return 1n << BigInt(bits);
}

function smallestWidth(fits: (width: number) => boolean): number {
  let width = 1;
  while (!fits(width)) {
    width += 1;
  }
  return width;
}

function addSafe(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError('Index column sizes exceed the safe integer range');
  }
  return sum;
}

function btreeTupleBytes(columns: readonly ColumnPlan[]): number {
  let total = 0;
  for (const column of columns) {
    total = addSafe(total, column.btreeMaxBytes);
  }
  return total;
}

function hashChoice(
  columns: readonly ColumnPlan[],
  nullableCount: number
): HashChoice {
  const [only] = columns;
  if (only === undefined || columns.length > 1 || nullableCount > 0) {
    return DIGEST_CHOICE;
  }
  switch (only.kind) {
    case 'int':
    case 'bit':
      return {
        hashKind: only.isBigint ? 'bigint' : 'number',
        maxBytes: only.width,
      };
    case 'float':
    case 'double':
    case 'decimalSmall':
      return { hashKind: 'number', maxBytes: only.width };
    case 'decimalWide':
      return { hashKind: 'buffer', maxBytes: only.hashWidth };
    case 'char': {
      if (only.collation === undefined) {
        throw new Error('Character column has no collation');
      }
      const canonical = getCanonicalBytes(only.collation, only.length);
      return canonical < HASH_CHARACTER_LIMIT
        ? { hashKind: 'string', maxBytes: canonical }
        : DIGEST_CHOICE;
    }
    case 'binary':
      return only.length <= HASH_BINARY_LIMIT
        ? { hashKind: 'buffer', maxBytes: only.length }
        : DIGEST_CHOICE;
    default:
      return DIGEST_CHOICE;
  }
}

function planColumn(value: unknown, position: number): ColumnPlan {
  const label = `columns[${String(position)}]`;
  if (!isRecord(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const type = value.mysqlType;
  if (typeof type !== 'string') {
    throw new TypeError(`${label}.mysqlType must be a string`);
  }
  const source: ColumnSource = { label, record: value };
  const width = integerWidth(type);
  if (width !== undefined) {
    return planInteger(source, type, width);
  }
  switch (type) {
    case 'BIT':
      return planBit(source);
    case 'DECIMAL':
    case 'DEC':
    case 'NUMERIC':
      return planDecimal(source, type);
    case 'CHAR':
    case 'VARCHAR':
    case 'NCHAR':
    case 'NVARCHAR':
    case 'CHARACTER VARYING':
    case 'TINYTEXT':
    case 'TEXT':
    case 'MEDIUMTEXT':
    case 'LONGTEXT':
      return planCharacter(source, type);
    case 'BINARY':
    case 'VARBINARY':
    case 'TINYBLOB':
    case 'BLOB':
    case 'MEDIUMBLOB':
    case 'LONGBLOB':
      return planBinary(source, type);
    default:
      if (!FIXED_TYPES.has(type)) {
        throw new Error(`${label} has unsupported type ${type}`);
      }
      rejectFields(source, type, []);
      return planFixed(source, type);
  }
}

function integerWidth(type: string): number | undefined {
  switch (type) {
    case 'TINYINT':
    case 'BOOL':
    case 'BOOLEAN':
      return 1;
    case 'SMALLINT':
      return 2;
    case 'MEDIUMINT':
      return 3;
    case 'INT':
    case 'INTEGER':
      return 4;
    case 'BIGINT':
    case 'SERIAL':
      return 8;
    default:
      return undefined;
  }
}

function planInteger(
  source: ColumnSource,
  type: string,
  width: number
): ColumnPlan {
  const isSerial = type === 'SERIAL';
  rejectFields(source, type, isSerial ? [] : ['unsigned']);
  const signed = !isSerial && !(optionalBoolean(source, 'unsigned') ?? false);
  const bits = 8 * width;
  return makePlan(source, 'int', {
    signed,
    width,
    isBigint: type === 'BIGINT' || isSerial,
    min: signed ? -pow2(bits - 1) : 0n,
    max: signed ? pow2(bits - 1) - 1n : pow2(bits) - 1n,
    btreeBias: signed ? pow2(bits - 1) : 0n,
    btreeMaxBytes: 1 + width,
  });
}

function planBit(source: ColumnSource): ColumnPlan {
  rejectFields(source, 'BIT', ['length']);
  const length = requireInteger(source, 'length', 1, 64);
  const width = Math.ceil(length / 8);
  return makePlan(source, 'bit', {
    width,
    isBigint: length >= BIT_BIGINT_THRESHOLD,
    max: pow2(length) - 1n,
    length,
    btreeMaxBytes: 1 + width,
  });
}

function planDecimal(source: ColumnSource, type: string): ColumnPlan {
  rejectFields(source, type, ['precision', 'scale']);
  const precision = requireInteger(source, 'precision', 1, 65);
  const scale = requireInteger(source, 'scale', 0, 30);
  if (scale > precision) {
    throw new RangeError(`${source.label} scale must not exceed precision`);
  }
  if (precision <= DECIMAL_SMALL_MAX_PRECISION) {
    return makePlan(source, 'decimalSmall', {
      signed: true,
      width: 8,
      precision,
      scale,
      btreeMaxBytes: 9,
    });
  }
  const digits = 10n ** BigInt(precision) - 1n;
  const hashWidth = smallestWidth((width) => digits < pow2(8 * width - 1));
  const btreeWidth = smallestWidth((width) => 2n * digits < pow2(8 * width));
  return makePlan(source, 'decimalWide', {
    signed: true,
    width: hashWidth,
    hashWidth,
    btreeWidth,
    isBigint: true,
    min: -digits,
    max: digits,
    btreeBias: digits,
    precision,
    scale,
    btreeMaxBytes: 1 + btreeWidth,
  });
}

function planCharacter(source: ColumnSource, type: string): ColumnPlan {
  rejectFields(source, type, ['collation', 'length']);
  const collation = requireCollation(source);
  const length = requireInteger(source, 'length', 0, Number.MAX_SAFE_INTEGER);
  return makePlan(source, 'char', {
    collation,
    length,
    btreeMaxBytes: safeBytes(getWeightStringBytes(collation, length)),
  });
}

function planBinary(source: ColumnSource, type: string): ColumnPlan {
  rejectFields(source, type, ['length']);
  const length = requireInteger(source, 'length', 0, Number.MAX_SAFE_INTEGER);
  return makePlan(source, 'binary', {
    length,
    btreeMaxBytes: safeBytes(1 + 2 * length + 2),
  });
}

function safeBytes(bytes: number): number {
  if (!Number.isSafeInteger(bytes)) {
    throw new RangeError('Index column sizes exceed the safe integer range');
  }
  return bytes;
}

function planFixed(source: ColumnSource, type: string): ColumnPlan {
  switch (type) {
    case 'FLOAT':
      return makePlan(source, 'float', {
        signed: true,
        width: 4,
        btreeMaxBytes: 5,
      });
    case 'DOUBLE':
    case 'DOUBLE PRECISION':
    case 'REAL':
      return makePlan(source, 'double', {
        signed: true,
        width: 8,
        btreeMaxBytes: 9,
      });
    case 'DATE':
      return makePlan(source, 'date', {
        signed: true,
        width: 4,
        min: INT32_MIN,
        max: INT32_MAX,
        btreeMaxBytes: 5,
      });
    case 'TIME':
      return makePlan(source, 'time', {
        signed: true,
        width: 8,
        min: -TIME_LIMIT,
        max: TIME_LIMIT,
        btreeBias: pow2(63),
        btreeMaxBytes: 9,
      });
    case 'DATETIME':
      return makePlan(source, 'datetime', {
        signed: true,
        width: 8,
        isBigint: true,
        min: INT64_MIN,
        max: INT64_MAX,
        btreeBias: pow2(63),
        btreeMaxBytes: 9,
      });
    case 'TIMESTAMP':
      return makePlan(source, 'timestamp', {
        signed: true,
        width: 8,
        isBigint: true,
        min: INT64_MIN,
        max: INT64_MAX,
        btreeBias: pow2(63),
        btreeMaxBytes: 9,
      });
    case 'YEAR':
      return makePlan(source, 'year', {
        width: 4,
        min: 1901n,
        max: 2155n,
        btreeMaxBytes: 5,
      });
    default:
      throw new Error(`${source.label} has unsupported type ${type}`);
  }
}

function makePlan(
  source: ColumnSource,
  kind: ColumnKind,
  fields: ColumnFields
): ColumnPlan {
  const width = fields.width ?? 0;
  return {
    kind,
    nullable: optionalBoolean(source, 'nullable') ?? false,
    signed: fields.signed ?? false,
    width,
    isBigint: fields.isBigint ?? false,
    min: fields.min ?? 0n,
    max: fields.max ?? 0n,
    precision: fields.precision ?? 0,
    scale: fields.scale ?? 0,
    hashWidth: fields.hashWidth ?? width,
    btreeWidth: fields.btreeWidth ?? width,
    btreeBias: fields.btreeBias ?? 0n,
    collation: fields.collation,
    length: fields.length ?? 0,
    btreeMaxBytes: fields.btreeMaxBytes ?? 0,
  };
}

function rejectFields(
  source: ColumnSource,
  type: string,
  allowed: readonly OptionalField[]
): void {
  for (const field of OPTIONAL_FIELDS) {
    if (!allowed.includes(field) && source.record[field] !== undefined) {
      throw new Error(`${source.label} ${type} does not take ${field}`);
    }
  }
}

function optionalBoolean(
  source: ColumnSource,
  key: string
): boolean | undefined {
  const value = source.record[key];
  if (value === undefined || typeof value === 'boolean') {
    return value;
  }
  throw new TypeError(`${source.label}.${key} must be a boolean`);
}

function requireInteger(
  source: ColumnSource,
  key: string,
  min: number,
  max: number
): number {
  const value = source.record[key];
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RangeError(
      `${source.label}.${key} must be an integer from ${String(min)} to ${String(max)}`
    );
  }
  return value;
}

function requireCollation(source: ColumnSource): CollationName {
  const value = source.record.collation;
  if (typeof value !== 'string' || !isCollationName(value)) {
    throw new Error(
      `${source.label} requires a supported collation, got ${String(value)}`
    );
  }
  return value;
}
