import { isColumnRef } from '@/lib/helpers/ast_helper';
import type { ColumnRefInfo } from '@/lib/helpers/column_ref_helper';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import { primaryColumnsOf } from '../catalog';
import { exactKeyItem, keyLiteral } from '../write';

import type { KeyLiteral } from '../write';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';
import type { ColumnRef, From, Binary } from 'node-sql-parser/build/mysql';

export const DEFAULT_KEY_PLAN_ITEMS = 100;

type Assignment = Map<string, KeyLiteral>;

interface PlanContext {
  from: From;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  table: TableDef;
  keyColumns: ColumnDef[];
  timeZone: string;
  maxItems: number;
}

export function planExactKeys(
  where: unknown,
  table: TableDef,
  from: From,
  columnRefMap: Map<ColumnRef, ColumnRefInfo>,
  timeZone: string,
  maxItems = DEFAULT_KEY_PLAN_ITEMS
): ItemRecord[] | null {
  const keyColumns = primaryColumnsOf(table);
  if (keyColumns.length === 0) {
    return null;
  }
  const ctx: PlanContext = {
    from,
    columnRefMap,
    table,
    keyColumns,
    timeZone,
    maxItems,
  };
  const assignments = planNode(where, ctx);
  if (assignments === null) {
    return null;
  }
  const items = new Map<string, ItemRecord>();
  for (const assignment of assignments) {
    const item = exactKeyItem(table, keyColumns, assignment, timeZone);
    if (item === undefined) {
      return null;
    }
    const identity = keyColumns
      .map((col) => JSON.stringify(item[col.dynamodb_name]))
      .join('|');
    items.set(identity, item);
  }
  return [...items.values()];
}

function planNode(node: unknown, ctx: PlanContext): Assignment[] | null {
  if (
    typeof node !== 'object' ||
    node === null ||
    !('type' in node) ||
    node.type !== 'binary_expr'
  ) {
    return null;
  }
  const binary = node as Binary;
  if (binary.operator === 'OR') {
    const left = planNode(binary.left, ctx);
    const right = planNode(binary.right, ctx);
    if (left === null || right === null) {
      return null;
    }
    const union = [...left, ...right];
    return union.length > ctx.maxItems ? null : union;
  }
  if (binary.operator === 'AND') {
    const left = planNode(binary.left, ctx) ?? [new Map<string, KeyLiteral>()];
    const right = planNode(binary.right, ctx) ?? [
      new Map<string, KeyLiteral>(),
    ];
    const product: Assignment[] = [];
    for (const a of left) {
      for (const b of right) {
        const merged = new Map(a);
        let contradiction = false;
        for (const [name, value] of b) {
          const existing = merged.get(name);
          const column = ctx.keyColumns.find(
            (col) => col.column_name.toLowerCase() === name
          );
          if (existing !== undefined && column !== undefined) {
            const [before, after] = [existing, value].map((literal) => {
              const item = exactKeyItem(
                ctx.table,
                [column],
                new Map([[name, literal]]),
                ctx.timeZone
              );
              return item === undefined
                ? undefined
                : JSON.stringify(item[column.dynamodb_name]);
            });
            if (before === undefined || after === undefined) {
              return null;
            }
            contradiction ||= before !== after;
          }
          merged.set(name, value);
        }
        if (!contradiction) {
          product.push(merged);
        }
        if (product.length > ctx.maxItems) {
          return null;
        }
      }
    }
    return product;
  }
  if (binary.operator === '=') {
    const pinned =
      pinColumn(binary.left, binary.right, ctx) ??
      pinColumn(binary.right, binary.left, ctx);
    return pinned === undefined ? null : [pinned];
  }
  if (binary.operator !== 'IN') {
    return null;
  }
  const list = exprListItems(binary.right);
  if (list === undefined || list.length > ctx.maxItems) {
    return null;
  }
  if (isColumnRef(binary.left)) {
    const name = pkColumnName(binary.left, ctx);
    const values = literalsOf(list);
    if (name === undefined || values === undefined) {
      return null;
    }
    return values.map((value) => new Map([[name, value]]));
  }
  const names = exprListItems(binary.left)?.map((column) =>
    pkColumnName(column, ctx)
  );
  if (names === undefined) {
    return null;
  }
  const result: Assignment[] = [];
  for (const tuple of list) {
    const items = exprListItems(tuple);
    const values = items === undefined ? undefined : literalsOf(items);
    if (values === undefined || values.length !== names.length) {
      return null;
    }
    const assignment: Assignment = new Map();
    for (const [i, name] of names.entries()) {
      const value = values[i];
      if (name === undefined || value === undefined) {
        return null;
      }
      assignment.set(name, value);
    }
    result.push(assignment);
  }
  return result;
}

function pinColumn(
  refSide: unknown,
  literalSide: unknown,
  ctx: PlanContext
): Assignment | undefined {
  const name = pkColumnName(refSide, ctx);
  const value = keyLiteral(literalSide);
  if (name === undefined || value === undefined) {
    return undefined;
  }
  return new Map([[name, value]]);
}

function literalsOf(items: unknown[]): KeyLiteral[] | undefined {
  const values: KeyLiteral[] = [];
  for (const item of items) {
    const value = keyLiteral(item);
    if (value === undefined) {
      return undefined;
    }
    values.push(value);
  }
  return values;
}

function pkColumnName(expr: unknown, ctx: PlanContext): string | undefined {
  if (
    !isColumnRef(expr) ||
    !('column' in expr) ||
    typeof expr.column !== 'string' ||
    ctx.columnRefMap.get(expr)?.from !== ctx.from
  ) {
    return undefined;
  }
  const name = expr.column.toLowerCase();
  return ctx.keyColumns.some((col) => col.column_name.toLowerCase() === name)
    ? name
    : undefined;
}

function exprListItems(expr: unknown): unknown[] | undefined {
  if (
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    expr.type === 'expr_list' &&
    'value' in expr &&
    Array.isArray(expr.value)
  ) {
    const items: unknown[] = expr.value;
    return items;
  }
  return undefined;
}
