import { logger } from '@dynamosql/shared';

import { jsonStringify } from '@/tools/util';

import { CODE_ERRNO } from './constants/mysql';

const DEFAULT_CODE = 'ER_NO';

type ErrorTemplate = (args?: unknown[]) => string;

interface ErrorMapEntry {
  code: string;
  sqlMessage?: string | ErrorTemplate;
  errno?: number;
}

export interface IndexError extends Error {
  index?: number;
}

export interface ErrorInput {
  err?: string;
  code?: string;
  errno?: number;
  sqlMessage?: string;
  message?: string;
  args?: unknown[];
  cause?: unknown;
  index?: number;
}

const ERROR_MAP: Record<string, ErrorMapEntry> = {
  dup_table_insert: {
    code: 'ER_DUP_ENTRY',
    sqlMessage: errStr`Duplicate entry for table '${0}' and item '${1}'`,
  },
  dup: { code: 'ER_DUP_ENTRY', sqlMessage: 'Duplicate entry' },
  dup_primary_key_entry: {
    code: 'ER_DUP_ENTRY',
    sqlMessage: errStr`Duplicate entry for value '${1}' for '${0}'`,
  },
  parse: {
    code: 'ER_PARSE_ERROR',
    sqlMessage: errStr`You have an error in your SQL syntax; check your syntax near column ${1} at line ${0}`,
  },
  syntax_err: {
    code: 'ER_PARSE_ERROR',
    sqlMessage: errStr`You have an error in your SQL syntax; check your syntax near ${0}`,
  },
  ER_EMPTY_QUERY: { code: 'ER_EMPTY_QUERY', sqlMessage: 'Query was empty' },
  multiple_statements_disabled: {
    code: 'ER_PARSE_ERROR',
    sqlMessage:
      'Multiple statements are disabled.  See the "multipleStatements" session option.',
  },
  unsupported: { code: 'ER_NO', sqlMessage: 'Unsupport sql feature.' },
  ER_NO_BINARY_LOGGING: {
    code: 'ER_NO_BINARY_LOGGING',
    sqlMessage: 'You are not using binary logging',
  },
  ER_INVALID_GROUP_FUNC_USE: {
    code: 'ER_INVALID_GROUP_FUNC_USE',
    sqlMessage: 'Invalid use of group function',
  },
  ER_WINDOW_INVALID_WINDOW_FUNC_USE: {
    code: 'ER_WINDOW_INVALID_WINDOW_FUNC_USE',
    sqlMessage: errStr`You cannot use the window function '${0}' in this context.`,
  },
  ER_WINDOW_NO_SUCH_WINDOW: {
    code: 'ER_WINDOW_NO_SUCH_WINDOW',
    sqlMessage: errStr`Window name '${0}' is not defined.`,
  },
  ER_QUERY_INTERRUPTED: {
    code: 'ER_QUERY_INTERRUPTED',
    sqlMessage: 'Query execution was interrupted',
  },
  ER_QUERY_TIMEOUT: {
    code: 'ER_QUERY_TIMEOUT',
    sqlMessage:
      'Query execution was interrupted, maximum statement execution time exceeded',
  },
  ER_NOT_SUPPORTED_YET: {
    code: 'ER_NOT_SUPPORTED_YET',
    sqlMessage: "This version of MySQL doesn't yet support this feature",
  },
  LOCK_VALUE_REQUIRED: {
    code: 'ER_FEATURE_UNSUPPORTED',
    sqlMessage: errStr`${0} is only supported in the select list of a SELECT`,
  },
  ER_TOO_LONG_KEY: {
    code: 'ER_TOO_LONG_KEY',
    sqlMessage: errStr`Specified key was too long; max key length is ${0} bytes`,
  },
  ER_WRONG_FIELD_SPEC: {
    code: 'ER_WRONG_FIELD_SPEC',
    sqlMessage: errStr`Incorrect column specifier for column '${0}'`,
  },
  ER_WRONG_AUTO_KEY: {
    code: 'ER_WRONG_AUTO_KEY',
    sqlMessage:
      'Incorrect table definition; there can be only one auto column and it must be defined as a key',
  },
  ER_AUTOINC_READ_FAILED: {
    code: 'ER_AUTOINC_READ_FAILED',
    sqlMessage: 'Failed to read auto-increment value from storage engine',
  },
  ER_TOO_BIG_FIELDLENGTH: {
    code: 'ER_TOO_BIG_FIELDLENGTH',
    sqlMessage: errStr`Column length too big for column '${0}' (max = ${1}); use BLOB or TEXT instead`,
  },
  ER_INVALID_YEAR_COLUMN_LENGTH: {
    code: 'ER_INVALID_YEAR_COLUMN_LENGTH',
    sqlMessage: 'Invalid year column length. Only YEAR or YEAR(4) is supported',
  },
  ER_BLOB_KEY_WITHOUT_LENGTH: {
    code: 'ER_BLOB_KEY_WITHOUT_LENGTH',
    sqlMessage: errStr`BLOB/TEXT column '${0}' used in key specification without a key length`,
  },
  ER_PK_INDEX_TYPE_UNSUPPORTED: {
    code: 'ER_FEATURE_UNSUPPORTED',
    sqlMessage: errStr`Index type of ${0} not supported on this engine. Primary key type not supported.`,
  },
  unsupported_type: {
    code: 'ER_NO',
    sqlMessage: errStr`Unsupported query type: ${0}`,
  },
  database_no_drop_builtin: {
    code: 'ER_DBACCESS_DENIED_ERROR',
    sqlMessage: "Can't drop a built in database",
  },
  database_exists: {
    code: 'ER_DB_CREATE_EXISTS',
    sqlMessage: 'Database exists',
  },
  no_current_database: {
    code: 'ER_NO_DB_ERROR',
    sqlMessage: 'No database selected',
  },
  db_not_found: {
    code: 'ER_BAD_DB_ERROR',
    sqlMessage: errStr`Unknown database '${0}'`,
  },
  db_drop_not_found: {
    code: 'ER_DB_DROP_EXISTS',
    sqlMessage: errStr`Can't drop database '${0}'; database doesn't exist`,
  },
  nonexisting_grant: {
    code: 'ER_NONEXISTING_GRANT',
    sqlMessage: errStr`There is no such grant defined for user '${0}' on host '${1}'`,
  },
  table_not_found: {
    code: 'ER_NO_SUCH_TABLE',
    sqlMessage: errStr`Table '${0}' doesn't exist`,
  },
  column_not_found: {
    code: 'ER_BAD_FIELD_ERROR',
    sqlMessage: errStr`Unknown column '${0}'`,
  },
  default_expr_column_not_found: {
    code: 'ER_BAD_FIELD_ERROR',
    sqlMessage: errStr`Unknown column '${0}' in 'default value expression'`,
  },
  ER_BAD_TABLE_ERROR: {
    code: 'ER_BAD_TABLE_ERROR',
    sqlMessage: errStr`Unknown table '${0}'`,
  },
  ER_SP_DOES_NOT_EXIST: {
    code: 'ER_SP_DOES_NOT_EXIST',
    sqlMessage: errStr`FUNCTION ${0} does not exist`,
  },
  ER_TOO_BIG_PRECISION: {
    code: 'ER_TOO_BIG_PRECISION',
    sqlMessage: 'Too-big precision specified. Maximum is 6.',
  },
  ER_TOO_BIG_SCALE: {
    code: 'ER_TOO_BIG_SCALE',
    sqlMessage: errStr`Too big scale ${0} specified for column '${1}'. Maximum is ${2}.`,
  },
  ER_TOO_BIG_PRECISION_DECIMAL: {
    code: 'ER_TOO_BIG_PRECISION',
    sqlMessage: errStr`Too big precision ${0} specified for column '${1}'. Maximum is ${2}.`,
  },
  ER_M_BIGGER_THAN_D: {
    code: 'ER_M_BIGGER_THAN_D',
    sqlMessage: errStr`For float(M,D), double(M,D) or decimal(M,D), M must be >= D (column '${0}').`,
  },
  ER_TOO_BIG_DISPLAYWIDTH: {
    code: 'ER_TOO_BIG_DISPLAYWIDTH',
    sqlMessage: errStr`Display width out of range for column '${0}' (max = ${1})`,
  },
  ER_DATA_OUT_OF_RANGE: {
    code: 'ER_DATA_OUT_OF_RANGE',
    sqlMessage: 'DOUBLE value is out of range',
  },
  table_exists: {
    code: 'ER_TABLE_EXISTS_ERROR',
    sqlMessage: 'Table already exists.',
  },
  bad_interval_usage: {
    code: 'ER_PARSE_ERROR',
    sqlMessage: 'You have an error in your SQL syntax.  Check near "INTERVAL".',
  },
  ER_WRONG_VALUE_COUNT_ON_ROW: {
    code: 'ER_WRONG_VALUE_COUNT_ON_ROW',
    sqlMessage: errStr`Column count doesn't match value count at row ${0}`,
  },
  ER_WRONG_COLUMN_NAME: {
    code: 'ER_WRONG_COLUMN_NAME',
    sqlMessage: errStr`Incorrect column name '${0}'`,
  },
  ER_BAD_NULL_ERROR: { code: 'ER_BAD_NULL_ERROR' },
  ER_DIVISION_BY_ZERO: {
    code: 'ER_DIVISION_BY_ZERO',
    sqlMessage: 'Division by 0',
  },
  ER_TRUNCATED_WRONG_VALUE_FOR_FIELD: {
    code: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
  },
  ER_TRUNCATED_WRONG_VALUE: {
    code: 'ER_TRUNCATED_WRONG_VALUE',
    sqlMessage: errStr`Truncated incorrect ${0} value: '${1}'`,
  },
  ER_WRONG_VALUE_FOR_TYPE: { code: 'ER_WRONG_VALUE_FOR_TYPE' },
  ER_WARN_DATA_OUT_OF_RANGE: { code: 'ER_WARN_DATA_OUT_OF_RANGE' },
  WARN_DATA_TRUNCATED: { code: 'WARN_DATA_TRUNCATED' },
  ER_DATA_TOO_LONG: { code: 'ER_DATA_TOO_LONG' },
  ER_DUP_FIELDNAME: {
    code: 'ER_DUP_FIELDNAME',
    sqlMessage: errStr`Duplicate column name '${0}'`,
  },
  ER_INVALID_DEFAULT: {
    code: 'ER_INVALID_DEFAULT',
    sqlMessage: errStr`Invalid default value for '${0}'`,
  },
  ER_BLOB_CANT_HAVE_DEFAULT: {
    code: 'ER_BLOB_CANT_HAVE_DEFAULT',
    sqlMessage: errStr`BLOB, TEXT, GEOMETRY or JSON column '${0}' can't have a default value`,
  },
  ER_INVALID_ON_UPDATE: {
    code: 'ER_INVALID_ON_UPDATE',
    sqlMessage: errStr`Invalid ON UPDATE clause for '${0}' column`,
  },
  ER_DEFAULT_VAL_GENERATED_NON_PRIOR: {
    code: 'ER_DEFAULT_VAL_GENERATED_NON_PRIOR',
    sqlMessage: errStr`Default value expression of column '${0}' cannot refer to a column defined after it if that column is a generated column or has an expression as default value.`,
  },
  ER_DEFAULT_VAL_GENERATED_REF_AUTO_INC: {
    code: 'ER_DEFAULT_VAL_GENERATED_REF_AUTO_INC',
    sqlMessage: errStr`Default value expression of column '${0}' cannot refer to an auto-increment column.`,
  },
  ER_DEFAULT_VAL_GENERATED_NAMED_FUNCTION_IS_NOT_ALLOWED: {
    code: 'ER_DEFAULT_VAL_GENERATED_NAMED_FUNCTION_IS_NOT_ALLOWED',
    sqlMessage: errStr`Default value expression of column '${0}' contains a disallowed function: \`${1}\`.`,
  },
  ER_DEFAULT_VAL_GENERATED_VARIABLES: {
    code: 'ER_DEFAULT_VAL_GENERATED_VARIABLES',
    sqlMessage: errStr`Default value expression of column '${0}' cannot refer user or system variables.`,
  },
  ER_DEFAULT_AS_VAL_GENERATED: {
    code: 'ER_DEFAULT_AS_VAL_GENERATED',
    sqlMessage:
      'DEFAULT function cannot be used with default value expressions',
  },
  ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT: {
    code: 'ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT',
    sqlMessage: 'The used SELECT statements have a different number of columns',
  },
  ER_KEY_COLUMN_DOES_NOT_EXITS: {
    code: 'ER_KEY_COLUMN_DOES_NOT_EXITS',
    sqlMessage: errStr`Key column '${0}' doesn't exist in table`,
  },
  ER_REQUIRES_PRIMARY_KEY: {
    code: 'ER_REQUIRES_PRIMARY_KEY',
    sqlMessage: 'This table type requires a primary key',
  },
  ER_CANT_REMOVE_ALL_FIELDS: {
    code: 'ER_CANT_REMOVE_ALL_FIELDS',
    sqlMessage:
      "You can't delete all columns with ALTER TABLE; use DROP TABLE instead",
  },
  ER_MULTIPLE_PRI_KEY: {
    code: 'ER_MULTIPLE_PRI_KEY',
    sqlMessage: 'Multiple primary key defined',
  },
  ER_WRONG_NAME_FOR_INDEX: {
    code: 'ER_WRONG_NAME_FOR_INDEX',
    sqlMessage: errStr`Incorrect index name '${0}'`,
  },
  ER_KEY_DOES_NOT_EXITS: {
    code: 'ER_KEY_DOES_NOT_EXITS',
    sqlMessage: errStr`Key '${0}' doesn't exist in table '${1}'`,
  },
  ER_ALTER_OPERATION_NOT_SUPPORTED: {
    code: 'ER_ALTER_OPERATION_NOT_SUPPORTED',
    sqlMessage: errStr`${0} is not supported for this operation. Try ${1}.`,
  },
  ER_DUP_KEYNAME: {
    code: 'ER_DUP_KEYNAME',
    sqlMessage: errStr`Duplicate key name '${0}'`,
  },
  ER_CANT_DROP_FIELD_OR_KEY: {
    code: 'ER_CANT_DROP_FIELD_OR_KEY',
    sqlMessage: errStr`Can't DROP '${0}'; check that column/key exists`,
  },
  ER_UNKNOWN_STORAGE_ENGINE: {
    code: 'ER_UNKNOWN_STORAGE_ENGINE',
    sqlMessage: errStr`Unknown storage engine '${0}'`,
  },
  ER_INCORRECT_GLOBAL_LOCAL_VAR: {
    code: 'ER_INCORRECT_GLOBAL_LOCAL_VAR',
    sqlMessage: errStr`Variable '${0}' is a read only variable`,
  },
  access_denied: {
    code: 'ER_DBACCESS_DENIED_ERROR',
    sqlMessage: 'Access denied',
  },
  ER_UNKNOWN_SYSTEM_VARIABLE: {
    code: 'ER_UNKNOWN_SYSTEM_VARIABLE',
    sqlMessage: errStr`Unknown system variable '${0}'`,
  },
  ER_WRONG_TYPE_FOR_VAR: {
    code: 'ER_WRONG_TYPE_FOR_VAR',
    sqlMessage: errStr`Incorrect argument type to variable '${0}'`,
  },
  ER_WRONG_VALUE_FOR_VAR: {
    code: 'ER_WRONG_VALUE_FOR_VAR',
    sqlMessage: errStr`Variable '${0}' can't be set to the value of '${1}'`,
  },
  ER_LOCK_WAIT_TIMEOUT: {
    code: 'ER_LOCK_WAIT_TIMEOUT',
    sqlMessage: 'Lock wait timeout exceeded; try restarting transaction',
  },
  ER_LOCK_DEADLOCK: {
    code: 'ER_LOCK_DEADLOCK',
    sqlMessage:
      'Deadlock found when trying to get lock; try restarting transaction',
  },
  ER_LOCK_NOWAIT: {
    code: 'ER_LOCK_NOWAIT',
    sqlMessage:
      'Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.',
  },
  ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION: {
    code: 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION',
    sqlMessage: errStr`Cannot execute statement in a READ ONLY transaction`,
  },
  ER_UNKNOWN_TIME_ZONE: {
    code: 'ER_UNKNOWN_TIME_ZONE',
    sqlMessage: errStr`Unkown or incorrect time zone: '${0}'`,
  },
  ER_PARSE_ERROR: {
    code: 'ER_PARSE_ERROR',
    sqlMessage: 'You have an error in your SQL syntax.',
  },
  ER_PARSE_ERROR_IN_DIGEST_FN: {
    code: 'ER_PARSE_ERROR_IN_DIGEST_FN',
    sqlMessage: errStr`Could not parse argument to digest function: "${0}".`,
  },
  ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT: {
    code: 'ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT',
    sqlMessage: errStr`Incorrect parameter count in the call to native function '${0}'`,
  },
  ER_NO_DEFAULT_FOR_FIELD: {
    code: 'ER_NO_DEFAULT_FOR_FIELD',
    sqlMessage: errStr`Field '${0}' doesn't have a default value`,
  },
  ER_UNKNOWN_COLLATION: {
    code: 'ER_UNKNOWN_COLLATION',
    sqlMessage: errStr`Unknown collation: '${0}'`,
  },
  ER_UNSUPPORTED_ENGINE_COLLATION: {
    code: 'ER_UNKNOWN_COLLATION',
    sqlMessage: errStr`Engine doesn't support collation '${0}'`,
  },
  ER_UNKNOWN_CHARACTER_SET: {
    code: 'ER_UNKNOWN_CHARACTER_SET',
    sqlMessage: errStr`Unknown character set: '${0}'`,
  },
  ER_CANT_AGGREGATE_2COLLATIONS: {
    code: 'ER_CANT_AGGREGATE_2COLLATIONS',
    sqlMessage: errStr`Illegal mix of collations (${0}) and (${1}) for operation`,
  },
  ER_COLLATION_CHARSET_MISMATCH: {
    code: 'ER_COLLATION_CHARSET_MISMATCH',
    sqlMessage: errStr`COLLATION '${0}' is not valid for CHARACTER SET '${1}'`,
  },
  ER_INVALID_JSON_TEXT: {
    code: 'ER_INVALID_JSON_TEXT',
    sqlMessage: 'Invalid JSON text',
  },
  ER_JSON_USED_AS_KEY: {
    code: 'ER_JSON_USED_AS_KEY',
    sqlMessage: errStr`JSON column '${0}' cannot be used in key specification.`,
  },
  ER_INVALID_JSON_VALUE_FOR_CAST: {
    code: 'ER_INVALID_JSON_VALUE_FOR_CAST',
    sqlMessage: 'Invalid JSON value for CAST',
  },
  ER_MISSING_JSON_TABLE_VALUE: {
    code: 'ER_MISSING_JSON_TABLE_VALUE',
    sqlMessage: errStr`Missing value for JSON_TABLE column '${0}'`,
  },
  ER_WRONG_JSON_TABLE_VALUE: {
    code: 'ER_WRONG_JSON_TABLE_VALUE',
    sqlMessage: errStr`Can't store an array or an object in the scalar JSON_TABLE column '${0}'`,
  },
  ER_TF_MUST_HAVE_ALIAS: {
    code: 'ER_TF_MUST_HAVE_ALIAS',
    sqlMessage: 'Every table function must have an alias',
  },
  ER_JT_VALUE_OUT_OF_RANGE: {
    code: 'ER_JT_VALUE_OUT_OF_RANGE',
    sqlMessage: errStr`Value is out of range in JSON_TABLE column '${0}'`,
  },
  ER_INVALID_JSON_TEXT_IN_PARAM: {
    code: 'ER_INVALID_JSON_TEXT_IN_PARAM',
    sqlMessage: errStr`Invalid JSON text in argument ${0} to function ${1}.`,
  },
  ER_INVALID_TYPE_FOR_JSON: {
    code: 'ER_INVALID_TYPE_FOR_JSON',
    sqlMessage: errStr`Invalid data type for JSON data in argument ${0} to function ${1}; a JSON string or JSON type is required.`,
  },
  ER_INVALID_JSON_PATH: {
    code: 'ER_INVALID_JSON_PATH',
    sqlMessage: errStr`Invalid JSON path expression. The error is around character position ${0}.`,
  },
  ER_INVALID_JSON_PATH_WILDCARD: {
    code: 'ER_INVALID_JSON_PATH_WILDCARD',
    sqlMessage:
      'In this situation, path expressions may not contain the * and ** tokens or an array range.',
  },
  ER_JSON_VACUOUS_PATH: {
    code: 'ER_JSON_VACUOUS_PATH',
    sqlMessage: "The path expression '$' is not allowed in this context.",
  },
  ER_JSON_BAD_ONE_OR_ALL_ARG: {
    code: 'ER_JSON_BAD_ONE_OR_ALL_ARG',
    sqlMessage: errStr`The oneOrAll argument to ${0} may take these values: 'one' or 'all'.`,
  },
  ER_WRONG_ARGUMENTS: {
    code: 'ER_WRONG_ARGUMENTS',
    sqlMessage: errStr`Incorrect arguments to ${0}`,
  },
  ER_WRONG_VALUE: {
    code: 'ER_WRONG_VALUE',
    sqlMessage: errStr`Incorrect ${0} value: '${1}'`,
  },
  ER_RESERVED_SYNTAX: {
    code: 'ER_RESERVED_SYNTAX',
    sqlMessage: errStr`The '${0}' syntax is reserved for purposes internal to the MySQL server`,
  },
  ER_JSON_DOCUMENT_NULL_KEY: {
    code: 'ER_JSON_DOCUMENT_NULL_KEY',
    sqlMessage: 'JSON documents may not contain NULL member names.',
  },
  ER_INVALID_JSON_PATH_ARRAY_CELL: {
    code: 'ER_INVALID_JSON_PATH_ARRAY_CELL',
    sqlMessage: 'A path expression is not a path to a cell in an array.',
  },
  ER_INCORRECT_TYPE: {
    code: 'ER_INCORRECT_TYPE',
    sqlMessage: errStr`Incorrect type for argument ${0} in function ${1}.`,
  },
  ER_REGEXP_MISMATCHED_PAREN: {
    code: 'ER_REGEXP_MISMATCHED_PAREN',
    sqlMessage: 'Mismatched parenthesis in regular expression.',
  },
  ER_REGEXP_BAD_ESCAPE_SEQUENCE: {
    code: 'ER_REGEXP_BAD_ESCAPE_SEQUENCE',
    sqlMessage: 'Unrecognized escape sequence in regular expression.',
  },
  ER_REGEXP_MAX_LT_MIN: {
    code: 'ER_REGEXP_MAX_LT_MIN',
    sqlMessage: 'The maximum is less than the minumum in a {min,max} interval.',
  },
  ER_REGEXP_MISSING_CLOSE_BRACKET: {
    code: 'ER_REGEXP_MISSING_CLOSE_BRACKET',
    sqlMessage:
      'The regular expression contains an unclosed bracket expression.',
  },
  ER_REGEXP_RULE_SYNTAX: {
    code: 'ER_REGEXP_RULE_SYNTAX',
    sqlMessage: 'Syntax error in regular expression.',
  },
  ER_REGEXP_ILLEGAL_ARGUMENT: {
    code: 'ER_REGEXP_ILLEGAL_ARGUMENT',
    sqlMessage: 'Illegal argument to a regular expression.',
  },
  ER_REGEXP_INDEX_OUTOFBOUNDS_ERROR: {
    code: 'ER_REGEXP_INDEX_OUTOFBOUNDS_ERROR',
    sqlMessage: 'Index out of bounds in regular expression search.',
  },
  ER_REGEXP_INVALID_CAPTURE_GROUP_NAME: {
    code: 'ER_REGEXP_INVALID_CAPTURE_GROUP_NAME',
    sqlMessage: 'A capture group has an invalid name.',
  },
  ER_WRONG_PARAMETERS_TO_NATIVE_FCT: {
    code: 'ER_WRONG_PARAMETERS_TO_NATIVE_FCT',
    sqlMessage: errStr`Incorrect parameters in the call to native function '${0}'`,
  },
};

export class SQLError extends Error {
  public readonly code: string;
  public readonly errno: number;
  public sqlState?: string;
  public fieldCount?: number;
  public fatal = false;
  public sqlMessage?: string;
  public sql?: string;
  public index = 0;

  constructor(arg: string | ErrorInput | IndexError, sql?: string) {
    if (typeof arg === 'string') {
      const found = ERROR_MAP[arg];
      if (found !== undefined) {
        const msg = _makeMessage(found, []);
        super(`${found.code}: ${msg}`);
        this.code = found.code;
        this.sqlMessage = msg;
      } else {
        logger.error('SQLError: no error map entry for:', arg);
        super(arg);
        this.code = DEFAULT_CODE;
      }
      this.errno = CODE_ERRNO[this.code as keyof typeof CODE_ERRNO];
    } else if (arg instanceof SQLError) {
      super(arg.message, { cause: arg });
      this.code = arg.code;
      this.errno = arg.errno;
      this.sql = arg.sql;
      this.sqlMessage = arg.sqlMessage;
      this.index = arg.index;
    } else if (arg instanceof Error) {
      logger.error('SQLError: uncoded error:', arg);
      super(arg.message, { cause: arg });
      this.code = DEFAULT_CODE;
      this.errno = CODE_ERRNO[this.code as keyof typeof CODE_ERRNO];
    } else if (typeof arg === 'object') {
      const found = ERROR_MAP[arg.code ?? ''] ?? ERROR_MAP[arg.err ?? ''];
      if (found !== undefined) {
        const msg = arg.sqlMessage ?? _makeMessage(found, arg.args ?? []);
        super(`${found.code}: ${msg}`);
        this.sqlMessage = msg;
        this.code = found.code;
      } else if (arg.code && arg.sqlMessage) {
        super(`${arg.code}: ${arg.sqlMessage}`);
        this.sqlMessage = arg.sqlMessage;
        this.code = arg.code;
      } else {
        super(arg.message ?? arg.err ?? arg.code ?? String(arg));
        this.code = arg.code ?? DEFAULT_CODE;
      }

      if (arg.cause !== undefined) {
        this.cause = arg.cause;
      }
      if (arg.errno !== undefined) {
        this.errno = arg.errno;
      } else {
        this.errno = CODE_ERRNO[this.code as keyof typeof CODE_ERRNO];
      }
    } else {
      super('unknown error');
      this.code = DEFAULT_CODE;
      this.errno = CODE_ERRNO[this.code as keyof typeof CODE_ERRNO];
    }

    if (sql) {
      this.sql = sql;
    }
  }
}

function errStr(
  strings: TemplateStringsArray,
  ...index_list: number[]
): ErrorTemplate {
  return function (arg_list?: unknown[]) {
    let s = '';
    for (let i = 0; i < strings.length; i++) {
      s += strings[i];
      const idx = index_list[i];
      s += _stringify(idx !== undefined ? arg_list?.[idx] : undefined);
    }
    return s;
  };
}
function _stringify(arg: unknown): string {
  if (typeof arg === 'string') {
    return arg;
  } else if (arg === null) {
    return 'NULL';
  } else if (arg === undefined) {
    return '';
  } else if (Array.isArray(arg)) {
    return arg.map(_stringify).join(',');
  } else if (
    typeof arg === 'object' &&
    arg.toString === Object.prototype.toString
  ) {
    return jsonStringify(arg);
  } else {
    return String(arg);
  }
}
function _makeMessage(entry: ErrorMapEntry, args: unknown[]) {
  if (typeof entry.sqlMessage === 'function') {
    return entry.sqlMessage(args);
  }
  return entry.sqlMessage;
}

export class NoSingleOperationError extends Error {
  constructor() {
    super('no_single');
    this.name = 'NoSingleOperationError';
  }
}

export class DdlConflict extends SQLError {
  constructor(message: string) {
    super({ err: 'ER_LOCK_DEADLOCK', sqlMessage: message });
    this.name = 'DdlConflict';
  }
}
