import { SQLError, NoSingleOperationError } from '../error';

import { cellConvert, cellValueEqual } from './engine/helpers/cell_convert';
import { getDatabaseFromUpdate, isDefaultValue } from './helpers/ast_helper';
import {
  createColumnDefaultFiller,
  statementTimeCell,
} from './helpers/column_default';
import { resolveReferences } from './helpers/column_ref_helper';
import { lowerKeys } from './helpers/duplicate_update';
import { beginWriteTables, makeEngineGroups } from './helpers/engine_groups';
import { evaluateCell } from './helpers/run_value';
import { runSelect } from './helpers/select_modify';
import * as SchemaManager from './schema_manager';
import * as SelectHandler from './select_handler';
import * as TransactionManager from './transaction_manager';

import type { CellRow, CellValue, RowKey, UpdateChange } from './engine';
import type { SubqueryValues } from './expression';
import type { HandlerParams, ChangedResult } from './handler_types';
import type { RequestInfo } from './helpers/column_ref_helper';
import type { TransactionFunctionParams } from './transaction_manager';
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
  params: TransactionFunctionParams<Update, HandlerParams<Update> & RequestInfo>
): Promise<ChangedResult> {
  const { ast, session, signal, dynamodb, columnRefMap, transaction } = params;
  if (!ast.table || !ast.table[0]) {
    throw new SQLError('no_current_database');
  }
  const firstFrom = ast.table[0];
  if (!isBaseFrom(firstFrom)) {
    throw new SQLError('Invalid from clause');
  }
  const writeList = ast.table.flatMap((from) =>
    isBaseFrom(from)
      ? [
          {
            database: from.db ?? session.getCurrentDatabase() ?? '',
            table: from.table,
          },
        ]
      : []
  );
  await beginWriteTables({ dynamodb, session, transaction, signal }, writeList);
  const { db, table } = firstFrom;
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database: db ?? undefined,
    table,
    signal,
  });
  TransactionManager.assertWritable(
    session,
    session.getTempTable(db?.toLowerCase() ?? '', table.toLowerCase()) !==
      undefined
  );
  if (ast.table.length === 1) {
    const opts = {
      dynamodb,
      session,
      signal,
      transaction,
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
  params: TransactionFunctionParams<Update, HandlerParams<Update> & RequestInfo>
): Promise<ChangedResult> {
  const {
    dynamodb,
    session,
    signal,
    ast,
    columnRefMap,
    setListMap,
    transaction,
  } = params;
  const updateConvertFlags = {
    strict: session.strictMode,
    singleRow: false,
    ignore: Boolean(ast.ignore),
    timeZone: session.timeZone,
  };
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
    { key: RowKey; set_list: SetListWithValue[] }[]
  >();

  for (const object of ast.table ?? []) {
    const found = result_list.find((result) => result.from === object);
    const updateList: { key: RowKey; set_list: SetListWithValue[] }[] = [];
    const queryColumns = tableInfoMap.get(object)?.columns ?? [];
    const columnDefs = queryColumns.flatMap((col) =>
      col.mysqlType === undefined ? [] : [{ ...col, mysqlType: col.mysqlType }]
    );
    const filler = createColumnDefaultFiller({
      columns: columnDefs,
      session,
      signal,
      convertFlags: updateConvertFlags,
    });
    const onUpdateColumns = columnDefs.filter(
      (column) => column.onUpdateNow === true
    );
    for (const { key, row } of found?.list ?? []) {
      const set_list: SetListWithValue[] = [];
      for (const item of ast.set.filter(
        (entry) => setListMap.get(entry) === object
      )) {
        let value: CellValue;
        if (isDefaultValue(item.value)) {
          const column = queryColumns.find(
            (col) => col.name_lc === item.column.toLowerCase()
          );
          if (!column) {
            throw new SQLError({
              err: 'column_not_found',
              args: [item.column],
            });
          }
          if (column.defaultExpr !== undefined || column.defaultNow) {
            const current: CellRow = lowerKeys<CellValue>(
              row.source.get(object) ?? {}
            );
            for (const prior of set_list) {
              const priorColumn = columnDefs.find(
                (col) => col.name.toLowerCase() === prior.column.toLowerCase()
              );
              if (priorColumn) {
                current[prior.column.toLowerCase()] = cellConvert(
                  prior.value,
                  priorColumn,
                  updateConvertFlags
                );
              }
            }
            const filled = await filler?.fill(
              current,
              new Set([column.name.toLowerCase()])
            );
            value = filled?.[column.name.toLowerCase()] ?? null;
          } else if (column.defaultValue === undefined) {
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
      if (onUpdateColumns.length > 0 && set_list.length > 0) {
        const old_row = lowerKeys<CellValue>(row.source.get(object) ?? {});
        const changed = set_list.some((item) => {
          const name = item.column.toLowerCase();
          const column = columnDefs.find((col) => col.name_lc === name);
          return (
            column !== undefined &&
            !cellValueEqual(
              old_row[name],
              cellConvert(item.value, column, updateConvertFlags)
            )
          );
        });
        if (changed) {
          for (const column of onUpdateColumns) {
            const assigned = set_list.some(
              (item) => item.column.toLowerCase() === column.name_lc
            );
            if (!assigned) {
              set_list.push({
                column: column.name,
                value: statementTimeCell({
                  column,
                  session,
                  convertFlags: updateConvertFlags,
                }),
              });
            }
          }
        }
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
      return {
        database: obj.db ?? '',
        table: obj.table,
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
      const opts = {
        dynamodb,
        session,
        transaction,
        list,
        ignore: Boolean(ast.ignore),
        signal,
      };
      const result = await engine.multipleUpdate(opts);
      affectedRows += result.affectedRows;
      changedRows += result.changedRows;
    }
  }

  return { affectedRows, changedRows };
}
