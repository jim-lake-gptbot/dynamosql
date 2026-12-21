import type { Select, ValueExpr, LikeEscape, NestedQueryAst, Binary, Delete, From } from './mysql';

// Positive: a HAVING bool is an ExpressionValue, so Select.having accepts it.
export const havingBool: Select['having'] = { type: 'bool', value: true };

// Positive: LikeEscape attaches to a ValueExpr right operand.
const escape: LikeEscape = { type: 'ESCAPE', value: { type: 'single_quote_string', value: '!' } };
export const right: ValueExpr = { type: 'single_quote_string', value: 'a', escape };

// Negative: the discriminator must be the literal 'ESCAPE'.
// @ts-expect-error type must be the literal 'ESCAPE'
export const badEscape: LikeEscape = { type: 'ESC', value: { type: 'single_quote_string', value: '!' } };

declare const sel: Select;

// Negative: NestedQueryAst has no tableList or columnList, even when they are undefined.
// @ts-expect-error NestedQueryAst has no tableList or columnList property
export const wrapped: NestedQueryAst = { ast: sel, tableList: undefined, columnList: undefined };

// Negative: Binary requires operator.
// @ts-expect-error Binary requires operator
export const noOp: Binary = { type: 'binary_expr', left: { type: 'number', value: 1 }, right: { type: 'number', value: 2 } };

// Delete.table: positive narrowed access. The field is typed as the target list or null.
declare const del: Delete;
export const deleteTargets: (From & { addition?: boolean })[] | null = del.table;
export const deleteTargetAddition: boolean | undefined = del.table?.[0].addition;

// Negative: Delete requires table, even when the value is null.
// @ts-expect-error Delete requires table
export const noDeleteTable: Delete = { with: null, type: 'delete', from: [], using: null, where: null, orderby: null, limit: null };

// Negative: table must be a target list or null, not a number.
// @ts-expect-error table must be an array or null
export const numericDeleteTable: Delete = { with: null, type: 'delete', table: 42, from: [], using: null, where: null, orderby: null, limit: null };

// Negative: a target's addition flag must be boolean.
// @ts-expect-error addition must be boolean
export const stringAddition: Delete = { with: null, type: 'delete', table: [{ db: null, table: 'a', as: null, addition: 'x' }], from: [], using: null, where: null, orderby: null, limit: null };

// Optimizer hints: narrowing on the literal `name` exposes that hint's fields without casts.
import type { OptimizerHint } from './mysql';

export function queryBlockOf(hint: OptimizerHint): string | undefined {
  if (hint.name === 'QB_NAME') return hint.queryBlock;
  return undefined;
}

export function setVarNameOf(hint: OptimizerHint): string | undefined {
  if (hint.name !== 'SET_VAR') return undefined;
  const scale: 'K' | 'M' | 'G' | undefined = hint.value.type === 'number' || hint.value.type === 'large_number' ? hint.value.scale : undefined;
  return scale === undefined ? hint.variable : hint.variable + scale;
}

export function millisOf(hint: OptimizerHint): number | undefined {
  return hint.name === 'MAX_EXECUTION_TIME' ? hint.value : undefined;
}

export function indexNamesOf(hint: OptimizerHint): string[] | undefined {
  if (hint.name !== 'INDEX') return undefined;
  const table: string = hint.table.table;
  return [table, ...hint.indexes];
}

export function prefixTablesOf(hint: OptimizerHint): string[] | undefined {
  if (hint.name !== 'JOIN_PREFIX') return undefined;
  return hint.tables.map(t => t.table);
}

// Negative: JOIN_PREFIX has tables, not indexes.
// @ts-expect-error JOIN_PREFIX has no indexes
export const joinWithIndexes: OptimizerHint = { name: 'JOIN_PREFIX', tables: [], indexes: [] };

// Negative: MAX_EXECUTION_TIME takes a numeric value, not a string.
// @ts-expect-error MAX_EXECUTION_TIME value must be a number
export const maxExecString: OptimizerHint = { name: 'MAX_EXECUTION_TIME', value: '500' };

// Negative: the legacy raw shape is not a hint.
// @ts-expect-error legacy raw args shape is not allowed
export const legacyHint: OptimizerHint = { name: 'QB_NAME', args: 'x' };

// Negative: QB_NAME requires queryBlock.
// @ts-expect-error QB_NAME requires queryBlock
export const qbMissing: OptimizerHint = { name: 'QB_NAME' };

// Negative: an unknown hint name is not in the union.
// @ts-expect-error unknown hint name
export const unknownName: OptimizerHint = { name: 'NOT_A_HINT', queryBlock: 'a' };

// Negative: names are the uppercase literals only.
// @ts-expect-error lowercase name is not a literal member
export const lowerName: OptimizerHint = { name: 'qb_name', queryBlock: 'a' };

// Negative: SUBQUERY takes one of the two strategy keywords.
// @ts-expect-error SUBQUERY strategy must be INTOEXISTS or MATERIALIZATION
export const badSubquery: OptimizerHint = { name: 'SUBQUERY', strategy: 'LOOSESCAN' };
