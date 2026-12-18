import { randomUUID } from 'node:crypto';

import { COLLATIONS } from './constants/mysql';
import {
  INNODB_LOCK_WAIT_TIMEOUT_DEFAULT,
  LOCK_WAIT_TIMEOUT_DEFAULT,
  SYSTEM_VARIABLE_TYPES,
  TRANSACTION_ISOLATION_DEFAULT,
  toInnodbLockWaitTimeout,
  toLockWaitTimeout,
  toTransactionIsolation,
} from './constants/system_variables';
import { SQLError } from './error';
import { collationName, getCollation } from './lib/helpers/collation';

import type { TransactionIsolation } from './constants/system_variables';
import type { MysqlValue } from './lib/types/value_type';

const SYSTEM_TIME_ZONE = _getSystemTimezone();
const SERVER_UUID = randomUUID();
export const SERVER_VERSION = '8.4.11-dynamosql';
export const SERVER_VERSION_COMMENT = 'DynamoSQL';

class GlobalSettings {
  private _collationConnection = COLLATIONS.UTF8MB4_0900_AI_CI;
  private _divPrecisionIncrement = 4;
  private _groupConcatMaxLen = 1024;
  private _lockWaitTimeout = LOCK_WAIT_TIMEOUT_DEFAULT;
  private _innodbLockWaitTimeout = INNODB_LOCK_WAIT_TIMEOUT_DEFAULT;
  private _transactionIsolation: TransactionIsolation =
    TRANSACTION_ISOLATION_DEFAULT;
  private _sqlMode = 'NO_ENGINE_SUBSTITUTION';
  private _timeZone = process.env.TZ ?? SYSTEM_TIME_ZONE;

  public get collationConnection() {
    return this._collationConnection;
  }
  public get divPrecisionIncrement() {
    return this._divPrecisionIncrement;
  }
  public get groupConcatMaxLen() {
    return this._groupConcatMaxLen;
  }
  public get lockWaitTimeout() {
    return this._lockWaitTimeout;
  }
  public get innodbLockWaitTimeout() {
    return this._innodbLockWaitTimeout;
  }
  public get transactionIsolation() {
    return this._transactionIsolation;
  }
  public get timeZone() {
    return this._timeZone;
  }
  public get sqlMode() {
    return this._sqlMode;
  }
  public get systemTimeZone() {
    return SYSTEM_TIME_ZONE;
  }
  public get serverUUID() {
    return SERVER_UUID;
  }

  public getGlobalVariable(name: string): MysqlValue | undefined {
    const name_uc = name.toUpperCase();
    if (!(name_uc in SYSTEM_VARIABLE_TYPES)) {
      return undefined;
    }
    switch (name_uc) {
      case 'AUTOCOMMIT':
        return 1;
      case 'COLLATION_CONNECTION':
        return collationName(this.collationConnection);
      case 'DIV_PRECISION_INCREMENT':
        return this.divPrecisionIncrement;
      case 'GROUP_CONCAT_MAX_LEN':
        return this.groupConcatMaxLen;
      case 'LOCK_WAIT_TIMEOUT':
        return this.lockWaitTimeout;
      case 'INNODB_LOCK_WAIT_TIMEOUT':
        return this.innodbLockWaitTimeout;
      case 'TRANSACTION_ISOLATION':
        return this.transactionIsolation;
      case 'TIME_ZONE':
        return this.timeZone;
      case 'SQL_MODE':
        return this.sqlMode;
      case 'SYSTEM_TIME_ZONE':
        return this.systemTimeZone;
      case 'VERSION':
        return SERVER_VERSION;
      case 'VERSION_COMMENT':
        return SERVER_VERSION_COMMENT;
    }
    return undefined;
  }
  public setGlobalVariable(
    name: string,
    value: unknown,
    strictAllTables = false
  ) {
    const name_uc = name.toUpperCase();
    switch (name_uc) {
      case 'COLLATION_CONNECTION':
        this._collationConnection = getCollation(String(value));
        return;
      case 'DIV_PRECISION_INCREMENT':
        this._divPrecisionIncrement = Number(value);
        return;
      case 'GROUP_CONCAT_MAX_LEN':
        this._groupConcatMaxLen = Number(value);
        return;
      case 'LOCK_WAIT_TIMEOUT':
        this._lockWaitTimeout = toLockWaitTimeout(value, strictAllTables);
        return;
      case 'INNODB_LOCK_WAIT_TIMEOUT':
        this._innodbLockWaitTimeout = toInnodbLockWaitTimeout(
          value,
          strictAllTables
        );
        return;
      case 'TRANSACTION_ISOLATION':
        this._transactionIsolation = toTransactionIsolation(value);
        return;
      case 'TIME_ZONE':
        this._timeZone = String(value);
        return;
      case 'SQL_MODE':
        this._sqlMode = String(value);
        return;
    }
    throw new SQLError({ err: 'ER_UNKNOWN_SYSTEM_VARIABLE', args: [name] });
  }
}
export default new GlobalSettings();

function _getSystemTimezone(): string {
  try {
    const local = new Date()
      .toLocaleString('en-US', { timeZoneName: 'short' })
      .split(' ')
      .pop()
      ?.trim();
    if (local && local.length === 3) {
      return local;
    }
  } catch {
    // noop
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
