import { SQLError } from '../error';

import type { MysqlType } from '../lib/types/value_type';

export const SYSTEM_VARIABLE_TYPES = {
  AUTOCOMMIT: 'BIGINT',
  COLLATION_CONNECTION: 'VARCHAR',
  DIV_PRECISION_INCREMENT: 'BIGINT',
  GROUP_CONCAT_MAX_LEN: 'BIGINT',
  LOCK_WAIT_TIMEOUT: 'BIGINT',
  SQL_MODE: 'VARCHAR',
  SYSTEM_TIME_ZONE: 'VARCHAR',
  TIME_ZONE: 'VARCHAR',
  LAST_INSERT_ID: 'BIGINT',
  INSERT_ID: 'BIGINT',
  LC_MESSAGES: 'VARCHAR',
  LOWER_CASE_TABLE_NAMES: 'BIGINT',
  DEFAULT_STORAGE_ENGINE: 'VARCHAR',
  HAVE_PROFILING: 'VARCHAR',
  VERSION: 'VARCHAR',
  VERSION_COMMENT: 'VARCHAR',
  TIMESTAMP: 'DOUBLE',
} as const satisfies Record<string, MysqlType>;

export const LOCK_WAIT_TIMEOUT_DEFAULT = 31536000;

export function toLockWaitTimeout(
  value: unknown,
  strictAllTables: boolean
): number {
  const seconds =
    typeof value === 'number' || typeof value === 'bigint'
      ? Number(value)
      : NaN;
  if (!Number.isInteger(seconds)) {
    throw new SQLError({
      err: 'ER_WRONG_TYPE_FOR_VAR',
      args: ['lock_wait_timeout'],
    });
  }
  if (strictAllTables && (seconds < 1 || seconds > LOCK_WAIT_TIMEOUT_DEFAULT)) {
    throw new SQLError({
      err: 'ER_WRONG_VALUE_FOR_VAR',
      args: ['lock_wait_timeout', String(value)],
    });
  }
  return Math.min(Math.max(seconds, 1), LOCK_WAIT_TIMEOUT_DEFAULT);
}
