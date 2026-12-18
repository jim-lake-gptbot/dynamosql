import type {
  AST,
  Binary,
  ColumnRef,
  CreateTable,
  FunctionName,
  AggrFunc,
  Function as FunctionExpr,
  BaseFrom,
  From,
  Select,
  TableExpr,
} from 'node-sql-parser/build/mysql';

export interface OuterGroup {
  members: From[];
  join: string;
  on?: Binary;
  using?: string[];
  natural?: boolean;
  coalesced?: Map<string, From>;
}
export type OuterGroupLeader = From & { outerGroup: OuterGroup };

export interface SelectSubquery {
  ast: Select;
}
export function isSelectSubquery(expr: unknown): expr is SelectSubquery {
  return typeof expr === 'object' && expr !== null && 'ast' in expr;
}

export function isOuterGroupLeader(from: From): from is OuterGroupLeader {
  return 'outerGroup' in from;
}

export function getNullableFroms(fromList: From[]): Set<From> {
  const nullable = new Set<From>();
  for (const [index, item] of fromList.entries()) {
    if ('join' in item && item.join?.includes('LEFT') === true) {
      nullable.add(item);
    }
    if ('join' in item && item.join?.includes('RIGHT') === true) {
      fromList.slice(0, index).forEach((prior) => nullable.add(prior));
    }
    if (isOuterGroupLeader(item)) {
      const { members, join } = item.outerGroup;
      if (join.includes('LEFT')) {
        members.forEach((side) => nullable.add(side));
      }
      if (join.includes('RIGHT')) {
        fromList.slice(0, index).forEach((side) => nullable.add(side));
      }
    }
  }
  return nullable;
}

export function isBaseFrom(from: From): from is BaseFrom {
  return 'table' in from && typeof from.table === 'string';
}

export function isDefaultValue(expr: unknown): boolean {
  return (
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    expr.type === 'origin' &&
    'value' in expr &&
    String(expr.value).toLowerCase() === 'default'
  );
}

export function isColumnRef(expr: unknown): expr is ColumnRef {
  return (
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    expr.type === 'column_ref'
  );
}

export function isDerivedFrom(
  from: From
): from is TableExpr & { expr: { ast: Select } } {
  return 'expr' in from && 'ast' in from.expr;
}

export function isLateralFrom(
  from: From
): from is TableExpr & { expr: { ast: Select } } {
  return 'prefix' in from && from.prefix === 'LATERAL' && isDerivedFrom(from);
}

export function isJsonTableFrom(
  from: From
): from is TableExpr & { expr: { type: 'json_table' } } {
  return (
    'expr' in from && 'type' in from.expr && from.expr.type === 'json_table'
  );
}

export function getSourceName(from: From): string {
  const alias = 'as' in from ? from.as : null;
  return alias ?? ('table' in from ? from.table : '');
}

function isCreateTable(ast: AST): ast is CreateTable {
  return ast.type === 'create' && 'table' in ast;
}

export function getDatabaseFromTable(ast: AST): string | undefined {
  if (isCreateTable(ast)) {
    return ast.table[0]?.db ?? undefined;
  }
  return undefined;
}
export function getTableFromTable(ast: AST): string | undefined {
  if (isCreateTable(ast)) {
    return ast.table[0]?.table;
  }
  return undefined;
}
export function getDatabaseFromUpdate(ast: AST): string | undefined {
  if (ast.type === 'update') {
    if (Array.isArray(ast.table) && ast.table[0] && isBaseFrom(ast.table[0])) {
      return ast.table[0].db ?? '';
    }
  }
  return undefined;
}

// Helper to extract function name from node-sql-parser AST format
export function getFunctionName(nameObj: string | FunctionName): string {
  if (typeof nameObj === 'string') {
    return nameObj;
  }
  if (Array.isArray(nameObj.name)) {
    return nameObj.name.map((n) => n.value).join('.');
  }
  return String(nameObj);
}

// Helper to extract database name from node-sql-parser AST format
export function getDatabaseName(
  dbObj: string | { schema?: { value: string }[] }
): string {
  if (typeof dbObj === 'string') {
    return dbObj;
  }
  if (dbObj.schema && Array.isArray(dbObj.schema)) {
    return dbObj.schema[0]?.value ?? '';
  }
  return String(dbObj);
}

export function walkColumnRefs(
  object: unknown,
  cb: (obj: unknown) => void
): void {
  if (
    object &&
    typeof object === 'object' &&
    'type' in object &&
    object.type === 'column_ref'
  ) {
    cb(object);
  } else if (!isSelectSubquery(object)) {
    let array;
    if (Array.isArray(object)) {
      array = object;
    } else if (object && typeof object === 'object') {
      array = Object.values(object);
    }
    array?.forEach((child) => {
      walkColumnRefs(child, cb);
    });
  }
}
export function dependsOnRow(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) {
    return false;
  }
  if ('type' in node && (node.type === 'column_ref' || node.type === 'var')) {
    return true;
  }
  return Object.values(node).some(dependsOnRow);
}
const FUNCTION_NODE_AGGREGATES = new Set([
  'stddev',
  'stddev_pop',
  'stddev_samp',
  'var_pop',
  'var_samp',
  'bit_and',
  'bit_or',
  'bit_xor',
]);

export function isAggregateNode(node: unknown): boolean {
  if (typeof node !== 'object' || node === null || !('type' in node)) {
    return false;
  }
  if (isWindowNode(node)) {
    return false;
  }
  if (node.type === 'aggr_func') {
    return true;
  }
  return (
    node.type === 'function' &&
    'name' in node &&
    FUNCTION_NODE_AGGREGATES.has(
      getFunctionName(node.name as FunctionName).toLowerCase()
    )
  );
}

export function isWindowNode(node: unknown): node is FunctionExpr | AggrFunc {
  return (
    typeof node === 'object' &&
    node !== null &&
    'type' in node &&
    (node.type === 'aggr_func' || node.type === 'function') &&
    'over' in node &&
    node.over != null
  );
}
