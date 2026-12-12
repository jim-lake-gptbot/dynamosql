import { SQLError } from '../../../error';
import { statementTimeCell } from '../../helpers/column_default';
import { evaluateDuplicateUpdate } from '../../helpers/duplicate_update';
import { cellValueEqual } from '../helpers/cell_convert';

import * as Storage from './storage';
import { ROW_ID_NAME } from './storage';

import type { CellRow, InsertParams, AffectedResult } from '../index';

let g_last_row_id = 0;

export async function insertRowList(
  params: InsertParams
): Promise<AffectedResult> {
  const {
    session,
    signal,
    database,
    table,
    list,
    duplicate_mode,
    on_duplicate_update,
    is_ignore,
    single_row,
  } = params;
  const data = Storage.getTable(database, table, session);

  if (list.length === 0) {
    return { affectedRows: 0 };
  }

  if (!data) {
    throw new SQLError('table_not_found');
  }

  const primary_key = data.primary_key;
  const state = Storage.cloneState(data);
  let affectedRows = 0;

  for (const row of list) {
    for (const name of Object.keys(row)) {
      if (!data.column_list.some((col) => col.name_lc === name.toLowerCase())) {
        throw new SQLError({ err: 'column_not_found', args: [name] });
      }
    }
    const cellRow: CellRow = {};
    for (const column of data.column_list) {
      const cell = row[column.name_lc];
      if (cell !== undefined) {
        cellRow[column.name_lc] = Storage.storeCell(cell, column, {
          strict: session.strictMode,
          singleRow: single_row ?? false,
          ignore: is_ignore ?? false,
          timeZone: session.timeZone,
        });
      } else if (column.defaultValue !== undefined) {
        cellRow[column.name_lc] = column.defaultValue;
      } else if (session.strictMode && !is_ignore) {
        throw new SQLError({
          err: 'ER_NO_DEFAULT_FOR_FIELD',
          args: [column.name],
        });
      } else {
        cellRow[column.name_lc] = Storage.storeCell(null, column, {
          strict: false,
          singleRow: false,
          ignore: false,
          timeZone: session.timeZone,
        });
      }
    }
    if (primary_key.columns[0] === ROW_ID_NAME) {
      cellRow[ROW_ID_NAME] = ++g_last_row_id;
    }
    const conflicts = Storage.findConflicts(state, cellRow, primary_key);
    const target = conflicts[0];

    if (target === undefined) {
      Storage.appendRow(state, cellRow, primary_key);
      affectedRows++;
    } else if (duplicate_mode === 'replace') {
      const old_row = state.row_map.get(target);
      if (!old_row) {
        continue;
      }
      const unique_count =
        (primary_key.columns[0] === ROW_ID_NAME ? 0 : 1) +
        state.indexList.filter((index) => index.unique).length;
      const same =
        unique_count === 1 &&
        Object.keys(old_row).every((key) =>
          cellValueEqual(old_row[key], cellRow[key])
        );
      for (const key of conflicts.slice(1)) {
        Storage.removeRow(state, key);
      }
      Storage.replaceRow(state, target, cellRow, primary_key);
      affectedRows += conflicts.length - 1 + (same ? 1 : 2);
    } else if (duplicate_mode === 'update' && on_duplicate_update) {
      const old_row = state.row_map.get(target);
      if (!old_row) {
        continue;
      }
      const sets = await evaluateDuplicateUpdate({
        session,
        signal,
        set: on_duplicate_update,
        existing: old_row,
        inserted: cellRow,
        columns: data.column_list,
        isIgnore: is_ignore,
      });
      const new_row: CellRow = { ...old_row };
      const convertFlags = {
        strict: session.strictMode,
        singleRow: single_row ?? false,
        ignore: !!is_ignore,
        timeZone: session.timeZone,
      };
      const assigned = new Set<string>();
      let changed = false;
      for (const { column: set_column, value } of sets) {
        const name = set_column.toLowerCase();
        const column = data.column_list.find((col) => col.name_lc === name);
        if (!column) {
          throw new SQLError({ err: 'column_not_found', args: [set_column] });
        }
        const stored = Storage.storeCell(value, column, convertFlags);
        new_row[name] = stored;
        assigned.add(name);
        if (!cellValueEqual(old_row[name], stored)) {
          changed = true;
        }
      }
      if (changed) {
        for (const column of data.column_list) {
          if (column.onUpdateNow && !assigned.has(column.name_lc)) {
            new_row[column.name_lc] = statementTimeCell({
              column,
              session,
              convertFlags,
            });
          }
        }
      }
      if (Storage.findConflicts(state, new_row, primary_key, target).length) {
        throw Storage.duplicateEntryError(state, new_row, primary_key);
      }
      Storage.replaceRow(state, target, new_row, primary_key);
      affectedRows += changed ? 2 : 1;
    } else if (duplicate_mode === 'ignore') {
      continue;
    } else {
      throw Storage.duplicateEntryError(state, cellRow, primary_key);
    }
  }

  Storage.txSaveData(database, table, session, state);
  return { affectedRows };
}
