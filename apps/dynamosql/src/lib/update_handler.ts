import { SQLError, NoSingleOperationError } from '../error';

import { cellConvert } from './engine/helpers/cell_convert';
import { createValueEqual } from './expression';
import { compileAsync } from './expression/value';
import {
  getDatabaseFromUpdate,
  isBaseFrom,
  isDefaultValue,
  walkColumnRefs,
} from './helpers/ast_helper';
import {
  createColumnDefaultFiller,
  statementTimeCell,
} from './helpers/column_default';
import { resolveReferences } from './helpers/column_ref_helper';
import { lowerKeys } from './helpers/duplicate_update';
import { beginWriteTables, makeEngineGroups } from './helpers/engine_groups';
import { evaluateCompiled } from './helpers/run_value';
import { runSelect } from './helpers/select_modify';
import * as SchemaManager from './schema_manager';
import * as SelectHandler from './select_handler';

import type { CellRow, CellValue, RowKey, UpdateChange } from './engine';
import type { GetValueResult, SubqueryValues, ValueEqual } from './expression';
import type { HandlerParams, ChangedResult, SourceRow } from './handler_types';
import type { RequestInfo } from './helpers/column_ref_helper';
import type { Transaction } from './transaction_manager';
import type {
  ColumnRef,
  From,
  SetList,
  Update,
} from 'node-sql-parser/build/mysql';

export interface SetListWithValue {
  column: string;
  value: CellValue;
}

export async function query(
  params: HandlerParams<Update> & { transaction: Transaction }
): Promise<ChangedResult> {
  const { ast, session } = params;
  const current_database = session.getCurrentDatabase() ?? undefined;
  const requestInfo = resolveReferences(ast, current_database);
  const database = getDatabaseFromUpdate(ast);
  if (!database) {
    throw new SQLError('no_current_database');
  }
  return await _runUpdate({ ...params, ...requestInfo, ast });
}

async function _runUpdate(
  params: HandlerParams<Update> & RequestInfo & { transaction: Transaction }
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
  // the single-row fast path plans exact keys and ignores ORDER BY/LIMIT
  if (ast.table.length === 1 && !ast.orderby && !ast.limit) {
    const opts = {
      dynamodb,
      session,
      signal,
      transaction,
      from: firstFrom,
      set: ast.set,
      where: ast.where,
      columnRefMap,
      ignore: Boolean(ast.ignore),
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
  params: HandlerParams<Update> & RequestInfo & { transaction: Transaction }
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
  const evalState = {
    session,
    signal,
    columnRefMap,
    tableInfoMap,
    isWrite: true,
    isIgnore: Boolean(ast.ignore),
    subqueryValues,
  };

  for (const object of ast.table ?? []) {
    const found = result_list.find((result) => result.from === object);
    const objectEngine = isBaseFrom(object)
      ? await SchemaManager.getEngine({
          dynamodb,
          session,
          database: object.db ?? undefined,
          table: object.table,
          signal,
        })
      : undefined;
    const cellRule = objectEngine?.storeCell ?? cellConvert;
    const updateList: { key: RowKey; set_list: SetListWithValue[] }[] = [];
    const setItems = ast.set.filter(
      (entry) => setListMap.get(entry) === object
    );
    const evaluators = new Map<SetList, GetValueResult>();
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
    const isCaseSensitive = tableInfoMap.get(object)?.isCaseSensitive === true;
    const columnMap = new Map(
      columnDefs.map((column) => [column.name_lc, column])
    );
    const equalers = new Map<string, ValueEqual>(
      columnDefs.map((column) => [
        column.name_lc,
        createValueEqual(column, session, signal),
      ])
    );
    const plans = setItems.map((item) => {
      const name_lc = item.column.toLowerCase();
      const column = columnMap.get(name_lc);
      return {
        item,
        column,
        name_lc,
        carried: isCaseSensitive ? (column?.name ?? item.column) : name_lc,
        hasLaterReader: false,
      };
    });
    const refs = setItems.map((item) => {
      const names = new Set<string>();
      let any_name = false;
      walkColumnRefs(item.value, (node) => {
        const name = (node as ColumnRef).column;
        if (typeof name === 'string') {
          names.add(name.toLowerCase());
        } else {
          any_name = true;
        }
      });
      return { names, any_name };
    });
    plans.forEach((plan, i) => {
      plan.hasLaterReader = refs.some(
        (read, j) => j > i && (read.any_name || read.names.has(plan.name_lc))
      );
    });
    const trackFinal =
      onUpdateColumns.length > 0 ||
      setItems.some((item) => isDefaultValue(item.value));
    for (const { key, row } of found?.list ?? []) {
      const set_list: SetListWithValue[] = [];
      const finalCells = trackFinal ? new Map<string, CellValue>() : undefined;
      let working: CellRow | undefined;
      let eval_row: SourceRow | undefined;
      for (const plan of plans) {
        const item = plan.item;
        let value: CellValue;
        if (plan.hasLaterReader && eval_row === undefined) {
          working = { ...row.source.get(object) };
          eval_row = {
            source: new Map(row.source).set(object, working),
            group: null,
            result: null,
          };
        }
        if (isDefaultValue(item.value)) {
          const column = queryColumns.find(
            (col) => col.name_lc === plan.name_lc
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
            for (const [name, converted] of finalCells ?? []) {
              current[name] = converted;
            }
            const filled = filler?.fill(
              current,
              new Set([column.name.toLowerCase()])
            );
            value =
              (filled instanceof Promise ? await filled : filled)?.[
                column.name.toLowerCase()
              ] ?? null;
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
          let compiled = evaluators.get(item);
          if (compiled === undefined) {
            compiled = compileAsync(item.value, evalState);
            evaluators.set(item, compiled);
          }
          const evaluated = evaluateCompiled(
            compiled,
            evalState,
            eval_row ?? row
          );
          value = evaluated instanceof Promise ? await evaluated : evaluated;
        }
        if (trackFinal || plan.hasLaterReader) {
          const column = plan.column;
          const converted =
            column === undefined
              ? value
              : cellRule(value, column, updateConvertFlags);
          finalCells?.set(plan.name_lc, converted);
          if (working) {
            working[plan.carried] = converted;
          }
        }
        set_list.push({ column: item.column, value });
      }
      if (finalCells !== undefined && set_list.length > 0) {
        const old_row = lowerKeys<CellValue>(row.source.get(object) ?? {});
        const changed = [...finalCells].some(([name, converted]) => {
          const equal = equalers.get(name);
          return equal !== undefined && !equal(old_row[name], converted);
        });
        if (changed) {
          for (const column of onUpdateColumns) {
            if (!finalCells.has(column.name_lc)) {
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
