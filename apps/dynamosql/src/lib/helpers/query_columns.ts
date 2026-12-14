import type { COLLATIONS } from '@/constants/mysql';
import type { FieldInfo, Types } from '@/types';

import {
  getSourceName,
  isBaseFrom,
  isDerivedFrom,
  isJsonTableFrom,
  isOuterGroupLeader,
} from './ast_helper';
import { convertType } from './column_type_helper';

import type { QueryColumnInfo, TableInfoMap } from '../engine';
import type { MysqlTypeInfo } from '../expression/mysql_type';
import type { MysqlType, MysqlValue } from '../types/value_type';
import type { ColumnRefInfo } from './column_ref_helper';
import type {
  Select,
  ColumnRef,
  From,
  ExpressionValue,
  ExtractFunc,
  FulltextSearch,
} from 'node-sql-parser/build/mysql';

export interface QueryColumn {
  expr: (ExpressionValue | ExtractFunc | FulltextSearch) & {
    db?: string | null;
    from?: { db?: string; table?: string; as?: string };
  };
  as: string | null;
  result: {
    mysqlType?: MysqlType | undefined;
    computedTextWire?: Types | undefined;
    wireType?: MysqlType | undefined;
    unionType?: MysqlTypeInfo | undefined;
    name?: string | undefined;
    orgName?: string | undefined;
    length?: number | undefined;
    displayLength?: number | undefined;
    precision?: number | undefined;
    scale?: number | undefined;
    fsp?: number | undefined;
    unsigned?: boolean | undefined;
    hasNoDefault?: boolean | undefined;
    collation?: COLLATIONS | undefined;
    nullable?: boolean | undefined;
    default?: MysqlValue;
    comment?: string | undefined;
  };
  db?: string;
}
export interface ExpandStarColumnsParams {
  ast: Omit<Select, 'columns' | 'groupby'> & {
    columns?: Select['columns'] | null;
    groupby?: Select['groupby'] | null;
  };
  tableInfoMap: TableInfoMap;
  requestSets: Map<From, Set<string>>;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
}
export function expandStarColumns(
  params: ExpandStarColumnsParams
): QueryColumn[] {
  const { ast, tableInfoMap, columnRefMap } = params;
  const ret: QueryColumn[] = [];

  for (const column of ast.columns ?? []) {
    if ('type' in column.expr && column.expr.type === 'column_ref') {
      if (column.expr.column === '*') {
        const table = column.expr.table;
        const from_list = Array.isArray(ast.from) ? ast.from : [];
        const star_start = ret.length;
        let group_start = star_start;
        let group_members: From[] = [];
        for (const from of from_list) {
          if (isOuterGroupLeader(from)) {
            group_start = ret.length;
            group_members = from.outerGroup.members;
          }
          if (
            !isBaseFrom(from) &&
            !isDerivedFrom(from) &&
            !isJsonTableFrom(from)
          ) {
            continue;
          }
          const db = column.expr.db;
          const dbMatches =
            !db || (isBaseFrom(from) && !from.as && from.db === db);
          if ((!table || getSourceName(from) === table) && dbMatches) {
            const info = tableInfoMap.get(from);
            const usingColumns =
              !table && 'using' in from
                ? from.using?.map((item) => item.value)
                : [];
            const isRightUsing = Boolean(
              usingColumns?.length &&
              'join' in from &&
              from.join?.includes('RIGHT')
            );
            const left = usingColumns?.length
              ? ret.splice(
                  group_members.includes(from) ? group_start : star_start
                )
              : [];
            if (usingColumns?.length && !isRightUsing) {
              const using_cols = left.filter((c) =>
                usingColumns.includes(c.result.orgName ?? '')
              );
              ret.push(
                ...using_cols,
                ...left.filter((c) => !using_cols.includes(c))
              );
            }
            const cols = info?.columns ?? [];
            const emitted = isRightUsing
              ? [
                  ...cols.filter((c) => usingColumns?.includes(c.name)),
                  ...cols.filter((c) => !usingColumns?.includes(c.name)),
                ]
              : cols.filter((c) => !usingColumns?.includes(c.name));
            emitted.forEach((c) => {
              const colRef = {
                type: 'column_ref' as const,
                db: isBaseFrom(from) && !from.as ? from.db : null,
                table: getSourceName(from),
                column: c.name,
              };
              // Add to columnRefMap so it can be looked up later
              columnRefMap.set(colRef, { from });
              ret.push({
                expr: colRef,
                as: null,
                result: _makeResultColumn(c),
              });
            });
            if (isRightUsing) {
              ret.push(
                ...left.filter(
                  (c) => !usingColumns?.includes(c.result.orgName ?? '')
                )
              );
            }
          }
        }
        if (!table) {
          let star = ret.splice(star_start);
          for (const leader of from_list) {
            if (
              !isOuterGroupLeader(leader) ||
              !leader.outerGroup.using?.length
            ) {
              continue;
            }
            const names = leader.outerGroup.using.map((name) =>
              name.toLowerCase()
            );
            const isRight = leader.outerGroup.join.includes('RIGHT');
            const leftFroms = from_list.slice(0, from_list.indexOf(leader));
            const rightFroms = leader.outerGroup.members;
            const before: QueryColumn[] = [];
            const group: QueryColumn[] = [];
            const after: QueryColumn[] = [];
            for (const c of star) {
              const owner = columnRefMap.get(c.expr as ColumnRef)?.from;
              if (owner && leftFroms.includes(owner)) {
                before.push(c);
              } else if (owner && rightFroms.includes(owner)) {
                group.push(c);
              } else {
                after.push(c);
              }
            }
            const first = isRight ? group : before;
            const second = isRight ? before : group;
            const coalesced: QueryColumn[] = [];
            for (const c of first) {
              const name = (c.expr as ColumnRef).column.toLowerCase();
              const taken = coalesced.some(
                (x) => (x.expr as ColumnRef).column.toLowerCase() === name
              );
              if (names.includes(name) && !taken) {
                coalesced.push(c);
              }
            }
            star = [
              ...coalesced,
              ...first.filter(
                (c) =>
                  !names.includes((c.expr as ColumnRef).column.toLowerCase())
              ),
              ...second.filter(
                (c) =>
                  !names.includes((c.expr as ColumnRef).column.toLowerCase())
              ),
              ...after,
            ];
          }
          ret.push(...star);
        }
      } else {
        const column_ref = columnRefMap.get(column.expr);
        let result: QueryColumn['result'] = {};
        if (column_ref?.from) {
          const info = tableInfoMap.get(column_ref.from);
          if (info) {
            const col_name = info.isCaseSensitive
              ? column.expr.column
              : column.expr.column.toLowerCase();
            const found = info.isCaseSensitive
              ? info.columns.find((c) => c.name === col_name)
              : info.columns.find((c) => c.name_lc === col_name);
            if (found && !column.expr.collate) {
              result = _makeResultColumn(found);
            }
          }
        }
        ret.push({ ...column, result } as QueryColumn);
      }
    } else {
      // Star and Assign are handled elsewhere
      if ('expr' in column && 'as' in column) {
        ret.push({ ...column, result: {} } as QueryColumn);
      }
    }
  }
  return ret;
}
export function calcColumns(
  queryColumns: QueryColumn[],
  columnRefMap: Map<ColumnRef, ColumnRefInfo>
): FieldInfo[] {
  const ret: FieldInfo[] = [];
  for (const column of queryColumns) {
    const column_type = convertType(column.result);

    const source = _isColumnRef(column.expr)
      ? columnRefMap.get(column.expr)?.from
      : undefined;
    const base = source && isBaseFrom(source) ? source : null;

    column_type.db = base?.db ?? column.expr.db ?? column.db ?? '';
    column_type.orgName = column.result.orgName ?? column.result.name ?? '';
    column_type.name = column.as ?? column.result.name ?? column_type.orgName;
    column_type.orgTable = base?.table ?? '';
    column_type.table = source ? getSourceName(source) : '';
    ret.push(column_type);
  }
  return ret;
}
function _isColumnRef(
  expr: ExpressionValue | ExtractFunc | FulltextSearch
): expr is ColumnRef {
  return 'type' in expr && expr.type === 'column_ref';
}
function _makeResultColumn(column: QueryColumnInfo): QueryColumn['result'] {
  return {
    mysqlType: column.mysqlType,
    orgName: column.name,
    length: column.length,
    displayLength: column.displayLength,
    computedTextWire: column.computedTextWire,
    wireType: column.wireType,
    precision: column.precision,
    scale: column.scale,
    fsp: column.fsp,
    unsigned: column.unsigned,
    hasNoDefault:
      column.hasNoDefault ??
      (column.default == null &&
        column.defaultExpr === undefined &&
        !column.defaultNow),
    collation: column.collation,
    nullable: column.nullable,
    default: column.default,
    comment: column.comment,
  };
}
