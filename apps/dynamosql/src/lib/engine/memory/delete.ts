import { logger } from '@dynamosql/shared';

import { SQLError, NoSingleOperationError } from '@/error';
import { tableIoFor } from '@/lib/perf';

import * as Storage from './storage';

import type { DeleteParams, MultiDeleteParams, AffectedResult } from '../index';

export async function singleDelete(
  _params: DeleteParams
): Promise<AffectedResult> {
  throw new NoSingleOperationError();
}

export async function multipleDelete(
  params: MultiDeleteParams
): Promise<AffectedResult> {
  const { session, list, transaction } = params;

  let affectedRows = 0;

  for (const changes of list) {
    const { database, table, delete_list } = changes;
    const affectedBefore = affectedRows;
    const view = Storage.getView(database, table, session, transaction);

    if (!view) {
      throw new SQLError('table_not_found');
    }

    const state = Storage.forkView(view);

    for (const delete_key of delete_list) {
      if (Storage.viewGet(state, delete_key) !== undefined) {
        Storage.removeRow(state, delete_key);
        affectedRows++;
      } else {
        logger.info(
          'memory.delete: failed to find key:',
          delete_key,
          'for table:',
          table
        );
      }
    }

    Storage.saveView(database, table, transaction, state);
    tableIoFor(database, table, 'MEMORY').delete +=
      affectedRows - affectedBefore;
  }

  return { affectedRows };
}
