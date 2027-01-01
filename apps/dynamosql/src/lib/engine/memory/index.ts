import * as DdlLock from './ddl_lock';
import * as Storage from './storage';

import type {
  BeginWriteParams,
  CommitParams,
  OptimizeMessage,
  OptimizeTableParams,
} from '../index';

export * from './alter';
export * from './ddl';
export * from './delete';
export * from './insert';
export { lockRows, unlockRows } from './row_lock';
export * from './select';
export { storeCell } from './storage';
export { startRowTrack } from './row_track';
export * from './update';

export async function beginWrite(params: BeginWriteParams): Promise<void> {
  const { session, transaction, list, signal } = params;
  const keyList = list
    .filter(({ database, table }) => !session.getTempTable(database, table))
    .map(({ database, table }) => `${database}.${table}`);
  if (keyList.length === 0) {
    return;
  }
  transaction.setData('memory', transaction.getData('memory') ?? {});
  await DdlLock.acquireRead(transaction, keyList, session, signal);
}
export async function commit(params: CommitParams): Promise<void> {
  const { session, transaction } = params;
  try {
    const txMap = transaction.getData<Storage.TxMap>('memory') ?? {};
    const pending: { table: Storage.TableData; delta: Storage.Delta }[] = [];
    for (const { database, table: name, delta } of Object.values(txMap)) {
      const table = Storage.getTable(database, name, session);
      if (table) {
        pending.push({ table, delta });
      }
    }
    for (const { table, delta } of pending) {
      Storage.validateDelta(table, delta);
    }
    for (const { table, delta } of pending) {
      Storage.applyDelta(table, delta);
    }
  } finally {
    DdlLock.releaseTransaction(params.transaction);
  }
}
export async function rollback(params: CommitParams): Promise<void> {
  DdlLock.releaseTransaction(params.transaction);
}

export async function optimizeTable(
  _params: OptimizeTableParams
): Promise<OptimizeMessage[]> {
  return [
    {
      msgType: 'note',
      msgText:
        'Table does not support optimize, doing recreate + analyze instead',
    },
    { msgType: 'status', msgText: 'OK' },
  ];
}
