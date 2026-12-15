import { NO_MATCH, isDerived, isGroup, selectAst } from './ast'
import type {
  ColumnNode, ColumnRefNode, DerivedNode, ExprResult, Expr, FromItem, FromNode, GroupByModifier, GroupByNode, GroupNode, JoinKeyword,
  LimitNode, LimitSeparator, NoMatch, OrderByItem, SelectBody, SelectDecline, SelectDistinct, SelectParse,
  ColumnListEntry, UsingColumn,
} from './ast'
import { ParseContext } from './context'
import { TokenStream, isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { isDualPrefix } from './insert'
import { numericLiteral } from './number'
import { SELECT_OPTION_WORDS, OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import type { Token } from './scanner'

// Select-level grammar: the projection list, aliases, FROM and table references, the
// WHERE, GROUP BY, HAVING, ORDER BY and LIMIT clauses, and the final column-list and
// table-list metadata. This module owns the per-call parser class.

type AliasResult = string | null | NoMatch

// Deepest derived-table nesting the fast path handles. Each level is a wrapper with its own
// tableList and columnList. Peggy's output was checked for up to three wrappers.
const MAX_DERIVED_DEPTH = 3

const SELECT_QUANTIFIERS: ReadonlySet<string> = new Set(['DISTINCT', 'DISTINCTROW', 'ALL'])

// Per-call parser for one SELECT statement. The expression grammar lives in expressions.ts
// and functions.ts, and reaches this class only through the abstract parseExpr. A derived
// table's inner select uses a second instance on the same stream, with the outer column list
// copied in as its starting list.
class FastSelectParser extends ParseContext {
  // Count of derived JOIN operands seen in this select's FROM list (per instance, not shared).
  derivedJoinCount = 0
  // Number of derived tables that enclose this select. The outermost select has 0.
  derivedDepth = 0
  // True when this select is the inner select of a derived JOIN operand. Such a select may not
  // hold a derived table of its own.
  joinOperand = false

  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSelect(inDerived = false, parenClose = false): SelectBody | SelectParse | NoMatch {
    return parseSelectStatement(this, inDerived, parenClose)
  }
}

// expr_list for GROUP BY: expr (',' expr)*, returned as a plain array.
function parseExprArray(p: ParseContext): Expr[] | NoMatch {
  const values: Expr[] = []
  for (;;) {
    const value = p.parseExpr()
    if (value === NO_MATCH) return NO_MATCH
    values.push(value)
    if (!isOp(p.current(), ',')) return values
    p.index += 1
  }
}

// where_clause: or_and_where_expr. The grammar's tail only ever sees a comma, because every
// AND, OR, XOR, && and || is consumed inside expr. A comma list becomes an expr_list.
export function parseWhere(p: ParseContext): ExprResult {
  const first = p.parseExpr()
  if (first === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ',')) return first
  const values: Expr[] = [first]
  while (isOp(p.current(), ',')) {
    p.index += 1
    const value = p.parseExpr()
    if (value === NO_MATCH) return NO_MATCH
    values.push(value)
  }
  return { type: 'expr_list', value: values } as unknown as Expr
}

// number_or_param for LIMIT, restricted to plain numbers. A sign counts only when it touches
// the digits, as in `-1`. `- 1` declines because Peggy rejects it. `?` and other forms decline.
function parseLimitNumber(p: ParseContext): Expr | NoMatch {
  const token = p.current()
  if (token && (isOp(token, '-') || isOp(token, '+'))) {
    const next = p.peekAt(1)
    if (next && next.kind === 'number' && next.pos === token.end && next.parts.intDigits !== '') {
      p.index += 2
      return numericLiteral(token.text, next.parts)
    }
    return p.fail('limit-value', token)
  }
  if (token && token.kind === 'number' && token.parts.intDigits !== '') {
    p.index += 1
    return numericLiteral('', token.parts)
  }
  return p.fail('limit-value', token)
}

// ORDER BY items: expr [ASC | DESC], comma-separated. Returns null when the clause is absent.
// The caller has not consumed ORDER BY yet.
export function parseOrderByClause(p: ParseContext): OrderByItem[] | null | NoMatch {
  if (!isWord(p.current(), 'ORDER') || !isWord(p.peekAt(1), 'BY')) return null
  p.index += 2
  const orderby: OrderByItem[] = []
  for (;;) {
    const expr = p.parseExpr()
    if (expr === NO_MATCH) return NO_MATCH
    let direction: 'ASC' | 'DESC' | null = null
    const keyword = p.current()
    if (isWord(keyword, 'ASC') || isWord(keyword, 'DESC')) {
      direction = keyword.upper as 'ASC' | 'DESC'
      p.index += 1
    }
    orderby.push({ expr, type: direction })
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  return orderby
}

// LIMIT n [, m] or LIMIT n OFFSET m. Returns null when the clause is absent.
export function parseLimitClause(p: ParseContext): LimitNode | null | NoMatch {
  if (!isWord(p.current(), 'LIMIT')) return null
  p.index += 1
  const first = parseLimitNumber(p)
  if (first === NO_MATCH) return NO_MATCH
  const values: Expr[] = [first]
  let separator: LimitSeparator = ''
  if (isOp(p.current(), ',')) {
    separator = ','
  } else if (isWord(p.current(), 'OFFSET')) {
    separator = 'offset'
  }
  if (separator !== '') {
    p.index += 1
    const second = parseLimitNumber(p)
    if (second === NO_MATCH) return NO_MATCH
    values.push(second)
  }
  return { seperator: separator, value: values }
}

// alias_clause. Returns NO_MATCH when the alias is outside the subset, null when
// there is no alias, and the alias text otherwise.
export function parseAlias(p: ParseContext): AliasResult {
  const token = p.current()
  if (token?.kind === 'word' && token.upper === 'AS') {
    const name = p.peekAt(1)
    if (name?.kind === 'qident') {
      p.index += 2
      return name.value
    }
    if (!name || name.kind !== 'word') return p.fail('alias', token)
    // The grammar throws on a reserved word after AS, so that input must fall back.
    if (RESERVED_WORDS.has(name.upper)) return p.fail('reserved-alias', name)
    p.index += 2
    return name.text
  }
  if (token?.kind === 'qident') {
    p.index += 1
    return token.value
  }
  if (token && token.kind === 'word') {
    if (RESERVED_WORDS.has(token.upper)) return null
    p.index += 1
    return token.text
  }
  return null
}

// Star item: `*`, `tbl.*`, `db.tbl.*`. Returns null when the item is not a star.
// The column list entry is `select::<table>::(.*)` with the table or db and table as
// written. A star with no table records `select::null::(.*)`.
function parseStarItem(p: ParseContext): ColumnNode | NoMatch | null {
  const first = p.current()
  if (first?.kind === 'op' && first.text === '*') {
    p.index += 1
    p.addColumnEntry('select::null::(.*)')
    return { expr: { type: 'column_ref', table: null, column: '*' } as ColumnRefNode, as: null }
  }
  if (!first || (first.kind !== 'word' && first.kind !== 'qident')) return null
  // Look ahead: parts separated by dots, the last being `*`.
  const parts: Array<{ text: string, quoted: boolean }> = []
  let index = p.index
  for (;;) {
    const part = p.tokenAt(index)
    if (!part) return null
    if (part.kind === 'word') {
      if (parts.length === 0 && RESERVED_WORDS.has(part.upper)) return null
      parts.push({ text: part.text, quoted: false })
    } else if (part.kind === 'qident') {
      parts.push({ text: part.value, quoted: true })
    } else {
      return null
    }
    index += 1
    if (!isOp(p.tokenAt(index), '.')) return null
    index += 1
    if (isOp(p.tokenAt(index), '*')) {
      index += 1
      break
    }
    if (parts.length === 2) return null
  }
  p.index = index
  if (parts.length === 1) {
    p.addColumnEntry(`select::${parts[0].text}::(.*)`)
    return { expr: { type: 'column_ref', table: parts[0].text, column: '*' } as ColumnRefNode, as: null }
  }
  p.addColumnEntry(`select::${parts[0].text}::${parts[1].text}::(.*)`)
  return { expr: { type: 'column_ref', db: parts[0].text, table: parts[1].text, column: '*' } as ColumnRefNode, as: null }
}

// column_list_item: a star item, or an expr followed by an optional alias.
function parseItem(p: ParseContext): ColumnNode | NoMatch {
  const star = parseStarItem(p)
  if (star !== null) return star
  const expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (expr.type === 'single_quote_string' || expr.type === 'double_quote_string') {
    p.addColumnEntry(`select::null::${expr.value}`)
  }
  return { expr, as: alias }
}

// Keywords that may follow the FROM list. Each one starts a clause that parseSelect handles.
function isSelectTail(token: Token | undefined): boolean {
  return isWord(token, 'GROUP') || isWord(token, 'HAVING') || isWord(token, 'ORDER') || isWord(token, 'LIMIT')
}

// One table reference: `[db.]table [[AS] alias]`. Each name is a bare word or a backtick
// identifier. Returns NO_MATCH for anything else, including PARTITION, index hints, and
// a dual or parenthesized source.
function parseTableRef(p: ParseContext): FromNode | NoMatch {
  const first = p.current()
  if (!first || (first.kind !== 'word' && first.kind !== 'qident')) return p.fail('table-ref', first)
  if (first.kind === 'word' && RESERVED_WORDS.has(first.upper)) return p.fail('reserved-word', first)
  if (isDualPrefix(first)) return p.fail('dual-prefix', first)
  const names: Array<{ text: string, quoted: boolean }> = []
  let index = p.index
  for (;;) {
    const part = p.tokenAt(index)
    if (!part) return p.fail('unexpected-end', null)
    if (part.kind === 'word') {
      if (RESERVED_WORDS.has(part.upper)) return p.fail('reserved-word', part)
      names.push({ text: part.text, quoted: false })
    } else if (part.kind === 'qident') {
      names.push({ text: part.value, quoted: true })
    } else {
      return p.fail('table-ref', part)
    }
    index += 1
    if (!isOp(p.tokenAt(index), '.')) break
    index += 1
    if (names.length === 2) return p.fail('table-ref', p.tokenAt(index))
  }
  p.index = index
  const table = names[names.length - 1].text
  const db = names.length === 2 ? names[0].text : null
  // The alias follows the same rules as a select-list alias.
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  return { db, table, as: alias }
}

// The join operator at the current position, with the number of tokens it spans, or null
// when no join starts here. NATURAL, STRAIGHT_JOIN and ODBC escapes are not matched, so
// they reach the trailing-token check and decline.
function joinOperatorAt(p: ParseContext): { join: JoinKeyword, width: number } | null {
  const token = p.current()
  if (!token || token.kind !== 'word') return null
  if (token.upper === 'JOIN') return { join: 'INNER JOIN', width: 1 }
  if (token.upper === 'INNER' && isWord(p.peekAt(1), 'JOIN')) return { join: 'INNER JOIN', width: 2 }
  if (token.upper === 'CROSS' && isWord(p.peekAt(1), 'JOIN')) return { join: 'CROSS JOIN', width: 2 }
  if (token.upper === 'LEFT' || token.upper === 'RIGHT') {
    const join: JoinKeyword = token.upper === 'LEFT' ? 'LEFT JOIN' : 'RIGHT JOIN'
    if (isWord(p.peekAt(1), 'JOIN')) return { join, width: 2 }
    if (isWord(p.peekAt(1), 'OUTER') && isWord(p.peekAt(2), 'JOIN')) return { join, width: 3 }
  }
  return null
}

// The ON or USING clause that follows a joined table or group, and the rules for it. A join
// without ON or USING is accepted only for INNER and CROSS, where the grammar gives `on: null`.
// LEFT and RIGHT need ON, and the grammar throws without it, so that input declines.
function attachJoinCondition(p: ParseContext, joined: FromNode | GroupNode, join: JoinKeyword): FromNode | GroupNode | NoMatch {
  if (isWord(p.current(), 'ON')) {
    p.index += 1
    const on = p.parseExpr()
    if (on === NO_MATCH) return NO_MATCH
    joined.on = on
    return joined
  }
  if (isWord(p.current(), 'USING')) {
    p.index += 1
    if (!isOp(p.current(), '(')) return p.fail('using', p.current())
    p.index += 1
    const columns: UsingColumn[] = []
    for (;;) {
      const token = p.current()
      if (token?.kind === 'word') {
        columns.push({ type: 'default', value: token.text })
      } else if (token?.kind === 'qident') {
        columns.push({ type: 'backticks_quote_string', value: token.value })
      } else {
        return p.fail('using', token)
      }
      p.index += 1
      if (isOp(p.current(), ')')) break
      if (!isOp(p.current(), ',')) return p.fail('using', p.current())
      p.index += 1
    }
    p.index += 1
    joined.using = columns
    return joined
  }
  if (join === 'LEFT JOIN' || join === 'RIGHT JOIN') return p.fail('join-needs-on', p.current())
  joined.on = null
  return joined
}

// One joined table: `join_op table_ref [ON expr | USING (cols)]`. The grammar produces the
// table's `{ db, table, as }` with `join` and either `on` or `using`.
// A derived operand `(SELECT ...) alias` takes the same ON rules, but declines with USING.
// A parenthesized group is a join group (see parseJoinGroup).
function parseJoin(p: FastSelectParser, join: JoinKeyword): FromItem | NoMatch {
  if (isOp(p.current(), '(')) {
    return isWord(p.peekAt(1), 'SELECT') ? parseJoinDerived(p, join) : parseJoinGroup(p, join)
  }
  const ref = parseTableRef(p)
  if (ref === NO_MATCH) return NO_MATCH
  return attachJoinCondition(p, { ...ref, join }, join)
}

// One plain table inside a join group. The group's tables take no alias, so an alias declines.
function parseGroupTable(p: ParseContext): FromNode | NoMatch {
  const ref = parseTableRef(p)
  if (ref === NO_MATCH) return NO_MATCH
  if (ref.as !== null) return p.fail('group-alias', p.current())
  return ref
}

// A parenthesized join group as a JOIN operand: `join_op (tbl [join_op tbl [ON | USING]] ...) [ON | USING]`.
// The group holds at least two plain tables, joined in source order by commas or join operators.
// A comma after a join without ON declines, as at the top level. Nested groups, derived tables
// inside the group, and a single table in parentheses decline. The group's own join keyword and
// ON or USING come after the closing parenthesis.
function parseJoinGroup(p: ParseContext, join: JoinKeyword): FromNode | GroupNode | NoMatch {
  p.index += 1
  const items: FromNode[] = []
  const first = parseGroupTable(p)
  if (first === NO_MATCH) return NO_MATCH
  items.push(first)
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator !== null) {
      p.index += operator.width
      const ref = parseGroupTable(p)
      if (ref === NO_MATCH) return NO_MATCH
      const joined = attachJoinCondition(p, { ...ref, join: operator.join }, operator.join)
      if (joined === NO_MATCH) return NO_MATCH
      items.push(joined as FromNode)
      continue
    }
    if (!isOp(p.current(), ',')) break
    const previous = items[items.length - 1]
    if (previous.join !== undefined && previous.on == null) return p.fail('join-comma', p.current())
    p.index += 1
    const ref = parseGroupTable(p)
    if (ref === NO_MATCH) return NO_MATCH
    items.push(ref)
  }
  if (!isOp(p.current(), ')')) return p.fail('group-close', p.current())
  // `(tb)` alone is a parenthesized table, which the grammar shapes differently. It declines.
  if (items.length < 2) return p.fail('group-single', p.current())
  p.index += 1
  const group: GroupNode = { expr: items, parentheses: { length: 1 }, joins: [], join }
  return attachJoinCondition(p, group, join) as GroupNode | NoMatch
}

// A derived JOIN operand: `join_op (SELECT ...) alias [ON expr]`. The alias is required.
// Peggy's JOIN rule for a parenthesized select requires the alias, and the grammar reads
// `on` after it. USING is not modeled for a derived operand, so it declines.
// LEFT and RIGHT need ON, as with a base table.
function parseJoinDerived(p: FastSelectParser, join: JoinKeyword): FromItem | NoMatch {
  const operand = parseDerivedOperand(p, true)
  if (operand === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.fail('derived-alias', p.current())
  // Peggy's wrapper tableList for a second derived operand also carries the first one's tables.
  // That shape is not modeled, so a second derived JOIN operand declines.
  if (p.derivedJoinCount > 0) return p.fail('derived-multiple', p.current())
  p.derivedJoinCount += 1
  const joined: DerivedNode = { expr: operand.expr, as: alias, join }
  if (isWord(p.current(), 'USING')) return p.fail('derived-using', p.current())
  if (isWord(p.current(), 'ON')) {
    p.index += 1
    const on = p.parseExpr()
    if (on === NO_MATCH) return NO_MATCH
    joined.on = on
    return joined
  }
  if (join === 'LEFT JOIN' || join === 'RIGHT JOIN') return p.fail('join-needs-on', p.current())
  joined.on = null
  return joined
}


// FROM list: comma-separated table references and joins. A join must follow a table
// reference directly. Anything else, including a comma after a join without ON, declines.
// A derived table is the sole FROM item (see parseDerived), or a JOIN operand (see parseJoin).
// A derived table after a comma, or first in a list with joins, declines.
function parseFrom(p: FastSelectParser, inDerived = false, parenClose = false): FromItem[] | NoMatch {
  if (isOp(p.current(), '(')) {
    // A derived table as the sole FROM item may nest inside another derived table, up to
    // MAX_DERIVED_DEPTH wrappers. It declines in a derived JOIN operand's inner select, in the
    // CREATE ... (SELECT ...) paren form, and at any deeper level. A derived table as one of
    // several FROM items declines (see the comma and join checks below).
    if (parenClose || p.joinOperand || p.derivedDepth + 1 > MAX_DERIVED_DEPTH) {
      return p.fail('derived-nested', p.current())
    }
    const derived = parseDerived(p)
    if (derived === NO_MATCH) return NO_MATCH
    // Inside a derived table, the closing parenthesis ends the enclosing select.
    if (!p.atEnd() && !isWord(p.current(), 'WHERE') && !isSelectTail(p.current()) && !(inDerived && isOp(p.current(), ')'))) {
      return p.fail('table-ref', p.current())
    }
    return [derived]
  }
  const closeAtParen = inDerived || parenClose
  const list: FromItem[] = []
  const first = parseTableRef(p)
  if (first === NO_MATCH) return NO_MATCH
  list.push(first)
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator !== null) {
      p.index += operator.width
      const joined = parseJoin(p, operator.join)
      if (joined === NO_MATCH) return NO_MATCH
      // A derived JOIN operand must be the last item. Peggy's wrapper columnList differs when
      // another join follows it, and that shape is not pinned.
      if (isDerived(joined) && (joinOperatorAt(p) !== null || isOp(p.current(), ','))) {
        return p.fail('derived-not-last', p.current())
      }
      // A derived operand after a join group is not pinned against the baseline.
      if (isDerived(joined) && isGroup(list[list.length - 1])) {
        return p.fail('derived-after-group', p.current())
      }
      list.push(joined)
      continue
    }
    if (!isOp(p.current(), ',')) break
    // The grammar nests a comma that follows a join without ON or with USING. Those cases
    // decline. A comma after a join with ON stays flat, and the grammar matches it.
    const previous = list[list.length - 1]
    if (previous.join !== undefined && previous.on == null) return p.fail('join-comma', p.current())
    p.index += 1
    if (isOp(p.current(), '(')) return p.fail('derived-comma', p.current())
    const ref = parseTableRef(p)
    if (ref === NO_MATCH) return NO_MATCH
    list.push(ref)
  }
  // After the list, only WHERE, a clause handled by parseSelect, or the end of the statement.
  // Inside a derived table the statement also ends at the closing parenthesis.
  const after = p.current()
  if (after !== undefined && !isWord(after, 'WHERE') && !isSelectTail(after) && !(closeAtParen && isOp(after, ')'))) {
    return p.fail('table-ref', after)
  }
  return list
}


// Derived table: `( SELECT ... ) [AS] alias`, the only FROM item. The inner select has no FROM
// joins, no comma list and no table aliases. Its FROM may be one derived table (see parseFrom),
// which nests up to MAX_DERIVED_DEPTH wrappers.
// Peggy shares one columnList across the outer and inner select. The inner select starts from
// the outer list, so outer entries seen so far appear in the inner columnList, as Peggy does.
// Entries that a later outer WHERE, ORDER BY or LIMIT adds stay out of the inner list.
// Anything the inner select does not model declines.
function parseDerived(p: FastSelectParser): FromItem | NoMatch {
  const derived = parseDerivedOperand(p)
  if (derived === NO_MATCH) return NO_MATCH
  // Peggy's alias is required here. A missing alias or a reserved-word alias declines.
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.fail('derived-alias', p.current())
  return { expr: derived.expr, as: alias }
}

// The parenthesized inner select of a derived table, from `(` through `)`. The outer parser
// is left on the token after `)`, where the alias starts. The result holds the inner
// select's tableList and columnList snapshot, as Peggy's wrapper shows them. The snapshot is
// taken when the inner select finishes, before the outer parser adds anything after it.
function parseDerivedOperand(p: FastSelectParser, joinOperand = false): { expr: DerivedNode['expr'] } | NoMatch {
  p.index += 1
  if (!isWord(p.current(), 'SELECT')) return p.fail('derived-not-select', p.current())
  const inner = new FastSelectParser(p.stream)
  inner.index = p.index
  inner.derivedDepth = p.derivedDepth + 1
  inner.joinOperand = joinOperand
  for (const entry of p.columnList) inner.addColumnEntry(entry)
  const body = inner.parseSelect(true)
  if (body === NO_MATCH) {
    if (!p.decline) p.decline = inner.decline
    return NO_MATCH
  }
  // The inner select leaves its position on the closing parenthesis. Consume it here so the
  // caller reads the token after the derived table.
  if (!isOp(inner.current(), ')')) return p.fail('derived-close', inner.current())
  inner.index += 1
  p.index = inner.index
  // Peggy's inner columnList is the list as it stands at the close of the derived table.
  // Outer WHERE, ORDER BY and LIMIT entries are added later, so they do not appear there.
  const innerColumnList = inner.columnList.slice()
  // The outer list continues with the inner entries, in the same order Peggy's one set uses.
  for (const entry of inner.columnList) p.addColumnEntry(entry)
  return {
    expr: {
      tableList: collectTables(body.from),
      columnList: innerColumnList,
      ast: selectAst(body),
      parentheses: true,
    },
  }
}

// select_stmt for the subset: SELECT, comma-separated items, an optional FROM list,
// then end of input. When inDerived is true, the select ends at its closing parenthesis.
// When parenClose is true, the select stops at a `)` that the caller reads, as in
// CREATE TABLE t (SELECT ...). The select then keeps its full result, including the alias rewrite.
function parseSelectStatement(p: FastSelectParser, inDerived = false, parenClose = false): SelectBody | SelectParse | NoMatch {
  if (!isWord(p.current(), 'SELECT')) return p.fail('not-select', p.current())
  p.index += 1
  // The set quantifier (DISTINCT, DISTINCTROW, ALL) is recorded as the uppercase keyword, the
  // same value the grammar's distinct action returns. Peggy reads it before the columns.
  let distinct: SelectDistinct = null
  const quantifier = p.current()
  if (quantifier?.kind === 'word' && SELECT_QUANTIFIERS.has(quantifier.upper)) {
    distinct = quantifier.upper as SelectDistinct
    p.index += 1
  }
  // Query options and modifiers (SQL_NO_CACHE, HIGH_PRIORITY, ...) sit between SELECT and the
  // columns. The fast path does not model them, and a column read would give a wrong AST.
  const headWord = p.current()
  if (headWord?.kind === 'word' && SELECT_OPTION_WORDS.has(headWord.upper)) {
    return p.fail('select-option', headWord)
  }
  const columns: ColumnNode[] = []
  for (;;) {
    const column = parseItem(p)
    if (column === NO_MATCH) return NO_MATCH
    columns.push(column)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  let from: FromItem[] | null = null
  if (isWord(p.current(), 'FROM')) {
    p.index += 1
    const parsed = parseFrom(p, inDerived, parenClose)
    if (parsed === NO_MATCH) return NO_MATCH
    from = parsed
  }
  let where: Expr | null = null
  if (isWord(p.current(), 'WHERE')) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    where = parsed
  }
  // The grammar order is group_by, having, order_by, then limit. Column references are
  // recorded in parse order, so this order also matches the grammar's columnList.
  let groupby: GroupByNode | null = null
  if (isWord(p.current(), 'GROUP') && isWord(p.peekAt(1), 'BY')) {
    p.index += 2
    const groupColumns = parseExprArray(p)
    if (groupColumns === NO_MATCH) return NO_MATCH
    // Peggy records WITH ROLLUP as one fixed origin value. Any other WITH falls through to the
    // trailing-token check.
    let modifier: GroupByModifier = null
    if (isWord(p.current(), 'WITH') && isWord(p.peekAt(1), 'ROLLUP')) {
      p.index += 2
      modifier = { type: 'origin', value: 'with rollup' }
    }
    groupby = { columns: groupColumns, modifiers: [modifier] }
  }
  let having: Expr | null = null
  if (isWord(p.current(), 'HAVING')) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    having = parsed
  }
  const orderby = parseOrderByClause(p)
  if (orderby === NO_MATCH) return NO_MATCH
  const limit = parseLimitClause(p)
  if (limit === NO_MATCH) return NO_MATCH
  if (inDerived) {
    // The inner select ends at its closing parenthesis. The outer parser checks what follows.
    if (!isOp(p.current(), ')')) return p.fail('derived-close', p.current())
    // The inner FROM must be one table: a plain table with no alias and no join, or one derived
    // table (nested). No comma list. Peggy's inner tableList and columnList would differ otherwise.
    if (from !== null) {
      const only = from[0]
      if (from.length !== 1 || isGroup(only) || (!isDerived(only) && (only.as !== null || only.join !== undefined))) {
        return p.fail('derived-inner-from', null)
      }
    }
    const hasStar = columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')
    if (hasStar && columns.length > 1) return p.fail('star-with-items', null)
    return { distinct, columns, from, where, groupby, having, orderby, limit }
  }
  if (parenClose) {
    if (!isOp(p.current(), ')')) return p.fail('paren-close', p.current())
  } else if (!p.atEnd()) {
    return p.fail('trailing-token', p.current())
  }
  // Peggy places a star entry after the other entries in columnList when it shares the list
  // (`SELECT *, a`). That order is not reproduced here, so a star with other items declines.
  const hasStar = columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')
  if (hasStar && columns.length > 1) return p.fail('star-with-items', null)
  const finalList = finishColumnList(p, from)
  if (finalList === NO_MATCH) return NO_MATCH
  return {
    distinct,
    columns,
    from,
    where,
    groupby,
    having,
    orderby,
    limit,
    columnList: finalList,
    tableList: collectTables(from),
  }
}

// Builds the final columnList the way the grammar does. Each FROM item records its real table
// name and alias. Each entry `select::<q>::<rest>` has its qualifier replaced by the real table
// name when q is an alias. The result keeps the first occurrence of each entry.
function finishColumnList(p: ParseContext, from: FromItem[] | null): ColumnListEntry[] | NoMatch {
  // A derived table has no real table name, and its alias never rewrites a qualifier here.
  // Qualified outer entries decline before this point, so the map can skip derived items.
  // The grammar's alias map is built from the table refs, so the map is built over the rest.
  // The grammar runs refreshColumnList once per table ref, after registering that ref.
  // Entries rewritten by an earlier refresh keep their real name, so a later duplicate
  // alias does not change them. Replay the same order here.
  // A name that maps to two different tables (for example `t1 AS x, x`) makes the grammar's
  // result depend on when each entry was added: entries from the select list are rewritten
  // at the table ref that registers the name, while later entries (WHERE, ...) see only the
  // final map. Only a map that never changes gives the same result either way, so such
  // input declines.
  const alias = new Map<string, string>()
  for (const item of from ?? []) {
    // A derived operand has no table name. Its alias maps to itself, so an outer qualifier
    // `x.col` keeps `x`, as Peggy's output shows. Any other FROM name that matches the alias
    // is a conflict, and it declines, because Peggy's rewrite depends on the order there.
    // A join group holds plain tables with no alias, and each maps to itself.
    const pairs: Array<[string, string]> = []
    if (isGroup(item)) {
      for (const inner of item.expr) pairs.push([inner.table, inner.table])
    } else if (isDerived(item)) {
      pairs.push([item.as, item.as])
    } else {
      pairs.push([item.table, item.table])
      if (item.as !== null) pairs.push([item.as, item.table])
    }
    for (const [key, table] of pairs) {
      const prior = alias.get(key)
      if (prior !== undefined && prior !== table) return p.fail('alias-conflict', null)
      alias.set(key, table)
    }
  }


  // Each entry is `action::qualifier::column`. Only the qualifier can change, so the entry is
  // reused as is unless the alias map rewrites it. entries stays free of duplicates, as the
  // grammar's Set is.
  const entries: ColumnListEntry[] = []
  for (const entry of p.columnList) {
    const first = entry.indexOf('::')
    const second = entry.indexOf('::', first + 2)
    const qualifier = entry.slice(first + 2, second)
    let rewritten = entry
    if (qualifier !== '') {
      // The grammar reads aliases from a plain object, so a qualifier that names an
      // Object.prototype member gets a prototype value there. Such input declines.
      if (OBJECT_PROTOTYPE_NAMES.has(qualifier)) return p.fail('prototype-name', null)
      const real = alias.get(qualifier)
      if (real !== undefined && real !== qualifier) {
        rewritten = `${entry.slice(0, first + 2)}${real}${entry.slice(second)}` as ColumnListEntry
      }
    }
    if (!entries.includes(rewritten)) entries.push(rewritten)
  }
  return entries
}

// tableList in the grammar is a Set of `select::<db or null>::<table>` strings. A derived
// table contributes the inner select's tables. Peggy's order puts every derived table's inner
// names first, in FROM order, and then the plain table names, also in FROM order.
function collectTables(from: FromItem[] | null): string[] {
  const set = new Set<string>()
  for (const item of from ?? []) {
    if (!isDerived(item)) continue
    for (const name of item.expr.tableList) set.add(name)
  }
  // A join group's tables are plain names, so they sit in FROM order with the plain tables.
  for (const item of from ?? []) {
    if (isDerived(item)) continue
    if (isGroup(item)) {
      for (const inner of item.expr) set.add(`select::${inner.db}::${inner.table}`)
    } else {
      set.add(`select::${item.db}::${item.table}`)
    }
  }
  return Array.from(set)
}


// Returns { columns, columnList } on success, or { decline: { reason, pos, token } }.
// A scan failure always declines, even when the parser reached what looked like the end of
// the input. The failure is found by reading to the end, so a successful parse also checks
// that the rest of the input scans cleanly.
export function parseSelectWithoutFrom(input: string): SelectParse | SelectDecline {
  return parseSelectAt(new TokenStream(input), 0)
}

// Parses one top-level select that starts at token index `start` and must end the input. Other
// statements (CREATE TABLE ... AS SELECT) call this on their own stream, so the select shares it.
export function parseSelectAt(stream: TokenStream, start: number): SelectParse | SelectDecline {
  const parser = new FastSelectParser(stream)
  parser.index = start
  const result = parser.parseSelect()
  if (result === NO_MATCH || !('columnList' in result)) {
    return { decline: parser.decline ?? stream.failed }
  }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}

// Parses a select that starts at token index `start` and ends at a closing parenthesis, as in
// CREATE TABLE t (SELECT ...). `close` is the index of that `)`. The caller reads the rest of
// the input. Clauses placed after the `)` are the caller's to decline.
export function parseParenSelectAt(stream: TokenStream, start: number): (SelectParse & { close: number }) | SelectDecline {
  const parser = new FastSelectParser(stream)
  parser.index = start
  const result = parser.parseSelect(false, true)
  if (result === NO_MATCH || !('columnList' in result)) {
    return { decline: parser.decline ?? stream.failed }
  }
  return { ...result, close: parser.index }
}

