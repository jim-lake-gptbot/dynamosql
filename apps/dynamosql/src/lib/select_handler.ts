import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../constants/mysql';
import { FAMILY_BY_MYSQL_TYPE, STRING_FAMILIES } from '../constants/mysql_type';
import { SQLError } from '../error';
import { NEVER_ABORT } from '../tools/never_abort';
import { Types } from '../types';

import {
  COERCIBILITY,
  getExprCoercibility,
  getExprCollation,
} from './expression/collation';
import { getExprMysqlType } from './expression/mysql_type';
import { getExprName } from './expression/name';
import { compileAsync } from './expression/value';
import { isWideDecimal, toExact } from './expression/value/decimal_arith';
import {
  getFunctionName,
  getNullableFroms,
  isAggregateNode,
  isOuterGroupLeader,
  isSelectSubquery,
  isWindowNode,
  walkColumnRefs,
} from './helpers/ast_helper';
import { resolveReferences } from './helpers/column_ref_helper';
import { loadFromSources } from './helpers/from_sources';
import { containsNode, groupStage } from './helpers/group';
import { formJoin } from './helpers/join';
import { lockedQuery } from './helpers/lock_stage';
import { parseLockingRead } from './helpers/locking_read';
import { expandStarColumns, calcColumns } from './helpers/query_columns';
import { columnDefs, dedupRows, makeLimit } from './helpers/row_pipeline';
import { sort } from './helpers/sort';
import { convertNum, convertTruthValue } from './helpers/sql_conversion';
import { iterUnion } from './helpers/union';
import { windowStage } from './helpers/window';
import { commit, rollback, startTransaction } from './transaction_manager';

import type { Session } from '../session';
import type { FieldInfo } from '../types';
import type { OrderBySpec, SourceMap, TableInfoMap } from './engine';
import type {
  AggregateRegistration,
  EvaluationState,
  SubqueryValues,
  WindowRegistration,
} from './expression';
import type { MysqlTypeInfo } from './expression/mysql_type';
import type {
  DynamoDBClient,
  HandlerParams,
  SourceRow,
  SourceRowResult,
  SourceRowResultGroup,
} from './handler_types';
import type { ColumnRefInfo } from './helpers/column_ref_helper';
import type { LateralSource } from './helpers/lateral';
import type { LockLedger, LockSpec, LockStage } from './helpers/lock_stage';
import type { QueryColumn } from './helpers/query_columns';
import type { SelectModifyAST } from './helpers/select_modify';
import type { Transaction } from './transaction_manager';
import type { MysqlType, MysqlValue } from './types/value_type';
import type {
  AST,
  AggrFunc,
  Binary,
  Column,
  ColumnRef,
  ConvertDataType,
  From,
  Select,
  Values,
} from 'node-sql-parser/build/mysql';

const INNER_JOIN_KEYWORDS = ['INNER JOIN', 'CROSS JOIN', 'NATURAL JOIN'];

function _flattenFromList(from: From[]): From[] {
  return from.flatMap((item, index): From[] => {
    if (
      !('expr' in item) ||
      !('parentheses' in item || 'odbc_outer_join' in item)
    ) {
      return [item];
    }
    const group = item;
    if (!Array.isArray(group.expr)) {
      return [item];
    }
    const joins = 'joins' in group ? group.joins : [];
    const inner = _flattenFromList([...group.expr, ...joins]);
    if (index === 0) {
      return inner;
    }
    const leader = inner[0];
    const isOuter = /\b(LEFT|RIGHT)\b/.test(String(group.join));
    const isOuterNatural = isOuter && String(group.join).includes('NATURAL');
    if (isOuter && (group.on || group.using || isOuterNatural) && leader) {
      const outer = {
        members: inner,
        join: String(group.join),
        ...(group.on ? { on: group.on } : {}),
        ...(group.using
          ? { using: group.using.map((using) => using.value) }
          : {}),
        ...(isOuterNatural ? { natural: true } : {}),
      };
      return [Object.assign(leader, { outerGroup: outer }), ...inner.slice(1)];
    }
    const isInnerGroup =
      !group.join || INNER_JOIN_KEYWORDS.includes(group.join);
    const hasOuterMember = inner.some(
      (member) =>
        'join' in member && /\b(LEFT|RIGHT)\b/.test(String(member.join))
    );
    const isPlainInnerGroup =
      isInnerGroup && group.join !== 'NATURAL JOIN' && !group.using;
    if (isPlainInnerGroup && hasOuterMember && leader) {
      const outer = {
        members: inner,
        join: String(group.join ?? 'INNER JOIN'),
        ...(group.on ? { on: group.on } : {}),
      };
      return [Object.assign(leader, { outerGroup: outer }), ...inner.slice(1)];
    }
    const isInnerMembers = inner.every(
      (member) =>
        !('join' in member) ||
        !member.join ||
        INNER_JOIN_KEYWORDS.includes(member.join)
    );
    if (!isInnerGroup || !isInnerMembers) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    const isNatural = group.join === 'NATURAL JOIN';
    const hasUsingMember = inner.some(
      (member) => 'using' in member && Boolean(member.using)
    );
    const hasNaturalMember = inner.some(
      (member) => 'join' in member && member.join === 'NATURAL JOIN'
    );
    const isScopedGroup =
      (hasUsingMember || hasNaturalMember) &&
      (Boolean(group.on) || (!group.using && !isNatural));
    if (isScopedGroup && leader) {
      const outer = {
        members: inner,
        join: String(group.join ?? 'INNER JOIN'),
        ...(group.on ? { on: group.on } : {}),
      };
      return [Object.assign(leader, { outerGroup: outer }), ...inner.slice(1)];
    }
    const tail = inner.at(-1);
    if (group.on && tail) {
      const tailOn = 'on' in tail ? tail.on : undefined;
      const on = tailOn
        ? {
            type: 'binary_expr' as const,
            operator: 'AND',
            left: tailOn,
            right: group.on,
          }
        : group.on;
      return [...inner.slice(0, -1), { ...tail, on }];
    }
    const isFlatSafe =
      Boolean(group.using) ||
      (!hasUsingMember && (isNatural || !hasNaturalMember));
    if (!isFlatSafe) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    const head = inner[0];
    if (!head || (!group.using && !isNatural)) {
      return inner;
    }
    const headed = {
      ...head,
      join: group.join,
      ...(group.using ? { using: group.using } : {}),
    };
    return [headed, ...inner.slice(1)];
  });
}

function _isSelect(ast: AST): ast is Select {
  return ast.type === 'select';
}

export interface SelectResult {
  resultIter: AsyncIterable<MysqlValue[][]>;
  columns: FieldInfo[];
}
export async function query(
  params: HandlerParams<Select> & { transaction: Transaction | null }
): Promise<SelectResult> {
  const { resultIter, queryColumns, columnRefMap } = await iterQuery(params);
  const columns = calcColumns(queryColumns, columnRefMap);
  async function* _makeIter(): AsyncIterable<MysqlValue[][]> {
    for await (const batch of resultIter) {
      yield _transformBatch(batch);
    }
  }
  return { resultIter: _makeIter(), columns };
}
function _transformBatch(batch: SourceRowResult[]): MysqlValue[][] {
  return batch.map((row) => row.result);
}
export interface InternalQueryParams {
  ast: SelectModifyAST;
  session: Session;
  dynamodb: DynamoDBClient | null;
  signal: AbortSignal;
  transaction: Transaction | null;
  skip_resolve?: boolean;
  columnRefMap?: Map<ColumnRef, ColumnRefInfo>;
  isWrite?: boolean;
  isIgnore?: boolean;
  rowKeyFroms?: Set<From>;
  lockSpecs?: Map<From, LockSpec>;
  lockSubqueries?: boolean;
  lockLedger?: LockLedger;
}
export interface InternalQueryResult {
  rows: MysqlValue[][];
  columns: FieldInfo[];
  queryColumns: QueryColumn[];
  row_list: SourceRowResult[] | SourceRowResultGroup[];
  state: EvaluationState;
}
export async function internalQuery(
  params: InternalQueryParams
): Promise<InternalQueryResult> {
  const { resultIter, queryColumns, columnRefMap, state } =
    await iterQuery(params);

  let row_list: SourceRowResult[] = [];
  for await (const batch of resultIter) {
    if (batch.length < 10_000) {
      row_list.push(...batch);
    } else {
      row_list = row_list.concat(batch);
    }
  }
  const columns = calcColumns(queryColumns, columnRefMap);
  const rows = row_list.map((row) => row.result);
  return { rows, columns, queryColumns, row_list, state };
}
export async function collectScalarSubqueries(
  expr:
    | Binary['left']
    | Column['expr']
    | ConvertDataType
    | Values
    | null
    | undefined,
  params: Pick<
    InternalQueryParams,
    'dynamodb' | 'session' | 'signal' | 'transaction' | 'lockLedger'
  >,
  values: SubqueryValues
): Promise<void> {
  if (isSelectSubquery(expr)) {
    const ast: Select = expr.ast;
    const { rows, columns, queryColumns, state } = await internalQuery({
      dynamodb: params.dynamodb,
      session: params.session,
      signal: params.signal,
      transaction: params.transaction,
      lockLedger: params.lockLedger,
      ast:
        ast.limit || ast._next
          ? ast
          : {
              ...ast,
              limit: { seperator: '', value: [{ type: 'number', value: 2 }] },
            },
    });
    if (columns.length !== 1) {
      throw new SQLError({
        code: 'ER_OPERAND_COLUMNS',
        sqlMessage: 'Operand should contain 1 column(s)',
      });
    }
    if (rows.length > 1) {
      throw new SQLError({
        code: 'ER_SUBQUERY_NO_1_ROW',
        sqlMessage: 'Subquery returns more than 1 row',
      });
    }
    const [firstColumn] = queryColumns;
    if (!firstColumn) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    values.set(expr, {
      value: rows[0]?.[0] ?? null,
      type: getExprMysqlType(firstColumn.expr, state),
      collation: [
        getExprCollation(firstColumn.expr, state),
        getExprCoercibility(firstColumn.expr, state),
      ],
    });
    return;
  }
  if (!expr || !('type' in expr)) {
    return;
  }
  const existsOperand =
    expr.type === 'function' &&
    getFunctionName(expr.name).toUpperCase() === 'EXISTS'
      ? expr.args?.value?.[0]
      : expr.type === 'unary_expr' &&
          expr.operator.toUpperCase() === 'NOT EXISTS'
        ? expr.expr
        : undefined;
  if (isSelectSubquery(existsOperand)) {
    const ast: Select = existsOperand.ast;
    const { rows } = await internalQuery({
      dynamodb: params.dynamodb,
      session: params.session,
      signal: params.signal,
      transaction: params.transaction,
      lockLedger: params.lockLedger,
      ast:
        ast.limit || ast._next
          ? ast
          : {
              ...ast,
              limit: { seperator: '', value: [{ type: 'number', value: 1 }] },
            },
    });
    values.set(existsOperand, {
      value: rows.length > 0 ? 1 : 0,
      type: { type: 'BIGINT', length: 1 },
      collation: [COLLATIONS.BINARY, COERCIBILITY.NUMERIC],
    });
    return;
  }
  if (expr.type === 'unary_expr') {
    await collectScalarSubqueries(expr.expr, params, values);
    return;
  }
  if (expr.type === 'function') {
    for (const arg of expr.args?.value ?? []) {
      await collectScalarSubqueries(arg, params, values);
    }
    return;
  }
  if (expr.type !== 'binary_expr') {
    return;
  }
  await collectScalarSubqueries(expr.left, params, values);
  const inList = expr.right;
  const lookup =
    'type' in inList &&
    inList.type === 'expr_list' &&
    inList.value?.length === 1
      ? inList.value[0]
      : undefined;
  if (/^(NOT )?IN$/i.test(expr.operator) && isSelectSubquery(lookup)) {
    const { rows, columns, queryColumns, state } = await internalQuery({
      dynamodb: params.dynamodb,
      session: params.session,
      signal: params.signal,
      transaction: params.transaction,
      lockLedger: params.lockLedger,
      ast: lookup.ast,
    });
    if (columns.length !== 1) {
      throw new SQLError({
        code: 'ER_OPERAND_COLUMNS',
        sqlMessage: 'Operand should contain 1 column(s)',
      });
    }
    const [firstColumn] = queryColumns;
    if (!firstColumn) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    values.set(lookup, {
      value: null,
      type: getExprMysqlType(firstColumn.expr, state),
      collation: [
        getExprCollation(firstColumn.expr, state),
        getExprCoercibility(firstColumn.expr, state),
      ],
      column: rows.map((row) => row[0] ?? null),
    });
    return;
  }
  await collectScalarSubqueries(expr.right, params, values);
}

export interface IterQueryResults {
  resultIter: AsyncIterable<SourceRowResult[]>;
  queryColumns: QueryColumn[];
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  state: EvaluationState;
}
export async function iterQuery(
  params: InternalQueryParams
): Promise<IterQueryResults> {
  const { ast, session } = params;
  if (
    ast.type === 'select' &&
    session.autocommit &&
    !session.getTransaction() &&
    parseLockingRead(ast.locking_read).length > 0
  ) {
    const { dynamodb, signal } = params;
    const transaction = startTransaction({
      session,
      auto_commit: true,
      read_only: false,
      signal,
    });
    let result: IterQueryResults;
    try {
      result = await iterQuery({ ...params, transaction });
    } catch (err) {
      if (!signal.aborted) {
        await rollback({
          dynamodb,
          session,
          signal: NEVER_ABORT,
          transaction,
        }).catch((rollbackErr: unknown) => {
          logger.error('select: autocommit rollback err:', rollbackErr);
        });
      }
      throw err;
    }
    const source = result.resultIter;
    return {
      ...result,
      resultIter: (async function* () {
        let failed = false;
        try {
          yield* source;
        } catch (err) {
          failed = true;
          throw err;
        } finally {
          if (failed && !signal.aborted) {
            await rollback({
              dynamodb,
              session,
              signal: NEVER_ABORT,
              transaction,
            }).catch((rollbackErr: unknown) => {
              logger.error('select: autocommit rollback err:', rollbackErr);
            });
          } else if (!signal.aborted) {
            await commit({
              dynamodb,
              session,
              signal: NEVER_ABORT,
              transaction,
            }).catch((commitErr: unknown) => {
              logger.error('select: autocommit commit err:', commitErr);
            });
          }
        }
      })(),
    };
  }
  const { signal, dynamodb } = params;
  if (ast.type === 'select' && ast._next) {
    return iterUnion({ ...params, ast }, iterQuery);
  }
  if (
    ast.type === 'select' &&
    Array.isArray(ast.from) &&
    ast.from.length === 1 &&
    (ast.from[0] as { type?: string }).type === 'dual'
  ) {
    ast.from = null;
  }
  if (ast.type === 'select' && Array.isArray(ast.from)) {
    ast.from = _flattenFromList(ast.from);
  } else if (ast.type === 'select' && ast.from && 'joins' in ast.from) {
    ast.from = _flattenFromList([...ast.from.expr, ...ast.from.joins]);
  }
  const current_database = session.getCurrentDatabase();
  let requestSets = new Map<From, Set<string>>();
  let requestAll = new Map<From, boolean>();
  let columnRefMap = params.columnRefMap ?? new Map();
  if (!params.skip_resolve) {
    const requestInfo = resolveReferences(ast, current_database ?? undefined);
    requestSets = requestInfo.requestSets;
    requestAll = requestInfo.requestAll;
    columnRefMap = requestInfo.columnRefMap;
  }
  return lockedQuery({
    ast,
    lockSpecs: params.lockSpecs,
    lockSubqueries: params.lockSubqueries,
    lockLedger: params.lockLedger,
    session,
    dynamodb,
    signal,
    transaction: params.transaction,
    rowKeyFroms: params.rowKeyFroms,
    build: async (rowKeyFroms, lockStage, subqueryLedger) => {
      const subqueryValues: SubqueryValues = new Map();
      const scalarParams = { ...params, lockLedger: subqueryLedger };
      await collectScalarSubqueries(ast.where, scalarParams, subqueryValues);
      if (ast.type === 'select') {
        await collectScalarSubqueries(ast.having, params, subqueryValues);
        if (Array.isArray(ast.columns)) {
          for (const column of ast.columns) {
            await collectScalarSubqueries(column.expr, params, subqueryValues);
          }
        }
        if (Array.isArray(ast.from)) {
          for (const item of ast.from) {
            if ('on' in item) {
              await collectScalarSubqueries(item.on, params, subqueryValues);
            }
            if (isOuterGroupLeader(item)) {
              await collectScalarSubqueries(
                item.outerGroup.on,
                params,
                subqueryValues
              );
            }
          }
        }
      }

      const { sourceMap, tableInfoMap, orderMap, laterals } =
        await loadFromSources({
          ast,
          session,
          signal,
          dynamodb,
          requestSets,
          requestAll,
          columnRefMap,
          subqueryValues,
          transaction: params.transaction,
          rowKeyFroms,
          isWrite: params.isWrite,
          runQuery: iterQuery,
        });
      return _evaluateReturn({
        ...params,
        sourceMap,
        tableInfoMap,
        laterals,
        requestSets,
        columnRefMap,
        subqueryValues,
        orderMap,
        lockStage,
      });
    },
  });
}
interface EvaluateReturnParams {
  transaction: Transaction | null;
  signal: AbortSignal;
  ast: SelectModifyAST;
  session: Session;
  dynamodb: DynamoDBClient | null;
  sourceMap: SourceMap;
  tableInfoMap: TableInfoMap;
  laterals: Map<From, LateralSource>;
  requestSets: Map<From, Set<string>>;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  subqueryValues: SubqueryValues;
  orderMap: Map<From, OrderBySpec>;
  isWrite?: boolean;
  isIgnore?: boolean;
  lockStage?: LockStage;
}
const COMPUTED_STRING_TYPES = new Set<MysqlType>([
  'VARCHAR',
  'VARBINARY',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'LONGBLOB',
]);
async function _evaluateReturn(
  params: EvaluateReturnParams
): Promise<IterQueryResults> {
  const {
    ast,
    session,
    signal,
    dynamodb,
    sourceMap,
    laterals,
    columnRefMap,
    tableInfoMap,
    subqueryValues,
    orderMap,
    isWrite,
    isIgnore,
    lockStage,
  } = params;
  for (const [ref, info] of columnRefMap) {
    const bound = info.from ? tableInfoMap.get(info.from) : undefined;
    if (bound && !bound.is_open && ref.column) {
      const name_lc = String(ref.column).toLowerCase();
      if (!bound.columns.some((col) => col.name.toLowerCase() === name_lc)) {
        throw new SQLError({
          err: 'column_not_found',
          args: [String(ref.column)],
        });
      }
    }
  }
  const groupKeyRefs = new Set<unknown>();
  if (ast.type === 'select') {
    walkColumnRefs(ast.groupby?.columns, (ref) => groupKeyRefs.add(ref));
  }
  for (const [ref, info] of columnRefMap) {
    const isGroupAlias =
      info.resultIndex !== undefined && groupKeyRefs.has(ref);
    if (
      info.from ||
      (info.resultIndex !== undefined && !isGroupAlias) ||
      !ref.column
    ) {
      continue;
    }
    const name = String(ref.column);
    const name_lc = name.toLowerCase();
    const owners = [...tableInfoMap].filter(([, tableInfo]) =>
      tableInfo.columns.some(
        (col) =>
          col.name.toLowerCase() === name_lc &&
          (!tableInfo.is_open || col.mysqlType !== undefined)
      )
    );
    const fromList = ast.type === 'update' ? ast.table : ast.from;
    const fromItems: From[] = Array.isArray(fromList) ? fromList : [];
    const commonFroms = fromItems.filter(
      (item) =>
        'using' in item &&
        Array.isArray(item.using) &&
        item.using.some((using) => using.value.toLowerCase() === name_lc)
    );
    let owner = owners[0]?.[0];
    if (owners.length > 1) {
      if (commonFroms.length === 0) {
        throw new SQLError({
          code: 'ER_NON_UNIQ_ERROR',
          sqlMessage: `Column '${name}' in field list is ambiguous`,
        });
      }
      owner =
        commonFroms
          .filter(
            (item) => 'join' in item && String(item.join).includes('RIGHT')
          )
          .at(-1) ?? fromItems.find((item) => owners.some(([f]) => f === item));
    }
    if (owner) {
      columnRefMap.set(ref, { from: owner });
    } else if (isGroupAlias) {
      continue;
    } else if (
      [...tableInfoMap.values()].every((tableInfo) => !tableInfo.is_open)
    ) {
      throw new SQLError({ err: 'column_not_found', args: [name] });
    } else {
      const openFrom = fromItems.find(
        (item) => tableInfoMap.get(item)?.is_open
      );
      columnRefMap.set(ref, { from: openFrom });
    }
  }
  const queryColumns = _isSelect(ast)
    ? expandStarColumns({ ...params, ast })
    : [];

  const where = ast.where;
  const having = ast.type === 'select' ? ast.having : null;
  const from = ast.type === 'update' ? ast.table : ast.from;

  const aggregates: AggregateRegistration[] = [];
  const windows: WindowRegistration[] = [];
  const namedWindows = new Map<string, NonNullable<AggrFunc['over']>>();
  if (_isSelect(ast)) {
    for (const entry of ast.window?.expr ?? []) {
      namedWindows.set(entry.name.toLowerCase(), {
        type: 'window',
        as_window_specification: entry.as_window_specification,
      });
    }
  }
  const state: EvaluationState = {
    session,
    columnRefMap,
    tableInfoMap,
    subqueryValues,
    signal,
    isWrite,
    isIgnore,
    namedWindows,
    nullableFroms: Array.isArray(from) ? getNullableFroms(from) : undefined,
  };
  const blockState: EvaluationState = { ...state, aggregates, windows };
  const rowIter =
    from && Array.isArray(from)
      ? formJoin({
          sourceMap,
          from,
          where,
          state,
          laterals,
          tableInfoMap,
          runQuery: iterQuery,
          session,
          signal,
          dynamodb,
          transaction: params.transaction,
        })
      : (async function* () {
          const row = { source: new Map(), result: null, group: null };
          if (where) {
            const filter = compileAsync(where, state);
            const matched =
              filter.kind === 'static'
                ? filter.value
                : filter.kind === 'row'
                  ? filter.func(state, row)
                  : await filter.func(state, row);
            if (convertTruthValue(matched) !== 1) {
              return;
            }
          }
          yield [row];
        })();

  const compiledColumns = queryColumns.map((column) =>
    compileAsync(column.expr, blockState)
  );
  const selectColumns = ast.type === 'select' ? ast.columns : [];
  const groupKeys = (
    ast.type === 'select' ? (ast.groupby?.columns ?? []) : []
  ).map((column) => {
    const position =
      'type' in column && column.type === 'number' ? Number(column.value) : 0;
    const expr = position > 0 ? selectColumns[position - 1]?.expr : column;
    const keyState = { ...state, beforeProjection: true };
    return {
      result: compileAsync(expr, keyState),
      collation: getExprCollation(expr, keyState),
    };
  });
  const havingFilter = having
    ? compileAsync(having, { ...blockState, beforeProjection: true })
    : null;
  const orderKeys = (ast.orderby ?? []).map((order) => {
    const { expr } = order;
    const position =
      'type' in expr && expr.type === 'number' && typeof expr.value === 'number'
        ? expr.value - 1
        : null;
    const column = position === null ? undefined : queryColumns[position];
    const info = getExprMysqlType(column?.expr ?? expr, state);
    return {
      position,
      result: position === null ? compileAsync(expr, blockState) : null,
      type: info.type === 'DECIMAL' ? 'number' : undefined,
      members: info.members,
      memberType: info.type,
      collation:
        column?.result.collation ??
        getExprCollation(column?.expr ?? expr, state),
      descending: order.type === 'DESC',
      wideInfo: isWideDecimal(info) ? info : undefined,
    };
  });

  const isGrouped =
    groupKeys.length > 0 ||
    (ast.type === 'select' &&
      (containsNode(ast.columns, isAggregateNode) ||
        containsNode(ast.having, isAggregateNode)));
  const lockBeforeProjection =
    isGrouped ||
    windows.length > 0 ||
    (ast.type === 'select' && ast.distinct === 'DISTINCT');
  let group_iter: AsyncIterable<SourceRow[]> =
    lockStage && lockBeforeProjection
      ? lockStage.beforeGroup(rowIter)
      : rowIter;
  if (isGrouped) {
    group_iter = groupStage({
      iter: group_iter,
      aggregates,
      keys: groupKeys,
      state,
    });
  }
  if (havingFilter) {
    const filtered = group_iter;
    group_iter = (async function* () {
      for await (const batch of filtered) {
        const kept: SourceRow[] = [];
        for (const row of batch) {
          const kept_value =
            havingFilter.kind === 'static'
              ? havingFilter.value
              : havingFilter.kind === 'row'
                ? havingFilter.func(state, row)
                : await havingFilter.func(state, row);
          if (convertNum(kept_value)) {
            kept.push(row);
          }
        }
        yield kept;
      }
    })();
  }
  if (windows.length > 0) {
    group_iter = windowStage({ iter: group_iter, windows, state });
  }

  const orderValues = new WeakMap<SourceRow, MysqlValue[]>();
  const projected = group_iter;
  group_iter = (async function* () {
    for await (const batch of projected) {
      for (const row of batch) {
        const output: MysqlValue[] = [];
        for (const compiled of compiledColumns) {
          output.push(
            (compiled.kind === 'static'
              ? compiled.value
              : compiled.kind === 'row'
                ? compiled.func(state, row)
                : await compiled.func(state, row)) ?? null
          );
        }
        row.result = output;
        const values: MysqlValue[] = [];
        for (const key of orderKeys) {
          const { result } = key;
          values.push(
            !result
              ? null
              : result.kind === 'static'
                ? result.value
                : result.kind === 'row'
                  ? result.func(state, row)
                  : await result.func(state, row)
          );
        }
        orderValues.set(row, values);
      }
      yield batch;
    }
  })();

  if (ast.type === 'select' && ast.distinct === 'DISTINCT') {
    group_iter = dedupRows(group_iter, columnDefs(queryColumns, state));
  }

  let resultIter: AsyncIterable<SourceRow[]> = group_iter;
  if (ast.orderby) {
    // the join walk interleaves batches and null-fills late, so only a lone source preserves its engine stream order
    const driver =
      Array.isArray(from) && from.length === 1 ? from[0] : undefined;
    const iterOrder =
      driver !== undefined &&
      !isGrouped &&
      windows.length === 0 &&
      !havingFilter
        ? orderMap.get(driver)
        : undefined;
    resultIter = sort({
      iter: resultIter,
      orderby: ast.orderby,
      keys: orderKeys.map((key, index) => ({
        value: (row: SourceRow) => {
          const raw =
            key.position === null
              ? orderValues.get(row)?.[index]
              : row.result?.[key.position];
          return key.wideInfo === undefined
            ? raw
            : toExact(raw ?? null, key.wideInfo);
        },
        type: key.type,
        collation: key.collation,
        descending: key.descending,
        members: key.members,
        memberType: key.memberType,
      })),
      iterOrder,
    });
  }
  if (lockStage && !lockBeforeProjection) {
    resultIter = lockStage.atLimit(resultIter, ast.limit);
  } else if (ast.limit) {
    resultIter = makeLimit(resultIter, ast.limit);
  }

  const materialized =
    ast.type === 'select' &&
    Array.isArray(ast.from) &&
    (ast.distinct === 'DISTINCT' ||
      Boolean(ast.groupby?.columns) ||
      containsNode(ast.columns, isWindowNode));
  const assignedVars = new Map<string, MysqlTypeInfo>();
  for (const column of queryColumns) {
    const expr = column.expr as {
      type?: string;
      prefix?: string;
      name?: string;
      left?: { prefix?: string; name?: string };
      right?: { type?: string };
    };
    column.result.name ??= getExprName(column.expr, state);
    const assignedInfo =
      expr.type === 'var' && expr.prefix === '@'
        ? assignedVars.get(expr.name ?? '')
        : undefined;
    if (expr.type === 'assign' && expr.left?.prefix === '@') {
      assignedVars.set(
        expr.left.name ?? '',
        expr.right?.type === 'null'
          ? { type: 'LONGBLOB', length: 16777215 }
          : { type: 'LONGTEXT', length: 67108860 }
      );
    }
    const typeInfo =
      column.result.mysqlType !== undefined
        ? null
        : (assignedInfo ?? getExprMysqlType(column.expr, state));
    if (typeInfo) {
      column.result.mysqlType = typeInfo.type;
      column.result.wireType = typeInfo.wireType;
      column.result.nullable ??= typeInfo.nullable;
      column.result.length ??= typeInfo.length;
      column.result.unsigned ??= typeInfo.unsigned;
      const family = FAMILY_BY_MYSQL_TYPE[typeInfo.type];
      if (family !== undefined && STRING_FAMILIES.has(family)) {
        column.result.collation ??= getExprCollation(column.expr, state);
      }
      const isBareColumn =
        'type' in column.expr && column.expr.type === 'column_ref';
      const computedRefs: unknown[] = [];
      if (!isBareColumn) {
        walkColumnRefs(column.expr, (ref) => computedRefs.push(ref));
      }
      const nullTestArg =
        expr.type === 'function' &&
        (
          expr as { name?: { name?: { value?: string }[] } }
        ).name?.name?.[0]?.value?.toUpperCase() === 'ISNULL'
          ? (expr as { args?: { value?: unknown[] } }).args?.value?.[0]
          : expr.type === 'binary_expr' &&
              (expr as { operator?: string }).operator === 'IS'
            ? (expr as { left?: unknown }).left
            : undefined;
      const nullTestFrom =
        nullTestArg === computedRefs[0]
          ? columnRefMap.get(nullTestArg as ColumnRef)?.from
          : undefined;
      const fromList: From[] =
        ast.type === 'select' && Array.isArray(ast.from) ? ast.from : [];
      const isOuterSide =
        nullTestFrom !== undefined &&
        getNullableFroms(fromList).has(nullTestFrom);
      const isFoldedNullTest =
        nullTestFrom !== undefined &&
        !isOuterSide &&
        tableInfoMap
          .get(nullTestFrom)
          ?.columns.find((c) => c.name === (nullTestArg as ColumnRef).column)
          ?.nullable === false;
      const isMaterializedComputed =
        materialized && computedRefs.length > 0 && !isFoldedNullTest;
      if (
        (typeInfo.type === 'BIGINT' ||
          ((typeInfo.type === 'INT' || typeInfo.type === 'YEAR') &&
            expr.type !== 'aggr_func')) &&
        isMaterializedComputed &&
        typeInfo.length !== undefined
      ) {
        column.result.computedTextWire =
          typeInfo.length >= 10 ? Types.LONGLONG : Types.LONG;
      }
      if (COMPUTED_STRING_TYPES.has(typeInfo.wireType ?? typeInfo.type)) {
        const bytes = typeInfo.length ?? 0;
        if (typeInfo.wireType === 'MEDIUMTEXT' && !isMaterializedComputed) {
          column.result.computedTextWire = Types.MEDIUM_BLOB;
        } else if (typeInfo.wireType === 'LONGTEXT') {
          column.result.computedTextWire = Types.LONG_BLOB;
        } else if (typeInfo.wireType === 'TEXT') {
          column.result.computedTextWire = Types.BLOB;
        } else if (typeInfo.wireType === 'VARCHAR' && !isMaterializedComputed) {
          column.result.computedTextWire = Types.VAR_STRING;
        } else if (isMaterializedComputed && bytes > 2048) {
          column.result.computedTextWire = Types.BLOB;
        } else if (bytes > 16777215) {
          column.result.computedTextWire = Types.LONG_BLOB;
        } else if (bytes > 65535) {
          column.result.computedTextWire = Types.MEDIUM_BLOB;
        } else {
          column.result.computedTextWire = Types.VAR_STRING;
        }
      }
      column.result.precision ??= typeInfo.precision;
      column.result.scale ??= typeInfo.scale;
    }
  }

  return {
    resultIter: resultIter as AsyncIterable<SourceRowResult[]>,
    queryColumns,
    columnRefMap,
    state,
  };
}
