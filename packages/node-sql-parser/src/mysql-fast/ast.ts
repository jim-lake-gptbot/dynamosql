import type { Binary, Unary, Column, Function as FunctionAst } from '../../types/mysql'
import type { NumericLiteral } from './number'
import type { DeclineInfo } from './scanner'

// Returned by every method that declines. Null is a valid AST value (NULL
// literal), so a separate sentinel keeps "declined" distinct from "null".
export const NO_MATCH: unique symbol = Symbol('mysql-fast:no-match')
export type NoMatch = typeof NO_MATCH

export interface ColumnNode {
  expr: Expr
  as: string | null
}

export interface BinaryNode {
  type: 'binary_expr'
  operator: string
  left: Expr
  right: Expr
  parentheses?: boolean
}

// Compile-time shape checks against types/mysql.d.ts. Each line fails tsc when a
// node interface drifts from the published AST type it must satisfy.
type Assignable<Node, Target> = Node extends Target ? true : never
// Operand width is covered by the runtime guard in the differential, so these checks
// compare every field except the operands.
const assertBinary: Assignable<Omit<BinaryNode, 'left' | 'right'>, Omit<Binary, 'left' | 'right'>> = true
const assertUnary: Assignable<Omit<UnaryNode, 'expr'>, Omit<Unary, 'expr'>> = true
const assertColumn: Assignable<Omit<ColumnNode, 'expr'>, Omit<Column, 'expr'>> = true
const assertFunction: Assignable<Omit<FunctionNode, 'name' | 'args'>, Omit<FunctionAst, 'name' | 'args'>> = true
export const shapeChecks = [assertBinary, assertUnary, assertColumn, assertFunction]

export interface UnaryNode {
  type: 'unary_expr'
  operator: string
  expr: Expr
  parentheses?: boolean
}

export interface StringNode {
  type: 'single_quote_string'
  value: string
  parentheses?: boolean
}

export interface BoolNode {
  type: 'bool'
  value: boolean
  parentheses?: boolean
}

export interface NullNode {
  type: 'null'
  value: null
  parentheses?: boolean
}

export interface FunctionNode {
  type: 'function'
  name: { name: Array<{ type: 'default', value: string }> }
  args: { type: 'expr_list', value: Expr[] }
  over: null
  parentheses?: boolean
}

// Peggy's column_ref. Two-part names have no `db` key. A backtick part is an object,
// as the grammar returns it, and an unquoted part is a plain string.
export interface ColumnRefNode {
  type: 'column_ref'
  db?: string | QuotedPart
  table: string | QuotedPart | null
  column: string
  collate?: null
  parentheses?: boolean
}

export interface QuotedPart {
  type: 'backticks_quote_string'
  value: string
}

export type Expr =
  | ColumnRefNode
  | BinaryNode
  | UnaryNode
  | StringNode
  | BoolNode
  | NullNode
  | FunctionNode
  | NumericLiteral

export type ExprResult = Expr | NoMatch

export type ColumnListEntry = string

// Peggy's group_by_clause: { columns, modifiers: [wr] }. wr is the fixed origin for WITH ROLLUP, or null.
export type GroupByModifier = { type: 'origin'; value: 'with rollup' } | null

export interface GroupByNode {
  columns: Expr[]
  modifiers: [GroupByModifier]
}

// Peggy's order_by_element: { expr, type }. type is the uppercase keyword, or null when absent.
export interface OrderByItem {
  expr: Expr
  type: 'ASC' | 'DESC' | null
}

// Peggy's limit_clause: seperator is '' for one value, ',' for `n,m`, or 'offset' for `n OFFSET m`.
export type LimitSeparator = '' | ',' | 'offset'

export interface LimitNode {
  seperator: LimitSeparator
  value: Expr[]
}

// The set quantifier as Peggy stores it: the uppercase keyword, or null when absent.
export type SelectDistinct = 'DISTINCT' | 'DISTINCTROW' | 'ALL' | null

export interface SelectParse {
  distinct: SelectDistinct
  columns: ColumnNode[]
  from: FromNode[] | null
  where: Expr | null
  groupby: GroupByNode | null
  having: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
  columnList: ColumnListEntry[]
  tableList: string[]
}

// Peggy's base table reference: `{ db, table, as }`. db is null when the name is undotted.
export interface FromNode {
  db: string | null
  table: string
  as: string | null
}

export interface SelectDecline {
  decline: DeclineInfo | null
}

export function quotedOrPlain(part: { text: string, quoted: boolean }): string | QuotedPart {
  return part.quoted ? { type: 'backticks_quote_string', value: part.text } : part.text
}

export function binaryNode(operator: string, left: Expr, right: Expr): BinaryNode {
  return { type: 'binary_expr', operator, left, right }
}

export function unaryNode(operator: string, expr: Expr): UnaryNode {
  return { type: 'unary_expr', operator, expr }
}
