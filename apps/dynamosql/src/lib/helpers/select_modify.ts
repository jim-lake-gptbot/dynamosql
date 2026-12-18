import { ROW_KEY } from '../engine';
import { internalQuery } from '../select_handler';

import { isBaseFrom } from './ast_helper';

import type { RowKey, TableInfoMap } from '../engine';
import type { HandlerParams, SourceRowResult } from '../handler_types';
import type { Transaction } from '../transaction_manager';
import type { RequestInfo } from './column_ref_helper';
import type { LockSpec } from './lock_stage';
import type { Select, Delete, From, Update } from 'node-sql-parser/build/mysql';

export interface KeyRowResult {
  key: RowKey;
  row: SourceRowResult;
}
export interface SelectResultItem {
  from: From;
  list: KeyRowResult[];
}

export type SelectModifyAST = Select | Update | Delete;

export interface RunSelectResult {
  result_list: SelectResultItem[];
  tableInfoMap: TableInfoMap;
}

export async function runSelect(
  params: HandlerParams<SelectModifyAST> &
    RequestInfo & { transaction: Transaction }
): Promise<RunSelectResult> {
  const { dynamodb, session, signal, ast, columnRefMap, transaction } = params;
  const result_list: SelectResultItem[] = [];

  const from_list = ast.type === 'update' ? ast.table : ast.from;

  if (!from_list || !Array.isArray(from_list)) {
    return { result_list, tableInfoMap: new Map() };
  }

  const targetFroms = new Set<From>();
  for (const object of from_list) {
    if ('db' in object && 'table' in object && object.db && object.table) {
      targetFroms.add(object);
    }
  }

  const modified = new Set<From>(
    ast.type === 'update'
      ? params.setListMap.values()
      : ast.type === 'delete'
        ? ((ast.table ?? []) as unknown as { from?: From }[]).flatMap((item) =>
            item.from ? [item.from] : []
          )
        : []
  );
  const lockSpecs = new Map<From, LockSpec>();
  for (const object of from_list) {
    if (isBaseFrom(object)) {
      lockSpecs.set(object, {
        mode: modified.has(object) ? 'X' : 'S',
        wait: 'wait',
      });
    }
  }

  const opts = {
    dynamodb,
    session,
    signal,
    ast,
    lockSpecs,
    skip_resolve: true,
    lockSubqueries: true,
    columnRefMap,
    isWrite: ast.type !== 'select',
    isIgnore: 'ignore' in ast && Boolean(ast.ignore),
    rowKeyFroms: targetFroms,
    transaction,
  };

  const { row_list, state } = await internalQuery(opts);

  for (const object of targetFroms) {
    const keyedRows = new Map<RowKey, KeyRowResult>();
    for (const row of row_list) {
      const sourceRow = row.source.get(object);
      const key = sourceRow?.[ROW_KEY];
      if (key === undefined) {
        if (sourceRow) {
          throw new Error('SelectModify: target row has no row key');
        }
        continue;
      }
      if (!keyedRows.has(key)) {
        keyedRows.set(key, { key, row });
      }
    }
    result_list.push({ from: object, list: [...keyedRows.values()] });
  }

  return { result_list, tableInfoMap: state.tableInfoMap ?? new Map() };
}
