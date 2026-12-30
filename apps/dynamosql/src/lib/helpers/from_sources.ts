import { SQLError } from '@/error';
import type { Session } from '@/session';
import { Types } from '@/types';

import {
  getNullableFroms,
  getSourceName,
  isAggregateNode,
  isBaseFrom,
  isColumnRef,
  isDerivedFrom,
  isJsonTableFrom,
  isLateralFrom,
  isOuterGroupLeader,
  isWindowNode,
} from './ast_helper';
import { makeEngineGroups } from './engine_groups';
import { containsNode } from './group';
import { loadJsonTable } from './json_table';
import { bindingsFor, bindRefs, findOuterRefs } from './lateral';
import { calcColumns } from './query_columns';

import type {
  CellRow,
  OrderBySpec,
  QueryColumnInfo,
  QueryTableInfo,
  SourceMap,
  TableInfoMap,
} from '../engine';
import type { SubqueryValues } from '../expression';
import type { DynamoDBClient } from '../handler_types';
import type { InternalQueryParams, IterQueryResults } from '../select_handler';
import type { Transaction } from '../transaction_manager';
import type { ColumnRefInfo } from './column_ref_helper';
import type { JsonTableExpr } from './json_table';
import type { LateralSource } from './lateral';
import type { QueryColumn } from './query_columns';
import type { SelectModifyAST } from './select_modify';
import type {
  Binary,
  ColumnRef,
  From,
  Join,
  Select,
} from 'node-sql-parser/build/mysql';

export interface FromSourcesParams {
  signal: AbortSignal;
  ast: SelectModifyAST;
  session: Session;
  dynamodb: DynamoDBClient | null;
  transaction: Transaction | null;
  requestSets: Map<From, Set<string>>;
  requestAll: Map<From, boolean>;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  subqueryValues: SubqueryValues;
  rowKeyFroms?: Set<From>;
  isWrite?: boolean;
  runQuery: (params: InternalQueryParams) => Promise<IterQueryResults>;
}

export interface FromSources {
  sourceMap: SourceMap;
  tableInfoMap: TableInfoMap;
  orderMap: Map<From, OrderBySpec>;
  laterals: Map<From, LateralSource>;
}

export async function loadFromSources(
  params: FromSourcesParams
): Promise<FromSources> {
  const {
    ast,
    session,
    signal,
    dynamodb,
    transaction,
    requestSets,
    requestAll,
    columnRefMap,
    subqueryValues,
    rowKeyFroms,
    runQuery,
  } = params;
  const from = ast.type === 'update' ? ast.table : ast.from;
  const sourceMap: SourceMap = new Map();
  const orderMap = new Map<From, OrderBySpec>();
  const tableInfoMap: TableInfoMap = new Map();
  const laterals = new Map<From, LateralSource>();
  if (!Array.isArray(from) || from.length === 0) {
    return { sourceMap, tableInfoMap, orderMap, laterals };
  }
  if (
    !from.every(
      (item) => isBaseFrom(item) || isDerivedFrom(item) || isJsonTableFrom(item)
    )
  ) {
    throw new SQLError('Invalid from clause');
  }
  const list = from
    .filter(isBaseFrom)
    .map((item) => ({ database: item.db, table: item.table, item }));
  const groups = await makeEngineGroups({ dynamodb, session, signal }, list);

  const orderBy = new Map<From, OrderBySpec>();
  const first = from[0];
  if (
    ast.type === 'select' &&
    ast.orderby &&
    from.length === 1 &&
    first &&
    isBaseFrom(first) &&
    !ast.groupby &&
    !ast.having &&
    !containsNode(ast.columns, isAggregateNode) &&
    !containsNode(ast.having, isAggregateNode) &&
    !containsNode(ast.columns, isWindowNode)
  ) {
    const spec: OrderBySpec = [];
    const requestable = ast.orderby.every((order) => {
      const expr = order.expr;
      if (!isColumnRef(expr)) {
        return false;
      }
      const resultIndex = columnRefMap.get(expr)?.resultIndex;
      const selected =
        resultIndex === undefined ? undefined : ast.columns[resultIndex]?.expr;
      const base = resultIndex === undefined ? expr : selected;
      if (
        !base ||
        !('type' in base) ||
        base.type !== 'column_ref' ||
        columnRefMap.get(base)?.from !== first ||
        typeof base.column !== 'string'
      ) {
        return false;
      }
      spec.push({
        column: base.column,
        direction: order.type === 'DESC' ? 'DESC' : 'ASC',
      });
      return true;
    });
    if (requestable) {
      orderBy.set(first, spec);
    }
  }

  const nullableFroms = getNullableFroms(from);

  const tasks = groups.map(async (group) => {
    const opts = {
      session,
      signal,
      dynamodb,
      transaction,
      list: group.list.map((f) => f.item),
      where: ast.where,
      requestSets,
      requestAll,
      columnRefMap,
      subqueryValues,
      orderBy,
      nullableFroms,
      rowKeyFroms,
    };
    const result = await group.engine.getRowList(opts);
    for (const [item, spec] of result.orderMap) {
      orderMap.set(item, spec);
    }
    for (const [f, item] of result.sourceMap) {
      sourceMap.set(f, item);
    }
    for (const [f, item] of result.tableInfoMap) {
      tableInfoMap.set(f, item);
    }
  });
  for (const item of from.filter(isDerivedFrom)) {
    if (isBindingLateral(item)) {
      continue;
    }
    tasks.push(
      runQuery({
        ast: item.expr.ast,
        session,
        signal,
        dynamodb,
        transaction,
      }).then(
        ({
          resultIter,
          queryColumns,
          columnRefMap: innerColumnRefMap,
          state,
        }) => {
          const specs = _deriveSpecs(
            queryColumns,
            innerColumnRefMap,
            Boolean(item.expr.ast.from),
            Boolean(item.expr.ast.from ?? item.expr.ast._next),
            item.column_aliases
          );
          sourceMap.set(
            item,
            (async function* () {
              for await (const batch of resultIter) {
                yield batch.map((row) => {
                  const cells: CellRow = {};
                  row.result.forEach((value, index) => {
                    const spec = specs[index];
                    if (spec) {
                      cells[spec.name_lc] = value;
                    }
                  });
                  return cells;
                });
              }
            })()
          );
          tableInfoMap.set(
            item,
            _derivedTableInfo(item.expr.ast, state, specs)
          );
        }
      )
    );
  }
  for (const item of from.filter(isJsonTableFrom)) {
    tasks.push(
      loadJsonTable(item.expr as unknown as JsonTableExpr, {
        session,
        signal,
        subqueryValues,
      }).then(({ columns, rows }) => {
        sourceMap.set(item, rows);
        tableInfoMap.set(item, {
          isCaseSensitive: false,
          is_open: false,
          columns,
        });
      })
    );
  }
  await Promise.all(tasks);

  for (const [index, item] of from.entries()) {
    if (!isBindingLateral(item) || !isLateralFrom(item)) {
      continue;
    }
    const lateralAst = item.expr.ast;
    const refs = findOuterRefs(lateralAst, from.slice(0, index), tableInfoMap);
    const nullBindings = bindingsFor(refs, () => null);
    const {
      queryColumns,
      columnRefMap: innerColumnRefMap,
      state,
    } = await runQuery({
      ast: bindRefs(lateralAst, nullBindings) as InternalQueryParams['ast'],
      session,
      signal,
      dynamodb,
      transaction,
    });
    const specs = _deriveSpecs(
      queryColumns,
      innerColumnRefMap,
      Boolean(lateralAst.from),
      Boolean(lateralAst.from ?? lateralAst._next),
      item.column_aliases
    );
    tableInfoMap.set(item, _derivedTableInfo(lateralAst, state, specs));
    laterals.set(item, {
      ast: lateralAst,
      refs,
      columns: specs.map((spec) => spec.name_lc),
    });
  }

  from.forEach((item, index) => {
    if (
      index === 0 ||
      !('join' in item) ||
      typeof item.join !== 'string' ||
      !item.join.includes('NATURAL')
    ) {
      return;
    }
    const joined = item;
    const groupLeader = from
      .slice(0, index)
      .find(
        (leader) =>
          isOuterGroupLeader(leader) && leader.outerGroup.members.includes(item)
      );
    const lefts = groupLeader
      ? from.slice(from.indexOf(groupLeader), index)
      : from.slice(0, index);
    const leftNames = new Set(
      lefts.flatMap(
        (left) => tableInfoMap.get(left)?.columns.map((c) => c.name) ?? []
      )
    );
    const rightNames = new Set(
      tableInfoMap.get(joined)?.columns.map((c) => c.name)
    );
    const columns = [...leftNames].filter((name) => rightNames.has(name));
    if (columns.length === 0) {
      return;
    }
    joined.using = columns.map((value): NonNullable<Join['using']>[number] => ({
      type: 'default',
      value,
    }));
  });
  from.forEach((item, index) => {
    if (!isOuterGroupLeader(item)) {
      return;
    }
    const { members, natural, join } = item.outerGroup;
    const leftOwners = _columnOwners(from.slice(0, index), tableInfoMap, false);
    const preservesLast = members.some(
      (member) => 'join' in member && String(member.join).includes('RIGHT')
    );
    const groupOwners = _columnOwners(members, tableInfoMap, preservesLast);
    const keys = natural
      ? [...leftOwners.keys()].filter((key) => groupOwners.has(key))
      : (item.outerGroup.using ?? []).map((name) => name.toLowerCase());
    const names = natural
      ? keys.map((key) => leftOwners.get(key)?.name ?? key)
      : (item.outerGroup.using ?? []);
    const isRight = join.includes('RIGHT');
    const coalesced = new Map<string, From>();
    const conditions: Binary[] = [];
    for (const key of keys) {
      const left = leftOwners.get(key);
      const group = groupOwners.get(key);
      if (!left || !group) {
        throw new SQLError({ err: 'column_not_found', args: [key] });
      }
      const leftRef = {
        type: 'column_ref' as const,
        table: getSourceName(left.from),
        column: left.name,
      };
      const groupRef = {
        type: 'column_ref' as const,
        table: getSourceName(group.from),
        column: group.name,
      };
      columnRefMap.set(leftRef, { from: left.from });
      columnRefMap.set(groupRef, { from: group.from });
      conditions.push({
        type: 'binary_expr',
        operator: '=',
        left: leftRef,
        right: groupRef,
      });
      coalesced.set(key, isRight ? group.from : left.from);
    }
    const [firstCondition, ...restConditions] = conditions;
    if (firstCondition) {
      item.outerGroup.on = restConditions.reduce<Binary>(
        (acc, condition) => ({
          type: 'binary_expr',
          operator: 'AND',
          left: acc,
          right: condition,
        }),
        firstCondition
      );
    }
    item.outerGroup.using = names;
    item.outerGroup.coalesced = coalesced;
  });
  from.forEach((item, index) => {
    if (index === 0 || !('using' in item) || !Array.isArray(item.using)) {
      return;
    }
    const joined = item;
    const leftInfos = from
      .slice(0, index)
      .map((left) => tableInfoMap.get(left));
    const rightInfo = tableInfoMap.get(joined);
    const closed = [rightInfo, ...leftInfos].every(
      (info) => info?.is_open === false
    );
    if (!closed) {
      return;
    }
    const leftNames = new Set(
      leftInfos.flatMap(
        (info) => info?.columns.map((c) => c.name.toLowerCase()) ?? []
      )
    );
    const rightNames = new Set(
      rightInfo?.columns.map((c) => c.name.toLowerCase())
    );
    for (const { value: column } of item.using) {
      const name_lc = column.toLowerCase();
      if (!leftNames.has(name_lc) || !rightNames.has(name_lc)) {
        throw new SQLError({ err: 'column_not_found', args: [column] });
      }
    }
  });
  return { sourceMap, tableInfoMap, orderMap, laterals };
}

function _columnOwners(
  froms: From[],
  tableInfoMap: TableInfoMap,
  preferLast: boolean
): Map<string, { from: From; name: string }> {
  const owners = new Map<string, { from: From; name: string }>();
  const ordered = preferLast ? [...froms].reverse() : froms;
  for (const from of ordered) {
    for (const column of tableInfoMap.get(from)?.columns ?? []) {
      const key = column.name.toLowerCase();
      if (!owners.has(key)) {
        owners.set(key, { from, name: column.name });
      }
    }
  }
  return owners;
}

function isBindingLateral(item: From): boolean {
  return (
    isLateralFrom(item) &&
    !String((item as unknown as Join).join).includes('RIGHT')
  );
}

function _deriveSpecs(
  queryColumns: QueryColumn[],
  innerColumnRefMap: Map<ColumnRef, ColumnRefInfo>,
  hasFrom: boolean,
  readsRows: boolean,
  aliasNames?: string[]
): QueryColumnInfo[] {
  if (aliasNames && aliasNames.length !== queryColumns.length) {
    throw new SQLError({
      code: 'ER_VIEW_WRONG_LIST',
      sqlMessage:
        'In definition of view, derived table or common table expression, SELECT list and column names list have different column counts',
    });
  }
  const specs = calcColumns(queryColumns, innerColumnRefMap).map(
    (column, index): QueryColumnInfo => {
      const result: QueryColumn['result'] = queryColumns[index]?.result ?? {};
      const expr = queryColumns[index]?.expr;
      const isInnerColumnRef =
        expr !== undefined && 'type' in expr && expr.type === 'column_ref';
      const isComputedChar =
        (result.mysqlType === 'VARCHAR' || result.mysqlType === 'CHAR') &&
        !isInnerColumnRef;
      const isTextType =
        result.mysqlType === 'VARCHAR' ||
        result.mysqlType === 'CHAR' ||
        result.mysqlType === 'TEXT' ||
        result.mysqlType === 'MEDIUMTEXT' ||
        result.mysqlType === 'LONGTEXT';
      const isAggregate =
        expr !== undefined && 'type' in expr && expr.type === 'aggr_func';
      const isBlobText =
        (result.mysqlType === 'TEXT' ||
          result.mysqlType === 'MEDIUMTEXT' ||
          result.mysqlType === 'LONGTEXT') &&
        (isInnerColumnRef || isAggregate);
      const bytes = result.length ?? 0;
      const derivedTextWire = !isTextType
        ? undefined
        : bytes > 16777215
          ? Types.LONG_BLOB
          : bytes > 65535
            ? Types.MEDIUM_BLOB
            : Types.VAR_STRING;
      const isComputedInt =
        !isInnerColumnRef &&
        (result.mysqlType === 'INT' || result.mysqlType === 'BIGINT');
      const name = aliasNames?.[index] ?? column.name;
      return {
        name,
        name_lc: name.toLowerCase(),
        mysqlType: isComputedInt
          ? (result.length ?? 0) >= 10
            ? 'BIGINT'
            : 'INT'
          : result.mysqlType,
        wireType: hasFrom ? result.wireType : undefined,
        length:
          result.mysqlType === 'JSON'
            ? undefined
            : isComputedChar && result.length !== undefined
              ? Math.round(result.length / 4)
              : result.length,
        computedTextWire: isBlobText
          ? Types.BLOB
          : isComputedInt && readsRows
            ? Types.LONGLONG
            : (result.computedTextWire ?? derivedTextWire),
        displayLength: result.displayLength,
        precision: result.precision,
        scale: result.scale,
        fsp: result.fsp,
        unsigned: result.unsigned,
        collation: result.collation,
        nullable: result.nullable,
        hasNoDefault: isInnerColumnRef && result.hasNoDefault === true,
        default: result.default,
      };
    }
  );
  const duplicate = specs.find(
    (spec, index) =>
      specs.findIndex((other) => other.name_lc === spec.name_lc) !== index
  );
  if (duplicate) {
    throw new SQLError({
      code: 'ER_DUP_FIELDNAME',
      sqlMessage: `Duplicate column name '${duplicate.name}'`,
    });
  }
  return specs;
}

function _derivedTableInfo(
  ast: Select,
  state: IterQueryResults['state'],
  columns: QueryColumnInfo[]
): QueryTableInfo {
  const hasStar = ast.columns.some(
    (column) =>
      'type' in column.expr &&
      column.expr.type === 'column_ref' &&
      column.expr.column === '*'
  );
  const outerOpen = [...(state.tableInfoMap?.values() ?? [])].some(
    (info) => info.is_open
  );
  return { isCaseSensitive: false, is_open: hasStar && outerOpen, columns };
}
