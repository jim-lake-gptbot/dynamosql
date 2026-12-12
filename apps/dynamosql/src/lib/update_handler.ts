import { SQLError, NoSingleOperationError } from '../error';

import { getDatabaseFromUpdate, isDefaultValue } from './helpers/ast_helper';
import { resolveReferences } from './helpers/column_ref_helper';
import { makeEngineGroups } from './helpers/engine_groups';
import { evaluateCell } from './helpers/run_value';
import { runSelect } from './helpers/select_modify';
import * as SchemaManager from './schema_manager';
import * as SelectHandler from './select_handler';
import * as TransactionManager from './transaction_manager';

import type { CellValue, UpdateChange, EngineValue } from './engine';
import type { SubqueryValues } from './expression';
import type { HandlerParams, ChangedResult } from './handler_types';
import type { RequestInfo } from './helpers/column_ref_helper';
import type { From, BaseFrom, Update } from 'node-sql-parser/build/mysql';

export interface SetListWithValue {
  column: string;
  value: CellValue;
}

function isBaseFrom(from: From): from is BaseFrom {
  return 'table' in from && typeof from.table === 'string';
}

export async function query(
  params: HandlerParams<Update>
): Promise<ChangedResult> {
  const { ast, session } = params;
  const current_database = session.getCurrentDatabase() ?? undefined;
  const requestInfo = resolveReferences(ast, current_database);
  const database = getDatabaseFromUpdate(ast);
  if (!database) {
    throw new SQLError('no_current_database');
  }
  return await TransactionManager.run(_runUpdate, {
    ...params,
    ...requestInfo,
    ast,
  });
}
async function _runUpdate(
  params: HandlerParams<Update> & RequestInfo
): Promise<ChangedResult> {
  const { ast, session, signal, dynamodb, columnRefMap } = params;
  if (!ast.table || !ast.table[0]) {
    throw new SQLError('no_current_database');
  }
  const firstFrom = ast.table[0];
  if (!isBaseFrom(firstFrom)) {
    throw new SQLError('Invalid from clause');
  }
  const { db, table } = firstFrom;
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database: db ?? undefined,
    table,
    signal,
  });
  if (ast.table.length === 1) {
    const opts = {
      dynamodb,
      session,
      signal,
      from: firstFrom,
      set: ast.set,
      where: ast.where,
      columnRefMap,
    };
    try {
      return await engine.singleUpdate(opts);
    } catch (err) {
      if (err instanceof NoSingleOperationError) {
        return await _multipleUpdate(params);
      }
      throw err;
    }
  } else {
    return await _multipleUpdate(params);
  }
}
async function _multipleUpdate(
  params: HandlerParams<Update> & RequestInfo
): Promise<ChangedResult> {
  const { dynamodb, session, signal, ast, columnRefMap, setListMap } = params;
  let affectedRows = 0;
  let changedRows = 0;

  const subqueryValues: SubqueryValues = new Map();
  for (const item of ast.set) {
    await SelectHandler.collectScalarSubqueries(
      item.value,
      params,
      subqueryValues
    );
  }

  // Get rows to update
  const { result_list, tableInfoMap } = await runSelect(params);

  const updateListMap = new Map<
    From,
    { key: EngineValue[]; set_list: SetListWithValue[] }[]
  >();

  for (const object of ast.table ?? []) {
    const found = result_list.find((result) => result.from === object);
    const updateList: { key: EngineValue[]; set_list: SetListWithValue[] }[] =
      [];
    for (const { key, row } of found?.list ?? []) {
      const set_list: SetListWithValue[] = [];
      for (const item of ast.set.filter(
        (entry) => setListMap.get(entry) === object
      )) {
        let value: CellValue;
        if (isDefaultValue(item.value)) {
          const column = tableInfoMap
            .get(object)
            ?.columns.find((col) => col.name_lc === item.column.toLowerCase());
          if (!column) {
            throw new SQLError({
              err: 'column_not_found',
              args: [item.column],
            });
          }
          if (column.defaultValue === undefined) {
            if (session.strictMode && !ast.ignore) {
              throw new SQLError({
                err: 'ER_NO_DEFAULT_FOR_FIELD',
                args: [column.name],
              });
            }
            value = null;
          } else {
            value = column.defaultValue;
          }
        } else {
          value = await evaluateCell(
            item.value,
            {
              session,
              signal,
              columnRefMap,
              tableInfoMap,
              isWrite: true,
              isIgnore: Boolean(ast.ignore),
              subqueryValues,
            },
            row
          );
        }
        set_list.push({ column: item.column, value });
      }
      if (set_list.length > 0) {
        updateList.push({ key, set_list });
      }
    }
    updateListMap.set(object, updateList);
  }

  // Update rows
  const from_list = (ast.table ?? [])
    .filter(isBaseFrom)
    .map((obj) => {
      const found = result_list.find((result) => result.from === obj);
      return {
        database: obj.db ?? '',
        table: obj.table,
        key_list: found?.key_list ?? [],
        update_list: updateListMap.get(obj) ?? [],
      };
    })
    .filter((obj) => obj.update_list.length > 0);

  if (from_list.length > 0) {
    const groups = await makeEngineGroups<UpdateChange>(
      { dynamodb, session, signal },
      from_list
    );
    for (const group of groups) {
      const { engine, list } = group;
      const opts = { dynamodb, session, list, ignore: Boolean(ast.ignore) };
      const result = await engine.multipleUpdate(opts);
      affectedRows += result.affectedRows;
      changedRows += result.changedRows;
    }
  }

  return { affectedRows, changedRows };
}
