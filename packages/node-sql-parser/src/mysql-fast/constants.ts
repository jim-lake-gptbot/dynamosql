// Keyword, function and operator tables used by the fast path parser.

// Generic functions that reach the final proc_func_name alternative of func_call
// in pegjs/mysql.pegjs. No special-form alternative matches these names.
export const SIMPLE_FUNCTIONS: ReadonlySet<string> = new Set([
  'ABS', 'ACOS', 'ADDTIME', 'AES_DECRYPT', 'AES_ENCRYPT', 'ANY_VALUE', 'ASCII', 'ASIN', 'ATAN', 'CURRENT_ROLE', 'ROW',
  'ATAN2', 'BENCHMARK', 'BIN', 'BIN_TO_UUID', 'BIT_COUNT', 'BIT_LENGTH', 'CEIL', 'CEILING', 'CHAR',
  'CHARACTER_LENGTH', 'CHARSET', 'CHAR_LENGTH', 'COALESCE', 'COERCIBILITY', 'COLLATION', 'COMPRESS',
  'CONCAT', 'CONCAT_WS', 'CONNECTION_ID', 'CONV', 'CONVERT_TZ', 'COS', 'COT', 'CRC32', 'CURDATE',
  'CURTIME', 'DATABASE', 'DATE', 'DATEDIFF', 'DATE_FORMAT', 'DAY', 'DAYNAME', 'DAYOFMONTH',
  'DAYOFWEEK', 'DAYOFYEAR', 'DEGREES', 'ELT', 'EXP', 'EXPORT_SET', 'FIELD', 'FIND_IN_SET', 'FLOOR',
  'FORMAT', 'FORMAT_BYTES', 'FORMAT_PICO_TIME', 'FOUND_ROWS', 'FROM_BASE64', 'FROM_DAYS',
  'FROM_UNIXTIME', 'GET_LOCK', 'GREATEST', 'HEX', 'HOUR', 'IF', 'IFNULL', 'INET_ATON', 'INET_NTOA',
  'INSTR', 'ISNULL', 'IS_FREE_LOCK', 'IS_USED_LOCK', 'IS_UUID', 'JSON_ARRAY', 'JSON_ARRAY_APPEND',
  'JSON_ARRAY_INSERT', 'JSON_CONTAINS', 'JSON_CONTAINS_PATH', 'JSON_DEPTH', 'JSON_EXTRACT',
  'JSON_INSERT', 'JSON_KEYS', 'JSON_LENGTH', 'JSON_MERGE', 'JSON_MERGE_PATCH',
  'JSON_MERGE_PRESERVE', 'JSON_OBJECT', 'JSON_OVERLAPS', 'JSON_PRETTY', 'JSON_QUOTE', 'JSON_REMOVE',
  'JSON_REPLACE', 'JSON_SCHEMA_VALID', 'JSON_SCHEMA_VALIDATION_REPORT', 'JSON_SEARCH', 'JSON_SET',
  'JSON_STORAGE_FREE', 'JSON_STORAGE_SIZE', 'JSON_TYPE', 'JSON_UNQUOTE', 'JSON_VALID', 'LAST_DAY',
  'LAST_INSERT_ID', 'LCASE', 'LEAST', 'LEFT', 'LENGTH', 'LN', 'LOCATE', 'LOG', 'LOG10', 'LOG2',
  'LOWER', 'LPAD', 'LTRIM', 'MAKEDATE', 'MAKETIME', 'MAKE_SET', 'MD5', 'MICROSECOND', 'MID',
  'MINUTE', 'MOD', 'MONTH', 'MONTHNAME', 'NAME_CONST', 'NOW', 'NULLIF', 'OCT', 'OCTET_LENGTH',
  'ORD', 'PERIOD_ADD', 'PERIOD_DIFF', 'PI', 'POW', 'POWER', 'QUARTER', 'QUOTE', 'RADIANS', 'RAND',
  'RANDOM_BYTES', 'REGEXP_INSTR', 'REGEXP_LIKE', 'REGEXP_REPLACE', 'REGEXP_SUBSTR',
  'RELEASE_ALL_LOCKS', 'RELEASE_LOCK', 'REPEAT', 'REPLACE', 'REVERSE', 'RIGHT', 'ROUND',
  'ROW_COUNT', 'RPAD', 'RTRIM', 'SECOND', 'SEC_TO_TIME', 'SHA', 'SHA1', 'SHA2', 'SIGN', 'SIN',
  'SCHEMA', 'SLEEP', 'SOUNDEX', 'SPACE', 'SQRT', 'ST_CONTAINS', 'ST_DISTANCE', 'ST_GEOMFROMTEXT',
  'ST_INTERSECTS', 'ST_ASTEXT', 'ST_WITHIN', 'STATEMENT_DIGEST', 'STATEMENT_DIGEST_TEXT', 'STRCMP',
  'STR_TO_DATE', 'SUBSTR', 'SUBSTRING', 'SUBSTRING_INDEX', 'SUBTIME', 'SYSDATE', 'TAN', 'TIME',
  'TIMEDIFF', 'TIMESTAMP', 'TIME_FORMAT', 'TIME_TO_SEC', 'TO_BASE64', 'TO_DAYS', 'TO_SECONDS',
  'TRUNCATE', 'UCASE', 'UNCOMPRESS', 'UNCOMPRESSED_LENGTH', 'UNHEX', 'UNIX_TIMESTAMP', 'UPPER',
  'UUID', 'UUID_SHORT', 'UUID_TO_BIN', 'VERSION', 'WEEK', 'WEEKDAY', 'WEEKOFYEAR', 'WEIGHT_STRING', 'YEAR',
  'YEARWEEK',
])

// Words that Peggy reads as SELECT query options or modifiers, not as columns. A word that starts
// with one of them and is longer declines too (see startsWithSelectOption).
const SELECT_OPTION_LIST: readonly string[] = [
  'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_BIG_RESULT', 'SQL_SMALL_RESULT', 'SQL_BUFFER_RESULT',
  'HIGH_PRIORITY', 'STRAIGHT_JOIN',
]

// The option words that the fast path models as an exact match, in the uppercase form Peggy keeps.
export type SelectOptionWord = 'SQL_CALC_FOUND_ROWS' | 'SQL_NO_CACHE' | 'SQL_BIG_RESULT' | 'SQL_SMALL_RESULT'
  | 'SQL_BUFFER_RESULT' | 'HIGH_PRIORITY' | 'STRAIGHT_JOIN'

export function isSelectOptionWord(upper: string): upper is SelectOptionWord {
  return SELECT_OPTION_LIST.includes(upper)
}

// True for a word that is one of the SELECT option words or starts with one. Peggy splits
// `SQL_NO_CACHEx` into the option and the column `x`, so a longer word declines too.
export function startsWithSelectOption(upper: string): boolean {
  for (let i = 0; i < SELECT_OPTION_LIST.length; i += 1) {
    if (upper.startsWith(SELECT_OPTION_LIST[i])) return true
  }
  return false
}

export const CAST_TARGETS: ReadonlySet<string> = new Set(['CHAR', 'NCHAR', 'SIGNED', 'UNSIGNED', 'DECIMAL', 'DEC', 'DATE', 'DATETIME', 'DOUBLE', 'TIME', 'JSON', 'BINARY', 'YEAR', 'FLOAT', 'REAL', 'POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION'])

export const COMPARISON_OPS: ReadonlySet<string> = new Set(['<=>', '>=', '>', '<=', '<>', '<', '=', '!='])
// Names that a plain object inherits from Object.prototype. See finishColumnList.
export const OBJECT_PROTOTYPE_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype))
export const UNARY_OPS: ReadonlySet<string> = new Set(['!', '-', '+', '~'])
// Aggregates in the subset. GROUP_CONCAT has its own parser. The statistical and JSON forms
// in STAT_AGGREGATE_FUNCTIONS have another. Other statistical names decline.
export const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])
export const STAT_AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set([
  'BIT_OR', 'BIT_AND', 'BIT_XOR', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG',
  'VAR_POP', 'VAR_SAMP', 'VARIANCE', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'STD',
])
// Units after INTERVAL expr. These are the interval_unit alternatives that MySQL 8.4 accepts.
// W, WK, WEEKS, DAYS, quoted units and other spellings that Peggy accepts are declined.
export const INTERVAL_UNITS: ReadonlySet<string> = new Set([
  'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MICROSECOND',
  'SECOND_MICROSECOND', 'MINUTE_MICROSECOND', 'MINUTE_SECOND', 'HOUR_MICROSECOND', 'HOUR_SECOND',
  'HOUR_MINUTE', 'DAY_MICROSECOND', 'DAY_SECOND', 'DAY_MINUTE', 'DAY_HOUR', 'YEAR_MONTH',
])
// Functions whose second argument may be a bare INTERVAL expr unit.
export const DATE_INTERVAL_FUNCTIONS: ReadonlySet<string> = new Set(['DATE_ADD', 'DATE_SUB', 'ADDDATE', 'SUBDATE'])
