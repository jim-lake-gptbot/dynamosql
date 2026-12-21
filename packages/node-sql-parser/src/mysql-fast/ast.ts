import type { Binary, Unary, Column, Function as FunctionAst, Var } from '../../types/mysql'
import type { NumericLiteral } from './number'
import type { DeclineInfo } from './scanner'
import type { CreateNode } from './create-table'
import type { SelectOptionWord } from './constants'
import type { OptimizerHintItem } from './hints'

// Returned by every method that declines. Null is a valid AST value (NULL
// literal), so a separate sentinel keeps "declined" distinct from "null".
export const NO_MATCH: unique symbol = Symbol('mysql-fast:no-match')
// Returned by the AST-only route when it cannot answer. The caller then reruns the full fast
// parser on the original input, so the AST-only route never decides a decline by itself.
export const RESTART: unique symbol = Symbol('mysql-fast:restart')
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

// `COLLATE name` after an operand, as Peggy's collate_expr gives it. The name is the bare word as typed.
export interface CollateNode {
  type: 'collate'
  keyword: 'collate'
  collate: { name: string, symbol: null }
}

export interface StringNode {
  type: 'single_quote_string'
  value: string
  // Set only when COLLATE follows the literal. Peggy keeps it under `suffix`.
  suffix?: { collate: CollateNode }
  parentheses?: boolean
}

// A double-quoted literal. The value is the raw text between the quotes, as Peggy keeps it.
export interface DoubleQuoteStringNode {
  type: 'double_quote_string'
  value: string
  suffix?: { collate: CollateNode }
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
  collate?: CollateNode | null
  parentheses?: boolean
  // Set only when `column` is `*` from a backtick-quoted name, such as `` `*` ``. An unquoted
  // wildcard never reaches this type.
  quoted_star?: true
}

export interface QuotedPart {
  type: 'backticks_quote_string'
  value: string
}

// Peggy's origin node: a `?` marker, DEFAULT, UNKNOWN, FROM, or a keyword kept as its source text.
export interface OriginNode {
  type: 'origin'
  value: string
  parentheses?: boolean
}

// The `*` argument of COUNT(*) and similar aggregates.
export interface StarNode {
  type: 'star'
  value: '*'
  parentheses?: boolean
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
  | OriginNode
  | StarNode

export type ExprResult = Expr | NoMatch

// Public columnList entry: `action::qualifier::column` as the grammar writes it. An unqualified
// reference uses `null` as its qualifier. Built only at the public boundary (serializeColumnList).
export type ColumnListEntry = string

// Separator between the parts of an internal column entry (`action QSEP qualifier QSEP column`).
// A literal U+0000 in data (a string value, a name, a qualifier) is written as NUL + 'n' by escData.
// So a NUL in an entry is always followed by 'n' (data) or 's' (separator), and splitting is unambiguous.
// Only the public boundary turns entries back into `::`.
export const QSEP = '\u0000s'
const DATA_NUL = '\u0000n'

// Encodes arbitrary data for use inside an internal entry. Every producer wraps each data part.
export function escData(text: string): string {
  return text.split('\u0000').join(DATA_NUL)
}

// Reverses escData. Consumers use it before comparing a qualifier with a raw table or alias name.
export function unescData(text: string): string {
  return text.split(DATA_NUL).join('\u0000')
}

// The public columnList for internal entries. Each entry's QSEP parts are unescaped and joined with `::`,
// duplicates by joined text are dropped, and the first occurrence keeps its place, as the grammar's Set does.
export function publicColumnList(list: readonly string[]): ColumnListEntry[] {
  const seen = new Set<string>()
  const out: ColumnListEntry[] = []
  for (const entry of list) {
    const text = entry.split(QSEP).map(unescData).join('::')
    if (!seen.has(text)) {
      seen.add(text)
      out.push(text)
    }
  }
  return out
}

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

// The WINDOW clause: WINDOW name AS (spec) [, name AS (spec)]. Each spec is the window_specification
// object that an inline OVER (...) also uses.
export interface WindowClause {
  keyword: 'window'
  type: 'window'
  expr: Array<{ name: string, as_window_specification: Record<string, unknown> }>
}

// The clauses of one select. The top-level result and a derived table's inner select share it.
// `next` is set on each branch of a top-level UNION chain, pointing at the following branch.
export interface SelectBody {
  distinct: SelectDistinct
  columns: ColumnNode[]
  from: FromItem[] | null
  where: Expr | null
  groupby: GroupByNode | null
  having: Expr | null
  // The WINDOW clause, when the select has one. Peggy records it after having.
  window?: WindowClause | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
  // The locking clause text (FOR UPDATE, FOR SHARE, LOCK IN SHARE MODE), or null when absent.
  locking_read?: string | null
  // Set when the select has INTO @var, at the position Peggy records for it.
  into?: SelectInto
  // Leading query options (SQL_NO_CACHE, HIGH_PRIORITY, ...) in source order. Absent or empty means none.
  options?: SelectOptionWord[]
  // The `/*+ ... */` items after this block's SELECT. Absent when there are none.
  optimizer_hints?: OptimizerHintItem[]
  next?: SelectLink
}

// SELECT ... INTO @var [, @var] or SELECT ... INTO OUTFILE | DUMPFILE 'path'. `position` is where the
// INTO clause sat: after the columns (column), directly after FROM (from), or after any later clause (end).
export type SelectInto = SelectIntoVars | SelectIntoFile

export interface SelectIntoVars {
  keyword: 'var'
  type: 'into'
  expr: Expr[]
  position: 'column' | 'from' | 'end'
}

// The file form. The path is one quoted literal, as Peggy keeps it under `expr`.
export interface SelectIntoFile {
  keyword: 'OUTFILE' | 'DUMPFILE'
  type: 'into'
  expr: StringNode | DoubleQuoteStringNode
  position: 'column' | 'from' | 'end'
}

// The set operator that joins a branch to the next one. The spelling is Peggy's set_op value.
export type SetOp = 'union' | 'union all' | 'union distinct' | 'intersect' | 'except'

export interface SelectLink {
  op: SetOp
  body: SelectBody
}

export interface SelectParse extends SelectBody {
  columnList: ColumnListEntry[]
  tableList: string[]
  // The WITH clause's CTEs, in source order. Absent when the statement has no WITH.
  with?: CteNode[]
}

// One common table expression, `name [(cols)] AS (SELECT ...)`. Peggy's shape: `name` is a default
// name object, `stmt.ast` is the CTE's select, and `columns` is the column list or null.
export interface CteNode {
  name: { type: 'default', value: string }
  stmt: { ast: SelectAst }
  columns: ColumnRefNode[] | null
  // Set only on the first CTE of a WITH RECURSIVE clause. Peggy adds it after columns.
  recursive?: true
}

// Peggy's select node. Keys are in the grammar's order.
export interface SelectAst {
  with: CteNode[] | null
  type: 'select'
  options: SelectOptionWord[] | null
  distinct: SelectDistinct
  columns: ColumnNode[]
  into: SelectInto | { position: null }
  // A bare group is the sole leading join group. A list holds the other FROM shapes.
  from: FromItem[] | GroupNode | null
  where: Expr | null
  groupby: GroupByNode | null
  having: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
  locking_read: string | null
  window: WindowClause | null
  collate: null
  // Set only when the block has optimizer hints. Peggy adds it after collate.
  optimizer_hints?: OptimizerHintItem[]
  // Set only on a select inside CREATE TABLE t (SELECT ...). Peggy adds it as the last key.
  parentheses_symbol?: true
  // Set on each branch of a UNION chain, after collate. `_next` is the following branch and
  // `set_op` joins this branch to it.
  _next?: SelectAst
  set_op?: SetOp
}

// A FROM list that is one parenthesized join group, with its trailing joins. The ODBC `{ OJ }` group
// keeps the list form, as before. Peggy's `from` is the group object itself.
function soleLeadingGroup(from: FromItem[] | null): FromItem[] | GroupNode | null {
  if (from === null || from.length !== 1) return from
  const only = from[0]
  return isGroup(only) && only.parentheses !== undefined ? only : from
}

export function selectAst(parsed: SelectBody & { with?: CteNode[] }): SelectAst {
  if (parsed.optimizer_hints !== undefined) return selectAstWithHints(parsed, parsed.optimizer_hints)
  return {
    with         : parsed.with ?? null,
    type         : 'select',
    options      : parsed.options && parsed.options.length > 0 ? parsed.options : null,
    distinct     : parsed.distinct,
    columns      : parsed.columns,
    into         : parsed.into ?? { position: null },
    // Peggy gives a sole leading join group as a bare object, not as a one-item list.
    from         : soleLeadingGroup(parsed.from),
    where        : parsed.where,
    groupby      : parsed.groupby,
    having       : parsed.having,
    orderby      : parsed.orderby,
    limit        : parsed.limit,
    locking_read : parsed.locking_read ?? null,
    window       : parsed.window ?? null,
    collate      : null,
    ...(parsed.next ? { _next: selectAst(parsed.next.body), set_op: parsed.next.op } : {}),
  }
}

// selectAst for a block with hints, with optimizer_hints placed after collate as Peggy places it.
function selectAstWithHints(parsed: SelectBody & { with?: CteNode[] }, hints: OptimizerHintItem[]): SelectAst {
  const { optimizer_hints: _hints, next, ...rest } = parsed
  const base = selectAst(rest)
  const ast: SelectAst = { ...base, optimizer_hints: hints }
  if (next) {
    ast._next = selectAst(next.body)
    ast.set_op = next.op
  }
  return ast
}

// Derived table `(SELECT ...) alias`. It is the sole FROM item, or a JOIN operand with `join`
// and `on` set as for a base table. Peggy gives the inner select's AST and parentheses true, with
// the alias in `as`. The inner select's table names are not on the node. select.ts keeps them.
export interface DerivedNode {
  expr: {
    ast: SelectAst
    parentheses: true
  }
  as: string
  // Column alias list, `AS alias (c1, ..., cn)`. Set only on a sole derived FROM item that has one.
  column_aliases?: string[]
  // Set on a LATERAL derived table. Peggy keeps it after the alias and before the join keys.
  prefix?: 'LATERAL'
  join?: JoinKeyword
  on?: Expr | null
}

// A parenthesized join group used as a JOIN operand, `join_op (tbl [join_op tbl ...]) [ON expr | USING (cols)]`.
// Peggy's shape: `expr` holds the group's members in source order, then `parentheses`, then `joins`
// (always empty here), then the outer join keyword and its ON or USING. A member is a plain table
// or a nested group. The plain tables have no aliases, and the group has no derived tables. A
// nested group that opens the list has no `join` key, as the first table of a group has none.
export interface GroupNode {
  expr: Array<FromNode | GroupNode>
  // Set on an ODBC `{ OJ ... }` group in place of `parentheses` and `joins`. It is the only key
  // that tells the two apart, and it follows `expr` in the baseline AST.
  parentheses?: { length: 1 }
  odbc_outer_join?: true
  // Trailing plain-table joins of a leading group, `(a JOIN b ...) JOIN c ...`. Empty when none follow.
  joins?: FromNode[]
  join?: JoinKeyword
  on?: Expr | null
  using?: UsingColumn[]
}

// JSON_TABLE as a FROM item. Peggy's `expr` is the json_table node itself, and `as` is the alias.
// Joined, it also has `join` and `on`, in that order, as the derived operand does.
export interface JsonTableNode {
  expr: {
    type: 'json_table'
    json: Expr
    path: JsonPath
    columns: JsonTableColumn[]
  }
  as: string
  join?: JoinKeyword
  on?: Expr
}

// A quoted string used as a JSON_TABLE document, path or DEFAULT value. Peggy keeps the quote style.
export type JsonPath = { type: 'single_quote_string' | 'double_quote_string', value: string }

// ON EMPTY or ON ERROR. ERROR and NULL carry no value. DEFAULT carries a single-quoted string.
export type JsonOnClause =
  | { type: 'on empty' | 'on error', behavior: 'ERROR' | 'NULL', value: null }
  | { type: 'on empty' | 'on error', behavior: 'DEFAULT', value: { type: 'single_quote_string', value: string } }

// A column of JSON_TABLE. `name FOR ORDINALITY` is the ordinality form. `NESTED PATH 'p' COLUMNS (...)`
// is the nested form. `name type [EXISTS] PATH 'p'` with optional ON EMPTY and ON ERROR is the column.
export type JsonTableColumn =
  | { type: 'ordinality', name: string }
  | { type: 'nested', path: JsonPath, columns: JsonTableColumn[] }
  | {
    type: 'column'
    name: string
    // INT, VARCHAR(n), JSON and DATE are built here. Other JSON_TABLE_SHAPED_TYPES come from the
    // CREATE TABLE type parser (parseTypeKeyword), which returns its generic node shape.
    datatype:
      | { dataType: 'INT', suffix: [] }
      | { dataType: 'VARCHAR', length: number, parentheses: true, suffix: null }
      | { dataType: 'JSON' }
      | { dataType: 'DATE' }
      | CreateNode
    exists: boolean
    path: JsonPath
    on_empty: JsonOnClause | null
    on_error: JsonOnClause | null
  }

// The bare `FROM DUAL` source. Peggy emits only the type, with no table name, so it is never
// a plain table and contributes nothing to tableList.
export interface DualNode {
  type: 'dual'
}

export type FromItem = FromNode | DerivedNode | GroupNode | JsonTableNode | DualNode

export function isDual(item: FromItem): item is DualNode {
  return 'type' in item && item.type === 'dual'
}

export function isJsonTable(item: FromItem): item is JsonTableNode {
  return 'expr' in item && !Array.isArray(item.expr) && 'type' in item.expr && item.expr.type === 'json_table'
}

// A derived table has an object `expr` with no `type`. A join group has an array `expr`.
export function isDerived(item: FromItem): item is DerivedNode {
  return 'expr' in item && !Array.isArray(item.expr) && !('type' in item.expr)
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
  // Partition names from `PARTITION (p0, ...)`, set only when the clause is present. Peggy keeps
  // them as bare names, without backticks.
  partition?: string[]
  index_hints?: IndexHint[]
  join?: JoinKeyword
  on?: Expr | null
  using?: UsingColumn[]
}

// One `USE | IGNORE | FORCE INDEX | KEY [FOR JOIN | ORDER BY | GROUP BY] (names)` hint. Index names
// are stored without backticks, with doubled backticks reduced to one.
export interface IndexHint {
  action: 'USE' | 'IGNORE' | 'FORCE'
  type: 'INDEX' | 'KEY'
  for: 'JOIN' | 'ORDER BY' | 'GROUP BY' | null
  indexes: string[]
}

export type JoinKeyword = 'INNER JOIN' | 'LEFT JOIN' | 'RIGHT JOIN' | 'CROSS JOIN' | 'NATURAL JOIN' | 'NATURAL LEFT JOIN' | 'NATURAL RIGHT JOIN' | 'STRAIGHT_JOIN'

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
