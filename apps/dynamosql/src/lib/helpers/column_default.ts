import { Parser } from 'node-sql-parser/build/mysql';

import type { Session } from '@/session';

import { cellConvert } from '../engine/helpers/cell_convert';
import { compileAsync } from '../expression/value';
import { SQLDateTime } from '../types/sql_datetime';

import { buildSyntheticTable, lowerKeys } from './duplicate_update';
import { evaluateCompiled } from './run_value';
import { convertString, truncateDecimalText } from './sql_conversion';

import type { CellRow, CellValue, ColumnDef, Row } from '../engine';
import type { CellConvertFlags } from '../engine/helpers/cell_convert';
import type { GetValueResult } from '../expression';
import type { SourceRow } from '../handler_types';
import type { ExpressionValue, From } from 'node-sql-parser/build/mysql';

const g_parser = new Parser();

export interface ColumnDefaultFiller {
  fill: (
    row: CellRow,
    targets: ReadonlySet<string>
  ) => CellRow | Promise<CellRow>;
}

interface DefaultEntry {
  column: ColumnDef;
  compiled?: GetValueResult;
}

export function createColumnDefaultFiller(params: {
  columns: readonly ColumnDef[];
  session: Session;
  signal: AbortSignal;
  convertFlags: CellConvertFlags;
}): ColumnDefaultFiller | null {
  const { columns, session, signal, convertFlags } = params;
  const dynamic = columns.filter(
    (column) => column.defaultExpr !== undefined || column.defaultNow
  );
  if (dynamic.length === 0) {
    return null;
  }
  const { from, columnRefMap, tableInfoMap } = buildSyntheticTable(
    columns,
    dynamic.map((column) => column.defaultExpr)
  );
  const state = {
    session,
    signal,
    columnRefMap,
    tableInfoMap,
    isWrite: true,
    isIgnore: convertFlags.ignore,
  };
  const entries: DefaultEntry[] = dynamic.map((column) => ({ column }));
  function apply(entry: DefaultEntry, result: CellRow): void | Promise<void> {
    const name = entry.column.name.toLowerCase();
    if (entry.column.defaultExpr === undefined) {
      result[name] = statementTimeCell({
        column: entry.column,
        session,
        convertFlags,
      });
      return;
    }
    const current: CellRow = {};
    for (const col of columns) {
      const colName = col.name.toLowerCase();
      const cell = colName in result ? result[colName] : col.defaultValue;
      if (cell !== undefined) {
        current[colName] = cell;
      }
    }
    const sourceRow: SourceRow = {
      source: new Map<From, Row | null>([[from, lowerKeys(current)]]),
      group: null,
      result: null,
    };
    entry.compiled ??= compileAsync(entry.column.defaultExpr, state);
    const value = evaluateCompiled(entry.compiled, state, sourceRow);
    if (value instanceof Promise) {
      return value.then((resolved) => {
        result[name] = cellConvert(resolved, entry.column, convertFlags);
      });
    }
    result[name] = cellConvert(value, entry.column, convertFlags);
  }
  return {
    fill: (row, targets) => {
      const result: CellRow = { ...row };
      const targeted = entries.filter((entry) =>
        targets.has(entry.column.name.toLowerCase())
      );
      for (const [i, entry] of targeted.entries()) {
        const pending = apply(entry, result);
        if (pending !== undefined) {
          return (async () => {
            await pending;
            for (const rest of targeted.slice(i + 1)) {
              await apply(rest, result);
            }
            return result;
          })();
        }
      }
      return result;
    },
  };
}

export function statementTimeCell(params: {
  column: ColumnDef;
  session: Session;
  convertFlags: CellConvertFlags;
}): CellValue {
  const { column, session, convertFlags } = params;
  const decimals = column.fsp ?? 0;
  const time = new SQLDateTime({
    time: truncateDecimalText(session.timestamp, decimals),
    decimals,
  });
  return cellConvert(time, column, convertFlags);
}

export function defaultExprSql(expr: ExpressionValue): string {
  return g_parser.exprToSQL(
    'type' in expr && expr.type === 'binary_expr'
      ? expr
      : 'type' in expr && expr.type === 'assign'
        ? { ...expr, parentheses: undefined }
        : { ...expr, parentheses: false }
  );
}

export function columnDefaultText(
  column: ColumnDef,
  timeZone: string
): string | null {
  if (column.defaultExpr !== undefined) {
    return defaultExprSql(column.defaultExpr);
  }
  if (column.defaultNow) {
    return nowText(column);
  }
  if (column.defaultValue === undefined || column.defaultValue === null) {
    return null;
  }
  return convertString({
    value: column.defaultValue,
    decimals:
      column.mysqlType === 'DECIMAL'
        ? (column.scale ?? undefined)
        : column.mysqlType === 'TIME' ||
            column.mysqlType === 'DATETIME' ||
            column.mysqlType === 'TIMESTAMP'
          ? (column.fsp ?? undefined)
          : undefined,
    timeZone,
  });
}

export function nowText(column: ColumnDef): string {
  const fsp = column.fsp ?? 0;
  return fsp > 0 ? `CURRENT_TIMESTAMP(${fsp})` : 'CURRENT_TIMESTAMP';
}

export function columnExtraParts(column: ColumnDef): string[] {
  const parts: string[] = [];
  if (column.autoIncrement) {
    parts.push('auto_increment');
  }
  if (column.defaultExpr !== undefined || column.defaultNow) {
    parts.push('DEFAULT_GENERATED');
  }
  if (column.onUpdateNow) {
    parts.push(`on update ${nowText(column)}`);
  }
  return parts;
}
