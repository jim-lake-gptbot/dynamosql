import { logger } from '@dynamosql/shared';

import { NEVER_ABORT } from '@/tools/never_abort';

import { SQLError } from '../error';

import * as Engine from './engine';

import type { Session } from '../session';
import type { DynamoDBWithCache } from './dynamodb';
import type { CommitParams } from './engine';
import type { HandlerParams } from './handler_types';
import type { Transaction as TransactionAST } from 'node-sql-parser/build/mysql';

export async function query(
  params: HandlerParams<TransactionAST>
): Promise<void> {
  const { dynamodb, session, ast, signal } = params;
  const action = ast.expr.action.value.toLowerCase();
  if (action === 'begin' || action === 'start') {
    await commit({ dynamodb, session, signal });
    const isReadOnly = Boolean(
      ast.expr.modes?.some((mode) => mode.value.toLowerCase() === 'read only')
    );
    startTransaction({
      session,
      auto_commit: false,
      read_only: isReadOnly,
      signal,
    });
  } else if (action === 'commit') {
    await commit({ dynamodb, session, signal });
  } else if (action === 'rollback') {
    await rollback({ dynamodb, session, signal });
  }
}

export class Transaction {
  _dataMap = new Map<string, unknown>();
  _endCallbacks: (() => void)[] = [];
  _ended = false;
  _isAutoCommit: boolean;
  _rollbackRequired = false;
  readOnly: boolean;

  constructor(auto_commit: boolean, read_only: boolean) {
    this._isAutoCommit = Boolean(auto_commit);
    this.readOnly = read_only;
  }
  public isAutoCommit(): boolean {
    return this._isAutoCommit;
  }
  public getEngineNameList() {
    return this._dataMap.keys();
  }
  public getData<T>(name: string): T | undefined {
    return this._dataMap.get(name) as T | undefined;
  }
  public setData(name: string, data: unknown) {
    this._dataMap.set(name, data);
  }
  public onEnd(callback: () => void) {
    this._endCallbacks.push(callback);
  }
  public requireRollback() {
    this._rollbackRequired = true;
  }
  public isRollbackRequired(): boolean {
    return this._rollbackRequired;
  }
  public isEnded(): boolean {
    return this._ended;
  }
  public runEndCallbacks() {
    this._ended = true;
    for (const callback of this._endCallbacks.splice(0)) {
      try {
        callback();
      } catch (err) {
        logger.error('transaction end callback err:', err);
      }
    }
  }
}

type WithTransaction<S> = S & { transaction: Transaction };
export type TransactionFunctionParams<
  R,
  S extends HandlerParams<R>,
> = WithTransaction<S>;

export type TransactionRunFunction<R, S extends HandlerParams<R>, T> = (
  params: WithTransaction<S>
) => Promise<T>;

export async function run<R, S extends HandlerParams<R>, T>(
  func: TransactionRunFunction<R, S, T>,
  params: S,
  auto_commit = params.session.autocommit
): Promise<T> {
  const { dynamodb, session, signal } = params;
  const owns_transaction = session.getTransaction() === null;
  const transaction = startTransaction({
    session,
    auto_commit,
    read_only: false,
    signal,
  });
  const owns_autocommit = owns_transaction && transaction.isAutoCommit();
  try {
    const result = await func({ ...params, transaction });
    if (owns_autocommit) {
      signal.throwIfAborted();
      await commit({ dynamodb, session, signal, transaction });
    }
    return result;
  } catch (err) {
    const must_roll_back = owns_autocommit
      ? !signal.aborted
      : transaction.isRollbackRequired();
    if (must_roll_back && session.getTransaction() === transaction) {
      await rollback({
        dynamodb,
        session,
        signal: signal.aborted ? NEVER_ABORT : signal,
        transaction,
      }).catch((rollback_err: unknown) => {
        logger.error('run: rollback after statement err failed:', rollback_err);
      });
    }
    throw err;
  }
}
export function assertNotReadOnly(session: Session): void {
  if (session.getTransaction()?.readOnly) {
    throw new SQLError('ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION');
  }
}
export function assertWritable(session: Session, is_temp: boolean): void {
  if (!is_temp) {
    assertNotReadOnly(session);
  }
}
export interface StartTransactionParams {
  session: Session;
  auto_commit: boolean;
  read_only: boolean;
  signal: AbortSignal;
}
export function startTransaction(params: StartTransactionParams): Transaction {
  const { session, auto_commit, read_only, signal } = params;
  // An aborted statement's transaction may already be detached; never join or start another.
  signal.throwIfAborted();
  const existing = session.getTransaction();
  if (existing) {
    return existing;
  }
  const tx = new Transaction(auto_commit, read_only);
  session.setTransaction(tx);
  return tx;
}
interface InternalCommitParams {
  dynamodb: DynamoDBWithCache;
  session: Session;
  signal: AbortSignal;
  transaction?: Transaction | null;
}
export async function commit(params: InternalCommitParams): Promise<void> {
  params = {
    ...params,
    transaction: params.transaction ?? params.session.getTransaction(),
  };
  const committed = new Set<Engine.Engine>();
  try {
    await _txEach(params, async ({ engine, ...other }) => {
      // Cast necessary: TypeScript doesn't track that destructuring removes 'engine'
      await engine.commit(other as CommitParams);
      committed.add(engine);
    });
  } catch (err) {
    if (!params.signal.aborted) {
      await _txEach(params, async ({ engine, ...other }) => {
        if (!committed.has(engine)) {
          await engine.rollback(other as CommitParams);
        }
      }).catch((rollback_err: unknown) => {
        logger.error('commit: rollback after commit err failed:', rollback_err);
      });
    }
    throw err;
  } finally {
    if (params.session.getTransaction() === params.transaction) {
      params.session.setTransaction(null);
    }
    params.transaction?.runEndCallbacks();
  }
}
export async function rollback(params: InternalCommitParams): Promise<void> {
  params = {
    ...params,
    transaction: params.transaction ?? params.session.getTransaction(),
  };
  try {
    await _txEach(params, async ({ engine, ...other }) => {
      // Cast necessary: TypeScript doesn't track that destructuring removes 'engine'
      await engine.rollback(other as CommitParams);
    });
  } finally {
    if (params.session.getTransaction() === params.transaction) {
      params.session.setTransaction(null);
    }
    params.transaction?.runEndCallbacks();
  }
}
type TxEachCallback<T> = (params: CommitParams<T>) => Promise<void>;
async function _txEach<T>(
  params: InternalCommitParams,
  callback: TxEachCallback<T>
) {
  const { dynamodb, session, signal, transaction } = params;
  if (transaction) {
    for (const name of transaction.getEngineNameList()) {
      const engine = Engine.getEngineByName(name);
      const data = transaction.getData<T>(name) ?? {};
      await callback({ engine, dynamodb, session, transaction, data, signal });
    }
  }
}
