import { hostname } from 'node:os';

import { logger } from '@dynamosql/shared';
import * as SqlString from 'sql-escaper';

import { NEVER_ABORT } from '@/tools/never_abort';

import { SERVER_STATUS } from './constants/mysql';
import {
  toInnodbLockWaitTimeout,
  toLockWaitTimeout,
  toTransactionIsolation,
} from './constants/system_variables';
import { SQLError } from './error';
import GlobalSettings from './global_settings';
import * as DynamoDB from './lib/dynamodb';
import { collationName, getCollation } from './lib/helpers/collation';
import { SQLMode } from './lib/helpers/sql_mode';
import { offsetAtTime } from './lib/helpers/timezone';
import * as Lock from './lib/lock';
import { createCounters, sessionRegistry } from './lib/perf';
import { getSchemaCatalog, MEMORY_SCHEMA_KEY } from './lib/schema_catalog';
import * as TransactionManager from './lib/transaction_manager';
import { Query } from './query';

import type { COLLATIONS } from './constants/mysql';
import type { TransactionIsolation } from './constants/system_variables';
import type {
  DynamoDBWithCache,
  DynamoDBWithCacheConstructorParams,
} from './lib/dynamodb';
import type { UserVariable } from './lib/helpers/user_variable';
import type { HeldLease } from './lib/lock';
import type { Counters } from './lib/perf';
import type { SchemaCatalog } from './lib/schema_catalog';
import type { Transaction } from './lib/transaction_manager';
import type { MysqlValue } from './lib/types/value_type';
import type {
  TypeCast,
  PoolConnection,
  QueryError,
  QueryListResult,
  QueryOptions,
  QueryCallback,
  Query as MysqlQuery,
} from './types';
import type { DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';

let g_threadId = 1;

export interface TypeCastOptions {
  dateStrings?: boolean;
  decimalNumbers?: boolean;
  jsonStrings?: boolean;
  bigNumType: 'bigint' | 'string' | 'number|string' | 'number';
}

export interface SessionConfig extends DynamoDBWithCacheConstructorParams {
  dynamoDBClientConfig?: Partial<DynamoDBClientConfig> | null;
  database?: string | undefined;
  multipleStatements?: boolean | undefined;
  resultObjects?: boolean | undefined;
  typeCast?: TypeCast | undefined;
  dateStrings?: boolean | ('TIMESTAMP' | 'DATETIME' | 'DATE')[] | undefined;
  decimalNumbers?: boolean | undefined;
  jsonStrings?: boolean | undefined;
  supportBigNumbers?: boolean | undefined;
  bigNumberStrings?: boolean | undefined;
  bigintNative?: boolean | undefined;
  transactionDomain?: string | undefined;
  queryTimeout?: number | undefined;
}

export interface SqlValue {
  type: string;
  value: MysqlValue;
}

export interface QueryParams extends QueryOptions {
  collectResults?: boolean;
}

export class Session extends SQLMode implements PoolConnection {
  public readonly config: SessionConfig;
  public readonly state: string = 'connected';
  public readonly threadId: number = g_threadId++;
  public readonly lockOwner: string;
  public readonly heldLocks = new Map<string, HeldLease>();

  public readonly dynamodb: DynamoDBWithCache | null;
  public readonly schemaCatalog: SchemaCatalog;
  public readonly activeEngines: readonly string[];
  public readonly typeCastOptions: TypeCastOptions = { bigNumType: 'number' };
  public readonly typeCast: TypeCast;
  public readonly resultObjects: boolean;
  public readonly multipleStatements: boolean;
  public readonly transactionDomain: string;
  public readonly startTime = Date.now();
  public readonly counters: Counters = createCounters();
  private readonly _releaseController = new AbortController();
  public readonly releaseSignal: AbortSignal = this._releaseController.signal;

  private _currentDatabase: string | null = null;
  private readonly _localVariables = new Map<string, UserVariable>();
  private _transaction: Transaction | null = null;
  private _isReleased = false;
  private readonly _tempTableMap = new Map<string, Map<string, unknown>>();
  private _isTimestampFixed = false;
  public workerSettled: Promise<void> | undefined = undefined;

  private _collationConnection: COLLATIONS;
  private _divPrecisionIncrement: number;
  private _groupConcatMaxLen: number;
  private _lockWaitTimeout: number;
  private _innodbLockWaitTimeout: number;
  private _transactionIsolation: TransactionIsolation;
  private _timeZone: string;
  private _lcMessages = 'en_US';
  private _timestamp = 0;
  private readonly _defaultStorageEngine = 'MEMORY';
  private _insertId = 0n;
  private _lastInsertId = 0n;
  private _rowCount = 0;
  private _autocommit = true;
  private _isRunning = false;
  private _commandStart = 0;
  private _idleStart = Date.now();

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
  public get lastInsertId() {
    return this._lastInsertId;
  }
  public get autocommit() {
    return this._autocommit;
  }
  public get isRunning() {
    return this._isRunning;
  }
  public get commandStart() {
    return this._commandStart;
  }
  public get idleStart() {
    return this._idleStart;
  }
  public markRunning() {
    this._isRunning = true;
    this._commandStart = Date.now();
  }
  public markIdle() {
    this._isRunning = false;
    this._idleStart = Date.now();
  }
  public get connection(): { readonly serverStatus: number } {
    return this;
  }

  public get serverStatus(): number {
    let status = 0;
    if (this._autocommit) {
      status |= SERVER_STATUS.SERVER_STATUS_AUTOCOMMIT;
    }
    const transaction = this._transaction;
    if (transaction) {
      status |= SERVER_STATUS.SERVER_STATUS_IN_TRANS;
      if (transaction.readOnly) {
        status |= SERVER_STATUS.SERVER_STATUS_IN_TRANS_READONLY;
      }
    }
    return status;
  }
  public get rowCount() {
    return this._rowCount;
  }
  public setRowCount(value: number) {
    this._rowCount = value;
  }
  public get insertId() {
    return this._insertId;
  }
  public get timestamp() {
    return this._timestamp;
  }

  constructor(params?: SessionConfig) {
    super(GlobalSettings.sqlMode);
    this.config = params ?? {};
    this.multipleStatements = Boolean(params?.multipleStatements ?? false);
    this.resultObjects = Boolean(params?.resultObjects ?? true);
    this.transactionDomain = params?.transactionDomain ?? '__dynamosql_default';
    if (params?.dynamoDBClientConfig === null) {
      this.dynamodb = null;
      this.activeEngines = [
        'information_schema',
        'performance_schema',
        'memory',
      ];
      this.schemaCatalog = getSchemaCatalog(
        MEMORY_SCHEMA_KEY,
        this.transactionDomain,
        false
      );
    } else {
      const dynamodb = DynamoDB.createDynamoDB(params);
      this.dynamodb = dynamodb;
      this.activeEngines = [
        'raw',
        'information_schema',
        'performance_schema',
        'memory',
        'mvcc',
      ];
      this.schemaCatalog = getSchemaCatalog(
        DynamoDB.dynamoDBKey(params),
        this.transactionDomain
      );
    }
    this.lockOwner = `${hostname()}-${GlobalSettings.serverUUID}-${this.threadId}`;
    this.typeCast = params?.typeCast ?? true;
    this._collationConnection = GlobalSettings.collationConnection;
    this._divPrecisionIncrement = GlobalSettings.divPrecisionIncrement;
    this._groupConcatMaxLen = GlobalSettings.groupConcatMaxLen;
    this._lockWaitTimeout = GlobalSettings.lockWaitTimeout;
    this._innodbLockWaitTimeout = GlobalSettings.innodbLockWaitTimeout;
    this._transactionIsolation = GlobalSettings.transactionIsolation;
    this._timeZone = GlobalSettings.timeZone;
    sessionRegistry.add(this);

    if (params?.dateStrings) {
      this.typeCastOptions.dateStrings = true;
    }
    if (params?.decimalNumbers) {
      this.typeCastOptions.decimalNumbers = true;
    }
    if (params?.jsonStrings) {
      this.typeCastOptions.jsonStrings = true;
    }
    if (params?.bigintNative) {
      this.typeCastOptions.bigNumType = 'bigint';
    } else if (params?.supportBigNumbers) {
      if (params.bigNumberStrings) {
        this.typeCastOptions.bigNumType = 'string';
      } else {
        this.typeCastOptions.bigNumType = 'number|string';
      }
    }

    if (params?.database) {
      this.setCurrentDatabase(params.database);
    }
  }
  release(done?: () => void) {
    this._isReleased = true;
    sessionRegistry.delete(this);
    this._releaseController.abort(
      new SQLError({ err: 'ER_QUERY_INTERRUPTED' })
    );
    this.emit('release');
    const workerSettled = this.workerSettled ?? Promise.resolve();
    void workerSettled
      .then(() => {
        const promises: Promise<unknown>[] = [];
        if (this.heldLocks.size > 0) {
          promises.push(Lock.releaseAll(this, NEVER_ABORT));
        }
        promises.push(
          TransactionManager.rollback({
            dynamodb: this.dynamodb,
            session: this,
            signal: NEVER_ABORT,
          })
        );
        return Promise.allSettled(promises);
      })
      .then((results) => {
        for (const result of results) {
          if (result.status === 'rejected') {
            logger.error('session.release err:', result.reason);
          }
        }
      });
    done?.();
  }
  end(done?: () => void) {
    this.release(done);
  }
  destroy() {
    this.release();
  }
  setCurrentDatabase(database: string, done?: () => void) {
    this._currentDatabase = database;
    done?.();
  }
  getCurrentDatabase() {
    return this._currentDatabase;
  }
  getVariable(name: string): UserVariable | undefined {
    return _cloneVar(this._localVariables.get(name));
  }
  setVariable(name: string, value: UserVariable) {
    this._localVariables.set(name, value);
  }
  public getSessionVariable(name: string): MysqlValue | undefined {
    const name_uc = name.toUpperCase();
    switch (name_uc) {
      case 'AUTOCOMMIT':
        return this._autocommit ? 1 : 0;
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
      case 'TIMESTAMP':
        return this.timestamp;
      case 'LAST_INSERT_ID':
        return this.lastInsertId;
      case 'INSERT_ID':
        return this.insertId;
      case 'LC_MESSAGES':
        return this._lcMessages;
      case 'LOWER_CASE_TABLE_NAMES':
        return 0;
      case 'DEFAULT_STORAGE_ENGINE':
        return this._defaultStorageEngine;
      case 'HAVE_PROFILING':
        return 'YES';
    }
    return undefined;
  }
  public setSessionVariable(name: string, value: unknown) {
    const name_uc = name.toUpperCase();
    switch (name_uc) {
      case 'AUTOCOMMIT': {
        const value_uc =
          typeof value === 'string' ? value.toUpperCase() : value;
        if (
          value === true ||
          value === 1 ||
          value === 1n ||
          value_uc === 'ON' ||
          value_uc === 'TRUE'
        ) {
          this._autocommit = true;
          return;
        }
        if (
          value === false ||
          value === 0 ||
          value === 0n ||
          value_uc === 'OFF' ||
          value_uc === 'FALSE'
        ) {
          this._autocommit = false;
          return;
        }
        if (typeof value === 'number' && !Number.isInteger(value)) {
          throw new SQLError({ err: 'ER_WRONG_TYPE_FOR_VAR', args: [name] });
        }
        throw new SQLError({
          err: 'ER_WRONG_VALUE_FOR_VAR',
          args: [name, String(value)],
        });
      }
      case 'COLLATION_CONNECTION':
        this._collationConnection = getCollation(String(value));
        return;
      case 'DIV_PRECISION_INCREMENT':
        this._divPrecisionIncrement = Number(value);
        return;
      case 'GROUP_CONCAT_MAX_LEN':
        if (!Number.isInteger(Number(value))) {
          throw new SQLError({ err: 'ER_WRONG_TYPE_FOR_VAR', args: [name] });
        }
        if (Number(value) < 4) {
          throw new SQLError({
            err: 'ER_WRONG_VALUE_FOR_VAR',
            args: ['group_concat_max_len', String(value)],
          });
        }
        this._groupConcatMaxLen = Number(value);
        return;
      case 'LOCK_WAIT_TIMEOUT':
        this._lockWaitTimeout = toLockWaitTimeout(
          value,
          this.strictAllTablesMode
        );
        return;
      case 'INNODB_LOCK_WAIT_TIMEOUT':
        this._innodbLockWaitTimeout = toInnodbLockWaitTimeout(
          value,
          this.strictAllTablesMode
        );
        return;
      case 'TRANSACTION_ISOLATION':
        this._transactionIsolation = toTransactionIsolation(value);
        return;
      case 'TIME_ZONE':
        if (offsetAtTime(String(value), Date.now() / 1000) === null) {
          throw new SQLError({
            code: 'ER_UNKNOWN_TIME_ZONE',
            args: [String(value)],
          });
        }
        this._timeZone =
          String(value).toUpperCase() === 'SYSTEM' ? 'SYSTEM' : String(value);
        return;
      case 'SQL_MODE':
        this.sqlMode = String(value);
        return;
      case 'TIMESTAMP':
        this._timestamp = Number(value);
        this._isTimestampFixed = this._timestamp !== 0;
        return;
      case 'LAST_INSERT_ID':
        if (typeof value === 'number' || typeof value === 'bigint') {
          this._lastInsertId = BigInt(value);
        } else {
          throw new SQLError({ err: 'ER_WRONG_TYPE_FOR_VAR', args: [value] });
        }
        return;
      case 'INSERT_ID':
        if (typeof value === 'number' || typeof value === 'bigint') {
          this._insertId = BigInt(value);
        } else {
          throw new SQLError({ err: 'ER_WRONG_TYPE_FOR_VAR', args: [value] });
        }
        return;
      case 'LC_MESSAGES':
        this._lcMessages = String(value);
        return;
      case 'LOWER_CASE_TABLE_NAMES':
      case 'HAVE_PROFILING':
        throw new SQLError({
          err: 'ER_INCORRECT_GLOBAL_LOCAL_VAR',
          args: [name.toLowerCase()],
        });
    }
    throw new SQLError({ err: 'ER_UNKNOWN_SYSTEM_VARIABLE', args: [name] });
  }
  getTransaction() {
    return this._transaction;
  }
  setTransaction(tx: Transaction | null) {
    this._transaction = tx;
  }
  getTempTableCount() {
    let count = 0;
    for (const db_map of this._tempTableMap.values()) {
      count += db_map.size;
    }
    return count;
  }
  getTempTableEntries() {
    return [...this._tempTableMap].flatMap(([database, db_map]) =>
      [...db_map].map(([table, contents]) => ({ database, table, contents }))
    );
  }
  getTempTable<T>(database: string, table: string): T | undefined {
    return this._tempTableMap.get(database)?.get(table) as T | undefined;
  }
  saveTempTable(database: string, table: string, contents: unknown) {
    let db_map = this._tempTableMap.get(database);
    if (!db_map) {
      db_map = new Map();
      this._tempTableMap.set(database, db_map);
    }
    db_map.set(table, contents);
  }
  deleteTempTable(database: string, table: string) {
    this._tempTableMap.get(database)?.delete(table);
  }
  deleteTempTablesForDatabase(database: string) {
    this._tempTableMap.delete(database);
  }
  query(
    params: string | QueryParams,
    values?: unknown,
    done?: QueryCallback
  ): MysqlQuery {
    if (typeof values === 'function') {
      done = values as QueryCallback;
      values = undefined;
    }
    if (this._isReleased) {
      done?.(new SQLError('released'));
      return undefined as unknown as MysqlQuery;
    }
    const query = this._createQuery(params, values, Boolean(done));
    void this._run(query, done);
    return query;
  }
  async runQuery(
    params: string | QueryParams,
    values?: unknown
  ): Promise<QueryListResult> {
    if (this._isReleased) {
      throw new SQLError('released');
    }
    return this._createQuery(params, values, true).run();
  }
  private _createQuery(
    params: string | QueryParams,
    values: unknown,
    collectResults: boolean
  ): Query {
    const opts: QueryParams =
      typeof params === 'string' ? { sql: params } : { ...params };
    if (values !== undefined) {
      opts.values = values;
    }
    opts.collectResults ??= collectResults;
    if (opts.values !== undefined) {
      opts.sql = SqlString.format(opts.sql, opts.values);
    }
    return new Query({ ...opts, session: this });
  }
  public readonly createQuery = this.query.bind(this);
  public readonly escape = SqlString.escape;
  public readonly escapeId = SqlString.escapeId;
  public readonly format = SqlString.format;

  private async _run(query: Query, done?: QueryCallback) {
    try {
      const [results, fields] = await query.run();
      done?.(null, results, fields);
    } catch (e) {
      done?.(e as QueryError);
    }
  }
  public startStatement() {
    if (!this._isTimestampFixed) {
      this._timestamp = Date.now() / 1000;
    }
  }
}
export function createSession(args?: SessionConfig): PoolConnection {
  return new Session(args);
}
function _cloneVar(value: UserVariable | undefined): UserVariable | undefined {
  if (value !== undefined) {
    return Object.assign({}, value);
  }
  return undefined;
}
