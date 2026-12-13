import type { MysqlType } from '../lib/types/value_type';
import type { DeepReadonly } from '../tools/deep_readonly';

export type Family =
  | 'int'
  | 'bigint'
  | 'year'
  | 'bool'
  | 'decimal'
  | 'double'
  | 'char'
  | 'varchar'
  | 'binary'
  | 'text'
  | 'json'
  | 'date'
  | 'datetime'
  | 'time';

export const FAMILY_BY_MYSQL_TYPE: DeepReadonly<Record<string, Family>> = {
  TINYINT: 'int',
  SMALLINT: 'int',
  MEDIUMINT: 'int',
  INT: 'int',
  INTEGER: 'int',
  BIGINT: 'bigint',
  BIT: 'bigint',
  YEAR: 'year',
  BOOL: 'bool',
  BOOLEAN: 'bool',
  DECIMAL: 'decimal',
  NUMERIC: 'decimal',
  DOUBLE: 'double',
  FLOAT: 'double',
  CHAR: 'char',
  VARCHAR: 'varchar',
  BINARY: 'binary',
  VARBINARY: 'binary',
  TINYBLOB: 'binary',
  BLOB: 'binary',
  MEDIUMBLOB: 'binary',
  LONGBLOB: 'binary',
  TINYTEXT: 'text',
  TEXT: 'text',
  MEDIUMTEXT: 'text',
  LONGTEXT: 'text',
  JSON: 'json',
  DATE: 'date',
  DATETIME: 'datetime',
  TIMESTAMP: 'datetime',
  TIME: 'time',
};

export const INTEGER_FAMILIES: ReadonlySet<Family> = new Set<Family>([
  'int',
  'bigint',
  'year',
  'bool',
]);
export const EXACT_FAMILIES: ReadonlySet<Family> = new Set<Family>([
  ...INTEGER_FAMILIES,
  'decimal',
]);
export const NUMERIC_FAMILIES: ReadonlySet<Family> = new Set<Family>([
  ...EXACT_FAMILIES,
  'double',
]);
export const TEMPORAL_FAMILIES: ReadonlySet<Family> = new Set<Family>([
  'date',
  'datetime',
  'time',
]);
export const STRING_FAMILIES: ReadonlySet<Family> = new Set<Family>([
  'char',
  'varchar',
  'binary',
  'text',
  'json',
]);

export const INTEGER_RANK: DeepReadonly<MysqlType[]> = [
  'TINYINT',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'BIGINT',
];

export const NUMERIC_TEXT_TYPES: ReadonlySet<MysqlType> = new Set<MysqlType>([
  'INT',
  'BIGINT',
  'DECIMAL',
]);

export const TEMPORAL_TEXT_CHARS: DeepReadonly<
  Partial<Record<MysqlType, number>>
> = { DATE: 10, DATETIME: 19, TIMESTAMP: 19, TIME: 10 };

export const INTEGER_COLUMN_LENGTH: DeepReadonly<
  Record<string, number | undefined>
> = {
  INT: 11,
  TINYINT: 4,
  BOOL: 4,
  BOOLEAN: 4,
  SMALLINT: 6,
  MEDIUMINT: 9,
  BIGINT: 20,
  YEAR: 4,
};

export const INTEGER_DEFINITION_TYPES: ReadonlySet<string> = new Set([
  'TINYINT',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'INTEGER',
  'BIGINT',
]);

export const MAX_LONGBLOB_BYTES = 4294967295;
export const MAX_JSON_BYTES = 4294967292;
export const MAX_DECIMAL_PRECISION = 65;
export const MAX_DECIMAL_SCALE = 30;
export const NOT_FIXED_DEC = 31;
export const DEFAULT_DECIMAL_PRECISION = 10;
