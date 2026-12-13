import { logger } from '@dynamosql/shared';

import { SQLError, NoSingleOperationError } from '../../../error';
import { cellValueEqual } from '../helpers/cell_convert';

import * as Storage from './storage';

import type { MultiUpdateParams, UpdateParams, ChangedResult } from '../index';

export async function singleUpdate(
  _params: UpdateParams
): Promise<ChangedResult> {
  throw new NoSingleOperationError();
}

export async function multipleUpdate(
  params: MultiUpdateParams
): Promise<ChangedResult> {
  const { session, list, ignore, transaction } = params;

  let affectedRows = 0;
  let changedRows = 0;

  for (const changes of list) {
    const { database, table, update_list } = changes;
    const data = Storage.getTable(database, table, session, transaction);
    if (!data) {
      throw new SQLError('table_not_found');
    }
    const state = Storage.cloneState(data);

    for (const update of update_list) {
      const { set_list } = update;
      const update_key = Storage.lookupKeyOf(
        data,
        update.key,
        session.timeZone
      );
      const old_row = state.row_map.get(update_key);

      if (old_row) {
        const new_row = Object.assign({}, old_row);
        let changed = false;

        for (const set of set_list) {
          const column = data.column_list.find(
            (col) => col.name_lc === set.column.toLowerCase()
          );
          if (!column) {
            throw new SQLError({ err: 'column_not_found', args: [set.column] });
          }
          new_row[set.column] = Storage.storeCell(set.value, column, {
            strict: session.strictMode,
            singleRow: false,
            ignore: !!ignore,
            timeZone: session.timeZone,
          });
          if (!cellValueEqual(old_row[set.column], new_row[set.column])) {
            changed = true;
          }
        }

        if (
          Storage.findConflicts(state, new_row, data.primary_key, update_key)
            .length
        ) {
          if (!ignore) {
            throw Storage.duplicateEntryError(state, new_row, data.primary_key);
          }
          affectedRows++;
          continue;
        }

        Storage.replaceRow(state, update_key, new_row, data.primary_key);
        affectedRows++;
        if (changed) {
          changedRows++;
        }
      } else {
        logger.error(
          'memory.update: failed to find key:',
          update.key,
          'for table:',
          table
        );
      }
    }

    Storage.txSaveData(database, table, transaction, state);
  }

  return { affectedRows, changedRows };
}
