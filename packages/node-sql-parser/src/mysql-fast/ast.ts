import type { Binary, Unary, Column, Function as FunctionAst, Var } from '../../types/mysql'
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
const assertVar: Assignable<VarNode, Var> = true
export const shapeChecks = [assertBinary, assertUnary, assertColumn, assertFunction, assertVar]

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

// A double-quoted literal. The value is the raw text between the quotes, as Peggy keeps it.
export interface DoubleQuoteStringNode {
  type: 'double_quote_string'
  value: string
  parentheses?: boolean
}

// A user or system variable: `@name` or `@@name`, with the dotted members. Peggy's var node.
export interface VarNode {
  type: 'var'
  name: string
  members: string[]
  prefix: '@' | '@@'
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
  | DoubleQuoteStringNode
  | VarNode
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

// The clauses of one select. The top-level result and a derived table's inner select share it.
export interface SelectBody {
  distinct: SelectDistinct
  columns: ColumnNode[]
  from: FromItem[] | null
  where: Expr | null
  groupby: GroupByNode | null
  having: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
}

export interface SelectParse extends SelectBody {
  columnList: ColumnListEntry[]
  tableList: string[]
}

// Peggy's select node. Keys are in the grammar's order.
export interface SelectAst {
  with: null
  type: 'select'
  options: null
  distinct: SelectDistinct
  columns: ColumnNode[]
  into: { position: null }
  from: FromItem[] | null
  where: Expr | null
  groupby: GroupByNode | null
  having: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
  locking_read: null
  window: null
  collate: null
  // Set only on a select inside CREATE TABLE t (SELECT ...). Peggy adds it as the last key.
  parentheses_symbol?: true
}

export function selectAst(parsed: SelectBody): SelectAst {
  return {
    with         : null,
    type         : 'select',
    options      : null,
    distinct     : parsed.distinct,
    columns      : parsed.columns,
    into         : { position: null },
    from         : parsed.from,
    where        : parsed.where,
    groupby      : parsed.groupby,
    having       : parsed.having,
    orderby      : parsed.orderby,
    limit        : parsed.limit,
    locking_read : null,
    window       : null,
    collate      : null,
  }
}

// Derived table `(SELECT ...) alias`. It is the sole FROM item, or a JOIN operand with `join`
// and `on` set as for a base table. Peggy gives the inner select's lists, its AST, and
// parentheses true, with the alias in `as`.
export interface DerivedNode {
  expr: {
    tableList: string[]
    columnList: ColumnListEntry[]
    ast: SelectAst
    parentheses: true
  }
  as: string
  join?: JoinKeyword
  on?: Expr | null
}

// A parenthesized join group used as a JOIN operand, `join_op (tbl [join_op tbl ...]) [ON expr | USING (cols)]`.
// Peggy's shape: `expr` holds the group's tables in source order, then `parentheses`, then `joins`
// (always empty here), then the outer join keyword and its ON or USING. The tables are plain: no
// aliases, no nested groups and no derived tables.
export interface GroupNode {
  expr: FromNode[]
  parentheses: { length: 1 }
  joins: []
  join: JoinKeyword
  on?: Expr | null
  using?: UsingColumn[]
}

export type FromItem = FromNode | DerivedNode | GroupNode

// A derived table has an object `expr`. A join group has an array `expr`.
export function isDerived(item: FromItem): item is DerivedNode {
  return 'expr' in item && !Array.isArray(item.expr)
}

export function isGroup(item: FromItem): item is GroupNode {
  return 'expr' in item && Array.isArray(item.expr)
}

// Peggy's base table reference: `{ db, table, as }`. db is null when the name is undotted.
// A joined table also has `join`, then `on` (ON clause or null) or `using` (column list).
// Keys appear in the same order the grammar sets them.
export interface FromNode {
  db: string | null
  table: string
  as: string | null
  join?: JoinKeyword
  on?: Expr | null
  using?: UsingColumn[]
}

export type JoinKeyword = 'INNER JOIN' | 'LEFT JOIN' | 'RIGHT JOIN' | 'CROSS JOIN'

export interface UsingColumn {
  type: 'default' | 'backticks_quote_string'
  value: string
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
