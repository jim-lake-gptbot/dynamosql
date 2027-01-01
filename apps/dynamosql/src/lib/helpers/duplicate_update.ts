import type { Session } from '@/session';

import { cellConvert } from '../engine/helpers/cell_convert';
import { compileAsync } from '../expression/value';

import { getFunctionName, walkColumnRefs } from './ast_helper';
import { evaluateCompiled } from './run_value';

import type {
  CellRow,
  CellValue,
  ColumnDef,
  Engine,
  EngineValue,
  Row,
  TableInfoMap,
} from '../engine';
import type { CellConvertFlags } from '../engine/helpers/cell_convert';
import type { GetValueResult } from '../expression';
import type { SourceRow } from '../handler_types';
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
    if (
      item.type === 'datatype' ||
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

interface PreparedSetItem {
  column: string;
  expr: ExpressionValue | ExtractFunc;
  compiled?: GetValueResult;
  columnDef?: ColumnDef;
  name_lc?: string;
}

export interface DuplicateUpdatePlan {
  evaluate: (
    existing: Row,
    inserted: CellRow
  ) => DuplicateSetValue[] | Promise<DuplicateSetValue[]>;
}

export function prepareDuplicateUpdate(params: {
  session: Session;
  signal: AbortSignal;
  set: SetList[];
  columns: readonly ColumnDef[];
  isIgnore?: boolean;
  storeCell?: NonNullable<Engine['storeCell']>;
}): DuplicateUpdatePlan {
  const { session, signal, set, columns, isIgnore, storeCell } = params;
  const convertFlags: CellConvertFlags = {
    strict: session.strictMode,
    singleRow: false,
    ignore: Boolean(isIgnore),
    timeZone: session.timeZone,
  };
  const { from, columnRefMap, tableInfoMap } = buildSyntheticTable(
    columns,
    set.map((item) => item.value)
  );
  const items: PreparedSetItem[] = set.map((item) => ({
    column: item.column,
    expr: item.value,
  }));
  const lastItem = items[items.length - 1];
  return {
    evaluate: (existing, inserted) => {
      const state = {
        session,
        signal,
        columnRefMap,
        tableInfoMap,
        insertRow: lowerKeys(inserted),
        isWrite: true,
        isIgnore,
      };
      const working: Row = lowerKeys<EngineValue>(existing);
      const source: SourceRow = {
        source: new Map<From, Row | null>([[from, working]]),
        group: null,
        result: null,
      };
      const values: DuplicateSetValue[] = [];
      function assign(item: PreparedSetItem, raw: CellValue): void {
        if (item.name_lc === undefined) {
          item.name_lc = item.column.toLowerCase();
          item.columnDef = columns.find(
            (column) => column.name.toLowerCase() === item.name_lc
          );
        }
        const column = item.columnDef;
        // Only a later item can read the working copy, so the final item skips conversion
        const carried =
          column === undefined || item === lastItem
            ? raw
            : (storeCell ?? cellConvert)(raw, column, convertFlags);
        working[item.name_lc] = carried;
        values.push({ column: item.column, value: raw });
      }
      function evaluateItems(
        start: number
      ): DuplicateSetValue[] | Promise<DuplicateSetValue[]> {
        for (const [i, item] of items.entries()) {
          if (i < start) {
            continue;
          }
          item.compiled ??= compileAsync(item.expr, state);
          const evaluated = evaluateCompiled(item.compiled, state, source);
          if (evaluated instanceof Promise) {
            return evaluated.then((value) => {
              assign(item, value);
              return evaluateItems(i + 1);
            });
          }
          assign(item, evaluated);
        }
        return values;
      }
      return evaluateItems(0);
    },
  };
}
