import { COLLATIONS } from '@/constants/mysql';
import { MAX_LONGBLOB_BYTES } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { Types } from '@/types';

import { NON_STRING_TYPES } from '../engine/helpers/cell_convert';
import { getExprMysqlType } from '../expression/mysql_type';

import { isColumnRef } from './ast_helper';
import { mergeTypes } from './merge_types';
import { columnDefs, dedupRows, makeLimit } from './row_pipeline';
import { sort } from './sort';
import { convertDateTime } from './sql_conversion';

import type { ColumnDef } from '../engine';
import type { SourceRow, SourceRowResult } from '../handler_types';
import type { InternalQueryParams, IterQueryResults } from '../select_handler';
import type { MysqlType } from '../types/value_type';
import type { OrderBy, Select } from 'node-sql-parser/build/mysql';

const MAX_UNION_VARCHAR_BYTES = 2048;
const BLOB_TEXT_TYPES: ReadonlySet<MysqlType> = new Set<MysqlType>([
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'JSON',
]);

export async function iterUnion(
  params: InternalQueryParams & { ast: Select },
  runQuery: (params: InternalQueryParams) => Promise<IterQueryResults>
): Promise<IterQueryResults> {
  const { ast } = params;
  const branches: Select[] = [];
  const setOps: string[] = [];
  for (let node: Select | undefined = ast; node; node = node._next) {
    branches.push(node);
    if (node._next) {
      setOps.push(node.set_op ?? 'union');
    }
  }
  const isParenthesized = ast.parentheses_symbol === true;
  const last = branches.length - 1;
  const lastBranch = branches[last];
  const orderby = isParenthesized ? ast._orderby : lastBranch?.orderby;
  const limit = isParenthesized ? ast._limit : lastBranch?.limit;

  const results: IterQueryResults[] = [];
  for (const [index, branch] of branches.entries()) {
    const ownsOuterClauses = index === last && !isParenthesized;
    const branchAst: Select = {
      ...branch,
      _next: undefined,
      set_op: undefined,
      _orderby: undefined,
      _limit: undefined,
      orderby: ownsOuterClauses ? null : branch.orderby,
      limit: ownsOuterClauses ? null : branch.limit,
    };
    results.push(await runQuery({ ...params, ast: branchAst }));
  }
  const [first, ...others] = results;
  if (!first) {
    throw new SQLError('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT');
  }
  for (const other of others) {
    if (other.queryColumns.length !== first.queryColumns.length) {
      throw new SQLError('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT');
    }
  }

  const mergedTypes = first.queryColumns.map((_column, index) => {
    const branchInfos = results.map((result) => {
      const branchColumn = result.queryColumns[index];
      if (!branchColumn) {
        return null;
      }
      const info = getExprMysqlType(branchColumn.expr, result.state);
      return { ...info, type: info.wireType ?? info.type, wireType: undefined };
    });
    const merged = mergeTypes(branchInfos, true);
    return merged
      ? {
          ...merged,
          nullable: branchInfos.some((info) => info?.nullable !== false),
        }
      : null;
  });
  const unionColumns: ColumnDef[] = first.queryColumns.map((column, index) => {
    const defs = results.flatMap((result) => {
      const branchColumn = result.queryColumns[index];
      const isNull =
        !branchColumn ||
        ('type' in branchColumn.expr && branchColumn.expr.type === 'null');
      return isNull ? [] : columnDefs([branchColumn], result.state);
    });
    const scales = defs.map((def) => def.scale ?? 0);
    const maxScale = Math.max(0, ...scales);
    const hasDecimal = defs.some((def) => def.mysqlType === 'DECIMAL');
    const intDigits = Math.max(
      0,
      ...defs.map((def) =>
        def.mysqlType === 'DECIMAL'
          ? (def.precision ?? 0) - (def.scale ?? 0)
          : (def.length ?? 0) - 1
      )
    );
    const textWidth = Math.max(
      0,
      ...defs.map((def) => {
        if (def.mysqlType === 'DECIMAL') {
          return (def.precision ?? 0) + 1 + ((def.scale ?? 0) > 0 ? 1 : 0);
        }
        if (def.mysqlType === 'DATETIME') {
          return 19 + ((def.scale ?? 0) > 0 ? (def.scale ?? 0) + 1 : 0);
        }
        if (def.mysqlType === 'DATE') {
          return 10;
        }
        return def.mysqlType === 'VARCHAR' || def.mysqlType === 'CHAR'
          ? Math.round((def.length ?? 0) / 4)
          : (def.length ?? 0);
      })
    );
    const merged = mergedTypes[index];
    const textBytes = defs.map((def) =>
      BLOB_TEXT_TYPES.has(def.mysqlType)
        ? (def.length ?? MAX_LONGBLOB_BYTES)
        : def.mysqlType === 'VARCHAR' || def.mysqlType === 'CHAR'
          ? (def.length ?? 0)
          : 0
    );
    const maxTextBytes = Math.max(0, ...textBytes);
    const isTextType = !!merged && !NON_STRING_TYPES.has(merged.type);
    if (isTextType && maxTextBytes > MAX_UNION_VARCHAR_BYTES) {
      column.result.computedTextWire = Types.BLOB;
      column.result.length = maxTextBytes;
    }
    return {
      name: column.result.name ?? '',
      mysqlType: merged?.type === 'NULL' || !merged ? 'VARCHAR' : merged.type,
      precision:
        hasDecimal && merged?.type === 'DECIMAL'
          ? intDigits + maxScale
          : undefined,
      length: isTextType || !hasDecimal ? textWidth : undefined,
      scale: defs.some((def) => def.scale !== undefined) ? maxScale : undefined,
      fsp: Math.max(0, ...defs.map((def) => def.scale ?? 0)),
      collation: defs.find((def) => def.collation)?.collation,
    };
  });
  for (const [index, column] of first.queryColumns.entries()) {
    column.result.wireType = undefined;
    column.result.unionType = mergedTypes[index] ?? undefined;
    if (unionColumns[index]?.mysqlType === 'BIGINT') {
      column.result.mysqlType = 'BIGINT';
    }
  }

  const branchIters = results.map((result) =>
    (async function* () {
      for await (const batch of result.resultIter) {
        for (const row of batch) {
          for (const [index, value] of row.result.entries()) {
            const mysqlType = unionColumns[index]?.mysqlType;
            if (value === null) {
              continue;
            }
            if (mysqlType === 'DATETIME') {
              row.result[index] = convertDateTime({
                value,
                decimals: unionColumns[index]?.fsp,
                timeZone: result.state.session.timeZone,
              });
            } else if (
              (mysqlType === 'VARCHAR' ||
                mysqlType === 'TEXT' ||
                mysqlType === 'LONGTEXT') &&
              typeof value !== 'string'
            ) {
              row.result[index] = String(value);
            } else if (mysqlType === 'DECIMAL' && typeof value === 'bigint') {
              row.result[index] = Number(value);
            }
          }
        }
        yield batch;
      }
    })()
  );
  let dedupCount = 0;
  for (const [index, op] of setOps.entries()) {
    if (op === 'union' || op === 'union distinct') {
      dedupCount = index + 2;
    }
  }
  async function* concatIters(
    iters: AsyncIterable<SourceRow[]>[]
  ): AsyncIterable<SourceRow[]> {
    for (const iter of iters) {
      for await (const batch of iter) {
        yield batch;
      }
    }
  }
  let resultIter: AsyncIterable<SourceRow[]> = concatIters(
    branchIters.slice(0, dedupCount)
  );
  if (dedupCount > 1) {
    resultIter = dedupRows(resultIter, unionColumns);
  }
  resultIter = concatIters([resultIter, ...branchIters.slice(dedupCount)]);
  if (orderby) {
    const positional = orderby.map((order): OrderBy => {
      const { expr } = order;
      if (
        'type' in expr &&
        expr.type === 'number' &&
        typeof expr.value === 'number' &&
        (expr.value < 1 || expr.value > first.queryColumns.length)
      ) {
        throw new SQLError({
          err: 'column_not_found',
          args: [`${expr.value}' in 'order clause`],
        });
      }
      if (!isColumnRef(expr) || typeof expr.column !== 'string') {
        return order;
      }
      const name = expr.column.toLowerCase();
      const index = first.queryColumns.findIndex((column) => {
        const columnName =
          column.as ??
          column.result.name ??
          (isColumnRef(column.expr) ? column.expr.column : undefined);
        return (
          typeof columnName === 'string' && columnName.toLowerCase() === name
        );
      });
      if (index < 0) {
        throw new SQLError({
          err: 'column_not_found',
          args: [`${expr.column}' in 'order clause`],
        });
      }
      return { ...order, expr: { type: 'number', value: index + 1 } };
    });
    resultIter = sort({
      iter: resultIter,
      orderby: positional,
      keys: positional.map((order) => {
        const index = Number((order.expr as { value: unknown }).value) - 1;
        return {
          value: (row) => row.result?.[index] ?? null,
          type:
            first.queryColumns[index]?.result.mysqlType === 'DECIMAL'
              ? 'number'
              : undefined,
          collation:
            first.queryColumns[index]?.result.collation ?? COLLATIONS.BINARY,
          descending: order.type === 'DESC',
        };
      }),
    });
  }
  if (limit) {
    resultIter = makeLimit(resultIter, limit);
  }
  for (const [index, column] of first.queryColumns.entries()) {
    const merged = unionColumns[index];
    column.result.mysqlType = merged?.mysqlType ?? 'VARCHAR';
    column.result.nullable = mergedTypes[index]?.nullable ?? true;
    if (
      merged?.length !== undefined &&
      column.result.computedTextWire !== Types.BLOB
    ) {
      column.result.length = merged.length;
    }
    if (merged?.fsp !== undefined) {
      column.result.fsp = merged.fsp;
    }
    if (merged?.precision !== undefined) {
      column.result.precision = merged.precision;
      column.result.scale = merged.scale;
    }
  }
  return {
    resultIter: resultIter as AsyncIterable<SourceRowResult[]>,
    queryColumns: first.queryColumns,
    columnRefMap: first.columnRefMap,
    state: first.state,
  };
}
