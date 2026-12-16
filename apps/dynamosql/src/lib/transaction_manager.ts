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
    startTransaction({ session, auto_commit: false, read_only: isReadOnly });
  } else if (action === 'commit') {
    await commit({ dynamodb, session, signal });
  } else if (action === 'rollback') {
    await rollback({ dynamodb, session, signal });
  }
}

export class Transaction {
  _dataMap = new Map<string, unknown>();
  _isAutoCommit: boolean;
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
  params: S
): Promise<T> {
  const { dynamodb, session, signal } = params;
  const transaction = startTransaction({
    session,
    auto_commit: session.autocommit,
    read_only: false,
  });
  try {
    const result = await func({ ...params, transaction });
    if (transaction.isAutoCommit()) {
      await commit({ dynamodb, session, signal });
    }
    return result;
  } catch (err) {
    if (transaction.isAutoCommit() && !signal.aborted) {
      await rollback({ dynamodb, session, signal });
    }
    throw err;
  }
}
export function openImplicit(session: Session): void {
  if (!session.autocommit) {
    startTransaction({ session, auto_commit: false, read_only: false });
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
}
export function startTransaction(params: StartTransactionParams): Transaction {
  const { session, auto_commit, read_only } = params;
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
}
export async function commit(params: InternalCommitParams): Promise<void> {
  try {
    await _txEach(params, async ({ engine, ...other }) => {
      // Cast necessary: TypeScript doesn't track that destructuring removes 'engine'
      await engine.commit(other as CommitParams);
    });
  } catch (err) {
    if (!params.signal.aborted) {
      await rollback(params).catch(() => {
        params.session.setTransaction(null);
      });
    }
    throw err;
  }
}
export async function rollback(params: InternalCommitParams): Promise<void> {
  await _txEach(params, async ({ engine, ...other }) => {
    // Cast necessary: TypeScript doesn't track that destructuring removes 'engine'
    await engine.rollback(other as CommitParams);
  });
}
type TxEachCallback<T> = (params: CommitParams<T>) => Promise<void>;
async function _txEach<T>(
  params: InternalCommitParams,
  callback: TxEachCallback<T>
) {
  const { dynamodb, session, signal } = params;
  const transaction = session.getTransaction();
  if (transaction) {
    for (const name of transaction.getEngineNameList()) {
      const engine = Engine.getEngineByName(name);
      const data = transaction.getData<T>(name) ?? {};
      await callback({ engine, dynamodb, session, transaction, data, signal });
    }
    session.setTransaction(null);
  }
}
