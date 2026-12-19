import type { Select, ValueExpr, LikeEscape, NestedQueryAst, Binary } from './mysql';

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
