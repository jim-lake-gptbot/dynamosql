import type { Session } from '@/session';

import { compileAsync } from '../expression/value';

import { getSourceName, getFunctionName, isColumnRef } from './ast_helper';
import { staticCell } from './run_value';

import type { SubqueryValues } from '../expression';
import type { SourceRow } from '../handler_types';
import type { ColumnRefInfo } from './column_ref_helper';
import type { SqlNode } from './convert_dynamo_expression/convert_condition';
import type {
  ColumnRef,
  From,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

const FOLDABLE_FUNCTIONS: ReadonlySet<string> = new Set([
  'database',
  'schema',
  'user',
  'current_user',
  'session_user',
  'system_user',
  'current_role',
  'version',
]);

export interface SchemaTableFilter {
  schemas: string[] | null;
  tables: string[] | null;
}

export interface SchemaFilterState {
  from: From;
  schemaColumn: 'schema_name' | 'table_schema';
  session: Session;
  signal: AbortSignal;
  columnRefMap?: Map<ColumnRef, ColumnRefInfo>;
  subqueryValues?: SubqueryValues;
}

interface BinaryView {
  type?: unknown;
  operator?: unknown;
  left?: unknown;
  right?: unknown;
}

export function extractSchemaTableFilter(
  where: SqlNode | null | undefined,
  state: SchemaFilterState
): SchemaTableFilter {
  if (!where) {
    return { schemas: null, tables: null };
  }
  let schemas: Set<string> | null = null;
  let tables: Set<string> | null = null;
  try {
    const conjuncts: unknown[] = [];
    _flattenAnd(where, conjuncts);
    for (const conjunct of conjuncts) {
      const match = _matchConjunct(conjunct, state);
      if (!match) {
        continue;
      }
      if (match.column === state.schemaColumn) {
        schemas = schemas
          ? _intersect(schemas, match.values)
          : new Set(match.values);
      } else if (match.column === 'table_name') {
        tables = tables
          ? _intersect(tables, match.values)
          : new Set(match.values);
      }
    }
  } catch {
    return { schemas: null, tables: null };
  }
  return {
    schemas: schemas ? [...schemas] : null,
    tables: tables ? [...tables] : null,
  };
}

function _flattenAnd(node: unknown, out: unknown[]): void {
  if (typeof node === 'object' && node !== null) {
    const expr = node as BinaryView;
    if (
      expr.type === 'binary_expr' &&
      typeof expr.operator === 'string' &&
      expr.operator.toUpperCase() === 'AND'
    ) {
      _flattenAnd(expr.left, out);
      _flattenAnd(expr.right, out);
      return;
    }
  }
  out.push(node);
}

function _matchConjunct(
  node: unknown,
  state: SchemaFilterState
): { column: string; values: Set<string> } | null {
  if (typeof node !== 'object' || node === null) {
    return null;
  }
  const expr = node as BinaryView;
  if (expr.type !== 'binary_expr' || typeof expr.operator !== 'string') {
    return null;
  }
  const operator = expr.operator.toUpperCase();
  if (operator !== '=' && operator !== 'IN') {
    return null;
  }
  const left = expr.left;
  const right = expr.right;
  let ref: ColumnRef;
  let valueNodes: unknown[];
  if (operator === '=') {
    if (isColumnRef(left) && isColumnRef(right)) {
      return null;
    } else if (isColumnRef(left)) {
      ref = left;
      valueNodes = [right];
    } else if (isColumnRef(right)) {
      ref = right;
      valueNodes = [left];
    } else {
      return null;
    }
  } else {
    if (!isColumnRef(left)) {
      return null;
    }
    if (
      typeof right !== 'object' ||
      right === null ||
      !('type' in right) ||
      right.type !== 'expr_list' ||
      !('value' in right) ||
      !Array.isArray((right as { value: unknown }).value)
    ) {
      return null;
    }
    ref = left;
    valueNodes = (right as { value: unknown[] }).value;
  }
  if (typeof ref.column !== 'string') {
    return null;
  }
  if (!_refBelongsTo(ref, state)) {
    return null;
  }
  const column = ref.column.toLowerCase();
  if (column !== state.schemaColumn && column !== 'table_name') {
    return null;
  }
  const values = new Set<string>();
  for (const valueNode of valueNodes) {
    const value = _staticValue(valueNode, state);
    if (typeof value !== 'string') {
      return null;
    }
    values.add(value.toLowerCase());
  }
  return { column, values };
}

function _refBelongsTo(ref: ColumnRef, state: SchemaFilterState): boolean {
  const info = state.columnRefMap?.get(ref);
  if (info !== undefined) {
    return info.from === state.from;
  }
  const qualifier = ref.table;
  if (typeof qualifier === 'string' && qualifier.length > 0) {
    const name = getSourceName(state.from);
    return (
      typeof name === 'string' && name.toLowerCase() === qualifier.toLowerCase()
    );
  }
  return state.columnRefMap === undefined;
}

function _staticValue(expr: unknown, state: SchemaFilterState): unknown {
  try {
    const cell = staticCell(expr, state);
    if (cell) {
      return cell.value;
    }
    return _foldSessionConstant(expr, state);
  } catch {
    return undefined;
  }
}

function _foldSessionConstant(
  expr: unknown,
  state: SchemaFilterState
): unknown {
  if (typeof expr !== 'object' || expr === null) {
    return undefined;
  }
  const node = expr as { type?: unknown; value?: unknown };
  if (node.type === 'expr') {
    return _foldSessionConstant(node.value, state);
  }
  if (node.type !== 'function') {
    return undefined;
  }
  const func = expr as FunctionExpr;
  if ((func as { over?: unknown }).over) {
    return undefined;
  }
  if (!FOLDABLE_FUNCTIONS.has(getFunctionName(func.name).toLowerCase())) {
    return undefined;
  }
  const args = func.args as { value?: unknown[] } | undefined;
  if (Array.isArray(args?.value) && args.value.length > 0) {
    return undefined;
  }
  const compiled = compileAsync(expr, state);
  if (compiled.kind === 'async') {
    return undefined;
  }
  if (compiled.kind === 'static') {
    return compiled.value;
  }
  const row: SourceRow = { source: new Map(), group: null, result: null };
  return compiled.func(state, row);
}

function _intersect(a: Set<string>, b: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const item of a) {
    if (b.has(item)) {
      out.add(item);
    }
  }
  return out;
}
