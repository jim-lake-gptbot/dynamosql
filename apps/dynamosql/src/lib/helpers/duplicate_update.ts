import type { Session } from '@/session';

import { getFunctionName, walkColumnRefs } from './ast_helper';
import { evaluateCell } from './run_value';

import type {
  CellRow,
  CellValue,
  ColumnDef,
  EngineValue,
  Row,
  TableInfoMap,
} from '../engine';
import type { ColumnRefInfo } from './column_ref_helper';
import type {
  BaseFrom,
  ColumnRef,
  DateIntervalArgs,
  ExprList,
  ExpressionValue,
  ExtractFunc,
  From,
  Interval,
  SetList,
} from 'node-sql-parser/build/mysql';

export interface DuplicateSetValue {
  column: string;
  value: CellValue;
}

export type ColumnResolver = (ref: ColumnRef) => string | null;

export function rewriteSetValue(
  node: ExpressionValue | ExtractFunc,
  resolve: ColumnResolver
): ExpressionValue | ExtractFunc {
  if (!('type' in node)) {
    return node;
  }
  if (node.type === 'extract') {
    const source = rewriteValue(node.args.source, resolve);
    return { ...node, args: { ...node.args, source } };
  }
  return rewriteValue(node, resolve);
}

function isInterval(node: unknown): node is Interval {
  return (
    typeof node === 'object' &&
    node !== null &&
    'type' in node &&
    node.type === 'interval'
  );
}

function rewriteOperand(
  node: ExpressionValue | ExprList | ExtractFunc | Interval,
  resolve: ColumnResolver
): ExpressionValue | ExprList | ExtractFunc | Interval {
  if (isInterval(node)) {
    return node;
  }
  if ('type' in node && node.type === 'expr_list') {
    return rewriteList(node, resolve);
  }
  return rewriteSetValue(node, resolve);
}

function isDateIntervalArgs(
  args: ExprList | DateIntervalArgs
): args is DateIntervalArgs {
  return isInterval(args.value?.[1]);
}

function rewriteList(node: ExprList, resolve: ColumnResolver): ExprList {
  if (!node.value) {
    return node;
  }
  const value = node.value.map((item) => {
    if (!('type' in item)) {
      return rewriteValue(item, resolve);
    }
    if (item.type === 'datatype' ||
      item.type === 'values' ||
      item.type === 'interval'
    ) {
      return item;
    }
    if (item.type === 'expr_list') {
      return rewriteList(item, resolve);
    }
    return rewriteValue(item, resolve);
  });
  return { ...node, value };
}

function rewriteValue(
  node: ExpressionValue,
  resolve: ColumnResolver
): ExpressionValue {
  if (!('type' in node)) {
    return node;
  }
  if (node.type === 'column_ref') {
    const target = resolve(node);
    if (target === null) {
      return node;
    }
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: 'VALUES' }] },
      args: {
        type: 'expr_list',
        value: [{ type: 'column_ref', table: null, column: target }],
      },
    };
  }
  if (node.type === 'binary_expr') {
    const left = rewriteOperand(node.left, resolve);
    const right = rewriteOperand(node.right, resolve);
    return { ...node, left, right };
  }
  if (node.type === 'cast') {
    return { ...node, expr: rewriteValue(node.expr, resolve) };
  }
  if (node.type === 'unary_expr') {
    const expr = isInterval(node.expr)
      ? node.expr
      : rewriteValue(node.expr, resolve);
    return { ...node, expr };
  }
  if (node.type === 'function') {
    if (getFunctionName(node.name).toLowerCase() === 'values') {
      return node;
    }
    const { args } = node;
    if (args && isDateIntervalArgs(args)) {
      const [dateExpr, interval] = args.value;
      return {
        ...node,
        args: { ...args, value: [rewriteValue(dateExpr, resolve), interval] },
      };
    }
    return { ...node, args: args ? rewriteList(args, resolve) : args };
  }
  if (node.type === 'case') {
    const expr = node.expr ? rewriteValue(node.expr, resolve) : null;
    const args = node.args.map((arg) => {
      if (arg.type === 'else') {
        return { ...arg, result: rewriteValue(arg.result, resolve) };
      }
      const cond =
        'type' in arg.cond && arg.cond.type === 'expr_list'
          ? rewriteList(arg.cond, resolve)
          : rewriteValue(arg.cond, resolve);
      return { ...arg, cond, result: rewriteValue(arg.result, resolve) };
    });
    return { ...node, expr, args };
  }
  return node;
}

export function lowerKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key.toLowerCase(), value])
  );
}

export function buildSetReferences(
  set: SetList[],
  from: BaseFrom
): Map<ColumnRef, ColumnRefInfo> {
  const columnRefMap = new Map<ColumnRef, ColumnRefInfo>();
  set.forEach((item) => {
    walkColumnRefs(item.value, (ref) => {
      columnRefMap.set(ref as ColumnRef, { from });
    });
  });
  return columnRefMap;
}

export interface SyntheticTable {
  from: BaseFrom;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  tableInfoMap: TableInfoMap;
}

export function buildSyntheticTable(
  columns: readonly ColumnDef[],
  expressions: unknown[]
): SyntheticTable {
  const from = { db: null, table: null, as: null } as unknown as BaseFrom;
  const columnRefMap = new Map<ColumnRef, ColumnRefInfo>();
  for (const expression of expressions) {
    walkColumnRefs(expression, (ref) => {
      columnRefMap.set(ref as ColumnRef, { from });
    });
  }
  const tableInfoMap: TableInfoMap = new Map([
    [
      from,
      {
        isCaseSensitive: false,
        is_open: columns.length === 0,
        columns: columns.map((column) => ({
          ...column,
          name_lc: column.name.toLowerCase(),
        })),
      },
    ],
  ]);
  return { from, columnRefMap, tableInfoMap };
}

export async function evaluateDuplicateUpdate(params: {
  session: Session;
  signal: AbortSignal;
  set: SetList[];
  existing: Row;
  inserted: CellRow;
  columns: readonly ColumnDef[];
  isIgnore?: boolean;
}): Promise<DuplicateSetValue[]> {
  const { session, signal, set, existing, inserted, columns, isIgnore } =
    params;
  const { from, columnRefMap, tableInfoMap } = buildSyntheticTable(
    columns,
    set.map((item) => item.value)
  );
  const row = {
    source: new Map<From, Row | null>([
      [from, lowerKeys<EngineValue>(existing)],
    ]),
    group: null,
    result: null,
  };
  const insertRow = lowerKeys(inserted);
  const state = {
    session,
    signal,
    columnRefMap,
    tableInfoMap,
    insertRow,
    isWrite: true,
    isIgnore,
  };
  const values: DuplicateSetValue[] = [];
  for (const item of set) {
    values.push({
      column: item.column,
      value: await evaluateCell(item.value, state, row),
    });
  }
  return values;
}
