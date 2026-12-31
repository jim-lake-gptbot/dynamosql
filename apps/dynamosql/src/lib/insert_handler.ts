import { logger } from '@dynamosql/shared';

import { SQLError } from '../error';

import { cellConvert } from './engine/helpers/cell_convert';
import { isDefaultValue, isSelectSubquery } from './helpers/ast_helper';
import { createColumnDefaultFiller } from './helpers/column_default';
import {
  buildSyntheticTable,
  rewriteSetValue,
} from './helpers/duplicate_update';
import { columnDefs } from './helpers/row_pipeline';
import { evaluateCellValue } from './helpers/run_value';
import * as SchemaManager from './schema_manager';
import * as SelectHandler from './select_handler';
import * as TransactionManager from './transaction_manager';

import type { CellRow, ColumnDef, Engine as EngineType, Row } from './engine';
import type { CellConvertFlags } from './engine/helpers/cell_convert';
import type { EvaluationState, SubqueryValues } from './expression';
import type { HandlerParams, AffectedResult, SourceRow } from './handler_types';
import type { Transaction } from './transaction_manager';
import type {
  ColumnRef,
  From,
  Insert_Replace,
  SetList,
} from 'node-sql-parser/build/mysql';

interface ErrorWithDetails {
  message?: string;
  err?: string;
  name?: string;
  args?: unknown[];
}

function isErrorWithDetails(err: unknown): err is ErrorWithDetails {
  return typeof err === 'object' && err !== null;
}

interface InsertReplaceExtended extends Omit<Insert_Replace, 'values'> {
  set?: SetList[];
  values?: Insert_Replace['values'];
}

type DuplicateMode = 'replace' | 'ignore' | 'update' | null;

export async function query(
  params: HandlerParams<InsertReplaceExtended> & { transaction: Transaction }
): Promise<AffectedResult> {
  const { ast, session } = params;
  const duplicate_mode: DuplicateMode =
    ast.type === 'replace'
      ? 'replace'
      : ast.on_duplicate_update
        ? 'update'
        : ast.prefix === 'ignore into'
          ? 'ignore'
          : null;

  const tableArray = Array.isArray(ast.table) ? ast.table : [ast.table];
  const firstTable = tableArray[0];
  const database =
    (firstTable && 'db' in firstTable ? firstTable.db : null) ??
    session.getCurrentDatabase();
  const table =
    firstTable && 'table' in firstTable ? firstTable.table : undefined;
  if (!database) {
    throw new SQLError('no_current_database');
  }
  _checkAst(ast);

  const engine = await SchemaManager.getEngine({
    dynamodb: params.dynamodb,
    session,
    database,
    table,
    signal: params.signal,
  });
  TransactionManager.assertWritable(
    session,
    session.getTempTable(
      database.toLowerCase(),
      (table ?? '').toLowerCase()
    ) !== undefined
  );
  return await _runInsert({ ...params, database, engine, duplicate_mode });
}

async function _runInsert(
  params: HandlerParams<InsertReplaceExtended> & {
    transaction: Transaction;
    database: string;
    engine: EngineType;
    duplicate_mode: DuplicateMode;
  }
): Promise<AffectedResult> {
  const {
    ast,
    session,
    signal,
    engine,
    dynamodb,
    duplicate_mode,
    transaction,
  } = params;
  const is_ignore = ast.prefix === 'ignore into';
  const is_single_row =
    !!ast.set ||
    (ast.values?.type === 'values' && ast.values.values.length === 1);
  const tableArray = Array.isArray(ast.table) ? ast.table : [ast.table];
  const firstTable = tableArray[0];
  const table =
    firstTable && 'table' in firstTable ? firstTable.table : undefined;
  if (params.database && table) {
    await engine.beginWrite({
      dynamodb,
      session,
      transaction,
      list: [{ database: params.database, table }],
      signal,
    });
  }
  let list: CellRow[];
  const subqueryValues: SubqueryValues = new Map();
  for (const item of ast.set ?? []) {
    if (!isScalarLeaf(item.value)) {
      await SelectHandler.collectScalarSubqueries(
        item.value,
        params,
        subqueryValues
      );
    }
  }
  if (ast.values?.type === 'values') {
    for (const row of ast.values.values) {
      for (const cell of row.value) {
        if (!isScalarLeaf(cell)) {
          await SelectHandler.collectScalarSubqueries(
            cell,
            params,
            subqueryValues
          );
        }
      }
    }
  }
  const { column_list, is_open } = await engine.getTableInfo({
    dynamodb,
    database: params.database,
    table: table ?? '',
    session,
    signal,
  });
  const rowRefs: ColumnRef[] = [];
  collectRowRefs(
    [
      ...(ast.set ?? []).map((item) => item.value),
      ...(ast.values?.type === 'values' ? ast.values.values : []).flatMap(
        (row) => row.value
      ),
    ],
    rowRefs
  );
  const synthetic = buildSyntheticTable(column_list, rowRefs);
  const convertFlags = {
    strict: session.strictMode,
    singleRow: is_single_row,
    ignore: is_ignore,
    timeZone: session.timeZone,
  };
  const scope: InsertScope = {
    state: {
      session,
      signal,
      isWrite: true,
      isIgnore: is_ignore,
      subqueryValues,
      columnRefMap: synthetic.columnRefMap,
      tableInfoMap: synthetic.tableInfoMap,
    },
    from: synthetic.from,
    columns: column_list,
    byName: new Map(column_list.map((col) => [col.name.toLowerCase(), col])),
    hasRefs: synthetic.columnRefMap.size > 0,
    flags: convertFlags,
  };

  // Build the list of rows to insert
  if (ast.set && ast.set.length > 0) {
    const cells = ast.set.map((item) => ({
      column: item.column,
      expr: item.value,
    }));
    const result = evaluateInsertRow(cells, scope);
    list = [result instanceof Promise ? await result : result];
  } else if (ast.values && ast.values.type === 'select') {
    const opts = {
      ast: ast.values,
      session,
      signal,
      dynamodb,
      transaction,
      isWrite: true,
      isIgnore: is_ignore,
    };
    const { rows, queryColumns, state } =
      await SelectHandler.internalQuery(opts);
    const defs = columnDefs(queryColumns, state);
    const names = ast.columns ?? column_list.map((col) => col.name);
    if (names.length !== defs.length) {
      throw new SQLError({ err: 'ER_WRONG_VALUE_COUNT_ON_ROW', args: [1] });
    }
    list = rows.map((row) => {
      const obj: CellRow = {};
      names.forEach((name: string, i: number) => {
        const def = defs[i];
        if (def && i < row.length) {
          const target = scope.byName.get(name.toLowerCase());
          obj[target?.name ?? name] = row[i] ?? null;
        }
      });
      return obj;
    });
  } else if (ast.columns && ast.columns.length > 0) {
    list = [];
    const values = ast.values?.type === 'values' ? ast.values.values : [];
    if (Array.isArray(values)) {
      for (const [i, row] of values.entries()) {
        if (row.value.length !== ast.columns.length) {
          throw new SQLError({ err: 'ER_WRONG_VALUE_COUNT_ON_ROW', args: [i] });
        }
        const cells = ast.columns.map((name, j) => ({
          column: name,
          expr: row.value[j],
        }));
        const result = evaluateInsertRow(cells, scope);
        list.push(result instanceof Promise ? await result : result);
      }
    }
  } else {
    if (is_open) {
      logger.error('unsupported insert without column names');
      throw new SQLError('unsupported');
    }
    list = [];
    const values = ast.values?.type === 'values' ? ast.values.values : [];
    if (Array.isArray(values)) {
      for (const [i, row] of values.entries()) {
        if (row.value.length !== 0 && row.value.length !== column_list.length) {
          throw new SQLError({ err: 'ER_WRONG_VALUE_COUNT_ON_ROW', args: [i] });
        }
        const cells =
          row.value.length > 0
            ? column_list.map((col, j) => ({
                column: col.name,
                expr: row.value[j],
              }))
            : [];
        const result = evaluateInsertRow(cells, scope);
        list.push(result instanceof Promise ? await result : result);
      }
    }
  }

  // Insert the rows
  if (!table) {
    throw new SQLError('bad_table_name');
  }
  if (list.length > 0) {
    const filler = createColumnDefaultFiller({
      columns: column_list,
      session,
      signal,
      convertFlags,
    });
    if (filler) {
      const names = column_list.map((col) => col.name.toLowerCase());
      for (const [i, row] of list.entries()) {
        const given = new Set(
          Object.keys(row).map((name) => name.toLowerCase())
        );
        const targets = new Set(names.filter((name) => !given.has(name)));
        const filled = filler.fill(row, targets);
        list[i] = filled instanceof Promise ? await filled : filled;
      }
    }
    let on_duplicate_update = ast.on_duplicate_update?.set;
    const row_alias = ast.on_duplicate_update?.row_alias;
    if (row_alias && on_duplicate_update) {
      const insert_columns = ast.set?.length
        ? ast.set.map((item) => item.column)
        : (ast.columns ?? column_list.map((col) => col.name));
      const alias_columns = row_alias.columns;
      if (alias_columns && alias_columns.length !== insert_columns.length) {
        throw new SQLError({
          code: 'ER_VIEW_WRONG_LIST',
          sqlMessage:
            'In definition of view, derived table or common table expression, SELECT list and column names list have different column counts',
        });
      }
      const alias_name = row_alias.name.toLowerCase();
      const alias_lc = (alias_columns ?? insert_columns).map((name) =>
        name.toLowerCase()
      );
      const table_lc = new Set(
        column_list.map((col) => col.name.toLowerCase())
      );
      function resolve(ref: ColumnRef): string | null {
        const name = ref.column.toLowerCase();
        if (ref.table === null) {
          const pos = alias_lc.indexOf(name);
          if (pos < 0) {
            return null;
          }
          if (table_lc.has(name)) {
            throw new SQLError({
              code: 'ER_NON_UNIQ_ERROR',
              sqlMessage: `Column '${ref.column}' in field list is ambiguous`,
            });
          }
          return insert_columns[pos] ?? null;
        }
        const refTable =
          typeof ref.table === 'object' ? ref.table.value : ref.table;
        if (!refTable || refTable.toLowerCase() !== alias_name) {
          return null;
        }
        const pos = alias_lc.indexOf(name);
        const target = insert_columns[pos] ?? null;
        if (target === null) {
          throw new SQLError({
            err: 'column_not_found',
            args: [`${ref.table}.${ref.column}`],
          });
        }
        return target;
      }
      on_duplicate_update = on_duplicate_update.map((item) => ({
        ...item,
        value: rewriteSetValue(item.value, resolve),
      }));
    }
    const opts = {
      dynamodb,
      session,
      database: params.database,
      table,
      list,
      signal,
      transaction,
      duplicate_mode: duplicate_mode ?? undefined,
      on_duplicate_update,
      is_ignore,
      single_row: is_single_row,
    };
    try {
      return await engine.insertRowList(opts);
    } catch (err: unknown) {
      if (!isErrorWithDetails(err)) {
        throw err;
      }
      const err_str = String(err.message ?? '').toLowerCase();
      if (
        err.message === 'resource_not_found' ||
        err.err === 'resource_not_found' ||
        err.name === 'ResourceNotFoundException' ||
        err_str.includes('resource not found')
      ) {
        throw new SQLError({
          err: 'table_not_found',
          args: err.args ?? [table],
        });
      }
      throw err;
    }
  } else {
    return { affectedRows: 0 };
  }
}
function _checkAst(ast: InsertReplaceExtended) {
  if (ast.values?.type === 'select') {
    if (ast.columns && ast.columns.length !== ast.values.columns.length) {
      throw new SQLError({ err: 'ER_WRONG_VALUE_COUNT_ON_ROW', args: [1] });
    }
  }
}

interface InsertCell {
  column: string;
  expr: unknown;
}

interface InsertScope {
  state: EvaluationState;
  from: From;
  columns: readonly ColumnDef[];
  byName: Map<string, ColumnDef>;
  hasRefs: boolean;
  flags: CellConvertFlags;
}

function evaluateInsertRow(
  cells: InsertCell[],
  scope: InsertScope
): CellRow | Promise<CellRow> {
  const obj: CellRow = {};
  const pending = cells[Symbol.iterator]();
  if (!scope.hasRefs) {
    return evalPlainCells(pending, scope, obj);
  }
  const current: CellRow = {};
  for (const col of scope.columns) {
    current[col.name.toLowerCase()] =
      col.defaultExpr !== undefined || col.defaultNow
        ? null
        : (col.defaultValue ??
          (col.nullable || (scope.flags.strict && !scope.flags.ignore)
            ? null
            : cellConvert(null, col, { ...scope.flags, singleRow: false })));
  }
  const assigned = new Set<string>();
  const row: SourceRow = {
    source: new Map<From, Row | null>([[scope.from, current]]),
    group: null,
    result: null,
  };
  return evalRefCells(pending, scope, obj, current, assigned, row);
}

function evalPlainCells(
  cells: IterableIterator<InsertCell>,
  scope: InsertScope,
  obj: CellRow
): CellRow | Promise<CellRow> {
  for (const { column, expr } of cells) {
    if (isDefaultValue(expr)) {
      continue;
    }
    const def = scope.byName.get(column.toLowerCase());
    const value = evaluateCellValue(expr, scope.state);
    if (value instanceof Promise) {
      return value.then((resolved) => {
        obj[def?.name ?? column] = resolved;
        return evalPlainCells(cells, scope, obj);
      });
    }
    obj[def?.name ?? column] = value;
  }
  return obj;
}

function evalRefCells(
  cells: IterableIterator<InsertCell>,
  scope: InsertScope,
  obj: CellRow,
  current: CellRow,
  assigned: Set<string>,
  row: SourceRow
): CellRow | Promise<CellRow> {
  for (const { column, expr } of cells) {
    if (isDefaultValue(expr)) {
      continue;
    }
    const refs: ColumnRef[] = [];
    collectRowRefs(expr, refs);
    for (const ref of refs) {
      const name = ref.column.toLowerCase();
      const def = scope.byName.get(name);
      if (!def) {
        throw new SQLError({ err: 'column_not_found', args: [name] });
      }
      if (
        !def.nullable &&
        def.defaultValue === undefined &&
        def.defaultExpr === undefined &&
        !def.defaultNow &&
        !assigned.has(name) &&
        scope.flags.strict &&
        !scope.flags.ignore
      ) {
        throw new SQLError({ err: 'ER_NO_DEFAULT_FOR_FIELD', args: [name] });
      }
    }
    const evaluated = evaluateCellValue(expr, scope.state, row);
    const target = scope.byName.get(column.toLowerCase());
    if (evaluated instanceof Promise) {
      return evaluated.then((value) => {
        obj[target?.name ?? column] = value;
        assigned.add(column.toLowerCase());
        current[column.toLowerCase()] =
          target && !(target.autoIncrement && value === null)
            ? cellConvert(value, target, scope.flags)
            : value;
        return evalRefCells(cells, scope, obj, current, assigned, row);
      });
    }
    obj[target?.name ?? column] = evaluated;
    assigned.add(column.toLowerCase());
    current[column.toLowerCase()] =
      target && !(target.autoIncrement && evaluated === null)
        ? cellConvert(evaluated, target, scope.flags)
        : evaluated;
  }
  return obj;
}

function isScalarLeaf(expr: unknown): boolean {
  if (typeof expr !== 'object' || expr === null) {
    return true;
  }
  if (isSelectSubquery(expr)) {
    return false;
  }
  if (!('type' in expr)) {
    return true;
  }
  return (
    expr.type !== 'unary_expr' &&
    expr.type !== 'function' &&
    expr.type !== 'binary_expr'
  );
}

function collectRowRefs(node: unknown, refs: ColumnRef[]): void {
  if (typeof node !== 'object' || node === null || 'ast' in node) {
    return;
  }
  if ('type' in node && node.type === 'column_ref') {
    refs.push(node as ColumnRef);
    return;
  }
  for (const child of Object.values(node)) {
    collectRowRefs(child, refs);
  }
}
