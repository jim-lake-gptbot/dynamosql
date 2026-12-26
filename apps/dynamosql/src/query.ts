import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { logger } from '@dynamosql/shared';
import { Parser } from 'node-sql-parser/build/mysql';

import { NEVER_ABORT } from '@/tools/never_abort';

import { SQLError } from './error';
import * as AlterHandler from './lib/alter_handler';
import * as CreateHandler from './lib/create_handler';
import * as DeleteHandler from './lib/delete_handler';
import * as DropHandler from './lib/drop_handler';
import { getExprCollation } from './lib/expression/collation';
import { getExprMysqlType } from './lib/expression/mysql_type';
import { isBaseFrom, isColumnRef } from './lib/helpers/ast_helper';
import { likeToRegExp } from './lib/helpers/like_helper';
import { typeCast } from './lib/helpers/type_cast_helper';
import { toUserVariable } from './lib/helpers/user_variable';
import * as InsertHandler from './lib/insert_handler';
import * as OptimizeHandler from './lib/optimize_handler';
import { globalCounters, sessionContext } from './lib/perf';
import * as SelectHandler from './lib/select_handler';
import * as SetHandler from './lib/set_handler';
import * as ShowHandler from './lib/show_handler';
import * as TransactionManager from './lib/transaction_manager';
import { SQLJson } from './lib/types/sql_json';
import * as UpdateHandler from './lib/update_handler';
import { Types } from './types';

import type {
  AffectedResult,
  ChangedResult,
  HandlerParams,
} from './lib/handler_types';
import type { Transaction } from './lib/transaction_manager';
import type { Session, QueryParams } from './session';
import type {
  FieldInfo,
  QueryListResult,
  ResultSetHeader,
  TypeCast,
} from './types';
import type { AST } from 'node-sql-parser/build/mysql';
import type { ReadableOptions } from 'node:stream';

const g_parser = new Parser();

const DEFAULT_RESULT: ResultSetHeader = {
  fieldCount: 0,
  affectedRows: 0,
  insertId: 0,
  info: '',
  serverStatus: 0,
  warningStatus: 0,
  changedRows: 0,
};

type DispatchParams = Omit<HandlerParams<AST>, 'ast'>;

function hasTableReference(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some(hasTableReference);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'from' && Array.isArray(value) && value.some(isBaseFrom)) {
      return true;
    }
    if (hasTableReference(value)) {
      return true;
    }
  }
  return false;
}

export interface QueryConstructorParams extends QueryParams {
  session: Session;
}

type SingleQueryResult =
  | {
      result: AffectedResult | ChangedResult | ResultSetHeader;
      resultIter?: null;
      columns: undefined;
    }
  | {
      result: unknown[][] | string[][];
      resultIter?: null;
      columns: FieldInfo[];
    }
  | {
      result: null;
      resultIter: AsyncIterable<unknown[][]>;
      columns: FieldInfo[];
    };

export class Query extends EventEmitter {
  private readonly _collectResults: boolean;
  private readonly _session: Session;
  private readonly _userSignal: AbortSignal | undefined;
  private readonly _timeout: number | undefined;
  private readonly _streamAbort = new AbortController();
  private _readable: Readable | undefined;
  private _wake: (() => void) | undefined;

  readonly sql: string;
  readonly values: string[] | undefined;
  readonly typeCast: TypeCast | undefined;
  readonly nestedTables: boolean | string;

  constructor(params: QueryConstructorParams) {
    super();
    this._collectResults = params.collectResults ?? false;
    this._session = params.session;
    this._userSignal = params.signal;
    this._timeout = params.timeout;

    this.sql = params.sql;
    this.values = params.values;
    this.typeCast = params.typeCast ?? params.session.typeCast;
    this.nestedTables = params.nestTables ?? false;
  }
  start() {}
  stream(options?: ReadableOptions): Readable {
    if (this._readable) {
      return this._readable;
    }
    const readable = new Readable({
      objectMode: true,
      ...options,
      read: () => {
        this._wake?.();
      },
      destroy: (err, callback) => {
        this._streamAbort.abort(new SQLError({ err: 'ER_QUERY_INTERRUPTED' }));
        this._wake?.();
        callback(err);
      },
    });
    this._readable = readable;
    this.on('fields', (fields: FieldInfo[]) => {
      readable.emit('fields', fields);
    });
    this.on('error', (err: unknown) => {
      readable.destroy(err instanceof Error ? err : undefined);
    });
    this.on('end', () => {
      readable.push(null);
    });
    return readable;
  }

  async run(): Promise<QueryListResult> {
    const timeoutMs = this._timeout ?? this._session.config.queryTimeout;
    const signal = AbortSignal.any(
      [
        this._session.releaseSignal,
        this._userSignal,
        this._streamAbort.signal,
        timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
      ].filter((source): source is AbortSignal => source !== undefined)
    );
    let stopListening: (() => void) | undefined;
    let workerSettled: Promise<void> | undefined;
    try {
      if (signal.aborted) {
        throw _abortError(signal);
      }
      const interrupted = new Promise<never>((_, reject) => {
        function onAbort(): void {
          reject(_abortError(signal));
        }
        signal.addEventListener('abort', onAbort, { once: true });
        stopListening = () => {
          signal.removeEventListener('abort', onAbort);
        };
      });
      const worker = this._run(signal);
      const settled = worker.then(
        () => undefined,
        () => undefined
      );
      workerSettled = settled;
      this._session.workerSettled = settled;
      void settled.then(() => {
        if (this._session.workerSettled === settled) {
          this._session.workerSettled = undefined;
        }
      });
      const result = await Promise.race([worker, interrupted]);
      this.emit('end');
      return result;
    } catch (e) {
      const transaction = this._session.getTransaction();
      if (signal.aborted && transaction?.autoCommit) {
        this._session.setTransaction(null);
        void (workerSettled ?? Promise.resolve())
          .then(() => {
            if (!transaction.isEnded() && this._session.dynamodb) {
              return TransactionManager.rollback({
                dynamodb: this._session.dynamodb,
                session: this._session,
                signal: NEVER_ABORT,
                transaction,
              });
            }
          })
          .catch((err: unknown) => {
            logger.error('query: aborted autocommit rollback err:', err);
          });
      } else if (this._session.getTransaction()?.isRollbackRequired()) {
        await workerSettled;
        await TransactionManager.rollback({
          dynamodb: this._session.dynamodb,
          session: this._session,
          signal: NEVER_ABORT,
        }).catch((err: unknown) => {
          logger.error('query: deadlock rollback err:', err);
        });
      }
      if (this.listenerCount('error') > 0) {
        this.emit('error', e);
      }
      this.emit('end');
      throw e;
    } finally {
      stopListening?.();
    }
  }
  private async _run(signal: AbortSignal): Promise<QueryListResult> {
    const list = _astify(this.sql);
    if (list.length === 0) {
      throw new SQLError('ER_EMPTY_QUERY', this.sql);
    }
    if (list.length > 1 && !this._session.multipleStatements) {
      throw new SQLError('multiple_statements_disabled', this.sql);
    }

    const result_list: unknown[] = [];
    const schema_list: (FieldInfo[] | undefined)[] = [];
    try {
      for (const ast of list) {
        signal.throwIfAborted();
        this._session.startStatement();
        this._session.markRunning();
        try {
          const keyword =
            'keyword' in ast && typeof ast.keyword === 'string'
              ? ast.keyword
              : '';
          const statementName = keyword ? `${ast.type}_${keyword}` : ast.type;
          for (const counters of [globalCounters, this._session.counters]) {
            counters.questions++;
            counters.com.set(
              statementName,
              (counters.com.get(statementName) ?? 0) + 1
            );
          }
          const { result, resultIter, columns } = await sessionContext.run(
            this._session,
            () => this._singleQuery(ast, signal)
          );
          schema_list.push(columns);
          if (columns) {
            this.emit('fields', columns);
          }
          const readable = this._readable;
          if (readable && resultIter) {
            for await (const batch of resultIter) {
              signal.throwIfAborted();
              const transformed_batch = this._session.resultObjects
                ? this._transformResultObject(batch, columns)
                : this._transformResultArray(batch, columns);
              for (const row of transformed_batch) {
                if (!readable.push(row)) {
                  await new Promise<void>((resolve) => {
                    this._wake = resolve;
                  });
                  signal.throwIfAborted();
                }
              }
            }
          } else if (resultIter) {
            const has_listener = this.listenerCount('result') > 0;
            if (this._collectResults || has_listener) {
              let transformed_list: unknown[] = [];
              for await (const batch of resultIter) {
                signal.throwIfAborted();
                const transformed_batch = this._session.resultObjects
                  ? this._transformResultObject(batch, columns)
                  : this._transformResultArray(batch, columns);
                if (has_listener) {
                  for (const row of transformed_batch) {
                    if (this._collectResults) {
                      transformed_list.push(row);
                    }
                    this.emit('result', row);
                  }
                } else {
                  if (transformed_batch.length > 10_000) {
                    transformed_list =
                      transformed_list.concat(transformed_batch);
                  } else {
                    transformed_list.push(...transformed_batch);
                  }
                }
              }
              if (this._collectResults) {
                result_list.push(transformed_list);
              }
            }
          } else if (!Array.isArray(result)) {
            const single = Object.assign({}, DEFAULT_RESULT, result, {
              serverStatus: this._session.serverStatus,
            });
            this.emit('result', single);
            this._readable?.push(single);
            result_list.push(single);
          } else {
            const transformed_list = this._session.resultObjects
              ? this._transformResultObject(result, columns ?? [])
              : this._transformResultArray(result, columns ?? []);
            if (this.listenerCount('result') > 0) {
              for (const row of transformed_list) {
                this.emit('result', row);
              }
            }
            for (const row of transformed_list) {
              this._readable?.push(row);
            }
            if (this._collectResults) {
              result_list.push(transformed_list);
            }
          }
          this._session.setRowCount(
            !resultIter && !Array.isArray(result) && 'affectedRows' in result
              ? result.affectedRows
              : -1
          );
        } finally {
          this._session.markIdle();
        }
      }
      if (list.length === 1) {
        return [result_list[0], schema_list[0]] as QueryListResult;
      } else {
        return [result_list, schema_list] as QueryListResult;
      }
    } catch (err: unknown) {
      const sql_err = signal.aborted
        ? _abortError(signal)
        : err instanceof SQLError
          ? err
          : new SQLError(err as Error, this.sql);
      sql_err.sql = this.sql;
      sql_err.index = result_list.length;
      throw sql_err;
    }
  }

  private async _singleQuery(
    ast: AST,
    signal: AbortSignal
  ): Promise<SingleQueryResult> {
    const session = this._session;
    const params = { dynamodb: session.dynamodb, session, signal, ast };
    let mode: 'ddl' | 'write' | 'read' | 'none' = 'none';
    switch (ast.type) {
      case 'alter':
      case 'optimize':
        mode = 'ddl';
        break;
      case 'create':
      case 'drop':
        mode = 'temporary' in ast && ast.temporary ? 'write' : 'ddl';
        break;
      case 'insert':
      case 'replace':
      case 'update':
      case 'delete':
        mode = 'write';
        break;
      case 'desc':
        mode = 'read';
        break;
      case 'select':
        mode = !session.autocommit && hasTableReference(ast) ? 'read' : 'none';
        break;
      case 'show':
        mode =
          [
            'tables',
            'databases',
            'schemas',
            'columns',
            'index',
            'indexes',
          ].includes(ast.keyword) ||
          (ast.keyword === 'create' && ast.suffix === 'table')
            ? 'read'
            : 'none';
        break;
    }

    if (mode === 'ddl') {
      if (session.getTransaction()) {
        await TransactionManager.commit(params);
      }
      return await TransactionManager.run(
        (tx_params) => this._mutate(ast, tx_params),
        params,
        true
      );
    } else if (mode === 'write') {
      return await TransactionManager.run(
        (tx_params) => this._mutate(ast, tx_params),
        params
      );
    }
    const transaction =
      mode === 'read' && !session.autocommit
        ? TransactionManager.startTransaction({
            session,
            auto_commit: false,
            read_only: false,
            signal: params.signal,
          })
        : session.getTransaction();
    return await this._query(ast, { ...params, transaction });
  }

  private async _mutate(
    ast: AST,
    params: DispatchParams & { transaction: Transaction }
  ): Promise<SingleQueryResult> {
    const { session } = params;
    if (session.getTransaction()?.readOnly) {
      const writeList =
        ast.type === 'delete'
          ? Array.isArray(ast.from)
            ? ast.from
            : []
          : ast.type === 'update'
            ? (ast.table ?? [])
            : ast.type === 'insert' || ast.type === 'replace'
              ? [ast.table].flat()
              : [];
      const violates =
        ast.type === 'create' ||
        ast.type === 'drop' ||
        (ast.type === 'delete' && !Array.isArray(ast.from)) ||
        writeList.some(
          (from) =>
            isBaseFrom(from) &&
            session.getTempTable(
              (from.db ?? session.getCurrentDatabase() ?? '').toLowerCase(),
              from.table.toLowerCase()
            ) === undefined
        );
      if (violates) {
        throw new SQLError('ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION');
      }
    }
    switch (ast.type) {
      case 'alter': {
        if (ast.keyword !== 'table') {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        const alterResult = await AlterHandler.query({ ...params, ast });
        return {
          result: Object.assign({}, DEFAULT_RESULT, alterResult),
          columns: undefined,
        };
      }
      case 'create':
        return {
          result: await CreateHandler.query({ ...params, ast }),
          columns: undefined,
        };
      case 'delete':
        return {
          result: await DeleteHandler.query({ ...params, ast }),
          columns: undefined,
        };
      case 'drop':
        return {
          result: await DropHandler.query({ ...params, ast }),
          columns: undefined,
        };
      case 'optimize': {
        const { rows, columns } = await OptimizeHandler.query({
          ...params,
          ast,
        });
        return { result: rows, columns };
      }
      case 'insert':
      case 'replace':
        return {
          result: await InsertHandler.query({ ...params, ast }).then((res) => ({
            ...DEFAULT_RESULT,
            affectedRows: res.affectedRows,
            insertId: Number(res.insertId ?? 0n),
          })),
          columns: undefined,
        };
      case 'update':
        return {
          result: await UpdateHandler.query({ ...params, ast }),
          columns: undefined,
        };
      default: {
        logger.error('unsupported statement type:', ast.type);
        throw new SQLError({ err: 'unsupported_type', args: [ast.type] });
      }
    }
  }

  private async _query(
    ast: AST,
    params: DispatchParams & { transaction: Transaction | null }
  ): Promise<SingleQueryResult> {
    const { signal } = params;
    const type = ast.type;
    switch (type) {
      case 'desc': {
        const { column } = ast;
        function matchesName(name: string): boolean {
          if (column === null || column === undefined) {
            return true;
          }
          if (isColumnRef(column)) {
            return name.toLowerCase() === String(column.column).toLowerCase();
          }
          const pattern = typeof column === 'string' ? column : column.value;
          return likeToRegExp(pattern, true).test(name);
        }
        const { rows, columns } = await ShowHandler.showColumns(params, {
          table: { db: null, table: ast.table, as: null },
          full: false,
          where: null,
          matchesName,
        });
        return { result: rows, columns };
      }
      case 'show': {
        const { rows, columns } = await ShowHandler.query({ ...params, ast });
        return { result: rows, columns };
      }
      case 'select': {
        if (ast.into.keyword === 'var' && Array.isArray(ast.into.expr)) {
          const targets = ast.into.expr;
          const { resultIter, queryColumns, state } =
            await SelectHandler.iterQuery({ ...params, ast });
          if (queryColumns.length !== targets.length) {
            throw new SQLError({ err: 'ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT' });
          }
          let rowCount = 0;
          for await (const batch of resultIter) {
            signal.throwIfAborted();
            for (const row of batch) {
              if (rowCount > 0) {
                throw new SQLError({
                  code: 'ER_TOO_MANY_ROWS',
                  sqlMessage: 'Result consisted of more than one row',
                });
              }
              rowCount++;
              for (const [i, target] of targets.entries()) {
                const column = queryColumns[i];
                if (!column) {
                  throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
                }
                params.session.setVariable(
                  target.name,
                  toUserVariable(
                    row.result[i],
                    getExprMysqlType(column.expr, state),
                    getExprCollation(column.expr, state),
                    params.session
                  )
                );
              }
            }
          }
          return {
            result: { ...DEFAULT_RESULT, affectedRows: rowCount },
            columns: undefined,
          };
        }
        const { resultIter, columns } = await SelectHandler.query({
          ...params,
          ast: ast,
        });
        return { result: null, resultIter, columns };
      }
      case 'set':
        if (!('expr' in ast)) {
          throw new SQLError(
            {
              code: 'ER_PARSE_ERROR',
              sqlMessage: 'SET NAMES is not supported',
            },
            this.sql
          );
        }
        await SetHandler.query({ ...params, ast });
        return { result: DEFAULT_RESULT, columns: undefined };
      case 'transaction':
        await TransactionManager.query({ ...params, ast });
        return { result: DEFAULT_RESULT, columns: undefined };
      case 'use':
        this._session.setCurrentDatabase(ast.db);
        return { result: DEFAULT_RESULT, columns: undefined };
      default: {
        logger.error('unsupported statement type:', type);
        throw new SQLError({ err: 'unsupported_type', args: [type] });
      }
    }
  }

  private _transformResultObject(
    result: unknown[][] | string[][],
    columns: FieldInfo[]
  ): Record<string, unknown>[] {
    const ret: Record<string, unknown>[] = [];
    for (const row of result) {
      const obj: Record<string, unknown> = {};
      columns.forEach((column, j: number) => {
        const value = this._convertCell(row[j], column);
        if (this.nestedTables === false) {
          obj[column.name] = value;
        } else if (typeof this.nestedTables === 'string') {
          obj[`${column.table}${this.nestedTables}${column.name}`] = value;
        } else {
          obj[column.table] ??= {};
          (obj[column.table] as Record<string, unknown>)[column.name] = value;
        }
      });
      ret.push(obj);
    }
    return ret;
  }
  private _transformResultArray(
    result: unknown[][] | string[][],
    columns: FieldInfo[]
  ): unknown[][] {
    for (const row of result) {
      for (let i = 0; i < columns.length && i < row.length; i++) {
        const column = columns[i];
        if (column) {
          row[i] = this._convertCell(row[i], column);
        }
      }
    }
    return result;
  }
  private _convertCell(value: unknown, column: FieldInfo): unknown {
    if (typeof this.typeCast === 'function') {
      const { type, ...other } = column;
      return this.typeCast(
        {
          ...other,
          type: Types[type],
          length: column.length,
          string: () => {
            if (value === null) {
              return null;
            } else if (
              column.type === Types.JSON &&
              typeof value === 'object'
            ) {
              return JSON.stringify(value);
            } else {
              return String(value);
            }
          },
          buffer: () => (value === null ? null : Buffer.from(String(value))),
        },
        () =>
          typeCast(
            value,
            column,
            this._session.typeCastOptions,
            this._session.timeZone
          )
      );
    }
    return this.typeCast
      ? typeCast(
          value,
          column,
          this._session.typeCastOptions,
          this._session.timeZone
        )
      : value instanceof SQLJson
        ? Buffer.from(value.toString())
        : value;
  }
}

function _abortError(signal: AbortSignal): SQLError {
  const reason: unknown = signal.reason;
  if (reason instanceof SQLError) {
    return new SQLError(reason);
  }
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new SQLError({ err: 'ER_QUERY_TIMEOUT' });
  }
  return new SQLError({ err: 'ER_QUERY_INTERRUPTED' });
}

interface PegError {
  location?: { start?: { line?: number; column?: number } };
}
function _astify(sql: string): AST[] {
  let list: AST[];
  try {
    const result = g_parser.astify(sql, { database: 'MySQL' });
    if (Array.isArray(result)) {
      list = result;
    } else {
      list = [result];
    }
  } catch (e: unknown) {
    logger.error('parse error:', e);
    const peg_error = e as PegError | undefined;
    const line = peg_error?.location?.start?.line;
    const column = peg_error?.location?.start?.column;
    if (line !== undefined && column !== undefined) {
      throw new SQLError({ err: 'parse', args: [line, column] }, sql);
    } else if (e instanceof Error) {
      throw new SQLError(
        { code: 'ER_PARSE_ERROR', sqlMessage: e.message },
        sql
      );
    } else {
      throw new SQLError({ err: 'parse' }, sql);
    }
  }
  return list;
}
