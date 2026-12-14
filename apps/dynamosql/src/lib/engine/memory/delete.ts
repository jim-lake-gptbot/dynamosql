import { logger } from '@dynamosql/shared';

import { SQLError, NoSingleOperationError } from '@/error';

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
    const data = Storage.getTable(database, table, session, transaction);

    if (!data) {
      throw new SQLError('table_not_found');
    }

    const state = Storage.cloneState(data);

    for (const delete_key of delete_list) {
      if (state.row_map.has(delete_key)) {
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

    Storage.txSaveData(database, table, transaction, state);
  }

  return { affectedRows };
}
