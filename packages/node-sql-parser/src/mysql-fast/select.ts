import { NO_MATCH, QSEP, escData, isDerived, isDual, isGroup, isJsonTable, selectAst, unescData } from './ast'
import type { SelectInto, WindowClause } from './ast'
import type {
  ColumnNode, ColumnRefNode, CteNode, DerivedNode, ExprResult, Expr, FromItem, FromNode, GroupByModifier, GroupByNode, GroupNode, JoinKeyword,
  JsonOnClause, JsonPath, JsonTableColumn, JsonTableNode,
  LimitNode, LimitSeparator, NoMatch, SelectAst, SelectBody, SelectDecline, SelectDistinct, SelectParse,
  ColumnListEntry, IndexHint, SetOp, UsingColumn,
} from './ast'
import { ParseContext } from './context'
import { RESTART } from './ast'
import { TokenStream, isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { isDualPrefix } from './insert'
import { parseTypeKeyword } from './create-table'
import { numericLiteral } from './number'
import { startsWithSelectOption, isSelectOptionWord, OBJECT_PROTOTYPE_NAMES } from './constants'
import type { SelectOptionWord } from './constants'
import { parseExpression, parseAdditive } from './expressions'
import { parseOrderByClause } from './orderby'
import { parseWindowClause, windowReferencesMatch } from './window'
import type { StringToken, Token, WordToken } from './scanner'

// Select-level grammar: the projection list, aliases, FROM and table references, the
// WHERE, GROUP BY, HAVING, ORDER BY and LIMIT clauses, and the final column-list and
// table-list metadata. This module owns the per-call parser class.

type AliasResult = string | null | NoMatch

// Deepest derived-table nesting the fast path handles. Peggy's output was checked for up to
// three wrappers.
const MAX_DERIVED_DEPTH = 3

// Table names of each derived operand, keyed by its wrapper `expr` object. The wrapper itself
// carries no tableList, so the outer tableList and a JOIN operand's merge read these names from
// here. The map is private to this module and is never written to the finished AST.
const operandTables = new WeakMap<object, string[]>()

const SELECT_QUANTIFIERS: ReadonlySet<string> = new Set(['DISTINCT', 'DISTINCTROW', 'ALL'])

// Per-call parser for one SELECT statement. The expression grammar lives in expressions.ts
// and functions.ts, and reaches this class only through the abstract parseExpr. A derived
// table's inner select uses a second instance on the same stream, with the outer column list
// copied in as its starting list.
class FastSelectParser extends ParseContext {
  // Count of derived JOIN operands seen in this select's FROM list (per instance, not shared).
  derivedJoinCount = 0
  // tableList of the leading derived FROM item, set when a derived JOIN operand may follow it.
  // Peggy's tableList for that operand starts with these names (see parseJoinDerived).
  leadingDerivedTables: string[] | null = null
  // Alias of that leading derived table. A second derived operand with the same alias declines.
  leadingDerivedAlias: string | null = null
  // Number of derived tables that enclose this select. The outermost select has 0.
  derivedDepth = 0
  // True when this select is the body of CREATE TABLE t (SELECT ...). Peggy's subquery tableList
  // there also lists the outer tables, which this path does not model, so a subquery declines.
  inCreateParen = false
  // Count of subqueries that enclose this select. 1 inside an IN (SELECT ...) operand.
  subqueryDepth = 0
  // Plain table names of the IN subqueries parsed so far, in parse order. The outer tableList
  // places them ahead of its own plain tables.
  subqueryTables: string[] = []
  // True when this select is the inner select of a derived JOIN operand. Such a select may not
  // hold a derived table of its own.
  joinOperand = false
  // True once any subquery operand appears in this statement, including inside a derived table.
  sawSubquery = false
  // Set on the top-level select of INSERT ... SELECT: the select may end before a top-level
  // ON DUPLICATE KEY UPDATE, which the insert parser reads. Nested selects never set it.
  stopAtOnDuplicate = false
  // True for each branch of a top-level UNION chain. The branch stops at its UNION token, and
  // parseTopSelect parses the next branch on this same parser, so the lists accumulate in order.
  unionMember = false
  // Number of UNION branches parsed before this one in the chain. Zero for the first branch.
  unionIndex = 0
  // True once a JSON_TABLE is parsed in this select. parseUnionChain declines when a branch with
  // one is part of a chain that has more than one branch.
  sawJsonTable = false
  // FROM items of the UNION branches parsed before the current one, in order.
  chainFrom: FromItem[] = []

  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseAdditiveExpr(): ExprResult {
    return parseAdditive(this)
  }

  parseSubquery(): ExprResult {
    return parseSubqueryOperand(this)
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
  // A top-level comma is not valid SQL here (MySQL 8.4 gives 1064). Decline so Peggy rejects it.
  if (!isOp(p.current(), ',')) return first
  return NO_MATCH
}

// number_or_param for LIMIT. MySQL takes unsigned digits only, so signs, decimals, exponents
// and hex decline. `?` declines too. Values above MySQL's 18446744073709551615 maximum decline,
// so Peggy decides them (it currently accepts larger values, see the report). Values above
// Number.MAX_SAFE_INTEGER become bigint nodes through numericLiteral, as Peggy does.
const LIMIT_MAX = BigInt('18446744073709551615')
function parseLimitNumber(p: ParseContext): Expr | NoMatch {
  const token = p.current()
  if (token && token.kind === 'number' && token.parts.intDigits !== '' &&
      !token.parts.dot && token.parts.fracDigits === '' && token.parts.exp === null &&
      token.text === token.parts.intDigits && BigInt(token.parts.intDigits) <= LIMIT_MAX) {
    p.index += 1
    return numericLiteral('', token.parts)
  }
  // Peggy's number_or_param second alternative: a bare `?` marker, with no suffix node.
  if (token && token.kind === 'param') {
    p.index += 1
    return { type: 'origin', value: '?' }
  }
  return p.fail('limit-value', token)
}

export { parseOrderByClause } from './orderby'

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

// Locking reads: FOR UPDATE or FOR SHARE, each with an optional OF list and an optional NOWAIT or
// SKIP LOCKED, or LOCK IN SHARE MODE. Several items may follow one another. The result is the
// source text of the items joined by single spaces, the string the grammar's locking_read rule
// returns. Returns null when no locking clause is present. Any other form declines.
export function parseLockingRead(p: ParseContext): string | null | NoMatch {
  const parts: string[] = []
  for (;;) {
    const first = p.current()
    const second = p.peekAt(1)
    if (isWord(first, 'FOR') && (isWord(second, 'UPDATE') || isWord(second, 'SHARE'))) {
      parts.push(first.text, second.text)
      p.index += 2
      if (isWord(p.current(), 'OF')) {
        p.index += 1
        const names: string[] = []
        for (;;) {
          const name = lockingName(p.current())
          if (name === null) return p.fail('locking-name', p.current())
          names.push(name)
          p.index += 1
          if (!isOp(p.current(), ',')) break
          p.index += 1
        }
        parts.push(`OF ${names.join(', ')}`)
      }
      const option = p.current()
      if (isWord(option, 'NOWAIT')) {
        parts.push(option.text)
        p.index += 1
      } else {
        const skip = p.current(), locked = p.peekAt(1)
        if (isWord(skip, 'SKIP') && isWord(locked, 'LOCKED')) {
          parts.push(`${skip.text} ${locked.text}`)
          p.index += 2
        }
      }
    } else if (isWord(first, 'LOCK') && isWord(second, 'IN') && isWord(p.peekAt(2), 'SHARE') && isWord(p.peekAt(3), 'MODE')) {
      const share = p.peekAt(2), mode = p.peekAt(3)
      if (!isWord(share, 'SHARE') || !isWord(mode, 'MODE')) break
      parts.push(`${first.text} ${second.text} ${share.text} ${mode.text}`)
      p.index += 4
    } else {
      break
    }
  }
  return parts.length === 0 ? null : parts.join(' ')
}

// A table name after OF. An unquoted word must be a plain identifier. A backtick name must hold
// no backtick or backslash, so its raw text is the name. Anything else declines.
function lockingName(token: Token | undefined): string | null {
  if (token?.kind === 'word') return /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.text) ? token.text : null
  if (token?.kind === 'qident') {
    return token.text === `\`${token.value}\`` && !/[`\\]/.test(token.value) ? token.value : null
  }
  return null
}

// A locking clause is accepted only in a plain top-level select. A UNION branch, a derived table,
// a subquery, a CREATE TABLE body and an INSERT ... SELECT before ON DUPLICATE KEY UPDATE all
// decline, because Peggy attaches the clause to a different node in those positions.
function lockingAllowed(p: FastSelectParser, inDerived: boolean, parenClose: boolean): boolean {
  // A branch of a UNION chain, or a chain's first branch followed by UNION, declines. A single
  // select that runs through the chain parser has no UNION and is accepted.
  if (p.unionMember && (p.unionIndex > 0 || isSetOpWord(p.current()))) return false
  return !inDerived && !parenClose && p.derivedDepth === 0 && !p.joinOperand &&
    p.subqueryDepth === 0 && !p.inCreateParen && !p.stopAtOnDuplicate
}

// alias_clause. Returns NO_MATCH when the alias is outside the subset, null when
// there is no alias, and the alias text otherwise.
export function parseAlias(p: ParseContext): AliasResult {
  const token = p.current()
  if (token?.kind === 'word' && token.upper === 'AS') {
    const name = p.peekAt(1)
    if (name?.kind === 'qident') {
      if (OBJECT_PROTOTYPE_NAMES.has(name.value)) return p.fail('prototype-name', name)
      p.index += 2
      return name.value
    }
    if (!name || name.kind !== 'word') return p.fail('alias', token)
    // The grammar throws on a reserved word after AS, so that input must fall back.
    if (RESERVED_WORDS.has(name.upper)) return p.fail('reserved-alias', name)
    if (OBJECT_PROTOTYPE_NAMES.has(name.text)) return p.fail('prototype-name', name)
    p.index += 2
    return name.text
  }
  if (token?.kind === 'qident') {
    if (OBJECT_PROTOTYPE_NAMES.has(token.value)) return p.fail('prototype-name', token)
    p.index += 1
    return token.value
  }
  if (token && token.kind === 'word') {
    if (RESERVED_WORDS.has(token.upper)) return null
    if (OBJECT_PROTOTYPE_NAMES.has(token.text)) return p.fail('prototype-name', token)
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
    p.addColumnEntry(`select${QSEP}null${QSEP}(.*)`)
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
  // The full path's finishColumnList declines a qualifier that names an Object.prototype member.
  // The AST-only route keeps no entries, so it restarts on one here.
  if (!p.collectMeta && OBJECT_PROTOTYPE_NAMES.has(parts[0].text)) return p.fail('ast-only', p.current())
  p.index = index
  if (parts.length === 1) {
    if (p.collectMeta) p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}(.*)`)
    return { expr: { type: 'column_ref', table: parts[0].text, column: '*' } as ColumnRefNode, as: null }
  }
  if (p.collectMeta) p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}${escData(parts[1].text)}${QSEP}(.*)`)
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
  if (p.collectMeta && (expr.type === 'single_quote_string' || expr.type === 'double_quote_string')) {
    p.addColumnEntry(`select${QSEP}null${QSEP}${escData(expr.value)}`)
  }
  // Peggy's select-column rule strips the `as` key that its fulltext_search rule sets, so a top-level
  // MATCH column has no `as` on the node itself. A MATCH in WHERE or in a larger expression keeps it.
  const fulltext = expr as { type: string, as?: unknown }
  if (fulltext.type === 'fulltext_search') delete fulltext.as
  return { expr, as: alias }
}

// Words that join two select branches. INTERSECT and EXCEPT chain like UNION, left to right.
function isSetOpWord(token: Token | undefined): boolean {
  return isWord(token, 'UNION') || isWord(token, 'INTERSECT') || isWord(token, 'EXCEPT')
}

// Keywords that may follow the FROM list. Each one starts a clause that parseSelect handles.
function isSelectTail(token: Token | undefined): boolean {
  return isWord(token, 'GROUP') || isWord(token, 'HAVING') || isWord(token, 'WINDOW') || isWord(token, 'ORDER') || isWord(token, 'LIMIT') || isWord(token, 'INTO') ||
    isWord(token, 'FOR') || isWord(token, 'LOCK')
}

// True when the current token starts a top-level ON DUPLICATE KEY UPDATE tail that the caller of
// parseSelectBeforeOnDuplicate reads. Only that caller sets stopAtOnDuplicate.
function atOnDuplicate(p: FastSelectParser): boolean {
  return p.stopAtOnDuplicate && isWord(p.current(), 'ON') && isWord(p.peekAt(1), 'DUPLICATE')
}

// One table reference: `[db.]table [[AS] alias]`. Each name is a bare word or a backtick
// identifier, followed by any index hints. Returns NO_MATCH for anything else, including
// PARTITION and a dual or parenthesized source.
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
  if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', first)
  // Peggy takes PARTITION before the alias, as in `t PARTITION (p0) AS u`, and rejects it after.
  const partition = parsePartitionList(p)
  if (partition === NO_MATCH) return NO_MATCH
  // The alias follows the same rules as a select-list alias.
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (alias !== null) p.tableAliases.push(alias)
  const hints = parseIndexHints(p)
  if (hints === NO_MATCH) return NO_MATCH
  const node: FromNode = { db, table, as: alias }
  if (partition !== null) node.partition = partition
  if (hints !== null) node.index_hints = hints
  return node
}

// `PARTITION (name [, name]...)` after a table name, or null when the clause is absent. A name is a
// bare word or a quoted identifier. Anything else in the list declines.
function parsePartitionList(p: ParseContext): string[] | null | NoMatch {
  if (!isWord(p.current(), 'PARTITION')) return null
  if (!isOp(p.peekAt(1), '(')) return p.fail('partition-syntax', p.peekAt(1) ?? null)
  p.index += 2
  const names: string[] = []
  for (;;) {
    const token = p.current()
    if (token?.kind === 'word' && !RESERVED_WORDS.has(token.upper)) names.push(token.text)
    else if (token?.kind === 'qident') names.push(token.value)
    else return p.fail('partition-name', token ?? null)
    p.index += 1
    if (isOp(p.current(), ')')) {
      p.index += 1
      return names
    }
    if (!isOp(p.current(), ',')) return p.fail('partition-name', p.current() ?? null)
    p.index += 1
  }
}

// Peggy's index-name check rejects the fast reserved words except these three, which it
// accepts as bare index names.
const INDEX_NAME_RESERVED_EXCEPTIONS = new Set(['GO', 'MINUS', 'PRIMARY'])

function atIndexHint(p: ParseContext): boolean {
  const token = p.current()
  if (token?.kind !== 'word' || (token.upper !== 'USE' && token.upper !== 'IGNORE' && token.upper !== 'FORCE')) return false
  return isWord(p.peekAt(1), 'INDEX') || isWord(p.peekAt(1), 'KEY')
}

// Zero or more hints after a table reference, separated by whitespace only. USE and FORCE on
// the same table is an error in MySQL and in Peggy, so that combination declines.
function parseIndexHints(p: ParseContext): IndexHint[] | null | NoMatch {
  const hints: IndexHint[] = []
  while (atIndexHint(p)) {
    const hint = parseIndexHint(p)
    if (hint === NO_MATCH) return NO_MATCH
    hints.push(hint)
  }
  if (hints.length === 0) return null
  const actions = new Set(hints.map((hint) => hint.action))
  if (actions.has('USE') && actions.has('FORCE')) return p.fail('index-hint-mix', p.current())
  return hints
}

// One hint. An empty name list is accepted only for USE, as in MySQL and Peggy.
function parseIndexHint(p: ParseContext): IndexHint | NoMatch {
  const head = p.current() as WordToken
  const type = (p.peekAt(1) as WordToken).upper as 'INDEX' | 'KEY'
  const action = head.upper as 'USE' | 'IGNORE' | 'FORCE'
  p.index += 2
  let scope: IndexHint['for'] = null
  if (isWord(p.current(), 'FOR')) {
    if (isWord(p.peekAt(1), 'JOIN')) {
      scope = 'JOIN'
      p.index += 2
    } else if (isWord(p.peekAt(1), 'ORDER') && isWord(p.peekAt(2), 'BY')) {
      scope = 'ORDER BY'
      p.index += 3
    } else if (isWord(p.peekAt(1), 'GROUP') && isWord(p.peekAt(2), 'BY')) {
      scope = 'GROUP BY'
      p.index += 3
    } else {
      return p.fail('index-hint-for', p.current())
    }
  }
  if (!isOp(p.current(), '(')) return p.fail('index-hint-paren', p.current())
  p.index += 1
  const indexes: string[] = []
  if (!isOp(p.current(), ')')) {
    for (;;) {
      const name = parseIndexName(p)
      if (name === NO_MATCH) return NO_MATCH
      indexes.push(name)
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
  }
  if (!isOp(p.current(), ')')) return p.fail('index-hint-paren', p.current())
  p.index += 1
  if (indexes.length === 0 && action !== 'USE') return p.fail('index-hint-empty', p.current())
  return { action, type, for: scope, indexes }
}

// A backtick name, or a bare word that Peggy accepts as an index name.
function parseIndexName(p: ParseContext): string | NoMatch {
  const token = p.current()
  if (token?.kind === 'qident') {
    p.index += 1
    return token.value.split('``').join('`')
  }
  if (token?.kind === 'word') {
    if (RESERVED_WORDS.has(token.upper) && !INDEX_NAME_RESERVED_EXCEPTIONS.has(token.upper)) return p.fail('reserved-index-name', token)
    p.index += 1
    return token.text
  }
  return p.fail('index-hint-name', token)
}

// True for the NATURAL joins. They take no ON or USING, and the grammar leaves out the `on` key.
function isNaturalJoin(join: JoinKeyword): boolean {
  return join === 'NATURAL JOIN' || join === 'NATURAL LEFT JOIN' || join === 'NATURAL RIGHT JOIN'
}

// The join operator at the current position, with the number of tokens it spans, or null
// when no join starts here. ODBC escapes are not matched, so they reach the trailing-token
// check and decline.
function joinOperatorAt(p: ParseContext): { join: JoinKeyword, width: number } | null {
  const token = p.current()
  if (!token || token.kind !== 'word') return null
  if (token.upper === 'JOIN') return { join: 'INNER JOIN', width: 1 }
  if (token.upper === 'INNER' && isWord(p.peekAt(1), 'JOIN')) return { join: 'INNER JOIN', width: 2 }
  if (token.upper === 'CROSS' && isWord(p.peekAt(1), 'JOIN')) return { join: 'CROSS JOIN', width: 2 }
  if (token.upper === 'STRAIGHT_JOIN') return { join: 'STRAIGHT_JOIN', width: 1 }
  if (token.upper === 'LEFT' || token.upper === 'RIGHT') {
    const join: JoinKeyword = token.upper === 'LEFT' ? 'LEFT JOIN' : 'RIGHT JOIN'
    if (isWord(p.peekAt(1), 'JOIN')) return { join, width: 2 }
    if (isWord(p.peekAt(1), 'OUTER') && isWord(p.peekAt(2), 'JOIN')) return { join, width: 3 }
  }
  if (token.upper === 'NATURAL') {
    // NATURAL [INNER] JOIN is labeled NATURAL JOIN. NATURAL LEFT|RIGHT [OUTER] JOIN keeps its side.
    if (isWord(p.peekAt(1), 'JOIN')) return { join: 'NATURAL JOIN', width: 2 }
    if (isWord(p.peekAt(1), 'INNER') && isWord(p.peekAt(2), 'JOIN')) return { join: 'NATURAL JOIN', width: 3 }
    const side = isWord(p.peekAt(1), 'LEFT') ? 'NATURAL LEFT JOIN' : isWord(p.peekAt(1), 'RIGHT') ? 'NATURAL RIGHT JOIN' : null
    if (side !== null) {
      if (isWord(p.peekAt(2), 'JOIN')) return { join: side, width: 3 }
      if (isWord(p.peekAt(2), 'OUTER') && isWord(p.peekAt(3), 'JOIN')) return { join: side, width: 4 }
    }
  }
  return null
}

// The ON or USING clause that follows a joined table or group, and the rules for it. A join
// without ON or USING is accepted only for INNER, CROSS and STRAIGHT_JOIN, where the grammar gives
// `on: null`. LEFT and RIGHT need ON, and the grammar throws without it, so that input declines.
// NATURAL joins take neither ON nor USING. STRAIGHT_JOIN takes ON only.
function attachJoinCondition(p: ParseContext, joined: FromNode | GroupNode, join: JoinKeyword): FromNode | GroupNode | NoMatch {
  if (isNaturalJoin(join)) {
    if (isWord(p.current(), 'ON') || isWord(p.current(), 'USING')) return p.fail('natural-condition', p.current())
    return joined
  }
  if (join === 'STRAIGHT_JOIN' && isWord(p.current(), 'USING')) return p.fail('straight-using', p.current())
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

// JSON_TABLE(json, 'path' COLUMNS (col, ...)) as a FROM item. The first argument and the path are
// plain single-quoted strings, with no doubled quote and no backslash in the source. A column is
// `name FOR ORDINALITY`, or `name INT PATH 'p'`, or `name VARCHAR(n) PATH 'p'` (n from 1 to 255).
// NESTED PATH, EXISTS PATH, ON EMPTY and ON ERROR, and any other type, decline.
type JsonDataType = Extract<JsonTableColumn, { type: 'column' }>['datatype']

// Column type keywords whose shape comes from parseTypeKeyword. Each was checked on MySQL 8.4 inside
// JSON_TABLE. Other keywords decline, so Peggy handles them.
const JSON_TABLE_SHAPED_TYPES: ReadonlySet<string> = new Set([
  'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'DECIMAL', 'DOUBLE', 'FLOAT',
  'DATETIME', 'TIME', 'TEXT', 'CHAR', 'BOOL', 'BOOLEAN',
])

function isPlainString(token: Token | undefined): token is StringToken {
  return token?.kind === 'string' && token.text === `'${token.value}'`
}

function isJsonTableStart(p: ParseContext): boolean {
  return isWord(p.current(), 'JSON_TABLE') && isOp(p.peekAt(1), '(')
}

// A FROM item that is a plain table reference: no derived table, group or JSON_TABLE.
function isPlainItem(item: FromItem): item is FromNode {
  return !isGroup(item) && !isDerived(item) && !isJsonTable(item)
}

// A plain quoted string: no doubled quote and no backslash, so the value is the source text between
// the quotes. Single quotes give single_quote_string and double quotes give double_quote_string.
function plainQuoted(token: Token | undefined): JsonPath | null {
  if (token?.kind === 'string' && token.text === `'${token.value}'`) {
    return { type: 'single_quote_string', value: token.value }
  }
  if (token?.kind === 'dq' && token.text === `"${token.value}"`) {
    return { type: 'double_quote_string', value: token.value }
  }
  return null
}

function isBehaviorWord(token: Token | undefined): boolean {
  return isWord(token, 'ERROR') || isWord(token, 'NULL') || isWord(token, 'DEFAULT')
}

// The keyword after ON: EMPTY is `on empty`, ERROR is `on error`. Anything else is not a clause.
function onKind(token: Token | undefined): 'on empty' | 'on error' | null {
  if (isWord(token, 'EMPTY')) return 'on empty'
  if (isWord(token, 'ERROR')) return 'on error'
  return null
}

// The ON EMPTY and ON ERROR clauses after a column path. Each kind appears at most once, in either
// order. A DEFAULT value must be a plain quoted string, so a number, TRUE or FALSE declines.
// Returns the clauses keyed by kind, in Peggy's on_empty, on_error order.
function parseJsonOnClauses(p: FastSelectParser): { on_empty: JsonOnClause | null, on_error: JsonOnClause | null } | NoMatch {
  const clauses: JsonOnClause[] = []
  while (clauses.length < 2 && isBehaviorWord(p.current())) {
    const word = p.current()
    if (word?.kind !== 'word') return p.fail('json-on-behavior', word)
    p.index += 1
    let defaultValue: JsonPath | null = null
    if (word.upper === 'DEFAULT') {
      defaultValue = plainQuoted(p.current())
      if (defaultValue?.type !== 'single_quote_string') return p.fail('json-on-default', p.current())
      p.index += 1
    }
    if (!isWord(p.current(), 'ON')) return p.fail('json-on', p.current())
    p.index += 1
    const kind = p.current()
    const type = onKind(kind)
    if (type === null) return p.fail('json-on', kind)
    p.index += 1
    if (clauses.some((item) => item.type === type)) return p.fail('json-on-repeat', kind)
    const clause: JsonOnClause = defaultValue !== null
      ? { type, behavior: 'DEFAULT', value: { type: 'single_quote_string', value: defaultValue.value } }
      : { type, behavior: word.upper === 'NULL' ? 'NULL' : 'ERROR', value: null }
    clauses.push(clause)
  }
  return {
    on_empty: clauses.find((clause) => clause.type === 'on empty') ?? null,
    on_error: clauses.find((clause) => clause.type === 'on error') ?? null,
  }
}

// NESTED PATH 'p' COLUMNS (...). The PATH keyword is required here, because MySQL 8.4 rejects
// `NESTED 'p' COLUMNS`, while Peggy accepts it. That form declines.
function parseJsonNested(p: FastSelectParser): JsonTableColumn | NoMatch {
  p.index += 2
  const path = plainQuoted(p.current())
  if (path === null) return p.fail('json-column-path', p.current())
  p.index += 1
  if (!isWord(p.current(), 'COLUMNS')) return p.fail('json-table-columns', p.current())
  p.index += 1
  if (!isOp(p.current(), '(')) return p.fail('json-table-columns', p.current())
  p.index += 1
  const columns = parseJsonColumnList(p)
  if (columns === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('json-table-columns', p.current())
  p.index += 1
  return { type: 'nested', path, columns }
}

// A comma-separated list of JSON_TABLE columns, up to the closing parenthesis (not consumed).
function parseJsonColumnList(p: FastSelectParser): JsonTableColumn[] | NoMatch {
  const columns: JsonTableColumn[] = []
  for (;;) {
    const column = parseJsonColumn(p)
    if (column === NO_MATCH) return NO_MATCH
    columns.push(column)
    if (!isOp(p.current(), ',')) return columns
    p.index += 1
  }
}

function parseJsonColumn(p: FastSelectParser): JsonTableColumn | NoMatch {
  if (isWord(p.current(), 'NESTED') && isWord(p.peekAt(1), 'PATH')) return parseJsonNested(p)
  const name = p.current()
  if (name?.kind !== 'word' || RESERVED_WORDS.has(name.upper)) return p.fail('json-column-name', name)
  if (isWord(p.peekAt(1), 'FOR')) {
    if (!isWord(p.peekAt(2), 'ORDINALITY')) return p.fail('json-ordinality', p.peekAt(2))
    p.index += 3
    return { type: 'ordinality', name: name.text }
  }
  const typeToken = p.peekAt(1)
  if (typeToken?.kind !== 'word') return p.fail('json-column-type', typeToken)
  let datatype: JsonDataType
  if (typeToken.upper === 'VARCHAR' && isOp(p.peekAt(2), '(')) {
    const length = p.peekAt(3)
    if (length?.kind !== 'number' || !/^[1-9][0-9]{0,2}$/.test(length.text) || Number(length.text) > 255) {
      return p.fail('json-column-type', length)
    }
    if (!isOp(p.peekAt(4), ')')) return p.fail('json-column-type', p.peekAt(4))
    datatype = { dataType: 'VARCHAR', length: Number(length.text), parentheses: true, suffix: null }
    p.index += 5
  } else if (typeToken.upper === 'JSON') {
    datatype = { dataType: 'JSON' }
    p.index += 2
  } else if (typeToken.upper === 'DATE' && !isOp(p.peekAt(2), '(')) {
    datatype = { dataType: 'DATE' }
    p.index += 2
  } else if (JSON_TABLE_SHAPED_TYPES.has(typeToken.upper)) {
    // The shape comes from the CREATE TABLE type parser, which matches Peggy's dataType keys.
    // Only the types in JSON_TABLE_SHAPED_TYPES reach it. Anything else declines.
    p.index += 2
    const shaped = parseTypeKeyword(p, typeToken.upper)
    if (shaped === NO_MATCH) return NO_MATCH
    if (shaped === null) return p.fail('json-column-type', typeToken)
    datatype = shaped
  } else {
    return p.fail('json-column-type', typeToken)
  }
  let exists = false
  if (isWord(p.current(), 'EXISTS')) {
    if (datatype.dataType === 'JSON') return p.fail('json-column-exists', p.current())
    exists = true
    p.index += 1
  }
  if (!isWord(p.current(), 'PATH')) return p.fail('json-column-path', p.current())
  p.index += 1
  const path = plainQuoted(p.current())
  if (path === null) return p.fail('json-column-path', p.current())
  p.index += 1
  const clauses = parseJsonOnClauses(p)
  if (clauses === NO_MATCH) return NO_MATCH
  return {
    type: 'column',
    name: name.text,
    datatype,
    exists,
    path,
    on_empty: clauses.on_empty,
    on_error: clauses.on_error,
  }
}

// The JSON_TABLE call itself, with the context checks. Only the outermost select (or a join in it)
// may hold one. Inside a derived table, a JOIN operand, a UNION branch, an IN subquery or CREATE
// ... (SELECT ...), it declines. A UNION branch is checked by parseUnionChain, which declines only
// when the chain has more than one branch. A lone top-level select with no UNION is kept.
function parseJsonTable(p: FastSelectParser): JsonTableNode['expr'] | NoMatch {
  if (p.derivedDepth > 0 || p.joinOperand || p.subqueryDepth > 0 || p.inCreateParen) {
    return p.fail('json-table-context', p.current())
  }
  p.sawJsonTable = true
  p.index += 2
  // A plain string literal keeps its own shape. Any other document (NULL, a number, a function
  // call, CAST, a user variable) is an ordinary expression, and the expression parser gives it the
  // same shape Peggy does. A double-quoted string still declines.
  const jsonToken = p.current()
  let json: Expr
  // isPlainString narrows a false result to "not a StringToken", but a string with escapes is a
  // StringToken that is not plain, so the kind is tested before the predicate.
  if (jsonToken?.kind === 'string' || jsonToken?.kind === 'dq') {
    if (jsonToken.kind === 'dq' || !isPlainString(jsonToken)) return p.fail('json-table-json', jsonToken)
    json = { type: 'single_quote_string', value: jsonToken.value }
    p.index += 1
  } else {
    const expr = parseExpression(p)
    if (expr === NO_MATCH) return NO_MATCH
    json = expr
  }
  if (!isOp(p.current(), ',')) return p.fail('json-table-json', p.current())
  p.index += 1
  const path = p.current()
  if (!isPlainString(path)) return p.fail('json-table-path', path)
  p.index += 1
  if (!isWord(p.current(), 'COLUMNS')) return p.fail('json-table-columns', p.current())
  p.index += 1
  if (!isOp(p.current(), '(')) return p.fail('json-table-columns', p.current())
  p.index += 1
  const columns = parseJsonColumnList(p)
  if (columns === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('json-table-columns', p.current())
  p.index += 1
  if (!isOp(p.current(), ')')) return p.fail('json-table-columns', p.current())
  p.index += 1
  return {
    type: 'json_table',
    json,
    path: { type: 'single_quote_string', value: path.value },
    columns,
  }
}

// A JSON_TABLE FROM item with its alias. With a join, the operand takes ON only, and a NATURAL or
// STRAIGHT_JOIN kind declines. Peggy's key order is expr, as, join, on.
function parseJsonFromItem(p: FastSelectParser, join: JoinKeyword | null): JsonTableNode | NoMatch {
  const expr = parseJsonTable(p)
  if (expr === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.fail('json-alias', p.current())
  p.tableAliases.push(alias)
  const item: JsonTableNode = { expr, as: alias }
  if (join === null) return item
  if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.fail('json-join-kind', p.current())
  if (!isWord(p.current(), 'ON')) return p.fail('json-join-needs-on', p.current())
  p.index += 1
  const on = p.parseExpr()
  if (on === NO_MATCH) return NO_MATCH
  item.join = join
  item.on = on
  return item
}

// One joined table: `join_op table_ref [ON expr | USING (cols)]`. The grammar produces the
// table's `{ db, table, as }` with `join` and either `on` or `using`.
// A derived operand `(SELECT ...) alias` takes the same ON rules, but declines with USING.
// A parenthesized group is a join group (see parseJoinGroup).
function parseJoin(p: FastSelectParser, join: JoinKeyword): FromItem | NoMatch {
  if (isJsonTableStart(p)) return parseJsonFromItem(p, join)
  if (isWord(p.current(), 'LATERAL')) {
    // Peggy copies the source spelling into `prefix`, and the type admits only 'LATERAL', so other casings decline.
    if ((p.current() as WordToken).text !== 'LATERAL') return p.fail('lateral-case', p.current())
    // Only a derived table takes LATERAL here. `LATERAL t` declines, as Peggy rejects it.
    if (!isOp(p.peekAt(1), '(')) return p.fail('lateral-table', p.current())
    if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.fail('lateral-join-kind', p.current())
    if (!lateralAllowed(p)) return p.fail('lateral-context', p.current())
    return parseJoinDerived(p, join, true)
  }
  if (isOp(p.current(), '(')) {
    // A derived operand takes no NATURAL or STRAIGHT_JOIN here. A join group takes NATURAL, and
    // STRAIGHT_JOIN declines.
    if (isWord(p.peekAt(1), 'SELECT')) {
      if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.fail('join-kind-paren', p.current())
      return parseJoinDerived(p, join)
    }
    if (join === 'STRAIGHT_JOIN') return p.fail('join-kind-paren', p.current())
    return parseJoinGroup(p, join)
  }
  if (isOp(p.current(), '{')) {
    if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.fail('join-kind-odbc', p.current())
    return parseOdbcGroup(p, join)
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
  const body = parseGroupBody(p, 1)
  if (body === NO_MATCH) return NO_MATCH
  const group: GroupNode = { ...body, join }
  return attachJoinCondition(p, group, join) as GroupNode | NoMatch
}

// An ODBC outer join group, `{ OJ tbl [join_op tbl [ON | USING]] ... }`, as a FROM item or a JOIN
// operand. The group holds one or more plain tables with no aliases. Its tables are joined in source
// order, and a LEFT or RIGHT join needs ON, as elsewhere. Commas, nested groups, aliases, and a
// group inside a derived table or a UNION branch decline. The group's keys are `expr` and
// `odbc_outer_join`, with the outer join's `join` and `on` after them when it is a JOIN operand.
function parseOdbcGroup(p: FastSelectParser, join: JoinKeyword | null): GroupNode | NoMatch {
  if (p.joinOperand || p.derivedDepth > 0) return p.fail('odbc-context', p.current())
  p.index += 1
  if (!isWord(p.current(), 'OJ')) return p.fail('odbc-oj', p.current())
  p.index += 1
  const items: FromNode[] = []
  const first = parseGroupTable(p)
  if (first === NO_MATCH) return NO_MATCH
  items.push(first)
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator === null) break
    if (isNaturalJoin(operator.join) || operator.join === 'STRAIGHT_JOIN') return p.fail('odbc-join-kind', p.current())
    p.index += operator.width
    const ref = parseGroupTable(p)
    if (ref === NO_MATCH) return NO_MATCH
    const joined = attachJoinCondition(p, { ...ref, join: operator.join }, operator.join)
    if (joined === NO_MATCH) return NO_MATCH
    items.push(joined as FromNode)
  }
  if (!isOp(p.current(), '}')) return p.fail('odbc-close', p.current())
  p.index += 1
  const group: GroupNode = { expr: items, odbc_outer_join: true }
  if (join === null) return group
  return attachJoinCondition(p, { ...group, join }, join) as GroupNode | NoMatch
}

// Deepest join-group nesting the fast path handles. Each level is one more pair of parentheses.
const MAX_GROUP_DEPTH = 4

// A member of a join group: a plain table, or a parenthesized group nested inside. A group that
// starts with `(SELECT` is a derived table, which declines here.
function parseGroupMember(p: ParseContext, depth: number): FromNode | GroupNode | NoMatch {
  if (isOp(p.current(), '(') && !isWord(p.peekAt(1), 'SELECT')) return parseGroupBody(p, depth + 1)
  return parseGroupTable(p)
}

// The parenthesized part of a join group, `( member {join_op member [ON | USING]} ... )`. The
// result has no join keyword or condition. The caller adds them for an operand. A group at the
// start of a list has neither, as the grammar shapes it. A nested group after a comma declines.
function parseGroupBody(p: ParseContext, depth: number): GroupNode | NoMatch {
  if (depth > MAX_GROUP_DEPTH) return p.fail('group-deep', p.current())
  p.index += 1
  const items: Array<FromNode | GroupNode> = []
  const first = parseGroupMember(p, depth)
  if (first === NO_MATCH) return NO_MATCH
  items.push(first)
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator !== null) {
      // STRAIGHT_JOIN inside a group is not modeled, so it declines. NATURAL takes no condition.
      if (operator.join === 'STRAIGHT_JOIN') return p.fail('group-join-kind', p.current())
      p.index += operator.width
      const ref = parseGroupMember(p, depth)
      if (ref === NO_MATCH) return NO_MATCH
      const joined = attachJoinCondition(p, { ...ref, join: operator.join }, operator.join)
      if (joined === NO_MATCH) return NO_MATCH
      items.push(joined as FromNode | GroupNode)
      continue
    }
    if (!isOp(p.current(), ',')) break
    const previous = items[items.length - 1]
    if (previous.join !== undefined && previous.on == null) return p.fail('join-comma', p.current())
    if (isGroup(previous)) return p.fail('group-comma', p.current())
    p.index += 1
    const ref = parseGroupTable(p)
    if (ref === NO_MATCH) return NO_MATCH
    items.push(ref)
  }
  if (!isOp(p.current(), ')')) return p.fail('group-close', p.current())
  // `(tb)` alone is a parenthesized table, which the grammar shapes differently. It declines.
  if (items.length < 2) return p.fail('group-single', p.current())
  p.index += 1
  const group: GroupNode = { expr: items, parentheses: { length: 1 }, joins: [] }
  return group
}

// The plain tables of a join group in source order, with nested groups flattened. Peggy's
// tableList and alias map read the group's tables this way.
function groupTables(group: GroupNode): FromNode[] {
  const tables: FromNode[] = []
  for (const member of group.expr) {
    if (isGroup(member)) tables.push(...groupTables(member))
    else tables.push(member)
  }
  // A leading group keeps its trailing joins in `joins`, which follow the group's own members.
  for (const joined of group.joins ?? []) tables.push(joined)
  return tables
}

// LATERAL is modeled only in a top-level FROM. Inside a derived table, a JOIN operand, an IN
// subquery or a CREATE ... (SELECT ...) body, Peggy's lists are not pinned, so those decline.
function lateralAllowed(p: FastSelectParser): boolean {
  return p.derivedDepth === 0 && !p.joinOperand && p.subqueryDepth === 0 && !p.inCreateParen
}

// The comma form `, LATERAL (SELECT ...) alias`, with no join keys. The alias is required, and
// the caller allows it only as the last FROM item. It counts as the list's one derived operand.
function parseCommaLateral(p: FastSelectParser): FromItem | NoMatch {
  p.index += 1
  const operand = parseDerivedOperand(p, true)
  if (operand === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.fail('derived-alias', p.current())
  if (p.derivedJoinCount > 0) return p.fail('derived-multiple', p.current())
  p.derivedJoinCount += 1
  return { expr: operand.expr, as: alias, prefix: 'LATERAL' }
}

// A derived JOIN operand: `join_op (SELECT ...) alias [ON expr]`. The alias is required.
// Peggy's JOIN rule for a parenthesized select requires the alias, and the grammar reads
// `on` after it. USING is not modeled for a derived operand, so it declines.
// LEFT and RIGHT need ON, as with a base table.
function parseJoinDerived(p: FastSelectParser, join: JoinKeyword, lateral = false): FromItem | NoMatch {
  if (lateral) p.index += 1
  const operand = parseDerivedOperand(p, true)
  if (operand === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.fail('derived-alias', p.current())
  // A column alias list on a derived JOIN operand is checked by parseDerivedColumnAliases. A LATERAL
  // operand with an alias list is not modeled, so it declines here.
  let columnAliases: string[] | undefined
  if (isOp(p.current(), '(')) {
    if (lateral) return p.fail('derived-alias-list-join', p.current())
    const names = parseDerivedColumnAliases(p, operand.expr.ast)
    if (names === NO_MATCH) return NO_MATCH
    columnAliases = names
  }
  // A second derived operand is modeled only after a leading derived table. A derived operand
  // that a later join follows already declines (derived-not-last), so a join operand can only
  // be preceded by the leading table. Peggy's tableList for this operand starts with the leading
  // table's names, then its own, each name kept once.
  // A LATERAL operand is not probed for its tableList, so it declines here. Neither does a second
  // alias equal to the leading alias, which MySQL rejects as a duplicate.
  if (p.derivedJoinCount > 0 && (p.leadingDerivedTables === null || lateral || p.derivedJoinCount > 1 || alias === p.leadingDerivedAlias)) {
    return p.fail('derived-multiple', p.current())
  }
  p.derivedJoinCount += 1
  if (p.leadingDerivedTables !== null) {
    const merged = p.leadingDerivedTables.slice()
    for (const name of operandTables.get(operand.expr) ?? []) {
      if (!merged.includes(name)) merged.push(name)
    }
    operandTables.set(operand.expr, merged)
  }
  // Peggy puts `prefix: 'LATERAL'` after the alias and before the join keys.
  const joined: DerivedNode = lateral
    ? { expr: operand.expr, as: alias, prefix: 'LATERAL', join }
    : columnAliases === undefined ? { expr: operand.expr, as: alias, join } : { expr: operand.expr, as: alias, column_aliases: columnAliases, join }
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


// A parenthesized join group that leads the top-level FROM list, `( tbl join_op tbl ... ) [join_op tbl ...]`.
// It is not a derived table, so the next token must not be SELECT or WITH, and a nested group at the
// start of the group declines. Peggy keeps trailing joins in the group's `joins`, not in the FROM list.
function isLeadingGroup(p: FastSelectParser, inDerived: boolean, parenClose: boolean): boolean {
  if (inDerived || parenClose || p.joinOperand || p.derivedDepth > 0 || p.subqueryDepth > 0 || p.inCreateParen) return false
  const next = p.peekAt(1)
  return next !== undefined && !isWord(next, 'SELECT') && !isWord(next, 'WITH') && !isOp(next, '(') && !isOp(next, '{')
}

// Parses a leading join group and any trailing plain-table joins. A comma after the group, or a
// trailing join that is a group, derived table, LATERAL, JSON_TABLE or STRAIGHT_JOIN, declines.
function parseLeadingGroup(p: FastSelectParser): FromItem[] | NoMatch {
  const group = parseGroupBody(p, 1)
  if (group === NO_MATCH) return NO_MATCH
  const joins: FromNode[] = []
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator === null) break
    if (operator.join === 'STRAIGHT_JOIN') return p.fail('leading-group-join-kind', p.current())
    p.index += operator.width
    if (isOp(p.current(), '(') || isOp(p.current(), '{') || isWord(p.current(), 'LATERAL') || isJsonTableStart(p)) {
      return p.fail('leading-group-join-operand', p.current())
    }
    const ref = parseTableRef(p)
    if (ref === NO_MATCH) return NO_MATCH
    const joined = attachJoinCondition(p, { ...ref, join: operator.join }, operator.join)
    if (joined === NO_MATCH) return NO_MATCH
    joins.push(joined as FromNode)
  }
  if (isOp(p.current(), ',')) return p.fail('leading-group-comma', p.current())
  const after = p.current()
  if (after !== undefined && !isWord(after, 'WHERE') && !isSelectTail(after) && !(p.unionMember && isSetOpWord(after)) && !atOnDuplicate(p)) {
    return p.fail('table-ref', after)
  }
  group.joins = joins
  return [group]
}

// FROM list: comma-separated table references and joins. A join must follow a table
// reference directly. Anything else, including a comma after a join without ON, declines.
// A derived table is the sole FROM item (see parseDerived), or a JOIN operand (see parseJoin).
// A derived table after a comma, or first in a list with joins, declines.
function parseFrom(p: FastSelectParser, inDerived = false, parenClose = false): FromItem[] | NoMatch {
  // A derived table that leads a list with joins after it. Set below, and used as the first item.
  let leadingDerived: FromItem | null = null
  if (isOp(p.current(), '(') && isLeadingGroup(p, inDerived, parenClose)) {
    return parseLeadingGroup(p)
  }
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
    // Inside a derived table, the closing parenthesis ends the enclosing select, so a join after
    // the derived table declines there. At the top level, a join may follow it.
    // A comma after a top-level leading derived table continues the list in the loop below.
    if (inDerived || (joinOperatorAt(p) === null && !isOp(p.current(), ','))) {
      if (!p.atEnd() && !isWord(p.current(), 'WHERE') && !isSelectTail(p.current()) && !(inDerived && isOp(p.current(), ')'))) {
        return p.fail('table-ref', p.current())
      }
      return [derived]
    }
    leadingDerived = derived
    // The leading derived table counts as the list's one derived operand. A later derived JOIN
    // operand may follow it (see parseJoinDerived), and its tableList starts with these names.
    p.derivedJoinCount += 1
    if (isDerived(derived)) {
      p.leadingDerivedTables = operandTables.get(derived.expr) ?? []
      p.leadingDerivedAlias = derived.as
    }
  }
  const closeAtParen = inDerived || parenClose
  const list: FromItem[] = []
  if (leadingDerived !== null) {
    list.push(leadingDerived)
  } else if (isOp(p.current(), '{')) {
    const odbc = parseOdbcGroup(p, null)
    if (odbc === NO_MATCH) return NO_MATCH
    list.push(odbc)
  } else if (isWord(p.current(), 'DUAL')) {
    // A bare DUAL is the whole FROM list. Peggy emits { type: 'dual' }. A DUAL with an alias, a
    // join, a comma or a qualifier declines, since its trailing tokens are not checked here.
    const next = p.peekAt(1)
    const ends = next === undefined || isWord(next, 'WHERE') || isWord(next, 'UNION') || isSelectTail(next) ||
      (isOp(next, ')') && closeAtParen)
    if (!ends) return p.fail('dual-context', next ?? null)
    p.index += 1
    return [{ type: 'dual' }]
  } else {
    const first = isJsonTableStart(p) ? parseJsonFromItem(p, null) : parseTableRef(p)
    if (first === NO_MATCH) return NO_MATCH
    list.push(first)
  }
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator !== null) {
      p.index += operator.width
      const joined = parseJoin(p, operator.join)
      if (joined === NO_MATCH) return NO_MATCH
      // A JSON_TABLE may only be the left operand of a single join, and nothing may follow it.
      if (list.some(isJsonTable) && list.length > 1) return p.fail('json-not-last', p.current())
      // A JSON_TABLE operand joins only one table, a plain table or another JSON_TABLE.
      if (isJsonTable(joined) && !(list.length === 1 && (isPlainItem(list[0]) || isJsonTable(list[0])))) return p.fail('json-join-context', p.current())
      // A JSON_TABLE operand joins only one plain table, and nothing may follow it.
      if (isJsonTable(joined) && !(list.length === 1 && (isPlainItem(list[0]) || isJsonTable(list[0])))) return p.fail('json-join-context', p.current())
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
    if (!isDual(previous) && previous.join !== undefined && previous.on == null) return p.fail('join-comma', p.current())
    // A comma after an ODBC group is not pinned against the baseline, so it declines.
    if (isGroup(previous) && previous.odbc_outer_join === true) return p.fail('odbc-comma', p.current())
    p.index += 1
    if (isWord(p.current(), 'LATERAL')) {
      if ((p.current() as WordToken).text !== 'LATERAL') return p.fail('lateral-case', p.current())
      // `t, LATERAL (SELECT ...) alias` is modeled only when the table is the sole plain item before the comma.
      // The LATERAL derived table must then be the last FROM item.
      if (list.length !== 1 || !isPlainItem(list[0]) || !isOp(p.peekAt(1), '(')) return p.fail('lateral-comma', p.current())
      if (!lateralAllowed(p)) return p.fail('lateral-context', p.current())
      const lateral = parseCommaLateral(p)
      if (lateral === NO_MATCH) return NO_MATCH
      list.push(lateral)
      if (joinOperatorAt(p) !== null || isOp(p.current(), ',')) return p.fail('lateral-not-last', p.current())
      break
    }
    if (isOp(p.current(), '(')) {
      // `t1, t2, (SELECT ...) alias` is modeled when every earlier item is a plain comma-separated table.
      // The derived table must be the last FROM item and the only derived operand of the list.
      if (!isWord(p.peekAt(1), 'SELECT') || p.derivedJoinCount > 0) return p.fail('derived-comma', p.current())
      if (!list.every((item) => isPlainItem(item) && item.join === undefined)) return p.fail('derived-comma', p.current())
      const derived = parseDerived(p)
      if (derived === NO_MATCH) return NO_MATCH
      if (joinOperatorAt(p) !== null || isOp(p.current(), ',')) return p.fail('derived-not-last', p.current())
      p.derivedJoinCount += 1
      list.push(derived)
      break
    }
    // A JSON_TABLE may only be followed by a comma and a second JSON_TABLE, and nothing else.
    if (list.some(isJsonTable) || isJsonTableStart(p)) {
      if (!(list.length === 1 && isJsonTable(list[0]) && isJsonTableStart(p))) return p.fail('json-comma', p.current())
      const second = parseJsonFromItem(p, null)
      if (second === NO_MATCH) return NO_MATCH
      list.push(second)
      continue
    }
    const ref = parseTableRef(p)
    if (ref === NO_MATCH) return NO_MATCH
    list.push(ref)
  }
  // After the list, only WHERE, a clause handled by parseSelect, or the end of the statement.
  // Inside a derived table the statement also ends at the closing parenthesis.
  const after = p.current()
  if (after !== undefined && !isWord(after, 'WHERE') && !isSelectTail(after) && !(closeAtParen && isOp(after, ')')) && !(p.unionMember && isSetOpWord(after)) && !atOnDuplicate(p)) {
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
  if (!isOp(p.current(), '(')) return { expr: derived.expr, as: alias }
  // A column alias list would be checked against the first branch only. A chain declines.
  if (derived.chained) return p.fail('derived-union-alias-list', p.current())
  const columnAliases = parseDerivedColumnAliases(p, derived.expr.ast)
  if (columnAliases === NO_MATCH) return NO_MATCH
  return { expr: derived.expr, as: alias, column_aliases: columnAliases }
}

// The column alias list of a derived table, `AS alias (c1, ..., cn)`. MySQL 8.4 requires one name
// per column of the inner select (error 1353 otherwise), and the names must differ
// case-insensitively (error 1060). Peggy accepts both, so this declines unless the count matches
// and the names are distinct ASCII plain names. A star in the inner select makes the count unknown,
// so it declines too. Names are kept as typed, as Peggy keeps them.
function parseDerivedColumnAliases(p: FastSelectParser, inner: SelectAst): string[] | NoMatch {
  if (inner.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
    return p.fail('derived-alias-list-star', p.current())
  }
  p.index += 1
  const names: string[] = []
  for (;;) {
    const token = p.current()
    let name: string | null = null
    if (token?.kind === 'word' && !RESERVED_WORDS.has(token.upper)) name = token.text
    else if (token?.kind === 'qident') name = token.value
    if (name === null || !/^[\x00-\x7f]+$/.test(name)) return p.fail('derived-alias-name', token)
    names.push(name)
    p.index += 1
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('derived-alias-list', p.current())
  p.index += 1
  if (names.length !== inner.columns.length) return p.fail('derived-alias-count', p.current())
  const seen = new Set<string>()
  for (const name of names) {
    const key = name.toLowerCase()
    if (seen.has(key)) return p.fail('derived-alias-duplicate', p.current())
    seen.add(key)
  }
  return names
}

// The parenthesized inner select of a derived table, from `(` through `)`. The outer parser
// is left on the token after `)`, where the alias starts. The inner select's table names are
// kept in operandTables, not on the returned node.
function parseDerivedOperand(p: FastSelectParser, joinOperand = false): { expr: DerivedNode['expr'], chained: boolean } | NoMatch {
  p.index += 1
  if (!isWord(p.current(), 'SELECT')) return p.fail('derived-not-select', p.current())
  // One chain of branches: `SELECT ... {UNION [ALL | DISTINCT] SELECT ...}`, closed by `)`. Each
  // branch stops at its UNION token, or at the `)` for the last branch. A single select gives a
  // one-element chain and the same result as before.
  const branches: SelectBody[] = []
  const ops: SetOp[] = []
  const froms: FromItem[] = []
  let carried: ColumnListEntry[] = p.columnList.slice()
  let index = p.index
  let inner: FastSelectParser
  for (;;) {
    inner = new FastSelectParser(p.stream)
    inner.collectMeta = p.collectMeta
    inner.index = index
    inner.derivedDepth = p.derivedDepth + 1
    inner.joinOperand = joinOperand
    inner.unionMember = true
    for (const entry of carried) inner.addColumnEntry(entry)
    const body = inner.parseSelect(true)
    // A subquery inside this derived table counts for the whole statement, not just this select.
    if (inner.subqueryTables.length > 0 || inner.sawSubquery) p.sawSubquery = true
    if (body === NO_MATCH) {
      if (!p.decline) p.decline = inner.decline
      return NO_MATCH
    }
    const stopsAtUnion = isSetOpWord(inner.current())
    // A chain inside a JOIN operand is not modeled. Its tableList merge would need the chain's names.
    if (stopsAtUnion && joinOperand) return p.fail('derived-union-join', inner.current())
    if (stopsAtUnion || branches.length > 0) {
      // Subqueries, JSON_TABLE, derived or join FROM items and ODBC groups inside a chain are not
      // modeled. Peggy's cumulative lists for them differ, so the chain declines.
      if (inner.subqueryTables.length > 0 || inner.sawSubquery || inner.sawJsonTable) {
        return p.fail('derived-union-unmodeled', inner.current())
      }
      if (body.from !== null) {
        const only = body.from[0]
        if (body.from.length !== 1 || isGroup(only) || isDerived(only) || isDual(only) || only.as !== null || only.join !== undefined) {
          return p.fail('derived-union-from', inner.current())
        }
      }
      // ORDER BY, LIMIT and INTO belong to the whole chain in Peggy's output. Only the simple
      // forms are matched, so any of them in a chain declines.
      if (body.orderby !== null || body.limit !== null || body.into !== undefined) {
        return p.fail('derived-union-tail', inner.current())
      }
    }
    branches.push(body)
    if (body.from !== null) froms.push(...body.from)
    if (!stopsAtUnion) break
    // A branch that stopped at its UNION token. The quantifier follows the UNION.
    const joiner = inner.current()
    let next = inner.index + 1
    let op: SetOp = isWord(joiner, 'UNION') ? 'union' : isWord(joiner, 'INTERSECT') ? 'intersect' : 'except'
    if (isWord(p.stream.at(next), 'ALL') || isWord(p.stream.at(next), 'DISTINCT')) {
      // Peggy takes ALL or DISTINCT only after UNION. INTERSECT and EXCEPT with one decline.
      if (op !== 'union') return p.fail('set-op-quantifier', p.stream.at(next) ?? null)
      if (isWord(p.stream.at(next), 'ALL')) op = 'union all'
      else op = 'union distinct'
      next += 1
    }
    ops.push(op)
    carried = inner.columnList.slice()
    index = next
  }
  // The last branch leaves its position on the closing parenthesis. Consume it here so the
  // caller reads the token after the derived table.
  if (!isOp(inner.current(), ')')) return p.fail('derived-close', inner.current())
  inner.index += 1
  p.index = inner.index
  // The outer list continues with the inner entries, in the same order Peggy's one set uses.
  for (const entry of inner.columnList) p.addColumnEntry(entry)
  if (branches.length === 1) {
    const expr: DerivedNode['expr'] = { ast: selectAst(branches[0]), parentheses: true }
    operandTables.set(expr, collectTables(branches[0].from))
    return { expr, chained: false }
  }
  for (let i = 0; i < branches.length - 1; i += 1) {
    branches[i].next = { op: ops[i], body: branches[i + 1] }
  }
  const expr: DerivedNode['expr'] = { ast: selectAst(branches[0]), parentheses: true }
  operandTables.set(expr, collectTables(froms))
  return { expr, chained: true }
}

// The operand of `expr IN (SELECT ...)`, from `(` through `)`. The subset is one plain table with
// no alias, no star, and no further subquery or derived table. Peggy's result holds the inner
// tableList, a snapshot of the inner columnList, and the inner ast. The inner entries join the
// outer columnList in parse order, as for a derived table.
// A subquery operand inside UPDATE, INSERT or DELETE. It returns the same node as the SELECT path.
// Its plain tables and columnList entries merge into the statement's lists in parse order, and
// the statement adds its own tableList entry last. Peggy's lists for these shapes are unions, so
// several subqueries are allowed. Any shape the SELECT path declines declines here too.
export function parseDmlSubquery(p: ParseContext): ExprResult {
  if (!p.collectMeta) return p.fail('subquery', p.current())
  if (!isOp(p.current(), '(')) return p.fail('subquery', p.current())
  p.index += 1
  if (!isWord(p.current(), 'SELECT')) return p.fail('subquery-not-select', p.current())
  if (isOp(p.peekAt(1), '(')) return p.fail('subquery-paren-first', p.peekAt(1))
  const inner = new FastSelectParser(p.stream)
  inner.collectMeta = true
  inner.index = p.index
  inner.subqueryDepth = 1
  inner.joinOperand = true
  for (const entry of p.columnList) inner.addColumnEntry(entry)
  const body = inner.parseSelect(true)
  if (body === NO_MATCH) {
    if (!p.decline) p.decline = inner.decline
    return NO_MATCH
  }
  if (body.from === null) return p.fail('subquery-no-from', p.current())
  if (body.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
    return p.fail('subquery-star', p.current())
  }
  inner.index += 1
  p.index = inner.index
  p.mergingSubquery = true
  for (const entry of inner.columnList) p.addColumnEntry(entry)
  p.mergingSubquery = false
  for (const name of collectTables(body.from)) {
    if (!p.dmlSubqueryTables.includes(name)) p.dmlSubqueryTables.push(name)
  }
  p.dmlSawSubquery = true
  return { ast: selectAst(body) } as unknown as Expr
}

function parseSubqueryOperand(p: FastSelectParser): ExprResult {
  if (p.inCreateParen) return p.fail('subquery-create', p.current())
  if (p.subqueryDepth > 0) return p.fail('subquery-nested', p.current())
  // Peggy's tableList for a later subquery also carries the tables of earlier subqueries in the
  // statement. That cumulative state is not modeled, so a second subquery declines.
  if (p.collectMeta && (p.subqueryTables.length > 0 || p.sawSubquery)) return p.fail('subquery-second', p.current())
  if (!isOp(p.current(), '(')) return p.fail('subquery', p.current())
  p.index += 1
  if (!isWord(p.current(), 'SELECT')) return p.fail('subquery-not-select', p.current())
  // Peggy rejects a parenthesized first projection item in IN and `=` contexts, and in the scalar
  // and EXISTS contexts its output keeps a parentheses_symbol that this path does not produce. Any
  // subquery whose first item starts with `(` declines in every context.
  if (isOp(p.peekAt(1), '(')) return p.fail('subquery-paren-first', p.peekAt(1))
  const inner = new FastSelectParser(p.stream)
  inner.collectMeta = p.collectMeta
  inner.index = p.index
  inner.subqueryDepth = p.subqueryDepth + 1
  // joinOperand makes the inner FROM decline a derived table.
  inner.joinOperand = true
  for (const entry of p.columnList) inner.addColumnEntry(entry)
  const body = inner.parseSelect(true)
  if (body === NO_MATCH) {
    if (!p.decline) p.decline = inner.decline
    return NO_MATCH
  }
  if (body.from === null) return p.fail('subquery-no-from', p.current())
  if (body.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
    return p.fail('subquery-star', p.current())
  }
  // The inner select stopped on its closing parenthesis, which parseSelectStatement checked.
  inner.index += 1
  p.index = inner.index
  for (const entry of inner.columnList) p.addColumnEntry(entry)
  const tables = collectTables(body.from)
  for (const name of tables) {
    if (!p.subqueryTables.includes(name)) p.subqueryTables.push(name)
  }
  return { ast: selectAst(body) } as unknown as Expr
}

// select_stmt for the subset: SELECT, comma-separated items, an optional FROM list,
// then end of input. When inDerived is true, the select ends at its closing parenthesis.
// When parenClose is true, the select stops at a `)` that the caller reads, as in
// CREATE TABLE t (SELECT ...). The select then keeps its full result, including the alias rewrite.
// INTO @var [, @var ...] or INTO OUTFILE | DUMPFILE 'path' at the given position. Only user and
// system variables and one quoted path with no escapes are read. A bare name (`INTO x`), a list
// with a non-variable item, a path with an escape or any other INTO form decline.
function parseSelectInto(p: FastSelectParser, position: SelectInto['position']): SelectInto | NoMatch {
  p.index += 1
  const file = p.current()
  if (isWord(file, 'OUTFILE') || isWord(file, 'DUMPFILE')) {
    const path = p.peekAt(1)
    const plain = path !== undefined && (path.kind === 'string' || path.kind === 'dq') &&
      path.text === (path.kind === 'string' ? `'${path.value}'` : `"${path.value}"`) && !/[\\]/.test(path.value)
    if (!plain) return p.fail('select-into', path ?? null)
    p.index += 2
    const expr = path.kind === 'string'
      ? { type: 'single_quote_string' as const, value: path.value }
      : { type: 'double_quote_string' as const, value: path.value }
    return { keyword: file.upper === 'OUTFILE' ? 'OUTFILE' : 'DUMPFILE', type: 'into', expr, position }
  }
  const expr: Expr[] = []
  for (;;) {
    const token = p.current()
    if (!token || token.kind !== 'var') return p.fail('select-into', token ?? null)
    expr.push({ type: 'var', name: token.name, members: token.members, prefix: token.prefix } as unknown as Expr)
    p.index += 1
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  return { keyword: 'var', type: 'into', expr, position }
}

function parseSelectStatement(p: FastSelectParser, inDerived = false, parenClose = false): SelectBody | SelectParse | NoMatch {
  if (!isWord(p.current(), 'SELECT')) return p.fail('not-select', p.current())
  // The hint comment belongs to this query block. It is read before any modifier, as in Peggy.
  const hints = p.stream.readHints(p.index)
  const body = parseSelectBlock(p, inDerived, parenClose)
  if (hints !== null && body !== NO_MATCH) body.optimizer_hints = hints
  return body
}

function parseSelectBlock(p: FastSelectParser, inDerived: boolean, parenClose: boolean): SelectBody | SelectParse | NoMatch {
  const selectStart = p.index
  p.index += 1
  // The set quantifier (DISTINCT, DISTINCTROW, ALL) is recorded as the uppercase keyword, the
  // same value the grammar's distinct action returns. Peggy reads it before the columns.
  // Query options and modifiers (SQL_NO_CACHE, HIGH_PRIORITY, ...) come before the set quantifier.
  // A word that starts like an option but is not one exactly declines, as Peggy splits it.
  const options: SelectOptionWord[] = []
  for (;;) {
    const word = p.current()
    if (word?.kind !== 'word' || !startsWithSelectOption(word.upper)) break
    if (!isSelectOptionWord(word.upper)) return p.fail('select-option', word)
    options.push(word.upper)
    p.index += 1
  }
  let distinct: SelectDistinct = null
  const quantifier = p.current()
  if (quantifier?.kind === 'word' && SELECT_QUANTIFIERS.has(quantifier.upper)) {
    distinct = quantifier.upper as SelectDistinct
    p.index += 1
  }
  // An option after DISTINCT, ALL or DISTINCTROW declines. Peggy drops the options in that order.
  const headWord = p.current()
  if (headWord?.kind === 'word' && startsWithSelectOption(headWord.upper)) {
    return p.fail('select-option', headWord)
  }
  // Options are only modeled for a top-level select and the first UNION branch. A derived table or a later branch declines.
  if (options.length > 0 && (inDerived || (p.unionMember && p.unionIndex > 0))) return p.fail('select-option', null)
  const columns: ColumnNode[] = []
  for (;;) {
    const column = parseItem(p)
    if (column === NO_MATCH) return NO_MATCH
    columns.push(column)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  // INTO @var sits after the columns, after FROM, or at the end of the statement. Peggy records
  // the position it was read at. Only the user-variable form is handled.
  let into: SelectInto | undefined
  if (isWord(p.current(), 'INTO')) {
    const parsed = parseSelectInto(p, 'column')
    if (parsed === NO_MATCH) return NO_MATCH
    into = parsed
  }
  let from: FromItem[] | null = null
  if (isWord(p.current(), 'FROM')) {
    p.index += 1
    const parsed = parseFrom(p, inDerived, parenClose)
    if (parsed === NO_MATCH) return NO_MATCH
    from = parsed
    if (isWord(p.current(), 'INTO')) {
      if (into !== undefined) return p.fail('select-into', p.current())
      const intoParsed = parseSelectInto(p, 'from')
      if (intoParsed === NO_MATCH) return NO_MATCH
      into = intoParsed
    }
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
  // WINDOW comes after HAVING and before ORDER BY. Only a plain top-level select takes it here.
  // GROUP BY, a derived table and a UNION branch with a WINDOW clause decline.
  let window: WindowClause | null = null
  if (isWord(p.current(), 'WINDOW')) {
    // The parse path runs every top-level select through parseUnionChain, so unionMember is set
    // even for a single select. Only a later union branch declines here.
    if (groupby !== null || inDerived || (p.unionMember && p.unionIndex > 0)) return p.fail('window', p.current())
    const parsedWindow = parseWindowClause(p)
    if (parsedWindow === NO_MATCH) return NO_MATCH
    window = parsedWindow
  }
  const orderby = parseOrderByClause(p)
  if (orderby === NO_MATCH) return NO_MATCH
  const limit = parseLimitClause(p)
  if (limit === NO_MATCH) return NO_MATCH
  // The locking clause follows LIMIT. Peggy attaches it to a plain top-level select only.
  const locking = parseLockingRead(p)
  if (locking === NO_MATCH) return NO_MATCH
  let lockingRead: string | null = null
  if (locking !== null) {
    if (!lockingAllowed(p, inDerived, parenClose)) return p.fail('locking-position', p.current())
    lockingRead = locking
  }
  if (isWord(p.current(), 'INTO')) {
    if (into !== undefined) return p.fail('select-into', p.current())
    const intoParsed = parseSelectInto(p, 'end')
    if (intoParsed === NO_MATCH) return NO_MATCH
    into = intoParsed
  }
  // Every OVER name must be defined by the WINDOW clause, and every defined name must be used.
  // Peggy rejects both, so any mismatch declines.
  if (!windowReferencesMatch(p, selectStart, window)) return p.fail('window', p.current())
  // A UNION branch stops here. parseChainAt parses the next branch. Only the last branch of a
  // chain may own an ORDER BY or LIMIT, because Peggy attaches a trailing one to the last node.
  if (p.unionMember && isSetOpWord(p.current())) {
    if (orderby !== null || limit !== null) return p.fail('union-branch-tail', p.current())
    // A WINDOW on a branch followed by UNION is not verified against Peggy, so it declines.
    if (window !== null) return p.fail('window', p.current())
    const branchStar = columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')
    if (branchStar && columns.length > 1) return p.fail('star-with-items', null)
    return { distinct, options, columns, from, where, groupby, having, orderby, limit, into, window, locking_read: lockingRead }
  }
  if (inDerived) {
    // The inner select ends at its closing parenthesis. The outer parser checks what follows.
    if (!isOp(p.current(), ')')) return p.fail('derived-close', p.current())
    // The inner FROM must be one table: a plain table with no alias and no join, or one derived
    // table (nested). No comma list. Peggy's inner tableList and columnList would differ otherwise.
    if (p.collectMeta && from !== null) {
      const only = from[0]
      if (from.length !== 1 || isGroup(only) || (!isDerived(only) && !isDual(only) && (only.as !== null || only.join !== undefined))) {
        return p.fail('derived-inner-from', null)
      }
    }
    const hasStar = columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')
    if (hasStar && columns.length > 1) return p.fail('star-with-items', null)
    // A derived table's tableList is a snapshot of its own tables. IN subqueries are not modeled there.
    if (p.collectMeta && p.subqueryTables.length > 0) return p.fail('subquery-derived', null)
    return { distinct, columns, from, where, groupby, having, orderby, limit, into, locking_read: lockingRead }
  }
  if (parenClose) {
    if (!isOp(p.current(), ')')) return p.fail('paren-close', p.current())
  } else if (!p.atEnd() && !atOnDuplicate(p)) {
    return p.fail('trailing-token', p.current())
  }
  // Peggy places a bare star entry after the other entries in columnList (`SELECT *, a`), but
  // keeps a qualified star (`t.*`, `db.t.*`) at its source position, as probed against the
  // baseline. A bare star with other items declines. A qualified star with other items is kept.
  const hasBareStar = columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*' && column.expr.table === null)
  if (hasBareStar && columns.length > 1) return p.fail('star-with-items', null)
  // A subquery's column entries keep the qualifiers they were parsed with. An alias in the
  // outer FROM would rewrite the outer entries only, so an aliased FROM with a subquery declines.
  if (p.collectMeta && p.subqueryTables.length > 0 && from !== null && from.some((item) => isDerived(item) || (!isGroup(item) && !isDual(item) && item.as !== null))) {
    return p.fail('subquery-alias', null)
  }
  // In a UNION chain, the earlier branches' FROM items come first, so the alias map and the
  // tableList cover the whole chain. Outside a chain, chainFrom is empty.
  // The AST-only route keeps no lists. It accepts only input whose lists cannot change a
  // decision here (see parseSelectAstOnly), so the empty lists are never read.
  if (!p.collectMeta) {
    // finishColumnList's alias-conflict decline depends only on the FROM items, so it runs here.
    if (buildAliasMap(p, from) === NO_MATCH) return NO_MATCH
    return { distinct, options, columns, from, where, groupby, having, orderby, limit, into, window, locking_read: lockingRead, columnList: [], tableList: [] }
  }
  const allFrom: FromItem[] = [...p.chainFrom, ...(from ?? [])]
  const finalList = finishColumnList(p, allFrom)
  if (finalList === NO_MATCH) return NO_MATCH
  return {
    distinct,
    options,
    columns,
    from,
    where,
    groupby,
    having,
    orderby,
    limit,
    into,
    window,
    locking_read: lockingRead,
    columnList: finalList,
    tableList: collectTables(allFrom, p.subqueryTables),
  }
}

// The alias map of the FROM items: each table name and alias maps to its real table name. A name
// that maps to two different tables declines (see finishColumnList). The AST-only route calls this
// too, so it makes the same decline without the column entries.
function buildAliasMap(p: ParseContext, from: FromItem[] | null): Map<string, string> | NoMatch {
  const alias = new Map<string, string>()
  for (const item of from ?? []) {
    // A derived operand has no table name. Its alias maps to itself, so an outer qualifier
    // `x.col` keeps `x`, as Peggy's output shows. Any other FROM name that matches the alias
    // is a conflict, and it declines, because Peggy's rewrite depends on the order there.
    // A join group holds plain tables with no alias, and each maps to itself.
    // A JSON_TABLE alias is handled as a derived alias. A plain table that shares its name declines.
    const pairs: Array<[string, string]> = []
    if (isGroup(item)) {
      for (const inner of groupTables(item)) pairs.push([inner.table, inner.table])
    } else if (isDual(item)) {
      // DUAL is not a table, so it adds no alias entry.
    } else if (isDerived(item) || isJsonTable(item)) {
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

  return alias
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
  const alias = buildAliasMap(p, from)
  if (alias === NO_MATCH) return NO_MATCH

  // Each entry is `action::qualifier::column`. Only the qualifier can change, so the entry is
  // reused as is unless the alias map rewrites it. entries stays free of duplicates, as the
  // grammar's Set is.
  // Entries stay QSEP-joined, so the qualifier is always a whole identifier. Duplicates are
  // dropped only by the public serializer, on the joined `::` text.
  const entries: string[] = []
  for (const entry of p.columnList) {
    const parts = entry.split(QSEP)
    const qualifier = unescData(parts[1])
    if (qualifier !== '') {
      // The grammar reads aliases from a plain object, so a qualifier that names an
      // Object.prototype member gets a prototype value there. Such input declines.
      if (OBJECT_PROTOTYPE_NAMES.has(qualifier)) return p.fail('prototype-name', null)
      const real = alias.get(qualifier)
      if (real !== undefined && real !== qualifier) parts[1] = escData(real)
    }
    entries.push(parts.join(QSEP))
  }
  return entries
}

// tableList in the grammar is a Set of `select::<db or null>::<table>` strings. A derived
// table contributes the inner select's tables. Peggy's order puts every derived table's inner
// names first, in FROM order, and then the plain table names, also in FROM order.
function collectTables(from: FromItem[] | null, subqueryTables: readonly string[] = []): string[] {
  const set = new Set<string>()
  for (const item of from ?? []) {
    if (!isDerived(item)) continue
    for (const name of operandTables.get(item.expr) ?? []) set.add(name)
  }
  // IN subquery tables follow the derived tables and come before the plain tables.
  for (const name of subqueryTables) set.add(name)
  // A join group's tables are plain names, so they sit in FROM order with the plain tables.
  for (const item of from ?? []) {
    if (isDerived(item) || isJsonTable(item) || isDual(item)) continue
    if (isGroup(item)) {
      for (const inner of groupTables(item)) set.add(`select::${inner.db}::${inner.table}`)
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
  const stream = new TokenStream(input)
  if (isWord(stream.at(0), 'WITH')) return parseWithClause(stream)
  return parseUnionChain(stream, 0, null)
}

// The CTEs of a WITH clause that the outer select reads. Their column entries and table names
// go ahead of the outer select's own entries, in Peggy's order.
interface CteSeed {
  nodes: CteNode[]
  tables: string[]
  entries: ColumnListEntry[]
}

interface CteParse {
  node: CteNode
  tables: string[]
  entries: ColumnListEntry[]
}

// `WITH [RECURSIVE] name [(col, ...)] AS (SELECT ...) [, ...] SELECT ...`. Each CTE body is a
// plain select that ends at its `)`. A UNION body, a derived table, a subquery, a qualified column
// or a column list that does not match the body declines, and Peggy parses the statement.
function parseWithClause(stream: TokenStream): SelectParse | SelectDecline {
  const p = new FastSelectParser(stream)
  p.index = 1
  const recursive = isWord(p.current(), 'RECURSIVE')
  if (recursive) p.index += 1
  const seed: CteSeed = { nodes: [], tables: [], entries: [] }
  const names = new Set<string>()
  for (;;) {
    const cte = parseCte(p, recursive && seed.nodes.length === 0)
    if (cte === NO_MATCH) return { decline: p.decline ?? stream.failed }
    const key = cte.node.name.value.toLowerCase()
    if (names.has(key)) return { decline: { reason: 'cte-duplicate-name', pos: null, token: null } }
    names.add(key)
    seed.nodes.push(cte.node)
    seed.tables.push(...cte.tables)
    seed.entries.push(...cte.entries)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  const parsed = parseUnionChain(stream, p.index, seed)
  if ('decline' in parsed) return parsed
  const tableList = Array.from(new Set([...seed.tables, ...parsed.tableList]))
  return { ...parsed, with: seed.nodes, tableList }
}

// One `name [(col, ...)] AS (SELECT ...)` item. The body parser stops at the closing `)`. Only
// plain word names are modeled. A quoted name declines, as Peggy's name value is not checked here.
function parseCte(p: FastSelectParser, recursive: boolean): CteParse | NoMatch {
  const nameToken = p.current()
  if (nameToken?.kind !== 'word' || RESERVED_WORDS.has(nameToken.upper)) return p.fail('cte-name', nameToken)
  p.index += 1
  let names: string[] | null = null
  if (isOp(p.current(), '(')) {
    p.index += 1
    names = []
    for (;;) {
      const token = p.current()
      if (token?.kind !== 'word' || RESERVED_WORDS.has(token.upper)) return p.fail('cte-column-name', token)
      names.push(token.text)
      p.index += 1
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
    if (!isOp(p.current(), ')')) return p.fail('cte-column-list', p.current())
    p.index += 1
  }
  if (!isWord(p.current(), 'AS')) return p.fail('cte-as', p.current())
  p.index += 1
  if (!isOp(p.current(), '(')) return p.fail('cte-open', p.current())
  p.index += 1
  const bodyStart = p.index
  const body = new FastSelectParser(p.stream)
  body.index = bodyStart
  // A union member stops at its UNION token. The chain parser then takes over.
  body.unionMember = true
  body.unionIndex = 0
  const single = body.parseSelect(false, true)
  if (single === NO_MATCH) {
    if (!p.decline) p.decline = body.decline
    return NO_MATCH
  }
  // A body with a UNION stops at its first UNION token. The chain parser reads the rest, and its
  // last branch ends at the `)`. The chain checks each branch for subqueries and derived tables.
  let result: SelectParse
  let closeIndex: number
  if ('columnList' in single) {
    result = single
    closeIndex = body.index
  } else {
    // The body parser already read the first branch, so the chain continues from it. Parsing that
    // branch again would read its hint from buffered tokens, where readHints returns nothing.
    const end = { index: bodyStart }
    const chain = parseUnionChainAt(p.stream, bodyStart, null, true, end, { parser: body, result: single })
    if ('decline' in chain) {
      p.decline = chain.decline
      return NO_MATCH
    }
    result = chain
    closeIndex = end.index
  }
  if (!isOp(p.stream.at(closeIndex), ')')) return p.fail('cte-close', p.stream.at(closeIndex))
  if (result.into !== undefined || result.locking_read) return p.fail('cte-tail', p.stream.at(closeIndex))
  p.index = closeIndex + 1
  if (body.subqueryTables.length > 0 || body.sawSubquery) return p.fail('cte-subquery', null)
  if (body.sawJsonTable) return p.fail('cte-json-table', null)
  if (result.from !== null && result.from.some((item) => isDerived(item) || isGroup(item) || isJsonTable(item) || isDual(item))) {
    return p.fail('cte-from', null)
  }
  // A qualified entry would be rewritten by the outer alias map in Peggy's order, which is not modeled.
  if (result.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')) return p.fail('cte-qualified', null)
  const entries: ColumnListEntry[] = []
  let columns: CteNode['columns'] = null
  if (names !== null) {
    if (result.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
      return p.fail('cte-column-star', null)
    }
    if (names.length !== result.columns.length) return p.fail('cte-column-count', null)
    const seen = new Set<string>()
    for (const name of names) {
      const key = name.toLowerCase()
      if (seen.has(key)) return p.fail('cte-column-duplicate', null)
      seen.add(key)
    }
    columns = names.map((name) => ({ type: 'column_ref', table: null, column: name, collate: null }))
    for (const name of names) entries.push(`select${QSEP}null${QSEP}${escData(name)}`)
  }
  entries.push(...result.columnList)
  const node: CteNode = { name: { type: 'default', value: nameToken.text }, stmt: { ast: selectAst(result) }, columns }
  if (recursive) node.recursive = true
  return { node, tables: result.tableList, entries }
}

// A top-level chain `SELECT ... {UNION [ALL | DISTINCT] SELECT ...}`. Each branch stops at its
// UNION token, and the next branch runs on a new parser that starts from the columnList and
// FROM items the earlier branches left. Peggy's lists are one cumulative set, so the entries
// carry over in order. Only the last branch keeps an ORDER BY or LIMIT (checked when the branch
// stops). A branch with a derived table or a subquery declines.
function parseUnionChain(stream: TokenStream, start: number, seed: CteSeed | null): SelectParse | SelectDecline {
  return parseUnionChainAt(stream, start, seed, false, null)
}

// True for a branch that ran to the end of its select, which carries the column and table lists.
function isFullParse(result: SelectBody | SelectParse): result is SelectParse {
  return 'columnList' in result
}

// `parenClose` makes the last branch end at a `)`, as a CTE body does. `end` receives the token
// index where the last branch stopped. `first` is a first branch the caller already parsed, with
// the parser that parsed it. It stops at a UNION, so the chain continues from it without a re-parse.
function parseUnionChainAt(
  stream: TokenStream,
  start: number,
  seed: CteSeed | null,
  parenClose: boolean,
  end: { index: number } | null,
  first: { parser: FastSelectParser, result: SelectBody | SelectParse } | null = null,
): SelectParse | SelectDecline {
  const branches: SelectBody[] = []
  const ops: SetOp[] = []
  let carried: ColumnListEntry[] = seed ? seed.entries.slice() : []
  let fromSoFar: FromItem[] = []
  let index = start
  for (;;) {
    const reuse = first !== null && branches.length === 0
    const parser: FastSelectParser = reuse ? first.parser : new FastSelectParser(stream)
    if (!reuse) {
      parser.index = index
      parser.unionMember = true
      parser.unionIndex = branches.length
      parser.chainFrom = fromSoFar
      for (const entry of carried) parser.addColumnEntry(entry)
    }
    const result = reuse ? first.result : parser.parseSelect(false, parenClose)
    if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
    if (end !== null) end.index = parser.index
    // Subqueries and derived tables inside a chain are not modeled. Their lists would need the
    // chain's cumulative state, so such input declines. A single select with no UNION is left
    // to the normal select path.
    const stopsAtUnion = !('columnList' in result)
    if (stopsAtUnion || branches.length > 0) {
      if (parser.subqueryTables.length > 0 || parser.sawSubquery) {
        return { decline: { reason: 'union-subquery', pos: null, token: null } }
      }
      if (parser.sawJsonTable) {
        return { decline: { reason: 'union-json-table', pos: null, token: null } }
      }
      if (result.from !== null && result.from.some((item) => isDerived(item))) {
        return { decline: { reason: 'union-derived', pos: null, token: null } }
      }
      // An ODBC group in a UNION branch is not modeled, as with a derived table.
      if (result.from !== null && result.from.some((item) => isGroup(item) && item.odbc_outer_join === true)) {
        return { decline: { reason: 'union-odbc', pos: null, token: null } }
      }
    }
    if (!isFullParse(result)) {
      // A branch that stopped at its UNION token. The quantifier follows the UNION.
      branches.push(result)
      fromSoFar = [...fromSoFar, ...(result.from ?? [])]
      carried = parser.columnList.slice()
      const joiner = parser.current()
      let next = parser.index + 1
      let op: SetOp = isWord(joiner, 'UNION') ? 'union' : isWord(joiner, 'INTERSECT') ? 'intersect' : 'except'
      if (isWord(stream.at(next), 'ALL') || isWord(stream.at(next), 'DISTINCT')) {
        // Peggy takes an ALL or DISTINCT quantifier only after UNION. INTERSECT and EXCEPT with one
        // decline, so Peggy parses and rejects the statement.
        if (op !== 'union') return { decline: { reason: 'set-op-quantifier', pos: null, token: null } }
        if (isWord(stream.at(next), 'ALL')) op = 'union all'
        else op = 'union distinct'
        next += 1
      }
      ops.push(op)
      index = next
      continue
    }
    // Only the top-level chain checks for trailing input. A CTE body stops at its `)`, and the scan
    // would read into the outer query and decline the outer hint before its owner consumes it.
    if (!parenClose && stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
      return { decline: stream.failed }
    }
    if (branches.length === 0) return result
    // Peggy rewrites a qualifier only for entries parsed after its alias is registered. A chain
    // that has an alias and a qualified entry may differ from that order, so it declines.
    const chainFrom = [...fromSoFar, ...(result.from ?? [])]
    const hasAlias = chainFrom.some((item) => !isGroup(item) && !isDerived(item) && !isDual(item) && item.as !== null)
    const hasQualifier = parser.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')
    if (hasAlias && hasQualifier) return { decline: { reason: 'union-alias-qualifier', pos: null, token: null } }
    // Link each branch to the next. The last branch is `result`. selectAst emits the links as
    // `_next` and `set_op`, and the top branch carries the statement's lists.
    const all: SelectBody[] = [...branches, result]
    for (let i = all.length - 2; i >= 0; i -= 1) {
      all[i].next = { op: ops[i], body: all[i + 1] }
    }
    return { ...all[0], columnList: result.columnList, tableList: result.tableList }
  }
}

// `(SELECT ...) UNION [ALL | DISTINCT] (SELECT ...)`, with an optional ORDER BY and LIMIT after the
// second `)`. Those clauses apply to the whole union, and Peggy puts them on the top node as
// `_orderby` and `_limit`. The top node is the first branch, with `parentheses_symbol`. The second
// branch is linked as `_next`, marked with `_open_parens` and `_close_parens`. Only two branches are
// modeled. A longer chain, a subquery or derived table in a branch, and a qualified outer column
// decline.
export interface ParenUnionParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: SelectAst
}

// `(SELECT ...) <lock>`: a parenthesised select with a locking read after its `)`. Peggy keeps the
// lock text on the top node as `_locking_read`, as written, and leaves `locking_read` null. The
// ORDER BY and LIMIT inside the parentheses stay on the branch. Nothing may follow the lock except
// an optional `;`. A LIMIT after the lock, or a second lock clause, declines.
function parseParenLocked(stream: TokenStream, first: FastSelectParser, firstResult: SelectParse, start: number): ParenUnionParse | SelectDecline {
  const lockParser = new FastSelectParser(stream)
  lockParser.index = start
  const lock = parseLockingRead(lockParser)
  if (lock === NO_MATCH) return { decline: lockParser.decline ?? stream.failed }
  if (lock === null) return { decline: { reason: 'locking-position', pos: null, token: null } }
  if (!lockParser.atEnd() && !isOp(lockParser.current(), ';')) {
    const token = lockParser.current()
    return { decline: { reason: 'trailing-token', pos: token ? token.pos : null, token: token ? token.text : null } }
  }
  if (first.subqueryTables.length > 0 || first.sawSubquery || first.sawJsonTable) {
    return { decline: { reason: 'union-subquery', pos: null, token: null } }
  }
  const from = firstResult.from ?? []
  if (from.some((item) => isDerived(item))) return { decline: { reason: 'union-derived', pos: null, token: null } }
  if (from.some((item) => !isGroup(item) && !isDerived(item) && !isDual(item) && item.as !== null)) {
    return { decline: { reason: 'union-alias', pos: null, token: null } }
  }
  if (firstResult.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')) {
    return { decline: { reason: 'union-qualifier', pos: null, token: null } }
  }
  const ast = {
    ...selectAst(firstResult),
    parentheses_symbol: true,
    locking_read: null,
    _locking_read: lock,
  } as unknown as SelectAst
  return { tableList: collectTables(from), columnList: firstResult.columnList, ast }
}

export function parseParenUnion(input: string): ParenUnionParse | SelectDecline {
  const stream = new TokenStream(input)
  if (!isOp(stream.at(0), '(')) return { decline: { reason: 'paren-union-start', pos: null, token: null } }
  const first = new FastSelectParser(stream)
  first.index = 1
  const firstResult = first.parseSelect(false, true)
  if (firstResult === NO_MATCH || !('columnList' in firstResult)) return { decline: first.decline ?? stream.failed }
  // The first parser stops on its `)`. The UNION token and the second `(` follow it.
  let next = first.index + 1
  if (isWord(stream.at(next), 'FOR') || isWord(stream.at(next), 'LOCK')) return parseParenLocked(stream, first, firstResult, next)
  if (!isWord(stream.at(next), 'UNION')) return { decline: { reason: 'paren-union-only', pos: null, token: null } }
  next += 1
  let op: SetOp = 'union'
  if (isWord(stream.at(next), 'ALL')) {
    op = 'union all'
    next += 1
  } else if (isWord(stream.at(next), 'DISTINCT')) {
    op = 'union distinct'
    next += 1
  }
  if (isWord(stream.at(next), 'SELECT')) return parseParenBareUnion(stream, first, firstResult, next, op)
  if (!isOp(stream.at(next), '(')) return { decline: { reason: 'paren-union-branch', pos: null, token: null } }
  const second = new FastSelectParser(stream)
  second.index = next + 1
  second.chainFrom = firstResult.from ?? []
  for (const entry of first.columnList) second.addColumnEntry(entry)
  const secondResult = second.parseSelect(false, true)
  if (secondResult === NO_MATCH || !('columnList' in secondResult)) return { decline: second.decline ?? stream.failed }
  // Subqueries, derived tables, JSON_TABLE and ODBC groups in a branch are not modeled in a union.
  for (const branch of [first, second]) {
    if (branch.subqueryTables.length > 0 || branch.sawSubquery) return { decline: { reason: 'union-subquery', pos: null, token: null } }
    if (branch.sawJsonTable) return { decline: { reason: 'union-json-table', pos: null, token: null } }
  }
  for (const from of [firstResult.from, secondResult.from]) {
    if (from !== null && from.some((item) => isDerived(item))) return { decline: { reason: 'union-derived', pos: null, token: null } }
    if (from !== null && from.some((item) => isGroup(item) && item.odbc_outer_join === true)) {
      return { decline: { reason: 'union-odbc', pos: null, token: null } }
    }
  }
  // An alias or a qualified column in the union needs Peggy's alias rewrite, which this path does
  // not model. Any qualifier in either branch or in the outer clauses declines.
  const chainFrom = [...(firstResult.from ?? []), ...(secondResult.from ?? [])]
  const hasAlias = chainFrom.some((item) => !isGroup(item) && !isDerived(item) && !isDual(item) && item.as !== null)
  if (hasAlias) return { decline: { reason: 'union-alias', pos: null, token: null } }
  // The outer ORDER BY and LIMIT are read after the second branch's `)`, on a parser that starts
  // from the second branch's column list. Its column entries are appended after the branches' entries.
  const tail = new FastSelectParser(stream)
  tail.index = second.index + 1
  tail.chainFrom = chainFrom
  for (const entry of secondResult.columnList) tail.addColumnEntry(entry)
  const orderby = parseOrderByClause(tail)
  if (orderby === NO_MATCH) return { decline: tail.decline ?? stream.failed }
  const limit = parseLimitClause(tail)
  if (limit === NO_MATCH) return { decline: tail.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) return { decline: stream.failed }
  if (!tail.atEnd()) {
    const token = tail.current()
    return { decline: { reason: 'trailing-token', pos: token ? token.pos : null, token: token ? token.text : null } }
  }
  if (tail.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')) {
    return { decline: { reason: 'union-qualifier', pos: null, token: null } }
  }
  const secondAst = { ...selectAst(secondResult), _open_parens: 1, _close_parens: 1 } as unknown as SelectAst
  const ast = {
    ...selectAst(firstResult),
    parentheses_symbol: true,
    _next: secondAst,
    set_op: op,
    ...(orderby !== null ? { _orderby: orderby } : {}),
    ...(limit !== null ? { _limit: limit } : {}),
  } as unknown as SelectAst
  return { tableList: collectTables(chainFrom), columnList: tail.columnList, ast }
}

// `(SELECT ...) UNION [ALL | DISTINCT] SELECT ...`: a parenthesized first branch and a bare last
// branch. The first branch keeps its own ORDER BY and LIMIT. A trailing ORDER BY and LIMIT apply to
// the whole union, so they go on the top node as `_orderby` and `_limit`, and the bare last branch
// keeps none. The last branch is not wrapped in parentheses, so it has no `_open_parens` or
// `_close_parens`.
function parseParenBareUnion(
  stream: TokenStream,
  first: FastSelectParser,
  firstResult: SelectParse,
  next: number,
  op: SetOp,
): ParenUnionParse | SelectDecline {
  const second = new FastSelectParser(stream)
  second.index = next
  second.chainFrom = firstResult.from ?? []
  for (const entry of first.columnList) second.addColumnEntry(entry)
  const secondResult = second.parseSelect()
  if (secondResult === NO_MATCH) return { decline: second.decline ?? stream.failed }
  if (!('columnList' in secondResult)) return { decline: { reason: 'paren-union-chain', pos: null, token: null } }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) return { decline: stream.failed }
  if (!second.atEnd()) {
    const token = second.current()
    return { decline: { reason: 'trailing-token', pos: token ? token.pos : null, token: token ? token.text : null } }
  }
  for (const branch of [first, second]) {
    if (branch.subqueryTables.length > 0 || branch.sawSubquery) return { decline: { reason: 'union-subquery', pos: null, token: null } }
    if (branch.sawJsonTable) return { decline: { reason: 'union-json-table', pos: null, token: null } }
  }
  for (const from of [firstResult.from, secondResult.from]) {
    if (from !== null && from.some((item) => isDerived(item))) return { decline: { reason: 'union-derived', pos: null, token: null } }
    if (from !== null && from.some((item) => isGroup(item) && item.odbc_outer_join === true)) {
      return { decline: { reason: 'union-odbc', pos: null, token: null } }
    }
  }
  const chainFrom = [...(firstResult.from ?? []), ...(secondResult.from ?? [])]
  const hasAlias = chainFrom.some((item) => !isGroup(item) && !isDerived(item) && !isDual(item) && item.as !== null)
  if (hasAlias) return { decline: { reason: 'union-alias', pos: null, token: null } }
  if (secondResult.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')) {
    return { decline: { reason: 'union-qualifier', pos: null, token: null } }
  }
  const { orderby, limit, ...lastBranch } = secondResult
  const ast = {
    ...selectAst(firstResult),
    parentheses_symbol: true,
    _next: selectAst({ ...lastBranch, orderby: null, limit: null }),
    set_op: op,
    ...(orderby !== null ? { _orderby: orderby } : {}),
    ...(limit !== null ? { _limit: limit } : {}),
  } as unknown as SelectAst
  return { tableList: collectTables(chainFrom), columnList: secondResult.columnList, ast }
}

// True when the first non-space character is `(`. Used to route a parenthesized union.
export function startsWithParen(input: string): boolean {
  const stream = new TokenStream(input)
  return isOp(stream.at(0), '(')
}

// The AST-only route for `astify`: one top-level SELECT parsed without building its column and
// table lists, which astify discards. It returns RESTART when it cannot finish. The caller
// (astOnly in src/mysql-fast.ts) then runs the full fast route on the original input, so this
// route never makes a decline decision of its own.
//
// Accepted here: a flat SELECT, joins, comma lists, qualified columns, subqueries in the
// projection or WHERE, and derived tables. A derived table whose body is a UNION chain is
// accepted, and so is a derived table nested in a derived table. A subquery nested inside
// another subquery restarts.
// Restarted here: a top-level UNION, since its UNION token is a trailing token for this route.
// The list-driven checks that still run are finishColumnList alias conflicts (buildAliasMap
// repeats them from the FROM items) and the prototype-name check on a first name part, which
// declines with reason `ast-only` when collectMeta is off (parseColumnRef, parseStarItem).
export function parseSelectAstOnly(input: string): SelectBody | typeof RESTART {
  const stream = new TokenStream(input)
  const parser = new FastSelectParser(stream)
  parser.collectMeta = false
  const result = parser.parseSelect()
  if (result === NO_MATCH || !('columnList' in result)) return RESTART
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) return RESTART
  return result
}

// Parses one top-level select that starts at token index `start` and must end the input. Other
// statements (CREATE TABLE ... AS SELECT) call this on their own stream, so the select shares it.
// When `aliases` is given, the table aliases of the select (including subqueries) are appended to it.
// A select body for CREATE ... AS SELECT. It accepts a UNION chain, which parseSelectAt does not.
// A single select with no UNION gives the same result as parseSelectAt.
export function parseSelectChainAt(stream: TokenStream, start: number): SelectParse | SelectDecline {
  return parseUnionChain(stream, start, null)
}

export function parseSelectAt(stream: TokenStream, start: number, aliases?: string[]): SelectParse | SelectDecline {
  const parser = new FastSelectParser(stream)
  parser.index = start
  const result = parser.parseSelect()
  if (result === NO_MATCH || !('columnList' in result)) {
    return { decline: parser.decline ?? stream.failed }
  }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  if (aliases) aliases.push(...parser.tableAliases)
  return result
}

// Parses a top-level select for INSERT ... SELECT. The select may end before a trailing
// ON DUPLICATE KEY UPDATE, and `end` is the token index where it stopped. The caller checks the
// rest of the input. A scan failure after the select is caught by the caller at the end of input.
export function parseSelectBeforeOnDuplicate(stream: TokenStream, start: number, aliases: string[]): (SelectParse & { end: number }) | SelectDecline {
  const parser = new FastSelectParser(stream)
  parser.index = start
  parser.stopAtOnDuplicate = true
  const result = parser.parseSelect()
  if (result === NO_MATCH || !('columnList' in result)) {
    return { decline: parser.decline ?? stream.failed }
  }
  aliases.push(...parser.tableAliases)
  return { ...result, end: parser.index }
}

// Parses a select that starts at token index `start` and ends at a closing parenthesis, as in
// CREATE TABLE t (SELECT ...). `close` is the index of that `)`. The caller reads the rest of
// the input. Clauses placed after the `)` are the caller's to decline.
export function parseParenSelectAt(stream: TokenStream, start: number): (SelectParse & { close: number }) | SelectDecline {
  const parser = new FastSelectParser(stream)
  parser.index = start
  parser.inCreateParen = true
  const result = parser.parseSelect(false, true)
  if (result === NO_MATCH || !('columnList' in result)) {
    return { decline: parser.decline ?? stream.failed }
  }
  return { ...result, close: parser.index }
}

