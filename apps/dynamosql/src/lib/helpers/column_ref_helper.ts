import { SQLError } from '@/error';

import {
  getSourceName,
  isAggregateNode,
  isBaseFrom,
  isDerivedFrom,
  isJsonTableFrom,
  isOuterGroupLeader,
  walkColumnRefs,
} from './ast_helper';

import type {
  Select,
  Update,
  Delete,
  From,
  SetList,
  BaseFrom,
  ColumnRef,
  Column,
  ExpressionValue,
} from 'node-sql-parser/build/mysql';

interface TableMapEntry {
  db?: string | null;
  table?: string;
  as?: string | null;
  key?: string;
}

type TableMap = Record<string, From>;

type DbMap = Record<string, Record<string, BaseFrom>>;

type ResultMap = Record<string, number>;

type SelectWithOptionalGroupBy = Omit<Select, 'groupby'> & {
  groupby?: { columns?: unknown } | null;
};

export interface ColumnRefInfo {
  resultIndex?: number;
  from?: From;
  column?: Column;
}

export interface RequestInfo {
  requestSets: Map<From, Set<string>>;
  requestAll: Map<From, boolean>;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  setListMap: Map<SetList, From>;
}

export function resolveReferences(
  ast: SelectWithOptionalGroupBy | Update | Delete,
  current_database?: string
): RequestInfo {
  const requestSets = new Map<From, Set<string>>();
  const requestAll = new Map<From, boolean>();
  const columnRefMap = new Map<ColumnRef, ColumnRefInfo>();
  const setListMap = new Map<SetList, From>();
  const table_map: TableMap = {};
  const db_map: DbMap = {};
  const fromRaw =
    ast.type === 'select' || ast.type === 'delete' ? ast.from : ast.table;
  const from = Array.isArray(fromRaw) ? fromRaw : null;
  const natural =
    from?.some(
      (item) => 'join' in item && String(item.join).includes('NATURAL')
    ) ?? false;
  from?.forEach((fromEntry: From) => {
    if (isJsonTableFrom(fromEntry)) {
      if (!fromEntry.as) {
        throw new SQLError({ err: 'ER_TF_MUST_HAVE_ALIAS' });
      }
      table_map[fromEntry.as] = fromEntry;
    } else if (isDerivedFrom(fromEntry)) {
      if (!fromEntry.as) {
        throw new SQLError({
          code: 'ER_DERIVED_MUST_HAVE_ALIAS',
          sqlMessage: 'Every derived table must have its own alias',
        });
      }
      table_map[fromEntry.as] = fromEntry;
    } else if ('table' in fromEntry) {
      if (!fromEntry.db) {
        if (!current_database) {
          throw new SQLError('no_current_database');
        } else {
          fromEntry.db = current_database;
        }
      }
      requestSets.set(fromEntry, new Set());
      requestAll.set(fromEntry, natural);
      if (fromEntry.as) {
        table_map[fromEntry.as] = fromEntry;
      } else {
        if (fromEntry.table && !table_map[fromEntry.table]) {
          table_map[fromEntry.table] = fromEntry;
        }
        // db is guaranteed to be set by the check above
        const db = fromEntry.db;
        db_map[db] ??= {};
        const dbEntry = db_map[db];
        if (fromEntry.table) {
          dbEntry[fromEntry.table] = fromEntry;
        }
      }
    }
  });
  from?.forEach((joined: From, index: number) => {
    if (index === 0 || !('using' in joined) || !joined.using) {
      return;
    }
    const columns = joined.using.map((item) => item.value);
    for (const table of from.slice(0, index + 1)) {
      for (const column of columns) {
        requestSets.get(table)?.add(column);
      }
    }
  });
  from?.forEach((leader: From, index: number) => {
    if (!isOuterGroupLeader(leader)) {
      return;
    }
    const { members, using, natural: isNatural } = leader.outerGroup;
    if (isNatural) {
      for (const table of [...from.slice(0, index), ...members]) {
        if (
          isBaseFrom(table) ||
          isDerivedFrom(table) ||
          isJsonTableFrom(table)
        ) {
          requestAll.set(table, true);
        }
      }
      return;
    }
    for (const table of [...from.slice(0, index), ...members]) {
      for (const column of using ?? []) {
        requestSets.get(table)?.add(column);
      }
    }
  });

  const tableRaw = ast.type === 'delete' ? ast.table : null;
  const table = Array.isArray(tableRaw) ? tableRaw : null;
  table?.forEach((object: From & { from?: From }) => {
    if (!isBaseFrom(object)) {
      return;
    }
    const fromEntry = object.as
      ? table_map[object.as]
      : object.db
        ? db_map[object.db]?.[object.table]
        : table_map[object.table];
    if (!fromEntry) {
      throw new SQLError({ err: 'table_not_found', args: [object.table] });
    } else {
      object.from = fromEntry;
    }
  });

  const name_cache: TableMap = {};
  const columns = ast.type === 'select' ? ast.columns : undefined;
  const set = ast.type === 'update' ? ast.set : undefined;
  const where = ast.where;
  function resolveObject(object: unknown, result_map?: ResultMap) {
    _resolveObject(
      object,
      ast,
      db_map,
      table_map,
      name_cache,
      requestSets,
      requestAll,
      columnRefMap,
      setListMap,
      result_map
    );
  }
  const joinConditions = from?.flatMap((item) => [
    'on' in item ? item.on : null,
    isOuterGroupLeader(item) ? item.outerGroup.on : null,
  ]);
  const namedWindows = ast.type === 'select' ? ast.window : undefined;
  [joinConditions, columns, where, namedWindows].forEach((item: unknown) => {
    walkColumnRefs(item, resolveObject);
  });

  set?.forEach((item) => {
    walkColumnRefs(item, resolveObject);
    resolveObject(item);
  });

  const result_map: ResultMap = {};
  columns?.forEach((column: Column, i: number) => {
    const col = column;
    if (col.as) {
      const asStr =
        typeof col.as === 'string'
          ? col.as
          : (col.as as { value: string }).value;
      result_map[String(asStr)] = i;
    } else if ('type' in col.expr && col.expr.type === 'column_ref') {
      const colExpr = col.expr;
      if ('column' in colExpr && colExpr.column) {
        const colName =
          typeof colExpr.column === 'string'
            ? colExpr.column
            : (colExpr.column as { expr: { value: string } }).expr.value;
        result_map[String(colName)] = i;
      } else if ('expr' in colExpr && colExpr.expr) {
        const nestedExpr = colExpr.expr as ColumnRef;
        const colName =
          typeof nestedExpr.column === 'string'
            ? nestedExpr.column
            : (nestedExpr.column as { expr: { value: string } }).expr.value;
        result_map[String(colName)] = i;
      }
    }
  });

  if (ast.type === 'select') {
    const groupby = ast.groupby ? ast.groupby.columns : undefined;
    if (groupby !== undefined) {
      walkColumnRefs(groupby, (object: unknown) => {
        resolveObject(object, result_map);
      });
    }
  }
  const orderby = ast.orderby;
  walkColumnRefs(orderby, (object: unknown) => {
    resolveObject(object, result_map);
  });
  if (ast.type === 'select' && ast.having) {
    const groupColumns = (ast.groupby?.columns ?? []) as ExpressionValue[];
    const groupNames = new Set(
      groupColumns.flatMap((column) =>
        'type' in column && column.type === 'column_ref'
          ? [_columnName(column)]
          : []
      )
    );
    const hasStar =
      Array.isArray(ast.columns) &&
      ast.columns.some(
        (column) =>
          'type' in column.expr &&
          column.expr.type === 'column_ref' &&
          column.expr.column === '*'
      );
    walkHavingColumnRefs(ast.having, (object, inAggregate) => {
      const name = _columnName(object);
      if (inAggregate || object.table || groupNames.has(name)) {
        resolveObject(object);
      } else if (Object.hasOwn(result_map, name)) {
        resolveObject(object, result_map);
      } else if (hasStar) {
        resolveObject(object);
      } else {
        throw new SQLError({ err: 'column_not_found', args: [name] });
      }
    });
  }
  if (columns) {
    columnRefMap.forEach((ref) => {
      if (ref.resultIndex !== undefined) {
        ref.column = columns[ref.resultIndex];
      }
    });
  }
  return { requestSets, requestAll, columnRefMap, setListMap };
}

function _columnName(ref: ColumnRef): string {
  return typeof ref.column === 'string'
    ? ref.column
    : (ref.column as { expr: { value: string } }).expr.value;
}

function walkHavingColumnRefs(
  node: unknown,
  cb: (ref: ColumnRef, inAggregate: boolean) => void,
  inAggregate = false
): void {
  if (typeof node !== 'object' || node === null) {
    return;
  }
  if ('type' in node && node.type === 'select') {
    return;
  }
  if ('type' in node && node.type === 'column_ref') {
    cb(node as ColumnRef, inAggregate);
    return;
  }
  const nested = inAggregate || isAggregateNode(node);
  for (const child of Object.values(node)) {
    walkHavingColumnRefs(child, cb, nested);
  }
}

function _resolveObject(
  object: unknown,
  ast: SelectWithOptionalGroupBy | Update | Delete,
  db_map: DbMap,
  table_map: TableMap,
  name_cache: TableMap,
  requestSets: Map<From, Set<string>>,
  requestAll: Map<From, boolean>,
  columnRefMap: Map<ColumnRef, ColumnRefInfo>,
  setListMap: Map<SetList, From>,
  result_map?: ResultMap
) {
  const fixup_object = object as {
    db?: string | { type: 'backticks_quote_string'; value: string };
    table?: string | { type: 'backticks_quote_string'; value: string };
  };
  if (
    fixup_object.db &&
    typeof fixup_object.db === 'object' &&
    fixup_object.db.value
  ) {
    fixup_object.db = fixup_object.db.value;
  }
  if (
    fixup_object.table &&
    typeof fixup_object.table === 'object' &&
    fixup_object.table.value
  ) {
    fixup_object.table = fixup_object.table.value;
  }
  const obj = object as {
    column?: string;
    db?: string;
    table?: string;
    from?: TableMapEntry;
  };
  if (obj.column === '*') {
    if (obj.db) {
      const from = db_map[obj.db]?.[obj.table ?? ''];
      if (from) {
        requestAll.set(from, true);
      } else {
        throw new SQLError({ err: 'ER_BAD_TABLE_ERROR', args: [obj.table] });
      }
    } else if (obj.table) {
      const astFrom = ast.type === 'update' ? ast.table : ast.from;
      const matchingFrom = Array.isArray(astFrom)
        ? astFrom.find((from: From) => {
            return (
              (isBaseFrom(from) ||
                isDerivedFrom(from) ||
                isJsonTableFrom(from)) &&
              getSourceName(from) === obj.table
            );
          })
        : undefined;
      if (matchingFrom) {
        requestAll.set(matchingFrom, true);
      } else {
        throw new SQLError({ err: 'ER_BAD_TABLE_ERROR', args: [obj.table] });
      }
    } else {
      const astFrom = ast.type === 'update' ? ast.table : ast.from;
      if (Array.isArray(astFrom)) {
        astFrom.forEach((from: From) => {
          requestAll.set(from, true);
        });
      }
    }
  } else {
    let add_cache = false;
    let from: From | undefined;
    if (obj.db) {
      from = db_map[obj.db]?.[obj.table ?? ''];
      add_cache = true;
    } else if (obj.table) {
      from = table_map[obj.table];
      add_cache = true;
    } else {
      const index = result_map?.[obj.column ?? ''];
      if (index !== undefined && index >= 0) {
        columnRefMap.set(object as ColumnRef, { resultIndex: index });
      } else {
        const cached = name_cache[obj.column ?? ''];
        const astFrom = ast.type === 'update' ? ast.table : ast.from;
        const baseFroms = Array.isArray(astFrom)
          ? astFrom.filter(isBaseFrom)
          : [];
        const usingRightFroms = Array.isArray(astFrom)
          ? astFrom.filter(
              (item) =>
                'using' in item &&
                Array.isArray(item.using) &&
                item.using.some((using) => using.value === obj.column) &&
                'join' in item &&
                item.join?.includes('RIGHT')
            )
          : [];
        const isUsingName = Array.isArray(astFrom)
          ? astFrom.some(
              (item) =>
                'using' in item &&
                Array.isArray(item.using) &&
                item.using.some((using) => using.value === obj.column)
            )
          : false;
        const sourceCount = Array.isArray(astFrom)
          ? astFrom.filter(
              (item) =>
                isBaseFrom(item) || isDerivedFrom(item) || isJsonTableFrom(item)
            ).length
          : 0;
        if (obj.column && sourceCount > 1 && !isUsingName) {
          for (const base of baseFroms) {
            requestSets.get(base)?.add(obj.column);
          }
          columnRefMap.set(object as ColumnRef, {});
          return;
        }
        const firstFrom = Array.isArray(astFrom) ? astFrom[0] : undefined;
        const isSource =
          firstFrom &&
          (isBaseFrom(firstFrom) ||
            isDerivedFrom(firstFrom) ||
            isJsonTableFrom(firstFrom));
        const usingRightFrom = usingRightFroms.at(-1);
        const outerGroupRight = Array.isArray(astFrom)
          ? astFrom.find(
              (item) =>
                isOuterGroupLeader(item) &&
                item.outerGroup.join.includes('RIGHT') &&
                !item.outerGroup.natural &&
                item.outerGroup.using?.some(
                  (name) => name.toLowerCase() === obj.column?.toLowerCase()
                )
            )
          : undefined;
        const groupOwner =
          outerGroupRight && isOuterGroupLeader(outerGroupRight)
            ? outerGroupRight.outerGroup.members.find(isBaseFrom)
            : undefined;
        from =
          groupOwner ??
          usingRightFrom ??
          cached ??
          (isSource ? firstFrom : undefined);
      }
    }
    if (from) {
      columnRefMap.set(object as ColumnRef, { from: from });
      if (obj.column) {
        requestSets.get(from)?.add(obj.column);
      }
      setListMap.set(object as SetList, from);
      if (add_cache && obj.column) {
        name_cache[obj.column] = from;
      }
    } else if (!columnRefMap.has(object as ColumnRef)) {
      const qualified = [obj.db, obj.table, obj.column].filter(Boolean);
      throw new SQLError({
        err: 'column_not_found',
        args: [qualified.join('.')],
      });
    }
  }
}
