// Keyword, function and operator tables used by the fast path parser.

// Generic functions that reach the final proc_func_name alternative of func_call
// in pegjs/mysql.pegjs. No special-form alternative matches these names.
export const SIMPLE_FUNCTIONS: ReadonlySet<string> = new Set([
  'ABS', 'ACOS', 'ASCII', 'ASIN', 'ATAN', 'ATAN2', 'BIN', 'CEIL', 'CEILING', 'CHAR', 'CHARSET',
  'CHAR_LENGTH', 'COALESCE', 'COERCIBILITY', 'COLLATION', 'CONCAT', 'CONCAT_WS', 'CONNECTION_ID', 'CONV',
  'CONVERT_TZ', 'COS', 'COT', 'CRC32', 'CURDATE', 'CURTIME', 'DATABASE', 'DATE', 'DATEDIFF', 'DATE_FORMAT',
  'DAY', 'DAYNAME', 'DAYOFMONTH', 'DAYOFWEEK', 'DAYOFYEAR', 'DEGREES', 'ELT', 'EXP', 'FIELD', 'FLOOR',
  'FORMAT', 'FOUND_ROWS', 'FROM_DAYS', 'FROM_UNIXTIME', 'GREATEST', 'HEX', 'HOUR', 'IF', 'IFNULL',
  'INET_ATON', 'INSTR', 'ISNULL', 'JSON_ARRAY', 'JSON_ARRAY_APPEND', 'JSON_ARRAY_INSERT', 'JSON_CONTAINS',
  'JSON_CONTAINS_PATH', 'JSON_DEPTH', 'JSON_EXTRACT', 'JSON_INSERT', 'JSON_KEYS', 'JSON_LENGTH',
  'JSON_MERGE_PATCH', 'JSON_MERGE_PRESERVE', 'JSON_OBJECT', 'JSON_OVERLAPS', 'JSON_PRETTY', 'JSON_QUOTE',
  'JSON_REMOVE', 'JSON_REPLACE', 'JSON_SCHEMA_VALID', 'JSON_SEARCH', 'JSON_SET', 'JSON_TYPE', 'JSON_UNQUOTE',
  'JSON_VALID', 'LAST_DAY', 'LAST_INSERT_ID', 'LCASE', 'LEAST', 'LEFT', 'LENGTH', 'LN', 'LOCATE', 'LOG',
  'LOG10', 'LOG2', 'LOWER', 'LPAD', 'LTRIM', 'MAKEDATE', 'MD5', 'MINUTE', 'MOD', 'MONTH', 'MONTHNAME', 'NOW',
  'NULLIF', 'OCT', 'ORD', 'PI', 'POW', 'POWER', 'QUARTER', 'RADIANS', 'RAND', 'REGEXP_INSTR', 'REGEXP_LIKE',
  'REGEXP_REPLACE', 'REGEXP_SUBSTR', 'REPEAT', 'REPLACE', 'REVERSE', 'RIGHT', 'ROUND', 'ROW_COUNT', 'RPAD',
  'RTRIM', 'SECOND', 'SEC_TO_TIME', 'SHA1', 'SHA2', 'SIGN', 'SIN', 'SLEEP', 'SPACE', 'SQRT', 'STRCMP',
  'STR_TO_DATE', 'SUBSTRING', 'SUBSTRING_INDEX', 'TAN', 'TIME_FORMAT', 'TIME_TO_SEC', 'TO_DAYS', 'TRUNCATE',
  'UCASE', 'UNHEX', 'UNIX_TIMESTAMP', 'UPPER', 'UUID', 'VERSION', 'WEEK', 'YEAR',
])

// Words that Peggy reads as SELECT query options or modifiers, not as columns.
export const SELECT_OPTION_WORDS: ReadonlySet<string> = new Set([
  'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_BIG_RESULT', 'SQL_SMALL_RESULT', 'SQL_BUFFER_RESULT',
  'HIGH_PRIORITY', 'STRAIGHT_JOIN',
])

export const CAST_TARGETS: ReadonlySet<string> = new Set(['CHAR', 'SIGNED', 'UNSIGNED', 'DECIMAL', 'DATE', 'DATETIME', 'DOUBLE', 'TIME', 'JSON'])

export const COMPARISON_OPS: ReadonlySet<string> = new Set(['<=>', '>=', '>', '<=', '<>', '<', '=', '!='])
// Names that a plain object inherits from Object.prototype. See finishColumnList.
export const OBJECT_PROTOTYPE_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype))
export const UNARY_OPS: ReadonlySet<string> = new Set(['!', '-', '+', '~'])
// Aggregates in the subset. GROUP_CONCAT and the statistical and JSON forms decline.
export const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])
// Units after INTERVAL expr. These are the interval_unit alternatives that MySQL 8.4 accepts.
// W, WK, WEEKS, DAYS, quoted units and other spellings that Peggy accepts are declined.
export const INTERVAL_UNITS: ReadonlySet<string> = new Set([
  'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MICROSECOND',
  'SECOND_MICROSECOND', 'MINUTE_MICROSECOND', 'MINUTE_SECOND', 'HOUR_MICROSECOND', 'HOUR_SECOND',
  'HOUR_MINUTE', 'DAY_MICROSECOND', 'DAY_SECOND', 'DAY_MINUTE', 'DAY_HOUR', 'YEAR_MONTH',
])
// Functions whose second argument may be a bare INTERVAL expr unit.
export const DATE_INTERVAL_FUNCTIONS: ReadonlySet<string> = new Set(['DATE_ADD', 'DATE_SUB', 'ADDDATE', 'SUBDATE'])
