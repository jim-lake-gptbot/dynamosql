import { SQLError } from '../error';

import type { MysqlType } from '../lib/types/value_type';

export const SYSTEM_VARIABLE_TYPES = {
  AUTOCOMMIT: 'BIGINT',
  COLLATION_CONNECTION: 'VARCHAR',
  DIV_PRECISION_INCREMENT: 'BIGINT',
  GROUP_CONCAT_MAX_LEN: 'BIGINT',
  LOCK_WAIT_TIMEOUT: 'BIGINT',
  INNODB_LOCK_WAIT_TIMEOUT: 'BIGINT',
  TRANSACTION_ISOLATION: 'VARCHAR',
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

export const INNODB_LOCK_WAIT_TIMEOUT_DEFAULT = 50;
const INNODB_LOCK_WAIT_TIMEOUT_MAX = 1073741824;

export function toInnodbLockWaitTimeout(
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
      args: ['innodb_lock_wait_timeout'],
    });
  }
  if (
    strictAllTables &&
    (seconds < 1 || seconds > INNODB_LOCK_WAIT_TIMEOUT_MAX)
  ) {
    throw new SQLError({
      err: 'ER_WRONG_VALUE_FOR_VAR',
      args: ['innodb_lock_wait_timeout', String(value)],
    });
  }
  return Math.min(Math.max(seconds, 1), INNODB_LOCK_WAIT_TIMEOUT_MAX);
}

export const TRANSACTION_ISOLATION_LEVELS = [
  'REPEATABLE-READ',
  'READ-COMMITTED',
] as const;
export type TransactionIsolation =
  (typeof TRANSACTION_ISOLATION_LEVELS)[number];
export const TRANSACTION_ISOLATION_DEFAULT: TransactionIsolation =
  'REPEATABLE-READ';

export function toTransactionIsolation(value: unknown): TransactionIsolation {
  const upper = typeof value === 'string' ? value.toUpperCase() : '';
  const level = TRANSACTION_ISOLATION_LEVELS.find(
    (candidate) => candidate === upper
  );
  if (level !== undefined) {
    return level;
  }
  if (upper === 'READ-UNCOMMITTED' || upper === 'SERIALIZABLE') {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  throw new SQLError({
    err: 'ER_WRONG_VALUE_FOR_VAR',
    args: ['transaction_isolation', String(value)],
  });
}
