import { logger } from '@dynamosql/shared';

import { SQLError, NoSingleOperationError } from '@/error';
import { createValueEqual } from '@/lib/expression';
import type { ValueEqual } from '@/lib/expression';
import { tableIoFor } from '@/lib/perf';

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
  const { session, list, ignore, transaction, signal } = params;

  let affectedRows = 0;
  let changedRows = 0;
  const forks = new Map<
    string,
    {
      database: string;
      table: string;
      view: Storage.TableView;
      state: Storage.TableView;
    }
  >();

  for (const changes of list) {
    const { database, table, update_list } = changes;
    const changedBefore = changedRows;
    const key = `${database}.${table}`;
    let fork = forks.get(key);
    if (!fork) {
      const view = Storage.getView(database, table, session, transaction);
      if (!view) {
        throw new SQLError('table_not_found');
      }
      fork = { database, table, view, state: Storage.forkView(view) };
      forks.set(key, fork);
    }
    const { view, state } = fork;
    const equalers = new Map<string, ValueEqual>(
      view.data.column_list.map((column) => [
        column.name_lc,
        createValueEqual(column, session, signal),
      ])
    );

    for (const update of update_list) {
      const { set_list } = update;
      const update_key = update.key;
      const old_row = Storage.viewGet(state, update_key);

      if (old_row) {
        const new_row = Object.assign({}, old_row);
        const assigned = new Set<string>();

        for (const set of set_list) {
          const column = view.data.column_list.find(
            (col) => col.name_lc === set.column.toLowerCase()
          );
          if (!column) {
            throw new SQLError({ err: 'column_not_found', args: [set.column] });
          }
          new_row[column.name_lc] = Storage.storeCell(set.value, column, {
            strict: session.strictMode,
            singleRow: false,
            ignore: !!ignore,
            timeZone: session.timeZone,
          });
          assigned.add(column.name_lc);
        }

        let changed = false;
        for (const name_lc of assigned) {
          const equal = equalers.get(name_lc);
          if (
            equal === undefined ||
            !equal(old_row[name_lc], new_row[name_lc])
          ) {
            changed = true;
            break;
          }
        }

        if (
          Storage.findConflicts(
            state,
            new_row,
            view.data.primary_key,
            update_key
          ).length
        ) {
          if (!ignore) {
            throw Storage.duplicateEntryError(
              state,
              new_row,
              view.data.primary_key
            );
          }
          affectedRows++;
          continue;
        }

        Storage.replaceRow(state, update_key, new_row, view.data.primary_key);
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

    tableIoFor(database, table, 'MEMORY').update += changedRows - changedBefore;
  }

  for (const { database, table, state } of forks.values()) {
    Storage.saveView(database, table, transaction, state);
  }

  return { affectedRows, changedRows };
}
