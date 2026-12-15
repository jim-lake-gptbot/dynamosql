// Keyword, function and operator tables used by the fast path parser.

// Generic functions that reach the final proc_func_name alternative of func_call
// in pegjs/mysql.pegjs. No special-form alternative matches these names.
export const SIMPLE_FUNCTIONS: ReadonlySet<string> = new Set([
  'ABS', 'CEIL', 'CEILING', 'COALESCE', 'COERCIBILITY', 'COLLATION', 'CONCAT', 'CONCAT_WS',
  'FLOOR', 'FROM_UNIXTIME', 'GREATEST', 'HEX', 'IF', 'IFNULL', 'JSON_ARRAY', 'JSON_EXTRACT',
  'LEAST', 'LEFT', 'LENGTH', 'LOWER', 'MOD', 'NULLIF', 'POWER', 'REPEAT', 'ROUND', 'SIGN',
  'SQRT', 'SUBSTRING', 'SUBSTRING_INDEX', 'UPPER',
])

// Words that Peggy reads as SELECT query options or modifiers, not as columns.
export const SELECT_OPTION_WORDS: ReadonlySet<string> = new Set([
  'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_BIG_RESULT', 'SQL_SMALL_RESULT', 'SQL_BUFFER_RESULT',
  'HIGH_PRIORITY', 'STRAIGHT_JOIN',
])

export const CAST_TARGETS: ReadonlySet<string> = new Set(['CHAR', 'SIGNED', 'UNSIGNED', 'DECIMAL', 'DATE', 'DATETIME', 'DOUBLE'])

export const COMPARISON_OPS: ReadonlySet<string> = new Set(['<=>', '>=', '>', '<=', '<>', '<', '=', '!='])
// Names that a plain object inherits from Object.prototype. See finishColumnList.
export const OBJECT_PROTOTYPE_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype))
export const UNARY_OPS: ReadonlySet<string> = new Set(['!', '-', '+', '~'])
// Aggregates in the subset. GROUP_CONCAT and the statistical and JSON forms decline.
export const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])
