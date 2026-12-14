import { SQLError } from '@/error';

import { getExprMysqlType } from '../expression/mysql_type';
import { SQLJson } from '../types/sql_json';

import { walkColumnRefs } from './ast_helper';
import {
  NOT_FOUND,
  NUMERIC_TEXT,
  _parsePath,
  _select,
  compileDocument,
  convertScalar,
  toNumber,
} from './json_helper';
import { evaluateCell } from './run_value';

import type { CellRow, QueryColumnInfo } from '../engine';
import type { EvaluationState } from '../expression';
import type { MysqlValue } from '../types/value_type';
import type { PathSegment } from './json_helper';

interface Behavior {
  behavior: 'DEFAULT' | 'NULL' | 'ERROR';
  value: { value: string } | null;
}

interface ColumnNode {
  type: 'column' | 'ordinality' | 'nested';
  name: string;
  datatype: {
    dataType: string;
    length?: number;
    scale?: number;
    suffix?: string[];
  };
  exists: boolean;
  path: { value: string };
  on_empty: Behavior | null;
  on_error: Behavior | null;
  columns: ColumnNode[];
}

export interface JsonTableExpr {
  type: 'json_table';
  json: unknown;
  path: { value: string };
  columns: ColumnNode[];
}

interface CompiledLevel {
  cells: ((node: unknown, ordinal: number) => MysqlValue)[];
  names: string[];
  nested: { path: PathSegment[]; level: CompiledLevel }[];
}

const INT_BITS: Record<string, bigint> = {
  TINYINT: 8n,
  BOOL: 8n,
  BOOLEAN: 8n,
  SMALLINT: 16n,
  MEDIUMINT: 24n,
  INT: 32n,
  INTEGER: 32n,
  BIGINT: 64n,
};
const OTHER_TYPES = new Set([
  'DECIMAL',
  'DOUBLE',
  'FLOAT',
  'REAL',
  'DATE',
  'DATETIME',
  'TIME',
  'JSON',
]);
const TEMPORAL_TYPES = new Set(['DATE', 'DATETIME', 'TIME']);
const BATCH_SIZE = 1000;

export async function loadJsonTable(
  expr: JsonTableExpr,
  state: EvaluationState
): Promise<{ columns: QueryColumnInfo[]; rows: AsyncIterable<CellRow[]> }> {
  walkColumnRefs(expr.json, () => {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  });
  const { session } = state;
  const columns: QueryColumnInfo[] = [];
  function compileLevel(list: ColumnNode[]): CompiledLevel {
    const level: CompiledLevel = { cells: [], names: [], nested: [] };
    for (const col of list) {
      if (col.type === 'nested') {
        level.nested.push({
          path: _parsePath(col.path.value, true, true),
          level: compileLevel(col.columns),
        });
        continue;
      }
      const name_lc = col.name.toLowerCase();
      if (columns.some((other) => other.name_lc === name_lc)) {
        throw new SQLError({ err: 'ER_DUP_FIELDNAME', args: [col.name] });
      }
      level.names.push(name_lc);
      if (col.type === 'ordinality') {
        columns.push({ name: col.name, name_lc, mysqlType: 'BIGINT' });
        level.cells.push((_node, ordinal) => BigInt(ordinal));
        continue;
      }
      const { dataType, length, scale } = col.datatype;
      const unsigned = col.datatype.suffix?.includes('UNSIGNED') === true;
      const bits = INT_BITS[dataType];
      const is_text =
        dataType === 'VARCHAR' || dataType === 'CHAR' || dataType === 'TEXT';
      const info: QueryColumnInfo = {
        name: col.name,
        name_lc,
        mysqlType:
          bits === 8n
            ? 'TINYINT'
            : dataType === 'INTEGER'
              ? 'INT'
              : (dataType as QueryColumnInfo['mysqlType']),
        nullable: true,
      };
      if (bits === undefined && !is_text && !OTHER_TYPES.has(dataType)) {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      if (unsigned) {
        info.unsigned = true;
      }
      if (is_text) {
        info.length = length ?? (dataType === 'CHAR' ? 1 : 65535);
        info.collation = session.collationConnection;
      }
      if (dataType === 'DECIMAL') {
        info.precision = length ?? 10;
        info.scale = scale ?? 0;
      }
      if (dataType === 'DATETIME' || dataType === 'TIME') {
        info.fsp = length ?? 0;
      }
      columns.push(info);
      const target = {
        type:
          bits !== undefined
            ? 'SIGNED'
            : dataType === 'DECIMAL'
              ? 'DECIMAL'
              : is_text
                ? 'CHAR'
                : dataType,
        length: is_text
          ? info.length
          : dataType === 'DECIMAL'
            ? info.precision
            : length,
        scale: info.scale,
        timeZone: session.timeZone,
      };
      const max = bits === undefined ? 0n : 1n << (unsigned ? bits : bits - 1n);
      const min = unsigned ? 0n : -max;
      function convert(node: unknown): MysqlValue {
        if (dataType === 'JSON') {
          return new SQLJson(node);
        }
        if (typeof node === 'object' && node !== null) {
          throw new SQLError({
            err: 'ER_WRONG_JSON_TABLE_VALUE',
            args: [col.name],
          });
        }
        const text = typeof node === 'string' ? node : JSON.stringify(node);
        const value = convertScalar(node, text, target);
        if (value === NOT_FOUND || value === null) {
          if (
            is_text ||
            TEMPORAL_TYPES.has(dataType) ||
            (dataType === 'DECIMAL' && toNumber(node, NUMERIC_TEXT) !== null)
          ) {
            throw new SQLError({
              err: 'ER_JT_VALUE_OUT_OF_RANGE',
              args: [col.name],
            });
          }
          throw new SQLError({ err: 'ER_INVALID_JSON_VALUE_FOR_CAST' });
        }
        if (bits === undefined) {
          return value;
        }
        const int = value as bigint;
        if (int < min || int >= max) {
          throw new SQLError({
            err: 'ER_JT_VALUE_OUT_OF_RANGE',
            args: [col.name],
          });
        }
        return bits === 64n ? int : Number(int);
      }
      function compileDefault(behavior: Behavior | null): MysqlValue {
        if (behavior?.behavior !== 'DEFAULT' || behavior.value === null) {
          return null;
        }
        let node: unknown;
        try {
          node = JSON.parse(behavior.value.value);
        } catch {
          throw new SQLError({
            err: 'ER_INVALID_JSON_TEXT_IN_PARAM',
            args: [1, 'json_table'],
          });
        }
        if (typeof node === 'object' && node !== null && dataType !== 'JSON') {
          throw new SQLError({ err: 'ER_INVALID_DEFAULT', args: [col.name] });
        }
        return node === null ? null : convert(node);
      }
      const path = _parsePath(col.path.value, true, true);
      const emptyDefault = compileDefault(col.on_empty);
      const errorDefault = compileDefault(col.on_error);
      const errorOnEmpty = col.on_empty?.behavior === 'ERROR';
      const errorOnError = col.on_error?.behavior === 'ERROR';
      level.cells.push((node) => {
        const matches = _select(node, path);
        if (col.exists) {
          return convert(matches.length === 0 ? 0 : 1);
        }
        const [found] = matches;
        if (matches.length === 0) {
          if (errorOnEmpty) {
            throw new SQLError({
              err: 'ER_MISSING_JSON_TABLE_VALUE',
              args: [col.name],
            });
          }
          return emptyDefault;
        }
        if (found === null) {
          return null;
        }
        try {
          if (matches.length > 1) {
            throw new SQLError({
              err: 'ER_WRONG_JSON_TABLE_VALUE',
              args: [col.name],
            });
          }
          return convert(found);
        } catch (err) {
          if (!(err instanceof SQLError) || errorOnError) {
            throw err;
          }
          return errorDefault;
        }
      });
    }
    return level;
  }
  const root = compileLevel(expr.columns);
  const rowPath = _parsePath(expr.path.value, true, true);
  const docInfo = getExprMysqlType(expr.json, state);
  const toNode = compileDocument(docInfo, 'json_table', 1);
  const doc = await evaluateCell(expr.json, state);
  function expand(
    node: unknown,
    ordinal: number,
    level: CompiledLevel
  ): CellRow[] {
    const base: CellRow = {};
    level.cells.forEach((cell, index) => {
      base[level.names[index] ?? ''] = cell(node, ordinal);
    });
    const rows = level.nested.flatMap((nested) =>
      _select(node, nested.path).flatMap((match, index) =>
        expand(match, index + 1, nested.level).map((sub) => ({
          ...base,
          ...sub,
        }))
      )
    );
    return rows.length > 0 ? rows : [base];
  }
  const empty: CellRow = Object.fromEntries(
    columns.map((column) => [column.name_lc, null])
  );
  const rows = (async function* () {
    if (doc === null) {
      return;
    }
    const matches = _select(toNode(doc), rowPath);
    let batch: CellRow[] = [];
    for (const [index, match] of matches.entries()) {
      for (const row of expand(match, index + 1, root)) {
        batch.push({ ...empty, ...row });
      }
      if (batch.length >= BATCH_SIZE) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) {
      yield batch;
    }
  })();
  return { columns, rows };
}
