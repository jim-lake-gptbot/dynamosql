import { NO_MATCH } from './ast'
import type {
  ColumnNode, ColumnRefNode, ExprResult, Expr, FromNode, GroupByModifier, GroupByNode, LimitNode,
  LimitSeparator, NoMatch, OrderByItem, SelectDecline, SelectDistinct, SelectParse, ColumnListEntry,
} from './ast'
import { ParseContext } from './context'
import { TokenStream, isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { numericLiteral } from './number'
import { SELECT_OPTION_WORDS, OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import type { Token } from './scanner'

// Select-level grammar: the projection list, aliases, FROM and table references, the
// WHERE, GROUP BY, HAVING, ORDER BY and LIMIT clauses, and the final column-list and
// table-list metadata. This module owns the per-call parser class.

type AliasResult = string | null | NoMatch

const SELECT_QUANTIFIERS: ReadonlySet<string> = new Set(['DISTINCT', 'DISTINCTROW', 'ALL'])

// Per-call parser for one SELECT statement. The expression grammar lives in expressions.ts
// and functions.ts, and reaches this class only through the abstract parseExpr.
class FastSelectParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSelect(): SelectParse | NoMatch {
    return parseSelectStatement(this)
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
function parseWhere(p: ParseContext): ExprResult {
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
  if (expr.type === 'single_quote_string') p.addColumnEntry(`select::null::${expr.value}`)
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
  // After a table, only a comma, WHERE, a clause handled by parseSelect, or the end of the
  // statement is accepted. Any other token could start a join, a hint, a partition, or a
  // clause that is not handled yet.
  const after = p.current()
  if (after !== undefined && !isOp(after, ',') && !isWord(after, 'WHERE') && !isSelectTail(after)) {
    return p.fail('table-ref', after)
  }
  return { db, table, as: alias }
}

// FROM list: comma-separated table references. Joins, derived tables, and other
// forms are declined by parseTableRef, so the list only holds plain references.
function parseFrom(p: ParseContext): FromNode[] | NoMatch {
  const list: FromNode[] = []
  for (;;) {
    const ref = parseTableRef(p)
    if (ref === NO_MATCH) return NO_MATCH
    list.push(ref)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  return list
}

// select_stmt for the subset: SELECT, comma-separated items, an optional FROM list,
// then end of input.
function parseSelectStatement(p: FastSelectParser): SelectParse | NoMatch {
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
  let from: FromNode[] | null = null
  if (isWord(p.current(), 'FROM')) {
    p.index += 1
    const parsed = parseFrom(p)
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
  let orderby: OrderByItem[] | null = null
  if (isWord(p.current(), 'ORDER') && isWord(p.peekAt(1), 'BY')) {
    p.index += 2
    orderby = []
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
  }
  let limit: LimitNode | null = null
  if (isWord(p.current(), 'LIMIT')) {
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
    limit = { seperator: separator, value: values }
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
function finishColumnList(p: ParseContext, from: FromNode[] | null): ColumnListEntry[] | NoMatch {
  // The grammar runs refreshColumnList once per table ref, after registering that ref.
  // Entries rewritten by an earlier refresh keep their real name, so a later duplicate
  // alias does not change them. Replay the same order here.
  const alias = new Map<string, string>()
  let entries: string[] = [...p.columnList]
  for (const item of from ?? []) {
    alias.set(item.table, item.table)
    if (item.as !== null) alias.set(item.as, item.table)
    const next: string[] = []
    for (const entry of entries) {
      const parts = entry.split('::')
      if (parts[1]) {
        // The grammar reads aliases from a plain object, so a qualifier that names an
        // Object.prototype member gets a prototype value there. Such input declines.
        if (OBJECT_PROTOTYPE_NAMES.has(parts[1])) return p.fail('prototype-name', null)
        const real = alias.get(parts[1])
        if (real !== undefined) parts[1] = real
      }
      const rewritten = parts.join('::')
      if (!next.includes(rewritten)) next.push(rewritten)
    }
    entries = next
  }
  const out: ColumnListEntry[] = []
  for (const entry of entries) {
    if (!out.includes(entry)) out.push(entry)
  }
  return out
}

// tableList in the grammar is a Set of `select::<db or null>::<table>` strings, in FROM order.
function collectTables(from: FromNode[] | null): string[] {
  const set = new Set<string>()
  for (const item of from ?? []) set.add(`select::${item.db}::${item.table}`)
  return Array.from(set)
}

// Returns { columns, columnList } on success, or { decline: { reason, pos, token } }.
// A scan failure always declines, even when the parser reached what looked like the end of
// the input. The failure is found by reading to the end, so a successful parse also checks
// that the rest of the input scans cleanly.
export function parseSelectWithoutFrom(input: string): SelectParse | SelectDecline {
  const stream = new TokenStream(input)
  const parser = new FastSelectParser(stream)
  const result = parser.parseSelect()
  if (result === NO_MATCH) {
    return { decline: parser.decline ?? stream.failed }
  }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
