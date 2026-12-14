import * as Storage from './storage';

import type {
  CommitParams,
  OptimizeMessage,
  OptimizeTableParams,
} from '../index';

export * from './alter';
export * from './ddl';
export * from './delete';
export * from './insert';
export * from './select';
export * from './update';

export async function commit(params: CommitParams): Promise<void> {
  const { session, data } = params;
  for (const key in data) {
    const entry = data[key];
    if (entry) {
      Storage.updateTableData(entry.database, entry.table, session, entry.data);
    }
  }
}
export async function rollback(_params: CommitParams): Promise<void> {}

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
