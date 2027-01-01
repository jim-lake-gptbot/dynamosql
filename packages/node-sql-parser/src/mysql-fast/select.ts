import { NO_MATCH, QSEP, assignNode, entryQualSegment, escData, isDerived, isDual, isGroup, isJsonTable, selectAst, soleLeadingGroup, unescData, varNode } from './ast'
import type { SelectInto, WindowClause } from './ast'
import type { OptimizerHintItem } from './hints'
import type {
  CollateNode, ColumnNode, ColumnRefNode, CteNode, DerivedNode, ExprResult, Expr, FromItem, FromNode, GroupByModifier, GroupByNode, GroupNode, JoinKeyword,
  JsonOnClause, JsonPath, JsonTableColumn, JsonTableNode,
  LimitNode, LimitSeparator, NoMatch, SelectAst, SelectBody, SelectDecline, SelectDistinct, SelectParse,
  ColumnListEntry, IndexHint, SetOp, StringNode, DoubleQuoteStringNode, UsingColumn, ValuesSource,
} from './ast'
import { ParseContext } from './context'
import { RESTART } from './ast'
import { TokenStream } from './tokens'
import {
  CODE_COUNT, CODE_IS_WORD, CODE_UPPER, C_ALL, C_AS, C_ASSIGN, C_BIT, C_BY, C_COLUMNS, C_COLLATE,
  C_COMMA, C_CROSS, C_DATE, C_DEFAULT, C_DISTINCT, C_DOT, C_DQ, C_DUAL, C_DUMPFILE, C_DUPLICATE, C_EMPTY, C_EOF,
  C_ERROR, C_EXISTS, C_FAIL, C_FOR, C_FORCE, C_FROM, C_GO, C_GROUP, C_HAVING, C_HEX, C_IGNORE, C_IN,
  C_INDEX, C_INNER, C_INTERSECT, C_INTO, C_JOIN, C_JSON, C_JSON_TABLE, C_KEY, C_LATERAL, C_LBRACE, C_LEFT, C_LIMIT, C_NATURAL,
  C_LOCK, C_LOCKED, C_LP, C_MINUS, C_MODE, C_NESTED, C_NOWAIT, C_NULL, C_NUM, C_OJ, C_OF, C_ON, C_OFFSET,
  C_ORDINALITY, C_ORDER, C_OUTER, C_OUTFILE, C_PARAM, C_PARTITION, C_PATH, C_QIDENT, C_RBRACE, C_RECURSIVE, C_RIGHT,
  C_ROW, C_RP, C_SELECT, C_SHARE, C_STAR, C_STRAIGHT_JOIN, C_STR, C_UNION, C_UPDATE, C_USE, C_USING,
  C_VALUE, C_VALUES, C_VAR, C_WHERE, C_WINDOW, C_WITH, C_WORD,
} from './codes'
import { parseRow, parseTableName } from './insert'
import type { ExprListNode } from './insert'
import type { DeclineInfo, VariableToken } from './scanner'
import { parseTypeKeyword } from './create-table'
import { numericLiteral } from './number'
import { startsWithSelectOption, isSelectOptionWord, OBJECT_PROTOTYPE_NAMES } from './constants'
import type { SelectOptionWord } from './constants'
import { parseExpression, parseAdditive, isRejectedSystemVariable } from './expressions'
import { isVarNamePart, skipSpaceComments } from './scanner'
import { parsePartitionList } from './partition'
import { parseOrderByClause } from './orderby'
import { parseWindowClause } from './window'

// Select-level grammar: the projection list, aliases, FROM and table references, the
// WHERE, GROUP BY, HAVING, ORDER BY and LIMIT clauses, and the final column-list and
// table-list metadata. This module owns the per-call parser class.

// — v2 stream reads for this ported module (bench-results/design/token-stream-v1.md §Grammar
// consumption, port-select). Predicate reads go to codeAt + the code tables below; payload reads
// (names, alias texts, literal values, number parts/text, var fields) go to the lazy
// upperAt/textAt/valueAt/partsAt/numberTextAt/varAt accessors; decline diagnostics go to p.failAt.
// Object tokens stay materialized only at: the rare `x := expr` var-item payload (see
// parseItemAssign), and the terminal-decline `declineAt` builder (a diagnostic read, like failAt).

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant. codeAt never allocates, and C_EOF/C_FAIL are neither a word class nor an op code.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

// The decline object the old hand-built `{ reason, pos: token.pos, token: token.text }` returns
// (statement tails that report the decline directly instead of through p.decline). The materialize
// runs only when the decline is produced, the same as failAt's diagnostic read; the old code
// reported {null,null} for both EOF and scan failure here (no stream.failed fallback), so the
// bridge token read reproduces that exactly.
function declineAt(stream: TokenStream, reason: string, index: number): SelectDecline {
  const token = stream.at(index)
  return { decline: { reason, pos: token ? token.pos : null, token: token ? token.text : null } }
}

// module tables — built from the ORIGINAL text sets so membership stays exactly as before
// (same pattern as expressions.ts): a code with no dedicated entry keeps its upper compare behind
// a C_WORD gate at the site that uses the table.
const upperToCode = new Map<string, number>()
for (let c = 42; c < CODE_COUNT; c += 1) {
  if (CODE_IS_WORD[c] === 1) upperToCode.set(CODE_UPPER[c] as string, c)
}
const tableForUppers = (uppers: Iterable<string>): Uint8Array => {
  const table = new Uint8Array(CODE_COUNT)
  for (const u of uppers) { const c = upperToCode.get(u); if (c !== undefined) table[c] = 1 }
  return table
}

// SELECT query options (constants.ts SELECT_OPTION_LIST). All seven carry dedicated codes, so the
// table answers both the exact-match test (isSelectOptionWord) and, for dedicated ordinals, the
// starts-with test: no OTHER dedicated spelling starts with an option word (checked against the
// frozen codebook), so a dedicated word leads an option only when it is one. The prefix case
// needs the source spelling, which only a generic C_WORD ordinal can have.
const SELECT_OPTION_CODES: Uint8Array = tableForUppers([
  'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_BIG_RESULT', 'SQL_SMALL_RESULT', 'SQL_BUFFER_RESULT',
  'HIGH_PRIORITY', 'STRAIGHT_JOIN',
])
const isSelectOptionCodeAt = (code: number): boolean => SELECT_OPTION_CODES[code] === 1

// True at ordinal `index` for the old `startsWithSelectOption(word.upper)` over a word ordinal.
function startsWithSelectOptionAt(p: ParseContext, index: number): boolean {
  const code = p.stream.codeAt(index)
  if (SELECT_OPTION_CODES[code] === 1) return true
  return code === C_WORD && startsWithSelectOption(p.stream.upperAt(index))
}

// The words that join two select branches. MINUS, INTERSECT and EXCEPT chain like UNION, left to
// right. MINUS is a reserved word everywhere else (it can never be an alias), as in the grammar.
// All four carry dedicated codes.
const SETOP_CODES: Uint8Array = tableForUppers(['UNION', 'MINUS', 'INTERSECT', 'EXCEPT'])
function isSetOpCode(code: number): boolean {
  return SETOP_CODES[code] === 1
}

// The branch's set_op label for a joiner code: 'union' 'minus' 'intersect' 'except'. The ALL and
// DISTINCT quantifier only follows UNION in the grammar (`set_op_chain` otherwise).
function setOpFromCode(code: number): SetOp {
  if (code === C_UNION) return 'union'
  if (code === C_MINUS) return 'minus'
  return code === C_INTERSECT ? 'intersect' : 'except'
}

// Keywords that may follow the FROM list. Each one starts a clause that parseSelect handles.
// COLLATE is the statement-level collate_expr (read after ORDER BY, wave 2i). All dedicated.
const SELECT_TAIL_CODES: Uint8Array = tableForUppers([
  'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'INTO', 'FOR', 'LOCK', 'COLLATE',
])
function isSelectTailCode(code: number): boolean {
  return SELECT_TAIL_CODES[code] === 1
}

// Peggy's table_base rejects any bare name starting with DUAL (see insert.ts isDualPrefix); DUAL
// carries a dedicated code, so only a generic C_WORD can be a longer DUAL-prefixed word.
function isDualPrefixAt(p: ParseContext, index: number): boolean {
  const code = p.stream.codeAt(index)
  return code === C_DUAL || (code === C_WORD && p.stream.upperAt(index).startsWith('DUAL'))
}

// The `set_op_stmt` tail starts (parseParenTail): all four words are dedicated.
function isParenTailStartCode(code: number): boolean {
  return code === C_ORDER || code === C_LIMIT || code === C_FOR || code === C_LOCK
}

// JSON_TABLE column types whose shape comes from parseTypeKeyword: the declaration lives with the
// JSON_TABLE section below; the dedicated-code part of its membership is JSON_TABLE_SHAPED_CODES
// built there.


// Peggy's index-name check rejects the fast reserved words except these three, which it accepts
// as bare index names. All three are dedicated, so no C_WORD ordinal can name one.
const INDEX_NAME_RESERVED_EXCEPTIONS_CODES: Uint8Array = tableForUppers(['GO', 'MINUS', 'PRIMARY'])

// Alias tables: SELECT_QUANTIFIERS all carry dedicated codes.
const SELECT_QUANTIFIER_CODES: Uint8Array = tableForUppers(['DISTINCT', 'DISTINCTROW', 'ALL'])

type AliasResult = string | null | NoMatch

// Deepest derived-table nesting the fast path handles. Peggy's output was checked for up to
// three wrappers.
const MAX_DERIVED_DEPTH = 3

// Table names of each derived operand, keyed by its wrapper `expr` object. The wrapper itself
// carries no tableList, so the outer tableList and a JOIN operand's merge read these names from
// here. The map is private to this module and is never written to the finished AST.
const operandTables = new WeakMap<object, string[]>()

// Per-call parser for one SELECT statement. The expression grammar lives in expressions.ts
// and functions.ts, and reaches this class only through the abstract parseExpr. A derived
// table's inner select uses a second instance on the same stream, with the outer column list
// copied in as its starting list. The DELETE readers (delete.ts) extend this class so the shared
// table_ref_list machinery below runs on the same instance fields.
export class FastSelectParser extends ParseContext {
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
  // Count of subquery-table names registered before THIS select's FROM clause (a scalar subquery in
  // the column clause). parseSelect sets it at the FROM boundary; the union chain passes it to
  // collectTables per branch so a pre-FROM name sorts ahead of the branch's derived names instead of
  // landing after them (chainTableList would otherwise drop the split and misorder e before c/a).
  unionPreFromCount = 0
  // When false, this select's parse skips building the tableList (the AST-only route discards it, and
  // astify never reads tableList). It gates ONLY the list-building expressions (collectTables /
  // chainTableList), never a decline, so the accepted/declined set and the AST are unchanged; it just
  // keeps tableList work off the astify/astOnly hot path. Defaults true (the public parse route).
  buildTableList = true
  // Set by the parenthesized-union route's chain: its last branch ends at the closing
  // parenthesis, and Peggy's set_op_chain accepts a locking clause on such a node (it has
  // `_close_parens`), unlike a branch followed by an unparenthesized operand.
  parenLockOk = false
  // True while the DML table_ref_list reader (parseDmlFromList) runs. It enables the `{ OJ }`
  // escape in DML lists and join operands (wave 2i); the SELECT group members keep declining it.
  dmlFrom = false
  // True for the body reader of a `( SELECT ... )` subquery operand. The wave-2h merge applies the
  // operand's alias map to the shared column list, so the inner FROM subset widens (joined and
  // aliased items are modeled there); every other inDerived reader keeps the narrower list shape.
  scalarSubquery = false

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
    // The direct-SelectAst exits of parseSelectBlock only fire for the top-level AST-only route
    // (`collectMeta=false && !inDerived && !parenClose`), which calls parseSelectStatement directly
    // (see parseSelectAstOnly). Every route through this method has collectMeta on or parses a
    // derived/parenthesized body, so it never yields a bare SelectAst here.
    return parseSelectStatement(this, inDerived, parenClose) as SelectBody | SelectParse | NoMatch
  }
}

// expr_list for GROUP BY: expr (',' expr)*, returned as a plain array.
function parseExprArray(p: ParseContext): Expr[] | NoMatch {
  const values: Expr[] = []
  for (;;) {
    const value = p.parseExpr()
    if (value === NO_MATCH) return NO_MATCH
    values.push(value)
    if (p.code() !== C_COMMA) return values
    p.index += 1
  }
}

// where_clause: or_and_where_expr. The grammar's tail only ever sees a comma, because every
// AND, OR, XOR, && and || is consumed inside expr. A comma list becomes an expr_list.
export function parseWhere(p: ParseContext): ExprResult {
  const first = p.parseExpr()
  if (first === NO_MATCH) return NO_MATCH
  // A top-level comma is not valid SQL here (MySQL 8.4 gives 1064). Decline so Peggy rejects it.
  if (p.code() !== C_COMMA) return first
  return NO_MATCH
}

// number_or_param for LIMIT. MySQL takes unsigned digits only, so signs, decimals, exponents
// and hex decline. `?` declines too. Values above MySQL's 18446744073709551615 maximum decline,
// so Peggy decides them (it currently accepts larger values, see the report). Values above
// Number.MAX_SAFE_INTEGER become bigint nodes through numericLiteral, as Peggy does.
const LIMIT_MAX = BigInt('18446744073709551615')
function parseLimitNumber(p: ParseContext): Expr | NoMatch {
  const index = p.index
  const code = p.code()
  // The old token.text equality is kept on numberTextAt (the bridge text rule) so the check is
  // the same predicate the control ran; the value itself still comes from partsAt (trap 11).
  if (code === C_NUM) {
    const parts = p.stream.partsAt(index)
    if (parts.intDigits !== '' && !parts.dot && parts.fracDigits === '' && parts.exp === null &&
        p.stream.numberTextAt(index) === parts.intDigits && BigInt(parts.intDigits) <= LIMIT_MAX) {
      p.index += 1
      return numericLiteral('', parts)
    }
  }
  // Peggy's number_or_param second alternative: a bare `?` marker, with no suffix node.
  if (code === C_PARAM) {
    p.index += 1
    return { type: 'origin', value: '?' }
  }
  return p.failAt('limit-value', index)
}

export { parseOrderByClause } from './orderby'

// LIMIT n [, m] or LIMIT n OFFSET m. Returns null when the clause is absent.
export function parseLimitClause(p: ParseContext): LimitNode | null | NoMatch {
  if (p.code() !== C_LIMIT) return null
  p.index += 1
  const first = parseLimitNumber(p)
  if (first === NO_MATCH) return NO_MATCH
  const values: Expr[] = [first]
  let separator: LimitSeparator = ''
  if (p.code() === C_COMMA) {
    separator = ','
  } else if (p.code() === C_OFFSET) {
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
  const stream = p.stream
  const parts: string[] = []
  for (;;) {
    const firstIndex = p.index
    const first = stream.codeAt(firstIndex)
    const second = stream.codeAt(firstIndex + 1)
    if (first === C_FOR && (second === C_UPDATE || second === C_SHARE)) {
      parts.push(stream.textAt(firstIndex), stream.textAt(firstIndex + 1))
      p.index += 2
      if (p.code() === C_OF) {
        p.index += 1
        const names: string[] = []
        for (;;) {
          const name = lockingNameAt(p, p.index)
          if (name === null) return p.failAt('locking-name', p.index)
          names.push(name)
          p.index += 1
          if (p.code() !== C_COMMA) break
          p.index += 1
        }
        parts.push(`OF ${names.join(', ')}`)
      }
      const optionIndex = p.index
      if (p.code() === C_NOWAIT) {
        parts.push(stream.textAt(optionIndex))
        p.index += 1
      } else {
        const skipIndex = p.index, locked = stream.codeAt(skipIndex + 1)
        // SKIP is codebook overflow (dedicated budget): the exact-word test is C_WORD + upper.
        const isSkip = stream.codeAt(skipIndex) === C_WORD && stream.upperAt(skipIndex) === 'SKIP'
        if (isSkip && locked === C_LOCKED) {
          parts.push(`${stream.textAt(skipIndex)} ${stream.textAt(skipIndex + 1)}`)
          p.index += 2
        }
      }
    } else if (first === C_LOCK && second === C_IN && stream.codeAt(firstIndex + 2) === C_SHARE && stream.codeAt(firstIndex + 3) === C_MODE) {
      // The old re-test of share/mode (`if (!isWord(share,'SHARE') ...) break`) is the same code
      // the branch condition just proved, so it never fires; kept as the unchanged condition above.
      parts.push(`${stream.textAt(firstIndex)} ${stream.textAt(firstIndex + 1)} ${stream.textAt(firstIndex + 2)} ${stream.textAt(firstIndex + 3)}`)
      p.index += 4
    } else {
      break
    }
  }
  return parts.length === 0 ? null : parts.join(' ')
}

// A table name after OF. An unquoted word must be a plain identifier. A backtick name must hold
// no backtick or backslash, so its raw text is the name. Anything else declines.
function lockingNameAt(p: ParseContext, index: number): string | null {
  const stream = p.stream
  const code = stream.codeAt(index)
  if (CODE_IS_WORD[code] === 1) {
    const text = stream.textAt(index)
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? text : null
  }
  if (code === C_QIDENT) {
    const value = stream.valueAt(index)
    return stream.textAt(index) === `\`${value}\`` && !/[`\\]/.test(value) ? value : null
  }
  return null
}

// A locking clause is accepted on the LAST operand of every query expression, at any nesting
// level (top-level select, UNION chain tail, derived body, CTE body, subquery operand). The
// grammar's set_op_chain throws 'A locking clause cannot be used with a set operation operand'
// only for a non-parenthesized operand that a set operator FOLLOWS, and that case declines here
// through isSetOpWord (Peggy then produces the throw). A non-last select must end at the `)` of
// its enclosing operand, which is the second check. The INSERT ... SELECT body before ON DUPLICATE
// KEY UPDATE keeps declining (2h boundary: the tail node of that reader is not pinned there), and
// so do CREATE ... (SELECT ...) bodies.
function lockingAllowed(p: FastSelectParser, inDerived: boolean, parenClose: boolean): boolean {
  if (p.unionMember && isSetOpCode(p.code())) return false
  if (inDerived || parenClose) return p.code() === C_RP
  return p.derivedDepth === 0 && !p.joinOperand && p.subqueryDepth === 0 && !p.inCreateParen &&
    !p.stopAtOnDuplicate
}

// alias_clause / table_alias_clause. Returns NO_MATCH when the alias is outside the subset, null
// when there is no alias, and the alias text otherwise. `allowGo` mirrors go_alias_ident, the
// rule both clauses run before their reserved-word-checking branches, so bare or AS `GO` is a
// legal alias there (the rest of the reserved words still throw in Peggy). `allowDq` mirrors the
// quoted_ident part of alias_clause only: a double-quoted name is not a table alias (without
// ANSI_QUOTES it is a string), so table_alias_clause never takes it.
export function parseAlias(
  p: ParseContext,
  opts: { allowGo?: boolean, allowDq?: boolean } = {},
): AliasResult {
  const stream = p.stream
  const index = p.index
  const code = stream.codeAt(index)
  if (code === C_AS) {
    const nameIndex = index + 1
    const nameCode = stream.codeAt(nameIndex)
    if (nameCode === C_QIDENT) {
      const value = stream.valueAt(nameIndex)
      if (OBJECT_PROTOTYPE_NAMES.has(value)) return p.failAt('prototype-name', nameIndex)
      p.index += 2
      return value
    }
    if (nameCode === C_DQ) {
      const value = stream.valueAt(nameIndex)
      // double_quoted_ident is `"..."` with [^"]+ inside: no quote chars in the value and at least
      // one character, so `AS ""` and a doubled-quote run are not aliases.
      if (!opts.allowDq || value.length === 0 || value.includes('"')) return p.failAt('alias', index)
      p.index += 2
      return value
    }
    if (CODE_IS_WORD[nameCode] !== 1) return p.failAt('alias', index)
    if (!(opts.allowGo && nameCode === C_GO) && stream.isReservedAt(nameIndex)) return p.failAt('reserved-alias', nameIndex)
    if (OBJECT_PROTOTYPE_NAMES.has(stream.textAt(nameIndex))) return p.failAt('prototype-name', nameIndex)
    p.index += 2
    return stream.textAt(nameIndex)
  }
  if (code === C_QIDENT) {
    const value = stream.valueAt(index)
    if (OBJECT_PROTOTYPE_NAMES.has(value)) return p.failAt('prototype-name', index)
    p.index += 1
    return value
  }
  if (CODE_IS_WORD[code] === 1) {
    if (stream.isReservedAt(index) && !(opts.allowGo && code === C_GO)) return null
    if (OBJECT_PROTOTYPE_NAMES.has(stream.textAt(index))) return p.failAt('prototype-name', index)
    p.index += 1
    return stream.textAt(index)
  }
  return null
}

// Star item: `*`, `tbl.*`, `db.tbl.*`. Returns null when the item is not a star.
// The column list entry is `select::<table>::(.*)` with the table or db and table as
// written. A star with no table records `select::null::(.*)`.
// `headBare` marks the bare star as the first item of a select-list column clause. The grammar's
// column_clause head alternative adds the star entry in its own action, after every tail item was
// parsed, so the caller defers that entry (parseSelectBlock) and this call skips it.
function parseStarItem(p: ParseContext, headBare = false): ColumnNode | NoMatch | null {
  const stream = p.stream
  const code = p.code()
  if (code === C_STAR) {
    p.index += 1
    if (!headBare && p.collectMeta) p.addColumnEntry(`select${QSEP}null${QSEP}(.*)`)
    return { expr: { type: 'column_ref', table: null, column: '*' } as ColumnRefNode, as: null }
  }
  if (CODE_IS_WORD[code] !== 1 && code !== C_QIDENT) return null
  // Look ahead: parts separated by dots, the last being `*`.
  const parts: Array<{ text: string, quoted: boolean }> = []
  let index = p.index
  for (;;) {
    const partCode = stream.codeAt(index)
    if (partCode === C_EOF || partCode === C_FAIL) return null
    if (CODE_IS_WORD[partCode] === 1) {
      if (parts.length === 0 && stream.isReservedAt(index)) return null
      parts.push({ text: stream.textAt(index), quoted: false })
    } else if (partCode === C_QIDENT) {
      parts.push({ text: stream.valueAt(index), quoted: true })
    } else {
      return null
    }
    index += 1
    if (stream.codeAt(index) !== C_DOT) return null
    index += 1
    if (stream.codeAt(index) === C_STAR) {
      index += 1
      break
    }
    if (parts.length === 2) return null
  }
  // The full path's finishColumnList declines a qualifier that names an Object.prototype member.
  // The AST-only route keeps no entries, so it restarts on one here.
  if (!p.collectMeta && OBJECT_PROTOTYPE_NAMES.has(parts[0].text)) return p.failAt('ast-only', p.index)
  p.index = index
  if (parts.length === 1) {
    if (p.collectMeta) p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}(.*)`)
    return { expr: { type: 'column_ref', table: parts[0].text, column: '*' } as ColumnRefNode, as: null }
  }
  if (p.collectMeta) p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}${escData(parts[1].text)}${QSEP}(.*)`)
  return { expr: { type: 'column_ref', db: parts[0].text, table: parts[1].text, column: '*' } as ColumnRefNode, as: null }
}

// column_list_item: a star item, or an expr followed by an optional alias.
// Scratch for skipSpaceComments in the select-item assign scan (module-level: one parse runs at
// a time, and the value is read immediately after a -1 return).
const ASSIGN_SCAN = { pos: 0 }

// `select_assign_stmt` at the head of a column_list_item (Peggy tries it after the star forms and
// before the expression form): a variable or a bare name, `__` (whitespace and comments), `:=`,
// then a full expr. The bare-name target follows without_prefix_var_decl exactly: ident_name plus
// a mem_chain of non-empty ident_part runs (`a`, `a.b`, `a.1`, `a.1.5`), or a digit-initial run
// (`1`, `1.5`, the digits of a hex or bit literal). Returns null having consumed nothing when the
// text at the item head is not this shape; then the ordinary item path runs unchanged. A var token
// that the expression parser also declines (isRejectedSystemVariable) is a decline, as elsewhere.
//
// The token path is used for a var target (peekAt sees the `:=` directly). The raw forms seek the
// stream past `:=` like the INSERT VALUES cursor: the target token stays the lexer's prev, which
// is at worst an over-strict DIV/MOD split of the first right-hand token (a decline, not a wrong
// accept), and the decline positions of any later failure are unchanged because the `:=` operator
// token is the only one skipped. A `:=` never reaches an expression chain: the loops stop on it,
// so a bare `x := y` inside an expression declines with a trailing-token-style reason, as Peggy
// rejects it there too.
function parseItemAssign(p: ParseContext): ExprResult | null {
  const stream = p.stream
  const index = p.index
  const code = stream.codeAt(index)
  if (code === C_EOF || code === C_FAIL) return null
  if (code === C_VAR) {
    // Deliberate bridge read: this fires only for an actual `@x := ...` projection item (rare), and
    // the exported isRejectedSystemVariable/varNode pair takes the decoded VariableToken payload.
    const token = stream.at(index) as VariableToken
    if (isRejectedSystemVariable(token)) return p.fail('system-variable-form', token)
    if (stream.codeAt(index + 1) !== C_ASSIGN) return null
    p.index += 2
    const right = p.parseExpr()
    if (right === NO_MATCH) return NO_MATCH
    return assignNode(varNode(token.prefix, token.name, token.members, token.varForm, token.quote), ':=', right)
  }
  if (CODE_IS_WORD[code] !== 1 && code !== C_NUM && code !== C_HEX && code !== C_BIT) return null
  const input = stream.source
  const len = input.length
  const start = stream.startAt(index)
  const first = input.charCodeAt(start)
  let name: string
  let members: string[]
  let pos: number
  let numeric = false
  if (first >= 48 && first <= 57) {
    // var_numeric_name: a digit then the whole run of name characters and dots.
    let end = start + 1
    while (end < len && (isVarNamePart(input.charCodeAt(end)) || input.charCodeAt(end) === 46)) end += 1
    name = input.slice(start, end)
    members = []
    numeric = true
    pos = end
  } else if (CODE_IS_WORD[code] === 1) {
    // ident_name plus mem_chain: every member a non-empty ident_part run, directly on the dot.
    name = stream.textAt(index)
    members = []
    pos = stream.endAt(index)
    while (input.charCodeAt(pos) === 46) {
      let end = pos + 1
      while (end < len && isVarNamePart(input.charCodeAt(end))) end += 1
      if (end === pos + 1) return null
      members.push(input.slice(pos + 1, end))
      pos = end
    }
  } else {
    return null
  }
  const at = skipSpaceComments(input, pos, ASSIGN_SCAN)
  if (at === -1) return null
  if (input.charCodeAt(at) !== 58 || input.charCodeAt(at + 1) !== 61) return null
  p.stream.seekTo(p.index + 1, at + 2)
  p.index += 1
  const left = varNode(null, name, members, numeric ? 'numeric' : 'name', '')
  const right = p.parseExpr()
  if (right === NO_MATCH) return NO_MATCH
  return assignNode(left, ':=', right)
}

// column_list_item: a star item, or an expr followed by an optional alias.
// `head` marks the first item of a select-list column_clause. A bare `*` there is the
// column_clause head alternative: its `select::null::(.*)` entry is recorded by the clause action
// after every tail item was parsed, so parseStarItem skips it and parseSelectBlock appends it
// after the loop. Every other star keeps its source position.
export interface ColumnItemOpts {
  head?: boolean
}

export function parseItem(p: ParseContext, opts: ColumnItemOpts = {}): ColumnNode | NoMatch {
  const star = parseStarItem(p, opts.head === true)
  if (star !== null) return star
  const assign = parseItemAssign(p)
  if (assign === NO_MATCH) return NO_MATCH
  if (assign !== null) {
    const alias = parseAlias(p, { allowGo: true, allowDq: true })
    if (alias === NO_MATCH) return NO_MATCH
    return { expr: assign, as: alias }
  }
  const expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  // column_clause head check (also applies to the CREATE-body and LOAD-column callers, where a
  // subquery item is not valid input and Peggy rejects it): the grammar throws when the item's
  // head expression is a select node that projects more than one column. A select node wrapped in
  // an operator is not the head, so it passes, as in Peggy.
  {
    const sub = expr as { ast?: { type?: string, columns?: unknown[] } }
    if (sub.ast !== undefined && sub.ast.type === 'select' && sub.ast.columns !== undefined && sub.ast.columns.length !== 1) {
      return p.failAt('scalar-subquery-columns', p.index)
    }
  }
  const alias = parseAlias(p, { allowGo: true, allowDq: true })
  if (alias === NO_MATCH) return NO_MATCH
  if (p.collectMeta && (expr.type === 'single_quote_string' || expr.type === 'double_quote_string')) {
    p.addColumnEntry(`select${QSEP}null${QSEP}${escData(expr.value)}`)
  }
  // Peggy's select-column rule strips the `as` key that its fulltext_search rule sets, so a top-level
  // MATCH column has no `as` on the node itself. A MATCH in WHERE or in a larger expression keeps it.
  //
  // A bare MATCH column is also where the grammar commits to column_list_item's fulltext branch,
  // which ends at AGAINST(...) or its alias: a COLLATE written right after that point is not the
  // node's jsonb suffix but the statement-tail collate_expr (wave 2i). parseMatch attaches it as
  // the jsonb suffix everywhere; when the item is exactly that bare form, remove it again and
  // rewind the two tokens so parseStatementCollate reads it at its true position. Anything read
  // after the suffix (an alias, or an operator folded around the node) is not the bare form and
  // is invalid there, so the item declines and Peggy rejects it.
  const bare = expr as { type: string, as?: unknown, parentheses?: boolean, collate?: unknown }
  if (bare.type === 'fulltext_search' && bare.collate != null && bare.parentheses !== true) {
    if (alias !== null) return p.failAt('fulltext-collate-tail', p.index)
    delete bare.collate
    p.index -= 2
  } else if (bare.type === 'binary_expr') {
    let node: { type?: string, collate?: unknown, parentheses?: boolean, left?: unknown } | undefined = bare
    while (node !== undefined && node.type === 'binary_expr') node = node.left as typeof node
    if (node !== undefined && node.type === 'fulltext_search' && node.collate != null && node.parentheses !== true) {
      return p.failAt('fulltext-collate-tail', p.index)
    }
  }
  const fulltext = expr as { type: string, as?: unknown }
  if (fulltext.type === 'fulltext_search') delete fulltext.as
  return { expr, as: alias }
}

// The set-op / select-tail / quantifier word tests moved to the module code tables above
// (SETOP_CODES / setOpFromCode / SELECT_TAIL_CODES / isSelectTailCode), built from the same
// exact-spelling sets — every member carries a dedicated code, so the C_WORD ordinal never
// matches, exactly as the old isWord(token, 'X') tests.

// True when the current token starts a top-level ON DUPLICATE KEY UPDATE tail that the caller of
// parseSelectBeforeOnDuplicate reads. Only that caller sets stopAtOnDuplicate.
function atOnDuplicate(p: FastSelectParser): boolean {
  return p.stopAtOnDuplicate && p.code() === C_ON && p.peekCode(1) === C_DUPLICATE
}

// One table reference: `[db.]table [[AS] alias]`. Each name is a bare word or a backtick
// identifier, followed by any index hints. Returns NO_MATCH for anything else, including
// PARTITION and a dual or parenthesized source.
function parseTableRef(p: ParseContext): FromNode | NoMatch {
  const stream = p.stream
  const firstIndex = p.index
  const firstCode = p.code()
  if (CODE_IS_WORD[firstCode] !== 1 && firstCode !== C_QIDENT) return p.failAt('table-ref', firstIndex)
  if (stream.isReservedAt(firstIndex)) return p.failAt('reserved-word', firstIndex)
  if (isDualPrefixAt(p, firstIndex)) return p.failAt('dual-prefix', firstIndex)
  const nextCode = stream.codeAt(firstIndex + 1)
  // Single bare-word table with no following dot and no PARTITION: the common FROM shape. Skips
  // the names array and its entry object; the remaining checks (prototype name, alias, hints)
  // run identically to the general path below.
  if (nextCode !== C_DOT && nextCode !== C_PARTITION) {
    const table = CODE_IS_WORD[firstCode] === 1 ? stream.textAt(firstIndex) : stream.valueAt(firstIndex)
    if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.failAt('prototype-name', firstIndex)
    p.index += 1
    const alias = parseAlias(p, { allowGo: true })
    if (alias === NO_MATCH) return NO_MATCH
    if (alias !== null) p.tableAliases.push(alias)
    const hints = parseIndexHints(p)
    if (hints === NO_MATCH) return NO_MATCH
    const node: FromNode = { db: null, table, as: alias }
    if (hints !== null) node.index_hints = hints
    return node
  }
  const names: Array<{ text: string, quoted: boolean }> = []
  let index = p.index
  for (;;) {
    const partCode = stream.codeAt(index)
    if (partCode === C_EOF || partCode === C_FAIL) return p.fail('unexpected-end', null)
    if (CODE_IS_WORD[partCode] === 1) {
      // table_name checks the first part against reservedMap (table_ident) but the dotted part
      // with table_ident_without_dq, which has no reserved-word check: `db.table` is legal.
      if (names.length === 0 && stream.isReservedAt(index)) return p.failAt('reserved-word', index)
      names.push({ text: stream.textAt(index), quoted: false })
    } else if (partCode === C_QIDENT) {
      names.push({ text: stream.valueAt(index), quoted: true })
    } else {
      return p.failAt('table-ref', index)
    }
    index += 1
    if (stream.codeAt(index) !== C_DOT) break
    index += 1
    if (names.length === 2) return p.failAt('table-ref', index)
  }
  p.index = index
  const table = names[names.length - 1].text
  const db = names.length === 2 ? names[0].text : null
  if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.failAt('prototype-name', firstIndex)
  // Peggy takes PARTITION before the alias, as in `t PARTITION (p0) AS u`, and rejects it after.
  const partition = parsePartitionList(p)
  if (partition === NO_MATCH) return NO_MATCH
  // The alias follows the same rules as a select-list alias.
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  if (alias !== null) p.tableAliases.push(alias)
  const hints = parseIndexHints(p)
  if (hints === NO_MATCH) return NO_MATCH
  const node: FromNode = { db, table, as: alias }
  if (partition !== null) node.partition = partition
  if (hints !== null) node.index_hints = hints
  return node
}

// parsePartitionList lives in ./partition.ts, shared with the INSERT/REPLACE partition clause.

// (INDEX_NAME_RESERVED_EXCEPTIONS_CODES is built in the module table block above.)

function atIndexHint(p: ParseContext): boolean {
  const stream = p.stream
  const code = stream.codeAt(p.index)
  if (code !== C_USE && code !== C_IGNORE && code !== C_FORCE) return false
  const next = stream.codeAt(p.index + 1)
  return next === C_INDEX || next === C_KEY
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
  if (actions.has('USE') && actions.has('FORCE')) return p.failAt('index-hint-mix', p.index)
  return hints
}

// One hint. An empty name list is accepted only for USE, as in MySQL and Peggy.
function parseIndexHint(p: ParseContext): IndexHint | NoMatch {
  const stream = p.stream
  const headIndex = p.index
  // USE/IGNORE/FORCE and INDEX/KEY are all dedicated: the old token.upper payloads are the
  // CODE_UPPER fixed spellings (upperAt returns them for the same cost).
  const action = stream.upperAt(headIndex) as 'USE' | 'IGNORE' | 'FORCE'
  const type = stream.upperAt(headIndex + 1) as 'INDEX' | 'KEY'
  p.index += 2
  let scope: IndexHint['for'] = null
  if (p.code() === C_FOR) {
    if (p.peekCode(1) === C_JOIN) {
      scope = 'JOIN'
      p.index += 2
    } else if (p.peekCode(1) === C_ORDER && p.peekCode(2) === C_BY) {
      scope = 'ORDER BY'
      p.index += 3
    } else if (p.peekCode(1) === C_GROUP && p.peekCode(2) === C_BY) {
      scope = 'GROUP BY'
      p.index += 3
    } else {
      return p.failAt('index-hint-for', p.index)
    }
  }
  if (p.code() !== C_LP) return p.failAt('index-hint-paren', p.index)
  p.index += 1
  const indexes: string[] = []
  if (p.code() !== C_RP) {
    for (;;) {
      const name = parseIndexName(p)
      if (name === NO_MATCH) return NO_MATCH
      indexes.push(name)
      if (p.code() !== C_COMMA) break
      p.index += 1
    }
  }
  if (p.code() !== C_RP) return p.failAt('index-hint-paren', p.index)
  p.index += 1
  if (indexes.length === 0 && action !== 'USE') return p.failAt('index-hint-empty', p.index)
  return { action, type, for: scope, indexes }
}

// A backtick name, or a bare word that Peggy accepts as an index name.
function parseIndexName(p: ParseContext): string | NoMatch {
  const stream = p.stream
  const index = p.index
  const code = stream.codeAt(index)
  if (code === C_QIDENT) {
    p.index += 1
    return stream.valueAt(index).split('``').join('`')
  }
  if (CODE_IS_WORD[code] === 1) {
    // The three exceptions (GO/MINUS/PRIMARY) are all dedicated, so no C_WORD ordinal names one.
    if (stream.isReservedAt(index) && INDEX_NAME_RESERVED_EXCEPTIONS_CODES[code] !== 1) return p.failAt('reserved-index-name', index)
    p.index += 1
    return stream.textAt(index)
  }
  return p.failAt('index-hint-name', index)
}

// True for the NATURAL joins. They take no ON or USING, and the grammar leaves out the `on` key.
function isNaturalJoin(join: JoinKeyword): boolean {
  return join === 'NATURAL JOIN' || join === 'NATURAL LEFT JOIN' || join === 'NATURAL RIGHT JOIN'
}

// The join operator at the current position, with the number of tokens it spans, or null
// when no join starts here. ODBC escapes are not matched, so they reach the trailing-token
// check and decline.
function joinOperatorAt(p: ParseContext): { join: JoinKeyword, width: number } | null {
  const stream = p.stream
  const base = p.index
  const code = stream.codeAt(base)
  // Every join keyword carries a dedicated code, so the old token.upper compares become code
  // compares and the word-class/EOF guard is implied (C_EOF/C_FAIL match none of them).
  if (code === C_JOIN) return { join: 'INNER JOIN', width: 1 }
  if (code === C_INNER && stream.codeAt(base + 1) === C_JOIN) return { join: 'INNER JOIN', width: 2 }
  if (code === C_CROSS && stream.codeAt(base + 1) === C_JOIN) return { join: 'CROSS JOIN', width: 2 }
  if (code === C_STRAIGHT_JOIN) return { join: 'STRAIGHT_JOIN', width: 1 }
  if (code === C_LEFT || code === C_RIGHT) {
    const join: JoinKeyword = code === C_LEFT ? 'LEFT JOIN' : 'RIGHT JOIN'
    if (stream.codeAt(base + 1) === C_JOIN) return { join, width: 2 }
    if (stream.codeAt(base + 1) === C_OUTER && stream.codeAt(base + 2) === C_JOIN) return { join, width: 3 }
  }
  if (code === C_NATURAL) {
    // NATURAL [INNER] JOIN is labeled NATURAL JOIN. NATURAL LEFT|RIGHT [OUTER] JOIN keeps its side.
    if (stream.codeAt(base + 1) === C_JOIN) return { join: 'NATURAL JOIN', width: 2 }
    if (stream.codeAt(base + 1) === C_INNER && stream.codeAt(base + 2) === C_JOIN) return { join: 'NATURAL JOIN', width: 3 }
    const second = stream.codeAt(base + 1)
    const side = second === C_LEFT ? 'NATURAL LEFT JOIN' : second === C_RIGHT ? 'NATURAL RIGHT JOIN' : null
    if (side !== null) {
      if (stream.codeAt(base + 2) === C_JOIN) return { join: side, width: 3 }
      if (stream.codeAt(base + 2) === C_OUTER && stream.codeAt(base + 3) === C_JOIN) return { join: side, width: 4 }
    }
  }
  return null
}

// The ON or USING clause that follows a joined table or group, and the rules for it. A join
// without ON or USING is accepted only for INNER, CROSS and STRAIGHT_JOIN, where the grammar gives
// `on: null`. LEFT and RIGHT need ON (or USING), and the grammar throws without either, so that
// input declines. NATURAL joins take neither ON nor USING. join_op — STRAIGHT_JOIN included —
// takes USING in the grammar's second table_join alternative (MySQL 8.4 accepts it too).
function attachJoinCondition(p: ParseContext, joined: FromNode | GroupNode, join: JoinKeyword): FromNode | GroupNode | NoMatch {
  if (isNaturalJoin(join)) {
    const code = p.code()
    if (code === C_ON || code === C_USING) return p.failAt('natural-condition', p.index)
    return joined
  }
  if (p.code() === C_ON) {
    p.index += 1
    const on = p.parseExpr()
    if (on === NO_MATCH) return NO_MATCH
    joined.on = on
    return joined
  }
  if (p.code() === C_USING) {
    const columns = readUsingColumns(p)
    if (columns === NO_MATCH) return NO_MATCH
    joined.using = columns
    return joined
  }
  if (join === 'LEFT JOIN' || join === 'RIGHT JOIN') return p.failAt('join-needs-on', p.index)
  joined.on = null
  return joined
}

// The `USING (col, ...)` clause. Columns are ident_without_kw_type: a bare word (reserved words
// included) or a backtick name. attachJoinCondition and the derived-join operand share this.
function readUsingColumns(p: ParseContext): UsingColumn[] | NoMatch {
  const stream = p.stream
  p.index += 1
  if (p.code() !== C_LP) return p.failAt('using', p.index)
  p.index += 1
  const columns: UsingColumn[] = []
  for (;;) {
    const index = p.index
    const code = stream.codeAt(index)
    if (CODE_IS_WORD[code] === 1) {
      columns.push({ type: 'default', value: stream.textAt(index) })
    } else if (code === C_QIDENT) {
      columns.push({ type: 'backticks_quote_string', value: stream.valueAt(index) })
    } else {
      return p.failAt('using', index)
    }
    p.index += 1
    if (p.code() === C_RP) break
    if (p.code() !== C_COMMA) return p.failAt('using', p.index)
    p.index += 1
  }
  p.index += 1
  return columns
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
// INTEGER/TIME/CHAR/BOOLEAN carry dedicated codes, the rest are codebook overflow (C_WORD upper
// fallback at the site).
const JSON_TABLE_SHAPED_CODES: Uint8Array = tableForUppers(JSON_TABLE_SHAPED_TYPES)

function isPlainStringAt(p: ParseContext, index: number): boolean {
  const stream = p.stream
  return stream.codeAt(index) === C_STR && stream.textAt(index) === `'${stream.valueAt(index)}'`
}

function isJsonTableStart(p: ParseContext): boolean {
  return p.code() === C_JSON_TABLE && p.peekCode(1) === C_LP
}

// A FROM item that is a plain table reference: no derived table, group or JSON_TABLE.
function isPlainItem(item: FromItem): item is FromNode {
  return !isGroup(item) && !isDerived(item) && !isJsonTable(item)
}

// The same list test without the array narrowing: `items.every(isPlainItem)` (even through a
// hoisted boolean const) also narrows the mutable `items` to FromNode[], which would reject a
// later push of another FromItem member. This wrapper runs the identical test and returns a plain
// boolean, so `items` keeps its declared element type.
function allPlainItems(items: FromItem[]): boolean {
  return items.every(isPlainItem)
}

// A plain quoted string: no doubled quote and no backslash, so the value is the source text between
// the quotes. Single quotes give single_quote_string and double quotes give double_quote_string.
function plainQuotedAt(p: ParseContext, index: number): JsonPath | null {
  const stream = p.stream
  const code = stream.codeAt(index)
  if (code === C_STR && stream.textAt(index) === `'${stream.valueAt(index)}'`) {
    return { type: 'single_quote_string', value: stream.valueAt(index) }
  }
  if (code === C_DQ && stream.textAt(index) === `"${stream.valueAt(index)}"`) {
    return { type: 'double_quote_string', value: stream.valueAt(index) }
  }
  return null
}

function isBehaviorCode(code: number): boolean {
  return code === C_ERROR || code === C_NULL || code === C_DEFAULT
}

// The keyword after ON: EMPTY is `on empty`, ERROR is `on error`. Anything else is not a clause.
function onKindCode(code: number): 'on empty' | 'on error' | null {
  if (code === C_EMPTY) return 'on empty'
  if (code === C_ERROR) return 'on error'
  return null
}

// The ON EMPTY and ON ERROR clauses after a column path. Each kind appears at most once, in either
// order. A DEFAULT value must be a plain quoted string, so a number, TRUE or FALSE declines.
// Returns the clauses keyed by kind, in Peggy's on_empty, on_error order.
function parseJsonOnClauses(p: FastSelectParser): { on_empty: JsonOnClause | null, on_error: JsonOnClause | null } | NoMatch {
  const clauses: JsonOnClause[] = []
  while (clauses.length < 2 && isBehaviorCode(p.code())) {
    const wordCode = p.code()
    // The old `word?.kind !== 'word'` guard is unreachable: the loop entry already proves one of
    // the three dedicated behavior codes.
    p.index += 1
    let defaultValue: JsonPath | null = null
    if (wordCode === C_DEFAULT) {
      defaultValue = plainQuotedAt(p, p.index)
      if (defaultValue?.type !== 'single_quote_string') return p.failAt('json-on-default', p.index)
      p.index += 1
    }
    if (p.code() !== C_ON) return p.failAt('json-on', p.index)
    p.index += 1
    const kindIndex = p.index
    const type = onKindCode(p.code())
    if (type === null) return p.failAt('json-on', kindIndex)
    p.index += 1
    if (clauses.some((item) => item.type === type)) return p.failAt('json-on-repeat', kindIndex)
    const clause: JsonOnClause = defaultValue !== null
      ? { type, behavior: 'DEFAULT', value: { type: 'single_quote_string', value: defaultValue.value } }
      : { type, behavior: wordCode === C_NULL ? 'NULL' : 'ERROR', value: null }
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
  const path = plainQuotedAt(p, p.index)
  if (path === null) return p.failAt('json-column-path', p.index)
  p.index += 1
  if (p.code() !== C_COLUMNS) return p.failAt('json-table-columns', p.index)
  p.index += 1
  if (p.code() !== C_LP) return p.failAt('json-table-columns', p.index)
  p.index += 1
  const columns = parseJsonColumnList(p)
  if (columns === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('json-table-columns', p.index)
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
    if (p.code() !== C_COMMA) return columns
    p.index += 1
  }
}

function parseJsonColumn(p: FastSelectParser): JsonTableColumn | NoMatch {
  const stream = p.stream
  const base = p.index
  if (stream.codeAt(base) === C_NESTED && stream.codeAt(base + 1) === C_PATH) return parseJsonNested(p)
  const nameIndex = base
  const nameCode = stream.codeAt(nameIndex)
  if (CODE_IS_WORD[nameCode] !== 1 || stream.isReservedAt(nameIndex)) return p.failAt('json-column-name', nameIndex)
  if (stream.codeAt(base + 1) === C_FOR) {
    if (stream.codeAt(base + 2) !== C_ORDINALITY) return p.failAt('json-ordinality', base + 2)
    p.index += 3
    return { type: 'ordinality', name: stream.textAt(nameIndex) }
  }
  const typeIndex = base + 1
  const typeCode = stream.codeAt(typeIndex)
  if (CODE_IS_WORD[typeCode] !== 1) return p.failAt('json-column-type', typeIndex)
  let datatype: JsonDataType
  // VARCHAR is codebook overflow (C_WORD + exact upper); the length is read as the number's bridge
  // text (numberTextAt) exactly where the old code read token.text (trap 6/11: never re-parse).
  if (typeCode === C_WORD && stream.upperAt(typeIndex) === 'VARCHAR' && stream.codeAt(typeIndex + 1) === C_LP) {
    const lengthIndex = typeIndex + 2
    if (stream.codeAt(lengthIndex) !== C_NUM) return p.failAt('json-column-type', lengthIndex)
    const lengthText = stream.numberTextAt(lengthIndex)
    if (!/^[1-9][0-9]{0,2}$/.test(lengthText) || Number(lengthText) > 255) {
      return p.failAt('json-column-type', lengthIndex)
    }
    if (stream.codeAt(typeIndex + 3) !== C_RP) return p.failAt('json-column-type', typeIndex + 3)
    datatype = { dataType: 'VARCHAR', length: Number(lengthText), parentheses: true, suffix: null }
    p.index += 5
  } else if (typeCode === C_JSON) {
    datatype = { dataType: 'JSON' }
    p.index += 2
  } else if (typeCode === C_DATE && stream.codeAt(typeIndex + 1) !== C_LP) {
    datatype = { dataType: 'DATE' }
    p.index += 2
  } else if (JSON_TABLE_SHAPED_CODES[typeCode] === 1 ||
    (typeCode === C_WORD && JSON_TABLE_SHAPED_TYPES.has(stream.upperAt(typeIndex)))) {
    // The shape comes from the CREATE TABLE type parser, which matches Peggy's dataType keys.
    // Only the types in JSON_TABLE_SHAPED_TYPES reach it. Anything else declines.
    p.index += 2
    const shaped = parseTypeKeyword(p, stream.upperAt(typeIndex))
    if (shaped === NO_MATCH) return NO_MATCH
    if (shaped === null) return p.failAt('json-column-type', typeIndex)
    datatype = shaped
  } else {
    return p.failAt('json-column-type', typeIndex)
  }
  let exists = false
  if (p.code() === C_EXISTS) {
    if (datatype.dataType === 'JSON') return p.failAt('json-column-exists', p.index)
    exists = true
    p.index += 1
  }
  if (p.code() !== C_PATH) return p.failAt('json-column-path', p.index)
  p.index += 1
  const path = plainQuotedAt(p, p.index)
  if (path === null) return p.failAt('json-column-path', p.index)
  p.index += 1
  const clauses = parseJsonOnClauses(p)
  if (clauses === NO_MATCH) return NO_MATCH
  return {
    type: 'column',
    name: stream.textAt(nameIndex),
    datatype,
    exists,
    path,
    on_empty: clauses.on_empty,
    on_error: clauses.on_error,
  }
}

// The JSON_TABLE call itself, with the context checks. A JSON_TABLE contributes no tableList name,
// so the collectTables merge needs no change for a derived body or a subquery: it declines only
// inside a JOIN operand or CREATE ... (SELECT ...), whose list merges are not pinned. A UNION
// branch is checked by parseUnionChain (union-json-table), which declines when the chain has more
// than one branch. A lone top-level select with no UNION is kept.
function parseJsonTable(p: FastSelectParser): JsonTableNode['expr'] | NoMatch {
  // The scalar/IN operand route also sets joinOperand; its merge collects collectTables of the
  // body's FROM, which a JSON_TABLE item leaves empty, so the operand case is modeled.
  if ((p.joinOperand && !p.scalarSubquery) || p.inCreateParen) {
    return p.failAt('json-table-context', p.index)
  }
  p.sawJsonTable = true
  p.index += 2
  // A plain string literal keeps its own shape. Any other document (NULL, a number, a function
  // call, CAST, a user variable) is an ordinary expression, and the expression parser gives it the
  // same shape Peggy does. A double-quoted string still declines.
  const jsonIndex = p.index
  const jsonCode = p.code()
  let json: Expr
  // The old code tested the kind before the plainness predicate; the same order holds here (a
  // string with escapes is a C_STR ordinal that is not plain, so it declines the same way).
  if (jsonCode === C_STR || jsonCode === C_DQ) {
    if (jsonCode === C_DQ || !isPlainStringAt(p, jsonIndex)) return p.failAt('json-table-json', jsonIndex)
    json = { type: 'single_quote_string', value: p.stream.valueAt(jsonIndex) }
    p.index += 1
  } else {
    const expr = parseExpression(p)
    if (expr === NO_MATCH) return NO_MATCH
    json = expr
  }
  if (p.code() !== C_COMMA) return p.failAt('json-table-json', p.index)
  p.index += 1
  const pathIndex = p.index
  if (!isPlainStringAt(p, pathIndex)) return p.failAt('json-table-path', pathIndex)
  const pathValue = p.stream.valueAt(pathIndex)
  p.index += 1
  if (p.code() !== C_COLUMNS) return p.failAt('json-table-columns', p.index)
  p.index += 1
  if (p.code() !== C_LP) return p.failAt('json-table-columns', p.index)
  p.index += 1
  const columns = parseJsonColumnList(p)
  if (columns === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('json-table-columns', p.index)
  p.index += 1
  if (p.code() !== C_RP) return p.failAt('json-table-columns', p.index)
  p.index += 1
  return {
    type: 'json_table',
    json,
    path: { type: 'single_quote_string', value: pathValue },
    columns,
  }
}

// A JSON_TABLE FROM item with its alias. With a join, the operand takes ON only, and a NATURAL or
// STRAIGHT_JOIN kind declines. Peggy's key order is expr, as, join, on.
function parseJsonFromItem(p: FastSelectParser, join: JoinKeyword | null): JsonTableNode | NoMatch {
  const expr = parseJsonTable(p)
  if (expr === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.failAt('json-alias', p.index)
  p.tableAliases.push(alias)
  const item: JsonTableNode = { expr, as: alias }
  if (join === null) return item
  if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.failAt('json-join-kind', p.index)
  if (p.code() !== C_ON) return p.failAt('json-join-needs-on', p.index)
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
// A parenthesized group is a join group. The DML table_ref_list tail (dmlRefTail) reads joins
// through this entry, which keeps the pre-2g1 group subset: no nested-ON absorption, no derived
// or LATERAL group members, no count-matched parenthesis run inside an operand group.
function parseJoin(p: FastSelectParser, join: JoinKeyword, allowLateral = false): FromItem | NoMatch {
  return gTableJoin(p, { inDerived: false, parenClose: false }, join, true, allowLateral)
}

// ---- wave 2g1: the full `table_ref_list` mirror for the SELECT FROM list ----
//
// The grammar reads FROM in three branches:
//   1. `head:(odbc_outer_join_ref / table_base) tail:table_ref*` — a flat list. The head may be an
//      ODBC escape or any table_base, which includes the parenthesized single table
//      `( name [alias] )`, a derived `( SELECT ... )` with an optional alias, the `( VALUES ROW(...) )`
//      source and the `LATERAL (...)` form.
//   2. `LPAREN+ head:table_base tail:table_ref* RPAREN+ &{ equal counts } jt:table_ref*` — the whole
//      list is one group object; the trailing items go into its `joins`.
//   3. `table_group_nested jt:table_ref*` — the same group object for the single-parenthesized form.
// `table_ref` is a comma item (`odbc / table_base / table_group_nested`, never followed by ON) or a
// `table_join`. The join alternatives run in grammar order: NATURAL (no condition), USING, the
// nested-ON forms `JOIN table_join_group ON` and `JOIN table_group_operand jt+ ON` (the operand
// absorbs the trailing joins when another ON closes the outer join), the plain operand with an
// optional condition, and the parenthesized set operand of a derived table.
//
// The engine below mirrors that ordered choice with explicit backtracking: a speculative attempt
// restores index, decline, the column entries and the list bookkeeping through engineSave/
// engineRestore, so an unprovable shape falls through to the decline path it took before.

interface FromCtx {
  inDerived: boolean
  parenClose: boolean
}

interface EngineSave {
  index: number
  decline: DeclineInfo | null
  entries: number
  derivedJoinCount: number
  leadingDerivedTables: string[] | null
  leadingDerivedAlias: string | null
  sawSubquery: boolean
  sawJsonTable: boolean
  subqueryTables: number
  tableAliases: number
}

function engineSave(p: FastSelectParser): EngineSave {
  return {
    index: p.index,
    decline: p.decline,
    entries: p.columnList.length,
    derivedJoinCount: p.derivedJoinCount,
    leadingDerivedTables: p.leadingDerivedTables,
    leadingDerivedAlias: p.leadingDerivedAlias,
    sawSubquery: p.sawSubquery,
    sawJsonTable: p.sawJsonTable,
    subqueryTables: p.subqueryTables.length,
    tableAliases: p.tableAliases.length,
  }
}

// Restoring the entries is safe because a committed replay of the same source region re-adds the
// same values in the same order (the column list is a set), and a region the final path never
// reaches would otherwise leak entries it does not own.
function engineRestore(p: FastSelectParser, s: EngineSave): void {
  p.index = s.index
  p.decline = s.decline
  p.truncateColumnList(s.entries)
  p.derivedJoinCount = s.derivedJoinCount
  p.leadingDerivedTables = s.leadingDerivedTables
  p.leadingDerivedAlias = s.leadingDerivedAlias
  p.sawSubquery = s.sawSubquery
  p.sawJsonTable = s.sawJsonTable
  p.subqueryTables.length = s.subqueryTables
  p.tableAliases.length = s.tableAliases
}

// Groups and ODBC escapes only in the list positions the pre-2g1 reader allowed (the old
// isLeadingGroup context), which is also where their lists are pinned.
function listStructuresAllowed(p: FastSelectParser, ctx: FromCtx): boolean {
  return !ctx.inDerived && !ctx.parenClose && !p.joinOperand && p.derivedDepth === 0 &&
    p.subqueryDepth === 0 && !p.inCreateParen
}

// table_base's `LPAREN table_name [alias] RPAREN` alternative. The single parenthesized table is a
// plain ref with `parentheses: true`, not a group. Returns null (index and decline restored) when
// the content is not that shape, so the caller tries the derived, values and group alts.
function readParenName(p: FastSelectParser): FromNode | NoMatch | null {
  const save = engineSave(p)
  p.index += 1
  const name = parseTableName(p)
  if (name !== NO_MATCH) {
    const alias = parseAlias(p, { allowGo: true })
    if (alias !== NO_MATCH && p.code() === C_RP) {
      p.index += 1
      if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
      return { db: name.db, table: name.table, as: alias, parentheses: true } as FromNode
    }
  }
  engineRestore(p, save)
  return null
}

// Classify what an operand parenthesis opens: a (possibly fold-wrapped) SELECT source, a
// `( VALUES ... )` source, or neither. A run of left parentheses counts as the fold; the content
// after the run decides.
function parenSourceKind(p: FastSelectParser): 'select' | 'values' | null {
  const stream = p.stream
  let k = p.index + 1
  while (stream.codeAt(k) === C_LP) k += 1
  const code = stream.codeAt(k)
  // SELECT/WITH/VALUES/VALUE are all dedicated, so EOF/failure and non-words match none.
  // A WITH prefix is a derived source too (select_stmt_nake's with_clause, WP-C3b B13); the
  // operand reader declines it unless the CTE shape is modeled.
  if (code === C_SELECT || code === C_WITH) return 'select'
  if (code === C_VALUES || code === C_VALUE) return 'values'
  return null
}

// A value_list: `[ROW] (expr, ...) [, ...]` rows, read through the shared INSERT row reader. The
// grammar's value_item takes a non-empty list, so an empty row declines.
function readValueRows(p: FastSelectParser): ExprListNode[] | NoMatch {
  const rows: ExprListNode[] = []
  for (;;) {
    const rowPrefix = p.code() === C_ROW ? 'row' as const : null
    if (rowPrefix !== null) p.index += 1
    const row = parseRow(p)
    if (row === NO_MATCH) return NO_MATCH
    if (row.value.length === 0) return p.failAt('values-empty-row', p.index)
    if (rowPrefix !== null) row.prefix = rowPrefix
    rows.push(row)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return rows
}

// table_base's parenthesized VALUES alternative: `( VALUES ROW(...) [, ROW(...)]* ) [alias]`.
// The values node carries no `prefix` (the `row` prefix is per row).
function readValuesDerived(p: FastSelectParser): FromItem | NoMatch {
  p.index += 1
  const code = p.code()
  if (code !== C_VALUES && code !== C_VALUE) return p.failAt('derived-not-select', p.index)
  p.index += 1
  const rows = readValueRows(p)
  if (rows === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('values-close', p.index)
  p.index += 1
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  // The grammar attaches `cols` only when an alias is present (`if (alias && cols)`), so the
  // aliasless `(VALUES ...) (cols)` drop-list shape keeps declining; the aliased list is plain
  // ident_list names (WP-C3b B1).
  let columnAliases: string[] | undefined
  if (p.code() === C_LP) {
    if (alias === null) return p.failAt('values-alias-list', p.index)
    const names = readValuesColumnAliases(p)
    if (names === NO_MATCH) return NO_MATCH
    columnAliases = names
  }
  const expr = { type: 'values', values: rows, parentheses: true }
  return (columnAliases === undefined
    ? { expr, as: alias }
    : { expr, as: alias, column_aliases: columnAliases }) as unknown as DerivedNode
}

// The ident_list after a parenthesized VALUES source's alias: `(VALUES ROW(1)) v (a)`. Same name
// acceptance as parseDerivedColumnAliases, without the SELECT-column checks (a VALUES source has
// no column list to star-guard or count).
function readValuesColumnAliases(p: FastSelectParser): string[] | NoMatch {
  const stream = p.stream
  p.index += 1
  const names: string[] = []
  for (;;) {
    const index = p.index
    const code = stream.codeAt(index)
    let name: string | null = null
    if (CODE_IS_WORD[code] === 1 && !stream.isReservedAt(index)) name = stream.textAt(index)
    else if (code === C_QIDENT) name = stream.valueAt(index)
    if (name === null || !/^[\x00-\x7f]+$/.test(name)) return p.failAt('values-alias-name', index)
    names.push(name)
    p.index += 1
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('values-alias-list', p.index)
  p.index += 1
  return names
}

// table_base's unparenthesized VALUES source (wave 2i): `VALUES ROW(...) [, ROW(...)]* [alias]`.
// The table_base action nests the value_clause node inside a wrapper carrying a fixed
// `prefix: 'row'`. The grammar only reads the PLURAL keyword in this position (`SELECT * FROM
// VALUE ROW(1)` is a syntax error there, though the parenthesized form takes the singular), so
// only VALUES fires here; the singular word keeps the reserved-word decline, which is what Peggy
// also produces.
function readValuesSourceUnparen(p: FastSelectParser): FromItem | NoMatch {
  const stream = p.stream
  p.index += 1
  const rows: ExprListNode[] = []
  for (;;) {
    const rowPrefix = p.code() === C_ROW ? 'row' as const : null
    if (rowPrefix !== null) p.index += 1
    const row = parseRow(p)
    if (row === NO_MATCH) return NO_MATCH
    if (row.value.length === 0) return p.failAt('values-empty-row', p.index)
    if (rowPrefix !== null) row.prefix = rowPrefix
    rows.push(row)
    // A comma before something that is not a row ends the value_clause; table_ref_list then reads
    // the next FROM item (a second `VALUES` list continues as its own item, wave 2i).
    if (p.code() !== C_COMMA) break
    const nxt = stream.codeAt(p.index + 1)
    if (nxt === C_EOF || nxt === C_FAIL || (nxt !== C_LP && !(nxt === C_ROW && stream.codeAt(p.index + 2) === C_LP))) break
    p.index += 1
  }
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  const wrapper = { type: 'values', values: { type: 'values', values: rows }, prefix: 'row' }
  return { expr: wrapper, as: alias } as unknown as DerivedNode
}

// table_base's derived alternative: `[(LATERAL)] ( SELECT ... ) [alias] [cols]`, with the fold
// form `((SELECT ...))` whose inner parentheses belong to the statement (Peggy marks the folded
// select with `parentheses_symbol`, and a folded chain with `_open_parens` and `_close_parens`).
// The alias is optional in the grammar; the caller decides whether a missing one declines.
function readDerivedItem(p: FastSelectParser, lateral: boolean, requireAlias: boolean, allowFold = false): FromItem | NoMatch {
  if (lateral) {
    // The source-casing test is a textAt payload read on the accepted LATERAL word (all-caps
    // LATERAL is required by the node type); the word class itself is the dedicated code.
    if (p.code() !== C_LATERAL || p.stream.textAt(p.index) !== 'LATERAL') return p.failAt('lateral-case', p.index)
    p.index += 1
    if (p.code() !== C_LP) return p.failAt('lateral-table', p.index)
  }
  const operand = parseDerivedOperand(p, false, allowFold)
  if (operand === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) {
    if (requireAlias) return p.failAt('derived-alias', p.index)
    // `(stmt) (cols)` without an alias: the grammar drops the column list, but that shape has no
    // pinned list, so it declines.
    if (p.code() === C_LP) return p.failAt('derived-alias', p.index)
    return lateral
      ? { expr: operand.expr, as: null, prefix: 'LATERAL' }
      : { expr: operand.expr, as: null }
  }
  if (p.code() !== C_LP) {
    return lateral
      ? { expr: operand.expr, as: alias, prefix: 'LATERAL' }
      : { expr: operand.expr, as: alias }
  }
  if (operand.chained) return p.failAt('derived-union-alias-list', p.index)
  if (!('ast' in operand.expr)) return p.failAt('derived-alias', p.index)
  const columnAliases = parseDerivedColumnAliases(p, operand.expr.ast)
  if (columnAliases === NO_MATCH) return NO_MATCH
  return lateral
    ? { expr: operand.expr, as: alias, prefix: 'LATERAL', column_aliases: columnAliases }
    : { expr: operand.expr, as: alias, column_aliases: columnAliases }
}

// table_base minus the ODBC escape and DUAL, as the list head, a comma item, a join operand and a
// group member read it. `member` is the inside-a-group context, where a derived, LATERAL or VALUES
// item is not modeled (its tableList merge is not pinned) and the position backtracks instead.
// null = not a table_base (the caller backtracks), NO_MATCH = hard decline.
function gTableBase(p: FastSelectParser, ctx: FromCtx, member: boolean, atHead = false): FromItem | NoMatch | null {
  const stream = p.stream
  const tokenIndex = p.index
  const code = stream.codeAt(tokenIndex)
  if (code === C_EOF || code === C_FAIL) return null
  if (code === C_LP) {
    const name = readParenName(p)
    if (name !== null) return name
    if (name === NO_MATCH) return NO_MATCH
    // A derived group member is modeled (WP-C3b B14): collectTables' derived-first pass already
    // adds the members' inner names in FROM order before the plain names, and the member aliases
    // never rewrite a qualifier (they are not table names), which is what the pinned group lists
    // show. LATERAL and VALUES members keep declining.
    if (member && parenSourceKind(p) !== 'select') return null
    const kind = parenSourceKind(p)
    if (kind === 'select') {
      // A derived source at the head is refused only where its tableList merge is not pinned:
      // the count-paren context (parenClose) and nesting beyond MAX_DERIVED_DEPTH. Inside a
      // subquery operand (joinOperand) it merges through collectTables at the operand merge
      // (wave 2h; pinned for the DELETE/UPDATE IN-subquery and SELECT IN-subquery shapes). The
      // same refusals apply to a group member.
      if ((atHead || member) && (ctx.parenClose || p.derivedDepth + 1 > MAX_DERIVED_DEPTH)) {
        return p.failAt('derived-nested', tokenIndex)
      }
      return readDerivedItem(p, false, false, true)
    }
    if (kind === 'values') return readValuesDerived(p)
    return null
  }
  if (code === C_LATERAL) {
    if (member || stream.codeAt(tokenIndex + 1) !== C_LP) return null
    if (!lateralAllowed(p)) return p.failAt('lateral-context', tokenIndex)
    return readDerivedItem(p, true, false, true)
  }
  // The unparenthesized VALUES source (wave 2i). Group members keep declining it (the member merge
  // is unpinned, as for a derived item), and the head `(`-group branch is tried by the caller.
  if (code === C_VALUES && !member) {
    const after = stream.codeAt(tokenIndex + 1)
    const opensRow = after !== C_EOF && after !== C_FAIL && (after === C_LP || (after === C_ROW && stream.codeAt(tokenIndex + 2) === C_LP))
    if (!opensRow) return null
    return readValuesSourceUnparen(p)
  }
  if (code === C_LBRACE) return null
  if (isJsonTableStart(p)) return null
  // A group attempt whose parenthesis run was too greedy lands directly on the inner select's
  // verb. table_base cannot start with it, so the attempt backtracks (the PEG's `LPAREN+` shrinks
  // and the derived alternative is read at the shorter count; WP-C3b B14). All four verbs are
  // dedicated codes, so the old word-class + upper tests are pure code compares.
  if (member && (code === C_SELECT || code === C_WITH || code === C_VALUES || code === C_VALUE)) return null
  return parseTableRef(p)
}

// Deepest join-group nesting the fast path handles. Each level is one more pair of parentheses.
const MAX_GROUP_DEPTH = 4

// table_group_nested: `LPAREN (table_base / table_group_nested) {table_ref} RPAREN`. The single
// parenthesized group. Returns null (restored) when the shape is not a nested group, so the caller
// falls through. The result carries no join keys; the caller adds them, as the grammar does.
function gGroupNested(p: FastSelectParser, ctx: FromCtx, depth: number): GroupNode | NoMatch | null {
  if (depth > MAX_GROUP_DEPTH) return p.failAt('group-deep', p.index)
  if (p.code() !== C_LP) return null
  const save = engineSave(p)
  p.index += 1
  let head = gTableBase(p, ctx, true)
  if (head === null) head = gGroupNested(p, ctx, depth + 1)
  if (head === null) { engineRestore(p, save); return null }
  if (head === NO_MATCH) return NO_MATCH
  const items: FromItem[] = [head]
  if (gTableRefTail(p, ctx, items, true) === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) { engineRestore(p, save); return null }
  p.index += 1
  return { expr: items, parentheses: { length: 1 }, joins: [] }
}

// table_ref_list branch 2: `LPAREN+ head:table_base tail:table_ref* RPAREN+ &{ equal counts }
// jt:table_ref*`. The run is tried from the longest count down, as the PEG's `LPAREN+` backtracks.
// Returns null (restored) when no count matches, so branch 3 runs.
function gCountGroup(p: FastSelectParser, ctx: FromCtx): GroupNode | NoMatch | null {
  if (p.code() !== C_LP) return null
  let depth = 0
  while (p.stream.codeAt(p.index + depth) === C_LP) depth += 1
  if (depth > MAX_GROUP_DEPTH) return null
  for (let d = depth; d >= 1; d -= 1) {
    const save = engineSave(p)
    p.index += d
    const head = gTableBase(p, ctx, true)
    if (head === null) { engineRestore(p, save); continue }
    if (head === NO_MATCH) return NO_MATCH
    const items: FromItem[] = [head]
    if (gTableRefTail(p, ctx, items, true) === NO_MATCH) return NO_MATCH
    let closes = 0
    while (p.stream.codeAt(p.index + closes) === C_RP) closes += 1
    if (closes !== d) { engineRestore(p, save); continue }
    p.index += d
    const joins: FromItem[] = []
    if (gTableRefTail(p, ctx, joins, false) === NO_MATCH) return NO_MATCH
    // A derived item in `joins` merges its inner names through addDerivedNames, which walks the
    // group's joins (collectTables' derived-first pass). One trailing derived operand without a
    // column alias list is pinned against Peggy (join-group-alias regression); a second derived
    // operand or an aliased-column list keeps declining, as its merge is unmodeled.
    if (joins.some((item) => isDerived(item) && item.column_aliases !== undefined)) return p.failAt('derived-alias-list', p.index)
    if (joins.filter((item) => isDerived(item)).length > 1) return p.failAt('derived-after-group', p.index)
    return { expr: items, parentheses: { length: d }, joins }
  }
  return null
}

// table_group_operand, the parenthesized group used as a join operand: the count-matched
// `LPAREN+ table_base {table_ref} RPAREN+` form with no trailing joins, or table_group_nested.
function gGroupOperand(p: FastSelectParser, ctx: FromCtx): GroupNode | NoMatch | null {
  if (p.code() !== C_LP) return null
  let depth = 0
  while (p.stream.codeAt(p.index + depth) === C_LP) depth += 1
  if (depth > MAX_GROUP_DEPTH) return null
  for (let d = depth; d >= 1; d -= 1) {
    const save = engineSave(p)
    p.index += d
    const head = gTableBase(p, ctx, true)
    if (head === null) { engineRestore(p, save); continue }
    if (head === NO_MATCH) return NO_MATCH
    const items: FromItem[] = [head]
    if (gTableRefTail(p, ctx, items, true) === NO_MATCH) return NO_MATCH
    let closes = 0
    while (p.stream.codeAt(p.index + closes) === C_RP) closes += 1
    if (closes !== d) { engineRestore(p, save); continue }
    p.index += d
    return { expr: items, parentheses: { length: d }, joins: [] }
  }
  return gGroupNested(p, ctx, 1)
}

// One table_join alternative set, as the SELECT list tail reads it. `member` marks a join inside a
// group, where the nested-ON operand forms are not pinned and the plain alternative runs alone
// (the pre-2g1 behavior).
function gTableJoin(p: FastSelectParser, ctx: FromCtx, join: JoinKeyword, member: boolean, allowLateral = false): FromItem | NoMatch {
  if (member && (isJsonTableStart(p) || (p.code() === C_LATERAL && !allowLateral) || (p.code() === C_LBRACE && !p.dmlFrom))) {
    // Group members stay in the plain base/nested set; JSON_TABLE and LATERAL inside a group are
    // not pinned against the baseline. The DML list's reader (dmlFrom) models its own { OJ }
    // operands (wave 2i), and a flat DML list's JOIN operand may be LATERAL (WP-C3b B8/B9: the
    // lateral item's lists are the plain derived-join lists plus the prefix key, pinned for the
    // UPDATE/DELETE repros; group members keep declining).
    return p.failAt('table-ref', p.index)
  }
  if (isJsonTableStart(p)) return parseJsonFromItem(p, join)
  if (p.code() === C_LATERAL) {
    // Peggy copies the source spelling into `prefix`, and the type admits only 'LATERAL', so other casings decline.
    if (p.stream.textAt(p.index) !== 'LATERAL') return p.failAt('lateral-case', p.index)
    // Only a derived table takes LATERAL here. `LATERAL t` declines, as Peggy rejects it.
    if (p.peekCode(1) !== C_LP) return p.failAt('lateral-table', p.index)
    if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.failAt('lateral-join-kind', p.index)
    if (!lateralAllowed(p)) return p.failAt('lateral-context', p.index)
    return parseJoinDerived(p, join, true)
  }
  if (p.code() === C_LBRACE) {
    if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.failAt('join-kind-odbc', p.index)
    return parseOdbcGroup(p, join)
  }
  if (p.code() === C_LP) {
    if (p.peekCode(1) === C_SELECT || p.peekCode(1) === C_VALUES || p.peekCode(1) === C_VALUE) {
      if (isNaturalJoin(join) || join === 'STRAIGHT_JOIN') return p.failAt('join-kind-paren', p.index)
      return parseJoinDerived(p, join)
    }
    // A parenthesized table is a table_base operand. The plain operand and the group operand both
    // reach the nested-ON attempt below (table_join alternatives 3 and 4).
    const parenName = readParenName(p)
    if (parenName === NO_MATCH) return NO_MATCH
    let operand: FromItem | null = parenName
    if (operand === null) {
      if (join === 'STRAIGHT_JOIN') return p.failAt('join-kind-paren', p.index)
      const group = gGroupOperand(p, ctx)
      if (group === NO_MATCH) return NO_MATCH
      if (group === null) return p.failAt('table-ref', p.index)
      operand = group
    }
    // Alternative 4: `join_op table_group_operand jt+ ON`. The trailing joins belong to the group
    // only when the next ON closes this join.
    if (isGroup(operand) && !member && joinOperatorAt(p) !== null) {
      const save = engineSave(p)
      const joins: FromItem[] = []
      if (gTableRefTail(p, ctx, joins, true) === NO_MATCH) return NO_MATCH
      if (p.code() === C_ON) {
        p.index += 1
        const on = p.parseExpr()
        if (on === NO_MATCH) return NO_MATCH
        const nested = operand as GroupNode
        nested.joins = joins
        nested.join = join
        nested.on = on
        return nested
      }
      engineRestore(p, save)
    }
    // Alternative 3 for a parenthesized base: the same absorption with a table_base head.
    if (!isGroup(operand) && !isNaturalJoin(join) && !member && joinOperatorAt(p) !== null) {
      const absorbed = tryJoinGroupAbsorb(p, ctx, operand, join)
      if (absorbed !== null) return absorbed
    }
    return attachJoinCondition(p, { ...operand, join } as unknown as GroupNode, join) as FromItem | NoMatch
  }
  const base = gTableBase(p, ctx, member)
  if (base === null) return p.failAt('table-ref', p.index)
  if (base === NO_MATCH) return NO_MATCH
  // Alternative 3: `join_op table_join_group ON` — `JOIN b JOIN c ON x ON y` reads as one join
  // whose operand is the group `b JOIN c ON x`, wrapped as `parentheses: {length: 1}`.
  if (!member && !isNaturalJoin(join) && joinOperatorAt(p) !== null) {
    const absorbed = tryJoinGroupAbsorb(p, ctx, base, join)
    if (absorbed !== null) return absorbed
  }
  return attachJoinCondition(p, { ...base, join } as unknown as FromNode, join) as FromItem | NoMatch
}

// The table_join_group attempt for plain and parenthesized operands: absorb the following join
// tail into a group when an ON closes the outer join. Returns null (state restored) when the shape
// does not nest, so the caller runs the plain alternative.
function tryJoinGroupAbsorb(p: FastSelectParser, ctx: FromCtx, head: FromItem, join: JoinKeyword): GroupNode | NoMatch | null {
  const save = engineSave(p)
  const items: FromItem[] = [head]
  if (gTableRefTail(p, ctx, items, true) === NO_MATCH) return NO_MATCH
  if (p.code() === C_ON) {
    p.index += 1
    const on = p.parseExpr()
    if (on === NO_MATCH) return NO_MATCH
    const group: GroupNode = { expr: items, parentheses: { length: 1 }, joins: [], join, on }
    return group
  }
  engineRestore(p, save)
  return null
}

// The `table_ref*` tail: comma items and joins, pushing onto `items`. `member` marks the tail
// inside a group, where comma items stay in the group's base/nested set and a comma that cannot
// start an item just ends the tail (the RPAREN check then backtracks, as the PEG's repetition
// stops without consuming the comma).
function gTableRefTail(p: FastSelectParser, ctx: FromCtx, items: FromItem[], member: boolean): boolean | NoMatch {
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator !== null) {
      p.index += operator.width
      const joined = gTableJoin(p, ctx, operator.join, member)
      if (joined === NO_MATCH) return NO_MATCH
      // A JSON_TABLE may only be the left operand of a single join, and nothing may follow it.
      if (items.some(isJsonTable) && items.length > 1) return p.failAt('json-not-last', p.index)
      if (isJsonTable(joined) && !(items.length === 1 && (isPlainItem(items[0]) || isJsonTable(items[0])))) {
        return p.failAt('json-join-context', p.index)
      }
      // A derived JOIN operand with column aliases is not pinned against a later item.
      if (isDerived(joined) && joined.column_aliases !== undefined && (joinOperatorAt(p) !== null || p.code() === C_COMMA)) {
        return p.failAt('derived-not-last', p.index)
      }
      // A derived operand after a join group is not pinned against the baseline. An empty list is
      // the group's trailing `joins` tail (gCountGroup / gLeadingNested / the alternative-4
      // attempt): the preceding structure there is the group itself, which is pinned for a single
      // trailing derived operand below, so the check tests the list's own last item only.
      if (items.length > 0 && isDerived(joined) && isGroup(items[items.length - 1])) return p.failAt('derived-after-group', p.index)
      items.push(joined)
      continue
    }
    if (p.code() !== C_COMMA) return true
    const save = engineSave(p)
    p.index += 1
    let item: FromItem | null = null
    if (!member && p.code() === C_LBRACE) {
      const odbc = parseOdbcGroup(p, null)
      if (odbc === NO_MATCH) return NO_MATCH
      item = odbc
    } else if (!member && p.code() === C_LATERAL) {
      // `t, LATERAL (SELECT ...) alias [(cols)]`, repeated while every further comma item is also
      // a plain uppercase LATERAL. The items before it must all be plain table references — with
      // or without join keys (join/join_forms.sql#39: `ta RIGHT JOIN tb ON ..., LATERAL ...`) —
      // the shape whose tableList the collectTables derived-first pass reproduces (each LATERAL's
      // inner name in FROM order, then the plain names, joined ones included). A JOIN operator or
      // any other tail item still declines (lateral-not-last), as before.
      if (p.stream.textAt(p.index) !== 'LATERAL') return p.failAt('lateral-case', p.index)
      // allPlainItems, not items.every(isPlainItem): the inline form narrows the mutable `items`
      // to FromNode[] and would reject the FromItem push below.
      const allPlain = allPlainItems(items)
      if (!allPlain || p.peekCode(1) !== C_LP) return p.failAt('lateral-comma', p.index)
      if (!lateralAllowed(p)) return p.failAt('lateral-context', p.index)
      const lateral = parseCommaLateralItem(p)
      if (lateral === NO_MATCH) return NO_MATCH
      items.push(lateral)
      for (;;) {
        if (joinOperatorAt(p) !== null) return p.failAt('lateral-not-last', p.index)
        if (p.code() !== C_COMMA) return true
        const nextIndex = p.index + 1
        if (p.stream.codeAt(nextIndex) !== C_LATERAL || p.stream.textAt(nextIndex) !== 'LATERAL') return p.failAt('lateral-not-last', p.index)
        if (p.peekCode(2) !== C_LP) return p.failAt('lateral-comma', p.index)
        p.index += 1
        if (!lateralAllowed(p)) return p.failAt('lateral-context', p.index)
        const more = parseCommaLateralItem(p)
        if (more === NO_MATCH) return NO_MATCH
        items.push(more)
      }
    } else if (p.code() === C_LP) {
      if (parenSourceKind(p) === 'select' && !member) {
        // `(SELECT ...) alias` after a comma keeps the pre-2g1 pinning guards: every earlier item
        // is a plain comma-separated table, the list has no derived JOIN operand yet, and this
        // derived table is the last item.
        if (p.derivedJoinCount > 0) return p.failAt('derived-comma', p.index)
        if (!items.every((it) => isPlainItem(it) && it.join === undefined)) return p.failAt('derived-comma', p.index)
        const derived = readDerivedItem(p, false, true)
        if (derived === NO_MATCH) return NO_MATCH
        if (joinOperatorAt(p) !== null || p.code() === C_COMMA) return p.failAt('derived-not-last', p.index)
        p.derivedJoinCount += 1
        items.push(derived)
        return true
      }
      const baseItem = gTableBase(p, ctx, member)
      if (baseItem === NO_MATCH) return NO_MATCH
      item = baseItem
      if (item === null) {
        const nested = gGroupNested(p, ctx, 1)
        if (nested === NO_MATCH) return NO_MATCH
        item = nested
      }
    } else {
      const baseItem = gTableBase(p, ctx, member)
      if (baseItem === NO_MATCH) return NO_MATCH
      item = baseItem
      // A JSON_TABLE comma item mirrors the head form (table_base's json_table_func alternative
      // with its required alias, select/json_table.sql#36), pinned to a list whose earlier items
      // are all JSON_TABLE items: those contribute no tableList names, so the derived-first and
      // plain passes agree. Any other mix keeps declining to Peggy.
      if (item === null && isJsonTableStart(p)) {
        if (!items.every(isJsonTable)) return p.failAt('json-comma', p.index)
        const json = parseJsonFromItem(p, null)
        if (json === NO_MATCH) return NO_MATCH
        item = json
      }
    }
    if (item === null) { engineRestore(p, save); return true }
    // MySQL rejects a comma table followed by ON, and so does the grammar's negative lookahead.
    if (p.code() === C_ON) return p.failAt('join-comma', p.index)
    items.push(item)
  }
}

// An ODBC outer join group, `{ OJ (ref / tbl) [(join_op (ref / tbl) [ON | USING])] ... }`, as a
// FROM item or a JOIN operand. Its tables are joined in source order; STRAIGHT_JOIN and the NATURAL
// joins follow the same rules as the plain grammar (`odbc_inner_join`), and a LEFT or RIGHT join
// needs ON. Items inside the braces take aliases, but the grammar never registers those aliases
// for the column-list rewrite (only table_ref_list branches do), so they stay out of the alias map.
// A group inside a derived table, a JOIN-operand select body, a UNION branch or a comma list item
// in those contexts declines. The group's keys are `expr` and `odbc_outer_join`, with a join
// operand's `join` and `on` after them.
function parseOdbcGroup(p: FastSelectParser, join: JoinKeyword | null): GroupNode | NoMatch {
  if (p.joinOperand || p.derivedDepth > 0) return p.failAt('odbc-context', p.index)
  p.index += 1
  if (p.code() !== C_OJ) return p.failAt('odbc-oj', p.index)
  p.index += 1
  const items: FromItem[] = []
  const first = p.code() === C_LBRACE ? parseOdbcGroup(p, null) : parseTableRef(p)
  if (first === NO_MATCH) return NO_MATCH
  items.push(first)
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator === null) break
    p.index += operator.width
    const ref = p.code() === C_LBRACE ? parseOdbcGroup(p, null) : parseTableRef(p)
    if (ref === NO_MATCH) return NO_MATCH
    const joined = attachJoinCondition(p, { ...ref, join: operator.join }, operator.join)
    if (joined === NO_MATCH) return NO_MATCH
    items.push(joined as FromItem)
  }
  if (p.code() !== C_RBRACE) return p.failAt('odbc-close', p.index)
  p.index += 1
  const group: GroupNode = { expr: items, odbc_outer_join: true }
  if (join === null) return group
  return attachJoinCondition(p, { ...group, join }, join) as GroupNode | NoMatch
}

// The plain tables of a join group in source order, with nested groups flattened. Peggy's
// tableList and alias map read the group's tables this way. Exported for the DELETE list merge.
export function groupTables(group: GroupNode): FromNode[] {
  const tables: FromNode[] = []
  for (const member of group.expr) {
    if (isGroup(member)) tables.push(...groupTables(member))
    else if ('table' in member && typeof member.table === 'string') tables.push(member as FromNode)
  }
  // A leading group keeps its trailing joins in `joins`, which follow the group's own members.
  // A DML group's trailing join may be a derived operand, which has no table name.
  for (const joined of group.joins ?? []) {
    if (!isGroup(joined) && 'table' in joined && typeof joined.table === 'string') tables.push(joined as FromNode)
    else if (isGroup(joined)) tables.push(...groupTables(joined))
  }
  return tables
}

// LATERAL is modeled only in a top-level FROM. Inside a derived table, a JOIN operand, an IN
// subquery or a CREATE ... (SELECT ...) body, Peggy's lists are not pinned, so those decline.
function lateralAllowed(p: FastSelectParser): boolean {
  return p.derivedDepth === 0 && !p.joinOperand && p.subqueryDepth === 0 && !p.inCreateParen
}

// A derived JOIN operand: `join_op (SELECT ...) alias [ON expr | USING (cols)]`. The alias is
// required. Peggy's JOIN rule for a parenthesized select requires the alias, and the grammar reads
// the condition after it. LEFT and RIGHT need ON or USING, as with a base table.
function parseJoinDerived(p: FastSelectParser, join: JoinKeyword, lateral = false): FromItem | NoMatch {
  if (lateral) p.index += 1
  const operand = parseDerivedOperand(p, true)
  if (operand === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.failAt('derived-alias', p.index)
  // A column alias list on a derived JOIN operand is checked by parseDerivedColumnAliases. The
  // list lands on the item the same way for a LATERAL operand (WP-C3b B2: `JOIN LATERAL (SELECT
  // ...) x (m) ON TRUE`); the tableList stays the no-list lateral ordering, since the grammar does
  // not rewrite the inner columns through the list.
  let columnAliases: string[] | undefined
  if (p.code() === C_LP) {
    if (!('ast' in operand.expr)) return p.failAt('derived-alias-list', p.index)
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
    return p.failAt('derived-multiple', p.index)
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
    ? columnAliases === undefined ? { expr: operand.expr, as: alias, prefix: 'LATERAL', join } : { expr: operand.expr, as: alias, prefix: 'LATERAL', column_aliases: columnAliases, join }
    : columnAliases === undefined ? { expr: operand.expr, as: alias, join } : { expr: operand.expr, as: alias, column_aliases: columnAliases, join }
  // The grammar's USING alternative takes the same column list as a base-table join.
  if (p.code() === C_USING) {
    const columns = readUsingColumns(p)
    if (columns === NO_MATCH) return NO_MATCH
    joined.using = columns
    return joined
  }
  if (p.code() === C_ON) {
    p.index += 1
    const on = p.parseExpr()
    if (on === NO_MATCH) return NO_MATCH
    joined.on = on
    return joined
  }
  if (join === 'LEFT JOIN' || join === 'RIGHT JOIN') return p.failAt('join-needs-on', p.index)
  joined.on = null
  return joined
}


// The comma form `, LATERAL (SELECT ...) alias [(cols)]`, with no join keys. The alias is
// required; the caller allows it only as a plain-head item followed by further LATERAL items,
// which gTableRefTail pins. It counts toward the list's derived-operand tally so a JOIN derived
// operand after it keeps declining. The operand's inner select is a JOIN operand body (no nested
// derived).
function parseCommaLateralItem(p: FastSelectParser): FromItem | NoMatch {
  p.index += 1
  const operand = parseDerivedOperand(p, true)
  if (operand === NO_MATCH) return NO_MATCH
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  if (alias === null) return p.failAt('derived-alias', p.index)
  let columnAliases: string[] | undefined
  if (p.code() === C_LP) {
    if (!('ast' in operand.expr)) return p.failAt('derived-alias-list', p.index)
    const names = parseDerivedColumnAliases(p, operand.expr.ast)
    if (names === NO_MATCH) return NO_MATCH
    columnAliases = names
  }
  p.derivedJoinCount += 1
  return columnAliases === undefined
    ? { expr: operand.expr, as: alias, prefix: 'LATERAL' }
    : { expr: operand.expr, as: alias, prefix: 'LATERAL', column_aliases: columnAliases }
}

// FROM list. The engine mirrors the grammar's `table_ref_list` ordered choice: a flat branch-1
// list (head odbc/table_base, then comma items and joins), else the whole list is one group
// object from the count-matched or nested parenthesized branch, with trailing items in `joins`.
// Unprovable shapes fall back to the pre-2g1 decline paths at unchanged positions: `(` lists that
// are not a group go through parseDerived, and a bad head token declines in parseTableRef.
function parseFrom(p: FastSelectParser, inDerived = false, parenClose = false): FromItem[] | NoMatch {
  const ctx: FromCtx = { inDerived, parenClose }
  const closeAtParen = inDerived || parenClose
  const head = gListHead(p, ctx)
  if (head === NO_MATCH) return NO_MATCH
  if (head !== null && !head.dual) {
    const list: FromItem[] = [head.item]
    if (isDerived(head.item)) {
      // The leading derived table counts as the list's one derived operand. A later derived JOIN
      // operand may follow it (see parseJoinDerived), and its tableList starts with these names.
      if (joinOperatorAt(p) !== null || p.code() === C_COMMA) {
        p.derivedJoinCount += 1
        p.leadingDerivedTables = operandTables.get(head.item.expr) ?? []
        p.leadingDerivedAlias = head.item.as
      }
    }
    if (gTableRefTail(p, ctx, list, false) === NO_MATCH) return NO_MATCH
    const after = p.code()
    if (after !== C_EOF && after !== C_FAIL && after !== C_WHERE && !isSelectTailCode(after) && !(closeAtParen && after === C_RP) && !(p.unionMember && isSetOpCode(after)) && !atOnDuplicate(p)) {
      return p.failAt('table-ref', p.index)
    }
    return list
  }
  if (head !== null) {
    // A bare DUAL is the whole FROM list.
    return [head.item]
  }
  // Branches 2 and 3: the whole list is one group object.
  if (listStructuresAllowed(p, ctx) && p.code() === C_LP) {
    const group = gCountGroup(p, ctx) ?? gLeadingNested(p, ctx)
    if (group === NO_MATCH) return NO_MATCH
    if (group !== null) {
      const after = p.code()
      if (after !== C_EOF && after !== C_FAIL && after !== C_WHERE && !isSelectTailCode(after) && !(p.unionMember && isSetOpCode(after)) && !atOnDuplicate(p)) {
        return p.failAt('table-ref', p.index)
      }
      return [group]
    }
  }
  // Fallback: the pre-2g1 head decline positions.
  if (p.code() === C_LP) {
    if (parenClose || p.joinOperand || p.derivedDepth + 1 > MAX_DERIVED_DEPTH) {
      return p.failAt('derived-nested', p.index)
    }
    return p.failAt('derived-not-select', p.index + 1)
  }
  return p.failAt('table-ref', p.index)
}

// table_ref_list branch 3 at the list head: the nested group plus its trailing joins.
function gLeadingNested(p: FastSelectParser, ctx: FromCtx): GroupNode | NoMatch | null {
  const save = engineSave(p)
  const nested = gGroupNested(p, ctx, 1)
  if (nested === null) { engineRestore(p, save); return null }
  if (nested === NO_MATCH) return NO_MATCH
  const joins: FromItem[] = []
  if (gTableRefTail(p, ctx, joins, false) === NO_MATCH) return NO_MATCH
  // A derived item in `joins` follows the same pinned rule as the count-group route above; an
  // ODBC item still declines, as its merge through the group is unmodeled there.
  if (joins.some((item) => isDerived(item) && item.column_aliases !== undefined)) return p.failAt('derived-alias-list', p.index)
  if (joins.filter((item) => isDerived(item)).length > 1) return p.failAt('derived-after-group', p.index)
  nested.joins = joins
  return nested
}

// branch 1's head: ODBC, DUAL, JSON_TABLE or table_base. null means branch 1 does not match at
// this position (the group branches run). `dual` marks the early-return list.
function gListHead(p: FastSelectParser, ctx: FromCtx): { item: FromItem, dual: boolean } | null | NoMatch {
  const token = p.code()
  if (token === C_EOF || token === C_FAIL) return null
  if (token === C_LBRACE) {
    const odbc = parseOdbcGroup(p, null)
    if (odbc === NO_MATCH) return NO_MATCH
    return { item: odbc, dual: false }
  }
  if (token === C_DUAL) {
    // A bare DUAL is the whole FROM list. Peggy emits { type: 'dual' }. A DUAL with an alias, a
    // join, a comma or a qualifier declines, since its trailing tokens are not checked here.
    const next = p.peekCode(1)
    const ends = next === C_EOF || next === C_FAIL || next === C_WHERE || isSetOpCode(next) || isSelectTailCode(next) ||
      (next === C_RP && (ctx.inDerived || ctx.parenClose))
    if (!ends) return p.failAt('dual-context', p.index + 1)
    p.index += 1
    return { item: { type: 'dual' }, dual: true }
  }
  if (isJsonTableStart(p)) {
    const json = parseJsonFromItem(p, null)
    if (json === NO_MATCH) return NO_MATCH
    return { item: json, dual: false }
  }
  const base = gTableBase(p, ctx, false, true)
  if (base === null) return null
  if (base === NO_MATCH) return NO_MATCH
  return { item: base, dual: false }
}

// ---- table_ref_list for the multi-table DELETE FROM and USING clauses ----

// One result of the DML table_ref_list reader. `value` is the list array, or the group object
// when the whole list is a parenthesized join group (Peggy's `table_ref_list` second and third
// branches return that object directly). Derived items push their inner table names into
// p.dmlSubqueryTables as they are parsed, which is where Peggy's shared tableList has them.
export interface DmlFromResult {
  value: FromItem[] | GroupNode
  hasDerived: boolean
}

// One list member in the DELETE subset: a plain reference with optional PARTITION, alias and
// index hints, a parenthesized single table `( name [alias] )`, or a derived table. Returns null
// (index and decline restored) when the head is not a base item, so the caller tries a group.
function dmlBaseItem(p: FastSelectParser, track: { hasDerived: boolean }): FromItem | NoMatch | null {
  const token = p.code()
  if (token === C_EOF || token === C_FAIL) return p.fail('unexpected-end', null)
  // DUAL is an error in a DELETE source list, and any name starting with it fails the base rule.
  if (isDualPrefixAt(p, p.index)) return p.failAt('dual-prefix', p.index)
  // The ODBC { OJ ... } escape in a DML table_ref_list (wave 2i). Its tables are never
  // registered as aliases by table_ref_list, exactly like the SELECT route's group.
  if (token === C_LBRACE) return parseOdbcGroup(p, null)
  if (token === C_LP) {
    if (p.peekCode(1) === C_SELECT) {
      const derived = parseDerived(p)
      if (derived === NO_MATCH) return NO_MATCH
      track.hasDerived = true
      for (const name of operandTables.get((derived as DerivedNode).expr) ?? []) {
        if (!p.dmlSubqueryTables.includes(name)) p.dmlSubqueryTables.push(name)
      }
      return derived
    }
    // The parenthesized single table of table_base: `LPAREN table_name [alias] RPAREN`.
    const save = p.index
    const saveDecline = p.decline
    p.index += 1
    const name = parseTableName(p)
    if (name !== NO_MATCH) {
      const alias = parseAlias(p, { allowGo: true })
      if (alias !== NO_MATCH && p.code() === C_RP) {
        p.index += 1
        if (OBJECT_PROTOTYPE_NAMES.has(name.table)) { p.decline = saveDecline; p.index = save; return p.fail('prototype-name', null) }
        return { db: name.db, table: name.table, as: alias, parentheses: true } as FromNode
      }
    }
    p.index = save
    p.decline = saveDecline
    return null
  }
  if (CODE_IS_WORD[token] !== 1 && token !== C_QIDENT) return null
  return parseTableRef(p)
}

// The join/comma tail of a DML list, appending items to `items`. True when the tail completes at
// a token that is not a join or comma. A group or a comma after a join that lacks its condition
// declines, as elsewhere in this subset.
function dmlRefTail(p: FastSelectParser, items: FromItem[], track: { hasDerived: boolean }, allowLateral = false): boolean | NoMatch {
  for (;;) {
    const operator = joinOperatorAt(p)
    if (operator !== null) {
      p.index += operator.width
      const joined = parseJoin(p, operator.join, allowLateral)
      if (joined === NO_MATCH) return NO_MATCH
      if (isDerived(joined) || isJsonTable(joined)) track.hasDerived = true
      if (isDerived(joined)) {
        for (const name of operandTables.get((joined as DerivedNode).expr) ?? []) {
          if (!p.dmlSubqueryTables.includes(name)) p.dmlSubqueryTables.push(name)
        }
      }
      items.push(joined)
      continue
    }
    if (p.code() !== C_COMMA) return true
    const previous = items[items.length - 1]
    // A comma right after a group, or after a join whose ON or USING was skipped, is not modeled.
    if (isGroup(previous)) return p.failAt('leading-group-comma', p.index)
    if (isPlainItem(previous) && previous.join !== undefined && previous.on == null) return p.failAt('join-comma', p.index)
    p.index += 1
    const item = dmlCommaItem(p, track)
    if (item === NO_MATCH) return NO_MATCH
    // MySQL rejects a comma table followed by ON, and so does the negative lookahead here.
    if (p.code() === C_ON) return p.failAt('join-comma', p.index)
    items.push(item)
  }
}

// One comma-list item: a base item, or a single-parenthesized nested group.
function dmlCommaItem(p: FastSelectParser, track: { hasDerived: boolean }): FromItem | NoMatch {
  if (p.code() === C_LP && p.peekCode(1) !== C_SELECT) {
    const nested = dmlNestedGroup(p, track)
    if (nested !== null) return nested
  }
  const base = dmlBaseItem(p, track)
  if (base === null) return p.failAt('table-ref', p.index)
  return base
}

// A single-parenthesized nested group, `LPAREN (base / nested) {ref} RPAREN`, as table_ref_list
// branch 3 reads it. Returns null (index and decline restored) when the head is not a nested group.
function dmlNestedGroup(p: FastSelectParser, track: { hasDerived: boolean }): GroupNode | NoMatch | null {
  const save = p.index
  const saveDecline = p.decline
  if (p.code() !== C_LP) return null
  p.index += 1
  const items: FromItem[] = []
  const first = dmlNestedMember(p, track)
  if (first === NO_MATCH) return NO_MATCH
  if (first === null) { p.index = save; p.decline = saveDecline; return null }
  items.push(first)
  const tail = dmlRefTail(p, items, track)
  if (tail === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) { p.index = save; p.decline = saveDecline; return null }
  p.index += 1
  return { expr: items, parentheses: { length: 1 }, joins: [] }
}

// The head of a nested group: a base item, or a deeper nested group.
function dmlNestedMember(p: FastSelectParser, track: { hasDerived: boolean }): FromItem | NoMatch | null {
  if (p.code() === C_LP && p.peekCode(1) !== C_SELECT) {
    const nested = dmlNestedGroup(p, track)
    if (nested !== null) return nested
  }
  const base = dmlBaseItem(p, track)
  return base
}

// A group that covers the whole list: `LPAREN+ … RPAREN+` with equal counts and trailing joins,
// as table_ref_list branch 2 reads it, or the nested single-paren form of branch 3 with trailing
// joins. Returns null (fully restored) when the head parentheses are not a group.
function dmlGroupAttempt(p: FastSelectParser, track: { hasDerived: boolean }): GroupNode | NoMatch | null {
  if (p.code() !== C_LP) return null
  const save = p.index
  const saveDecline = p.decline
  let depth = 0
  while (p.stream.codeAt(save + depth) === C_LP) depth += 1
  for (let d = depth; d >= 1; d -= 1) {
    p.index = save + d
    const items: FromItem[] = []
    const first = dmlGroupHead(p, track, d === 1)
    if (first === NO_MATCH) return NO_MATCH
    if (first !== null) {
      items.push(first)
      const tail = dmlRefTail(p, items, track)
      if (tail === NO_MATCH) return NO_MATCH
      let closed = 0
      while (p.stream.codeAt(p.index + closed) === C_RP) closed += 1
      if (closed === d) {
        p.index += d
        const joins: FromItem[] = []
        const trailing = dmlRefTail(p, joins, track)
        if (trailing === NO_MATCH) return NO_MATCH
        return { expr: items, parentheses: { length: d }, joins }
      }
    }
    p.index = save
    p.decline = saveDecline
  }
  // The nested branch also opens with a single parenthesis; d=1 above already ran the base head.
  // Only its nested-head case is left.
  p.index = save
  if (depth !== 1) return null
  const nested = dmlNestedGroup(p, track)
  if (nested === NO_MATCH) return NO_MATCH
  if (nested === null) { p.index = save; p.decline = saveDecline; return null }
  const joins: FromItem[] = []
  const trailing = dmlRefTail(p, joins, track)
  if (trailing === NO_MATCH) return NO_MATCH
  return { expr: nested.expr, parentheses: nested.parentheses, joins }
}

// The head of a count-matched group: `table_base`, and the nested single-paren group where the
// branch-3 shape reaches it (d === 1).
function dmlGroupHead(p: FastSelectParser, track: { hasDerived: boolean }, allowNested: boolean): FromItem | NoMatch | null {
  if (allowNested && p.code() === C_LP && p.peekCode(1) !== C_SELECT) {
    const nested = dmlNestedGroup(p, track)
    if (nested !== null) return nested
  }
  return dmlBaseItem(p, track)
}

// table_ref_list as the multi-table DELETE FROM and USING clauses read it. The list keeps Peggy's
// shape: a member array, or the bare group object when the whole list is a group.
export function parseDmlFromList(p: FastSelectParser): DmlFromResult | NoMatch {
  p.dmlFrom = true
  const track = { hasDerived: false }
  const save = p.index
  const saveDecline = p.decline
  const first = dmlBaseItem(p, track)
  if (first === NO_MATCH) return NO_MATCH
  if (first !== null) {
    const items: FromItem[] = [first]
    const tail = dmlRefTail(p, items, track, true)
    if (tail === NO_MATCH) return NO_MATCH
    return { value: items, hasDerived: track.hasDerived }
  }
  p.index = save
  p.decline = saveDecline
  const group = dmlGroupAttempt(p, track)
  if (group === NO_MATCH) return NO_MATCH
  if (group !== null) return { value: group, hasDerived: track.hasDerived }
  p.index = save
  p.decline = saveDecline
  return p.failAt('table-ref', p.index)
}


// Derived table: `( SELECT ... ) [AS] alias`, the only FROM item. The inner select has no FROM
// joins, no comma list and no table aliases. Its FROM may be one derived table (see parseFrom),
// which nests up to MAX_DERIVED_DEPTH wrappers.
// Peggy shares one columnList across the outer and inner select. The inner select starts from
// the outer list, so outer entries seen so far appear in the inner columnList, as Peggy does.
// Entries that a later outer WHERE, ORDER BY or LIMIT adds stay out of the inner list.
// Anything the inner select does not model declines.
function parseDerived(p: FastSelectParser): FromItem | NoMatch {
  // Peggy's alias is required here. A missing alias or a reserved-word alias declines.
  return readDerivedItem(p, false, true)
}

// The column alias list of a derived table, `AS alias (c1, ..., cn)`. MySQL 8.4 requires one name
// per column of the inner select (error 1353 otherwise) and distinct names (error 1060), but
// table_base takes the list through a plain ident_list, so Peggy keeps any count as typed. The
// count is not checked; a duplicate name still declines. A star in the inner select makes the
// count unknown for the duplicate-free pin, so it declines too. Names are kept as typed.
function parseDerivedColumnAliases(p: FastSelectParser, inner: SelectAst): string[] | NoMatch {
  if (inner.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
    return p.failAt('derived-alias-list-star', p.index)
  }
  p.index += 1
  const stream = p.stream
  const names: string[] = []
  for (;;) {
    const index = p.index
    const code = stream.codeAt(index)
    let name: string | null = null
    if (CODE_IS_WORD[code] === 1 && !stream.isReservedAt(index)) name = stream.textAt(index)
    else if (code === C_QIDENT) name = stream.valueAt(index)
    if (name === null || !/^[\x00-\x7f]+$/.test(name)) return p.failAt('derived-alias-name', index)
    names.push(name)
    p.index += 1
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('derived-alias-list', p.index)
  p.index += 1
  // No count check against inner.columns: the grammar keeps the list whatever its length, and a
  // mismatch is what MySQL rejects but Peggy accepts (pinned as native parity).
  const seen = new Set<string>()
  for (const name of names) {
    const key = name.toLowerCase()
    if (seen.has(key)) return p.failAt('derived-alias-duplicate', p.index)
    seen.add(key)
  }
  return names
}

// The parenthesized inner select of a derived table, from `(` through `)`. The outer parser
// is left on the token after `)`, where the alias starts. The inner select's table names are
// kept in operandTables, not on the returned node.
//
// `allowFold` covers the grammar's recursive parenthesized statement: `((SELECT ...))` keeps the
// extra parentheses on the statement — a single select folds into one `parentheses_symbol` node,
// a parenthesized chain marks its head `_open_parens` and its last node `_close_parens`. A fold
// that does not close in the same run restores the state and declines at the first inner
// parenthesis, the token the pre-2g1 reader declined there.
function parseDerivedOperand(p: FastSelectParser, joinOperand = false, allowFold = false): { expr: DerivedNode['expr'], chained: boolean } | NoMatch {
  p.index += 1
  let fold = 0
  let foldSave: EngineSave | null = null
  // trap 1: the fold-decline token is stored as its ORDINAL (fills are monotonic and the
  // engineRestore at the fail below never rewinds the stream, so it stays valid until used).
  // fold > 0 implies a real `(` token at p.index, so the old `?? null` case cannot occur.
  let foldFail: number | null = null
  if (allowFold) {
    while (p.stream.codeAt(p.index + fold) === C_LP) fold += 1
    if (fold > 0) {
      if (p.stream.codeAt(p.index + fold) !== C_SELECT) return p.failAt('derived-not-select', p.index)
      foldSave = engineSave(p)
      foldFail = p.index
      p.index += fold
    }
  }
  // The value_clause alternative of the parenthesized table_base statement (wave 2i): LATERAL or
  // JOIN `( VALUES ROW(...) )`. The node is the value_clause object plus `parentheses`, with no
  // fixed prefix, exactly like the plain `( VALUES ... )` source.
  if (p.code() === C_VALUES || p.code() === C_VALUE) {
    p.index += 1
    const rows = readValueRows(p)
    if (rows === NO_MATCH) return NO_MATCH
    if (p.code() !== C_RP) return p.failAt('values-close', p.index)
    p.index += 1
    const valuesExpr: ValuesSource & { parentheses: true } = { type: 'values', values: rows, parentheses: true }
    operandTables.set(valuesExpr, [])
    return { expr: valuesExpr, chained: false }
  }
  // The with_clause prefix of the derived body (select_stmt_nake `cte:with_clause?`, WP-C3b B13):
  // `(WITH c AS (SELECT 1 AS a) SELECT a FROM c) d`. The CTE list is read through the shared seed
  // reader, then the outer body chain stops at the `)`. Only a single-branch body whose CTEs add no
  // column entries is modeled (the entries would need the outer column list as the body's own
  // starting list, and that merge is not pinned); anything else declines.
  if (fold === 0 && p.code() === C_WITH) {
    const started = readCteSeed(p.stream, p.index)
    if ('decline' in started) {
      if (!p.decline) p.decline = started.decline
      return NO_MATCH
    }
    if (started.seed.entries.length > 0) return p.failAt('derived-with-entries', p.index)
    const seed: CteSeed = {
      nodes: started.seed.nodes,
      tables: started.seed.tables,
      entries: p.columnList.slice(),
      aliases: started.seed.aliases,
    }
    const end: { index: number, parser?: FastSelectParser } = { index: started.index }
    const chain = parseUnionChainAt(p.stream, started.index, seed, true, end, null, true)
    if ('decline' in chain) {
      if (!p.decline) p.decline = chain.decline
      return NO_MATCH
    }
    if (p.stream.codeAt(end.index) !== C_RP) return p.failAt('derived-close', end.index)
    if (chain.next !== undefined) return p.failAt('derived-union-unmodeled', end.index)
    if (chain.into !== undefined) return p.failAt('cte-tail', end.index)
    p.index = end.index + 1
    for (const entry of chain.columnList) p.addColumnEntry(entry)
    // The CTE names stay in Peggy's global tableAlias for the whole statement.
    for (const [key, table] of started.seed.aliases) p.bodyAliases.set(key, table)
    if (end.parser !== undefined && (end.parser.subqueryTables.length > 0 || end.parser.sawSubquery)) p.sawSubquery = true
    const ast = selectAst({ ...chain, with: started.seed.nodes })
    const expr: DerivedNode['expr'] = { ast, parentheses: true }
    const names: string[] = []
    for (const name of started.seed.tables) if (!names.includes(name)) names.push(name)
    for (const name of chain.tableList) if (!names.includes(name)) names.push(name)
    operandTables.set(expr, names)
    return { expr, chained: false }
  }
  if (p.code() !== C_SELECT) return p.failAt('derived-not-select', p.index)
  // One chain of branches: `SELECT ... {UNION [ALL | DISTINCT] SELECT ...}`, closed by `)`. Each
  // branch stops at its UNION token, or at the `)` for the last branch. A single select gives a
  // one-element chain and the same result as before.
  const branches: SelectBody[] = []
  const ops: SetOp[] = []
  const froms: FromItem[] = []
  // A chain whose FROM members mix plain tables and derived tables is not pinned: Peggy adds the
  // derived names at parse time (after an earlier branch's plain names), while the derived-first
  // merge of collectTables puts every derived name before every plain name.
  let chainHasPlainFrom = false
  let chainHasDerivedFrom = false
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
    const stopsAtUnion = isSetOpCode(inner.code())
    // A chain inside a JOIN operand merges through collectTables of all its FROM items (wave 2i,
    // proven on the a JOIN (SELECT ... UNION ...) d ON shapes).
    if (stopsAtUnion || branches.length > 0) {
      // Subqueries, JSON_TABLE, derived or join FROM items and ODBC groups inside a chain are not
      // modeled. Peggy's cumulative lists for them differ, so the chain declines.
      if (inner.subqueryTables.length > 0 || inner.sawSubquery || inner.sawJsonTable) {
        return p.failAt('derived-union-unmodeled', inner.index)
      }
      if (body.from !== null) {
        const only = body.from[0]
        if (body.from.length !== 1 || isGroup(only) || isDual(only) || only.join !== undefined) {
          return p.failAt('derived-union-from', inner.index)
        }
        if (isDerived(only)) {
          // A single derived FROM member with its plain alias (no column alias list), pinned only
          // when the whole chain stays derived-or-empty: the LATERAL-style name merge keeps parse
          // order (expression/literal_column_names_empty.sql#17).
          if (only.as === null || only.column_aliases !== undefined || chainHasPlainFrom) {
            return p.failAt('derived-union-from', inner.index)
          }
          chainHasDerivedFrom = true
        } else {
          if (only.as !== null || chainHasDerivedFrom) return p.failAt('derived-union-from', inner.index)
          chainHasPlainFrom = true
        }
      }
      // ORDER BY, LIMIT and INTO belong to the whole chain in Peggy's output. Only the simple
      // forms are matched, so any of them in a chain declines.
      if (body.orderby !== null || body.limit !== null || body.into !== undefined) {
        return p.failAt('derived-union-tail', inner.index)
      }
    }
    branches.push(body)
    if (body.from !== null) froms.push(...body.from)
    if (!stopsAtUnion) break
    // A branch that stopped at its UNION token. The quantifier follows the UNION.
    let next = inner.index + 1
    let op: SetOp = setOpFromCode(inner.code())
    const quantCode = p.stream.codeAt(next)
    if (quantCode === C_ALL || quantCode === C_DISTINCT) {
      // Peggy takes ALL or DISTINCT only after UNION. The other operators with one decline.
      if (op !== 'union') return p.failAt('set-op-quantifier', next)
      if (quantCode === C_ALL) op = 'union all'
      else op = 'union distinct'
      next += 1
    }
    ops.push(op)
    carried = inner.columnList.slice()
    index = next
  }
  // The last branch leaves its position on the closing parenthesis. Consume it here so the
  // caller reads the token after the derived table.
  if (inner.code() !== C_RP) return p.failAt('derived-close', inner.index)
  inner.index += 1
  if (fold > 0 && foldSave !== null && foldFail !== null) {
    // The folded parentheses must close in the same run. `(SELECT a) UNION (SELECT b)` inside the
    // outer parentheses is a different shape and is not modeled, so the attempt is undone.
    for (let i = 0; i < fold; i += 1) {
      if (inner.code() !== C_RP) {
        engineRestore(p, foldSave)
        return p.failAt('derived-not-select', foldFail)
      }
      inner.index += 1
    }
  }
  p.index = inner.index
  // The outer list continues with the inner entries, in the same order Peggy's one set uses.
  for (const entry of inner.columnList) p.addColumnEntry(entry)
  if (branches.length === 1) {
    const ast = selectAst(branches[0])
    if (fold > 0) (ast as unknown as { parentheses_symbol?: true }).parentheses_symbol = true
    const expr: DerivedNode['expr'] = { ast, parentheses: true }
    operandTables.set(expr, collectTables(branches[0].from))
    return { expr, chained: false }
  }
  for (let i = 0; i < branches.length - 1; i += 1) {
    branches[i].next = { op: ops[i], body: branches[i + 1] }
  }
  const chainAst = selectAst(branches[0])
  if (fold > 0) {
    const marked = chainAst as unknown as Record<string, unknown>
    marked._open_parens = 1
    let last = marked
    while (typeof last._next === 'object' && last._next !== null) last = last._next as Record<string, unknown>
    last._close_parens = 1
  }
  const expr: DerivedNode['expr'] = { ast: chainAst, parentheses: true }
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
  if (!p.collectMeta) return p.failAt('subquery', p.index)
  if (p.code() !== C_LP) return p.failAt('subquery', p.index)
  p.index += 1
  if (p.code() !== C_SELECT) return p.failAt('subquery-not-select', p.index)
  if (p.peekCode(1) === C_LP) return p.failAt('subquery-paren-first', p.index + 1)
  const operandStart = p.index
  const inner = new FastSelectParser(p.stream)
  inner.collectMeta = true
  inner.index = p.index
  inner.subqueryDepth = 1
  inner.joinOperand = true
  // VALUES(col) reads as a plain function call inside an ODKU or SET subquery operand too (the
  // grammar's expr recurses into func_call), so the flag is inherited (WP-C3b B7).
  inner.allowValuesCall = p.allowValuesCall
  // The operand reader is the full set_op_stmt (wave 2i): the first branch stops at its set
  // operator token and the chain reader takes the rest, like the SELECT operand route since 2h.
  inner.unionMember = true
  inner.unionIndex = 0
  for (const entry of p.columnList) inner.addColumnEntry(entry)
  const body = inner.parseSelect(true)
  if (body === NO_MATCH) {
    if (!p.decline) p.decline = inner.decline
    return NO_MATCH
  }
  let operand: SelectBody = body
  let closeIndex = inner.index
  let chained = false
  if (!isFullParse(body) && isSetOpCode(inner.code())) {
    const end: { index: number, parser?: FastSelectParser } = { index: inner.index }
    const seed: CteSeed = { nodes: [], tables: [], entries: p.columnList.slice(), aliases: new Map([...p.bodyAliases, ...p.subqueryAliases]) }
    const chain = parseUnionChainAt(p.stream, operandStart, seed, true, end, { parser: inner, result: body }, false, false, p.allowValuesCall)
    if ('decline' in chain) {
      if (!p.decline) p.decline = chain.decline
      return NO_MATCH
    }
    if (end.parser === undefined || p.stream.codeAt(end.index) !== C_RP) return p.failAt('derived-close', end.index)
    operand = chain
    closeIndex = end.index
    chained = true
  }
  // A FROM-less operand merges with no table names (wave 2h, same as the SELECT operand route).
  // The inner reader keeps the narrower derived-table body subset (no scalarSubquery flag), so an
  // aliased or joined inner FROM still declines there.
  let starCheck: SelectBody | undefined = operand
  while (starCheck !== undefined) {
    if (starCheck.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
      return p.failAt('subquery-star', operandStart)
    }
    starCheck = starCheck.next?.body
  }
  p.index = closeIndex + 1
  p.mergingSubquery = true
  if (chained) {
    // A chained operand carries the whole cumulative list (outer prefix first, same replay as the
    // SELECT operand route); replacing keeps a branch's alias rewrite of an outer entry in place.
    const chainParse = operand as SelectParse
    p.truncateColumnList(0)
    for (const entry of chainParse.columnList) p.addColumnEntry(entry)
    p.mergingSubquery = false
    for (const name of chainParse.tableList) {
      if (!p.dmlSubqueryTables.includes(name)) p.dmlSubqueryTables.push(name)
    }
  } else {
    for (const entry of inner.columnList) p.addColumnEntry(entry)
    p.mergingSubquery = false
    // The operand's OWN nested operand names (inner.subqueryTables — an IN subquery inside the
    // operand's WHERE) register in Peggy's global set before the operand's plain FROM names, as on
    // the SELECT operand route (collectTables order). Dropping them lost `select::null::v` for
    // `UPDATE t SET a = (SELECT b FROM u WHERE x IN (SELECT c FROM v))` (b43).
    for (const name of collectTables(operand.from, inner.subqueryTables)) {
      if (!p.dmlSubqueryTables.includes(name)) p.dmlSubqueryTables.push(name)
    }
  }
  p.dmlSawSubquery = true
  return { ast: selectAst(operand) } as unknown as Expr
}

function parseSubqueryOperand(p: FastSelectParser): ExprResult {
  if (p.inCreateParen) return p.failAt('subquery-create', p.index)
  // A nested operand (WP-C3b B15) runs on the same merge machinery one level deeper: the inner
  // parser's subqueryTables and entries land in its own lists first, then merge into the outer
  // operand's, which is the order Peggy's one global set takes (innermost registers first). Groups,
  // ODBC and derived FROM items stay declined inside any operand (joinOperand, listStructuresAllowed),
  // and the second-operand and paren-first guards keep their decline at every depth.
  // Wave 2h: several subquery operands merge. The shared column list is rewritten by each
  // operand's alias map when it merges (Peggy's refreshColumnList at the inner table_ref_list),
  // and the operand tables collect in parse order. A derived table whose body saw a subquery is
  // still not modeled end-to-end, so that case keeps the second-subquery decline.
  if (p.collectMeta && p.sawSubquery) return p.failAt('subquery-second', p.index)
  if (p.code() !== C_LP) return p.failAt('subquery', p.index)
  p.index += 1
  if (p.code() !== C_SELECT) return p.failAt('subquery-not-select', p.index)
  // Peggy rejects a parenthesized first projection item in IN and `=` contexts, and in the scalar
  // and EXISTS contexts its output keeps a parentheses_symbol that this path does not produce. Any
  // subquery whose first item starts with `(` declines in every context.
  if (p.peekCode(1) === C_LP) return p.failAt('subquery-paren-first', p.index + 1)
  const operandStart = p.index
  const inner = new FastSelectParser(p.stream)
  inner.collectMeta = p.collectMeta
  inner.index = p.index
  inner.subqueryDepth = p.subqueryDepth + 1
  // joinOperand makes the inner FROM decline a derived table.
  inner.joinOperand = true
  // The operand reader is a full set_op_stmt (wave 2h): the first branch stops at its UNION
  // token, and the chain parser reads the rest. scalarSubquery widens the inner FROM subset,
  // because the merge applies the operand's alias map to the shared list.
  inner.unionMember = true
  inner.unionIndex = 0
  inner.scalarSubquery = true
  for (const entry of p.columnList) inner.addColumnEntry(entry)
  const body = inner.parseSelect(true)
  if (body === NO_MATCH) {
    if (!p.decline) p.decline = inner.decline
    return NO_MATCH
  }
  if (isSetOpCode(inner.code())) {
    // A UNION chain inside the operand. The chain parser carries the column list through the
    // branches and runs the last branch's finishColumnList over the whole chain, which is the
    // same cumulative-rewrite order Peggy registers in. The operand entries seed the carry so
    // the outer list keeps its place ahead of the branches' own entries.
    const end: { index: number, parser?: FastSelectParser } = { index: inner.index }
    const seed: CteSeed = { nodes: [], tables: [], entries: p.collectMeta ? p.columnList.slice() : [], aliases: new Map([...p.bodyAliases, ...p.subqueryAliases]) }
    const chain = parseUnionChainAt(p.stream, operandStart, seed, true, end, { parser: inner, result: body }, false)
    if ('decline' in chain) {
      if (!p.decline) p.decline = chain.decline
      return NO_MATCH
    }
    if (end.parser === undefined || p.stream.codeAt(end.index) !== C_RP) {
      return p.failAt('derived-close', end.index)
    }
    let node: SelectBody | undefined = chain
    while (node !== undefined) {
      if (node.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
        return p.failAt('subquery-star', operandStart)
      }
      node = node.next?.body
    }
    p.index = end.index + 1
    if (p.collectMeta) {
      const alias = buildAliasMap(p, chainFromItems(chain), true)
      if (alias === NO_MATCH) return NO_MATCH
      if (accumulateSubqueryAliases(p, alias) === NO_MATCH) return NO_MATCH
      p.truncateColumnList(0)
      for (const entry of chain.columnList) p.addColumnEntry(entry)
      for (const name of chain.tableList) {
        if (!p.subqueryTables.includes(name)) p.subqueryTables.push(name)
      }
    }
    return { ast: selectAst(chain) } as unknown as Expr
  }
  // A FROM-less operand merges with no table names and no alias map (wave 2h); the FROM-required
  // guard is gone. The star decline is kept at its old position.
  if (body.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
    return p.failAt('subquery-star', p.index)
  }
  inner.index += 1
  p.index = inner.index
  if (p.collectMeta) {
    const alias = buildAliasMap(inner, body.from, true)
    if (alias === NO_MATCH) return NO_MATCH
    // The body's own nested operand names are in Peggy's global map when this operand registers
    // (WP-C3b B15); a key that changes table between levels declines.
    for (const [key, table] of inner.subqueryAliases) {
      const prior = alias.get(key)
      if (prior !== undefined && prior !== table) return p.fail('subquery-alias', null)
      alias.set(key, table)
    }
    if (accumulateSubqueryAliases(p, alias) === NO_MATCH) return NO_MATCH
    // The refresh at the operand's registration uses the whole map tableAlias holds at that
    // moment: WITH-body names, earlier operands' names (same meaning or declined above), and the
    // operand's own refs, which are registered last and win over a body's same name.
    const refresh = new Map(p.bodyAliases)
    for (const [key, table] of p.subqueryAliases) refresh.set(key, table)
    for (const [key, table] of alias) refresh.set(key, table)
    const refreshed = refreshEntries(p, inner.columnList, refresh)
    if (refreshed === NO_MATCH) return NO_MATCH
    p.truncateColumnList(0)
    for (const entry of refreshed) p.addColumnEntry(entry)
    // The operand's nested operand names (inner.subqueryTables, registered while its body parsed)
    // sit before its plain FROM names, as they do in any single select (WP-C3b B15).
    for (const name of collectTables(body.from, inner.subqueryTables)) {
      if (!p.subqueryTables.includes(name)) p.subqueryTables.push(name)
    }
  }
  return { ast: selectAst(body) } as unknown as Expr
}

// select_stmt for the subset: SELECT, comma-separated items, an optional FROM list,
// then end of input. When inDerived is true, the select ends at its closing parenthesis.
// When parenClose is true, the select stops at a `)` that the caller reads, as in
// CREATE TABLE t (SELECT ...). The select then keeps its full result, including the alias rewrite.
// INTO @var [, @var ...] or INTO OUTFILE | DUMPFILE path at the given position. User and system
// variables, one quoted path (escapes decoded exactly as the grammar's escape_char does) and the
// bare/quoted ident path are read. A list with a non-variable item, a prefixed literal path and any
// other INTO form decline.
// OUTFILE/DUMPFILE path: one literal_string or one ident (wave 2i). A plain quoted text keeps its
// scanner value, which is the grammar's escape_char decode (the doubled-quote forms are raw in
// both). A double-quoted text also needs Peggy's `!(DOT / LPAREN)` lookahead after it; a following
// `.` or `(` would turn the read into an ident node, so that shape declines. The bare-ident form
// takes a non-reserved word or a quoted name and yields the name text string, exactly as `ident`
// does. Numbers, prefixed literals and dotted names decline to Peggy.
function parseIntoFilePath(p: FastSelectParser, at: number): StringNode | DoubleQuoteStringNode | string | NoMatch {
  const stream = p.stream
  const pathCode = stream.codeAt(at)
  if (pathCode === C_EOF || pathCode === C_FAIL) return p.fail('select-into', null)
  if (pathCode === C_STR) {
    return { type: 'single_quote_string', value: stream.valueAt(at) }
  }
  if (pathCode === C_DQ) {
    const after = stream.codeAt(at + 1)
    if (after !== C_EOF && after !== C_FAIL && (after === C_DOT || after === C_LP)) return p.failAt('select-into', at + 1)
    return { type: 'double_quote_string', value: stream.valueAt(at) }
  }
  if (CODE_IS_WORD[pathCode] === 1) {
    const text = stream.textAt(at)
    if (stream.isReservedAt(at) || !isBareIdentText(text)) return p.failAt('select-into', at)
    return text
  }
  if (pathCode === C_QIDENT) {
    const value = stream.valueAt(at)
    if (value.length === 0 || /[\\]/.test(value) || stream.textAt(at) !== `\`${value}\``) return p.failAt('select-into', at)
    return value
  }
  return p.failAt('select-into', at)
}

function parseSelectInto(p: FastSelectParser, position: SelectInto['position']): SelectInto | NoMatch {
  p.index += 1
  const file = p.code()
  if (file === C_OUTFILE || file === C_DUMPFILE) {
    const expr = parseIntoFilePath(p, p.index + 1)
    if (expr === NO_MATCH) return NO_MATCH
    p.index += 2
    return { keyword: file === C_OUTFILE ? 'OUTFILE' : 'DUMPFILE', type: 'into', expr, position }
  }
  const expr: Expr[] = []
  for (;;) {
    const tokenIndex = p.index
    if (p.code() !== C_VAR) return p.failAt('select-into', tokenIndex)
    // varAt carries the same decoded fields the old token held; INTO takes the variable node as
    // typed (no rejected-system-variable guard here, exactly as before).
    const v = p.stream.varAt(tokenIndex)
    expr.push(varNode(v.prefix, v.name, v.members, v.varForm, v.quote) as unknown as Expr)
    p.index += 1
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return { keyword: 'var', type: 'into', expr, position }
}

// The statement-level `collate_expr` of select_stmt_nake (`COLLATE ident`), read after ORDER BY and
// before LIMIT. The name is a bare non-reserved word or a quoted ident (backtick, single or double
// quote); `COLLATE =`, a reserved bare word, an empty quoted name and anything else decline, so
// Peggy decides those exactly.
function parseStatementCollate(p: FastSelectParser): CollateNode | null | NoMatch {
  if (p.code() !== C_COLLATE) return null
  const stream = p.stream
  const nameIndex = p.index + 1
  const nameCode = stream.codeAt(nameIndex)
  if (nameCode === C_EOF || nameCode === C_FAIL) return p.failAt('collate', p.index)
  let value: string | null = null
  if (CODE_IS_WORD[nameCode] === 1) {
    const text = stream.textAt(nameIndex)
    if (stream.isReservedAt(nameIndex) || !isBareIdentText(text)) value = null
    else value = text
  } else if (nameCode === C_QIDENT) {
    const decoded = stream.valueAt(nameIndex)
    if (stream.textAt(nameIndex) === `\`${decoded}\`` && decoded.length > 0 && !/[\\]/.test(decoded)) value = decoded
  } else if (nameCode === C_STR) {
    const decoded = stream.valueAt(nameIndex)
    if (stream.textAt(nameIndex) === `'${decoded}'` && decoded.length > 0) value = decoded
  } else if (nameCode === C_DQ) {
    const decoded = stream.valueAt(nameIndex)
    if (stream.textAt(nameIndex) === `"${decoded}"` && decoded.length > 0) value = decoded
  }
  if (value === null) return p.failAt('collate', nameIndex)
  p.index += 2
  return { type: 'collate', keyword: 'collate', collate: { name: value, symbol: null } }
}

// A bare identifier start plus ident parts, as Peggy's ident_name requires for a non-reserved name.
function isBareIdentText(text: string): boolean {
  const first = text.codePointAt(0) ?? 0
  if (!((first >= 0x41 && first <= 0x5a) || (first >= 0x61 && first <= 0x7a) || first === 0x5f || first >= 0x80)) return false
  for (let i = 1; i < text.length; i += 1) {
    const code = text.codePointAt(i) ?? 0
    if (!((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x24 || code >= 0x80)) return false
    if (code > 0xffff) i += 1
  }
  return true
}

function parseSelectStatement(p: FastSelectParser, inDerived = false, parenClose = false): SelectAst | SelectBody | SelectParse | NoMatch {
  if (p.code() !== C_SELECT) return p.failAt('not-select', p.index)
  // The hint comment belongs to this query block. It is read before any modifier, as in Peggy.
  const hints = p.stream.readHints(p.index)
  const body = parseSelectBlock(p, inDerived, parenClose, hints)
  // The top-level AST-only exits return the FINAL SelectAst and place `optimizer_hints` inside it
  // (after collate, before pendingTail keys). A SelectBody/SelectParse has no `type` key, so this
  // attach still covers the derived, union-branch and full-route bodies exactly as before.
  if (hints !== null && body !== NO_MATCH && !('type' in body)) body.optimizer_hints = hints
  return body
}

function parseSelectBlock(p: FastSelectParser, inDerived: boolean, parenClose: boolean, hints: OptimizerHintItem[] | null = null): SelectAst | SelectBody | SelectParse | NoMatch {
  p.index += 1
  // The set quantifier (DISTINCT, DISTINCTROW, ALL) is recorded as the uppercase keyword, the
  // same value the grammar's distinct action returns. Peggy reads it before the columns.
  // Query options and modifiers (SQL_NO_CACHE, HIGH_PRIORITY, ...) come before the set quantifier.
  // A word that starts like an option but is not one exactly declines, as Peggy splits it.
  const options: SelectOptionWord[] = []
  // Trap 8: the exact-match tests run on the dedicated option codes with no payload read; the
  // LONGER-word decline (`SQL_NO_CACHEx` splits in Peggy) is the C_WORD prefix scan below, which
  // reads upperAt only for generic words. No dedicated non-option word starts with an option word.
  for (;;) {
    const optionIndex = p.index
    const code = p.code()
    if (CODE_IS_WORD[code] !== 1) break
    if (code === C_WORD) {
      const upper = p.stream.upperAt(optionIndex)
      if (!startsWithSelectOption(upper)) break
      if (!isSelectOptionWord(upper)) return p.failAt('select-option', optionIndex)
      options.push(upper)
    } else {
      if (!isSelectOptionCodeAt(code)) break
      options.push(CODE_UPPER[code] as SelectOptionWord)
    }
    p.index += 1
  }
  let distinct: SelectDistinct = null
  const quantifier = p.code()
  if (SELECT_QUANTIFIER_CODES[quantifier] === 1) {
    distinct = CODE_UPPER[quantifier] as SelectDistinct
    p.index += 1
  }
  // An option after DISTINCT, ALL or DISTINCTROW declines. Peggy drops the options in that order.
  const headWordIndex = p.index
  if (startsWithSelectOptionAt(p, headWordIndex)) {
    return p.failAt('select-option', headWordIndex)
  }
  // Options are modeled for every query block: the select node keeps its own `options` list, and
  // the column and table lists do not change (wave 2i).
  const columns: ColumnNode[] = []
  // A bare star as the first column item is the column_clause head alternative: its entry is
  // recorded by the clause action, after every tail item, so the entry is appended below the loop
  // (see parseItem / parseStarItem). A star in any later position takes the column_list_item form
  // and keeps its source position.
  let headStarDeferred = false
  for (;;) {
    const column = parseItem(p, { head: columns.length === 0 })
    if (column === NO_MATCH) return NO_MATCH
    if (columns.length === 0) {
      const ref = column.expr as ColumnRefNode
      headStarDeferred = ref.type === 'column_ref' && ref.column === '*' && ref.table === null && ref.db === undefined
    }
    columns.push(column)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (headStarDeferred && p.collectMeta) p.addColumnEntry(`select${QSEP}null${QSEP}(.*)`)
  // INTO @var sits after the columns, after FROM, or at the end of the statement. Peggy records
  // the position it was read at. Only the user-variable form is handled.
  let into: SelectInto | undefined
  if (p.code() === C_INTO) {
    const parsed = parseSelectInto(p, 'column')
    if (parsed === NO_MATCH) return NO_MATCH
    into = parsed
  }
  // T4b-S1 no-FROM tail: the AST-only route (`!p.collectMeta`) over a flat top-level select whose
  // column clause consumed the whole input. Every clause check below this point (`isWord` on the
  // FROM/WHERE/GROUP/HAVING/WINDOW/COLLATE/LIMIT/locking/INTO tokens, parseOrderByClause,
  // parseStatementCollate, parseLimitClause, parseLockingRead, the two trailing-token and union
  // branch checks) begins by inspecting the current token, which is end-of-input here, so each one
  // can only take its absent-clause branch. The metadata skips are provable for this shape:
  // finishColumnList/collectTables do not run in this route (the `p.collectMeta` gate below), and
  // buildAliasMap iterates `from ?? []`, which is empty for a no-FROM select, so it cannot decline
  // nor return anything the tail discards. p.tableAliases is appended only by FROM-item readers,
  // which never run here. The caller's end-of-stream/scan-failure check in parseSelectAstOnly runs
  // either way. The returned object is exactly the tail at the bottom of this function with
  // from=null and every optional clause absent, so the SelectAst the caller builds is identical.
  // Derived and parenthesized bodies are excluded: their close-paren token is not end-of-input, so
  // the general path must still reject an unclosed body (inDerived/parenClose gate keeps that).
  if (!p.collectMeta && !inDerived && !parenClose && (p.code() === C_EOF || p.code() === C_FAIL)) {
    // Experiment A: build the FINAL SelectAst here. This mirrors selectAst (ast.ts) field by field
    // and in its exact key order: with (always null at top level), type, options (normalized to
    // null when empty), distinct, columns, into (fresh `{ position: null }` when absent), from
    // (null: the column clause consumed the input), where..collate (all null on this shape), then
    // optimizer_hints only when the block has hints. No pendingTail: its readers run below this
    // exit. The intermediate SelectBody, the dummy columnList/tableList arrays and the selectAst
    // conversion do not happen on this exit; only the returned node is allocated (plus `into`).
    const ast: SelectAst = {
      with         : null,
      type         : 'select',
      options      : options.length > 0 ? options : null,
      distinct,
      columns,
      into         : into ?? { position: null },
      from         : null,
      where        : null,
      groupby      : null,
      having       : null,
      orderby      : null,
      limit        : null,
      locking_read : null,
      window       : null,
      collate      : null,
    }
    if (hints !== null) ast.optimizer_hints = hints
    return ast
  }
  // Operand tables read so far (a column-clause scalar subquery) register in the grammar before
  // any FROM name; names read after FROM (a WHERE or HAVING operand) register after the derived
  // ones. collectTables splits the parse-ordered list at this count. The union chain reads the same
  // split back off the parser (chainTableList passes it per branch), so record it on the instance.
  const preFromSubqueryCount = p.subqueryTables.length
  p.unionPreFromCount = preFromSubqueryCount
  let from: FromItem[] | null = null
  if (p.code() === C_FROM) {
    p.index += 1
    const parsed = parseFrom(p, inDerived, parenClose)
    if (parsed === NO_MATCH) return NO_MATCH
    from = parsed
    if (p.code() === C_INTO) {
      if (into !== undefined) return p.failAt('select-into', p.index)
      const intoParsed = parseSelectInto(p, 'from')
      if (intoParsed === NO_MATCH) return NO_MATCH
      into = intoParsed
    }
  }
  let where: Expr | null = null
  if (p.code() === C_WHERE) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    where = parsed
  }
  // The grammar order is group_by, having, order_by, then limit. Column references are
  // recorded in parse order, so this order also matches the grammar's columnList.
  let groupby: GroupByNode | null = null
  if (p.code() === C_GROUP && p.peekCode(1) === C_BY) {
    p.index += 2
    const groupColumns = parseExprArray(p)
    if (groupColumns === NO_MATCH) return NO_MATCH
    // Peggy records WITH ROLLUP as one fixed origin value. Any other WITH falls through to the
    // trailing-token check.
    let modifier: GroupByModifier = null
    if (p.code() === C_WITH && p.peekCode(1) === C_WORD && p.stream.upperAt(p.index + 1) === 'ROLLUP') {
      p.index += 2
      modifier = { type: 'origin', value: 'with rollup' }
    }
    groupby = { columns: groupColumns, modifiers: [modifier] }
  }
  let having: Expr | null = null
  if (p.code() === C_HAVING) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    having = parsed
  }
  // WINDOW comes after HAVING and before ORDER BY, as in select_stmt_nake (win). It is modeled for
  // GROUP BY selects and derived bodies too: the clause only feeds the select node's `window` key,
  // and the OVER references below need no resolution (Peggy's grammar is context-free here).
  // A UNION branch with a WINDOW clause declines.
  let window: WindowClause | null = null
  if (p.code() === C_WINDOW) {
    // The parse path runs every top-level select through parseUnionChain, so unionMember is set
    // even for a single select. Only a later union branch declines here.
    if (p.unionMember && p.unionIndex > 0) return p.failAt('window', p.index)
    const parsedWindow = parseWindowClause(p)
    if (parsedWindow === NO_MATCH) return NO_MATCH
    window = parsedWindow
  }
  const orderby = parseOrderByClause(p)
  if (orderby === NO_MATCH) return NO_MATCH
  // The statement-level COLLATE sits between ORDER BY and LIMIT (select_stmt_nake's ce).
  const stmtCollate = parseStatementCollate(p)
  if (stmtCollate === NO_MATCH) return NO_MATCH
  const limit = parseLimitClause(p)
  if (limit === NO_MATCH) return NO_MATCH
  // The locking clause follows LIMIT. Peggy attaches it to a plain top-level select only.
  const locking = parseLockingRead(p)
  if (locking === NO_MATCH) return NO_MATCH
  let lockingRead: string | null = null
  if (locking !== null) {
    if (!lockingAllowed(p, inDerived, parenClose)) return p.failAt('locking-position', p.index)
    lockingRead = locking
  }
  if (p.code() === C_INTO) {
    if (into !== undefined) return p.failAt('select-into', p.index)
    const intoParsed = parseSelectInto(p, 'end')
    if (intoParsed === NO_MATCH) return NO_MATCH
    into = intoParsed
  }
  // set_op_stmt's tail clauses (wave 2i): when a statement-level COLLATE ended the nake early, a
  // following ORDER BY / LIMIT / locking clause belongs to the query expression, not to this
  // select. They go on the head node as `_orderby` / `_limit` / `_locking_read`; a chain route
  // moves them from the last branch to the first (and the engine reads them itself after a
  // parenthesized last operand, where parseParenTail-style code applies them).
  let pendingTail: SelectBody['pendingTail']
  if (stmtCollate !== null) {
    const tailOrderby = parseOrderByClause(p)
    if (tailOrderby === NO_MATCH) return NO_MATCH
    if (tailOrderby !== null) {
      const tailLimit = parseLimitClause(p)
      if (tailLimit === NO_MATCH) return NO_MATCH
      let tailLock: string | null = null
      if (p.code() === C_FOR || p.code() === C_LOCK) {
        const tailRead = parseLockingRead(p)
        if (tailRead === NO_MATCH) return NO_MATCH
        tailLock = tailRead
      }
      pendingTail = { orderby: tailOrderby, limit: tailLimit, lock: tailLock }
    }
  }
  // No OVER-name/WINDOW-definition cross-check: select_stmt_nake is context-free there (an
  // `OVER name` node keeps the name as written whether or not the clause defines it, in any query
  // block), so nothing here can diverge from Peggy without a grammar rule the fast path models.
  // A UNION branch stops here. parseChainAt parses the next branch. Only the last branch of a
  // chain may own an ORDER BY or LIMIT, because Peggy attaches a trailing one to the last node.
  if (p.unionMember && !pendingTail && isSetOpCode(p.code())) {
    if (orderby !== null || limit !== null) return p.failAt('union-branch-tail', p.index)
    // A WINDOW on a branch followed by UNION is not verified against Peggy, so it declines.
    if (window !== null) return p.failAt('window', p.index)
    // A star-with-items branch is modeled like the top level since wave 2i (head-star deferral).
    return { distinct, options, columns, from, where, groupby, having, orderby, limit, into, window, locking_read: lockingRead, collate: stmtCollate }
  }
  // A set-operation tail after a branch's COLLATE cannot be followed by another operand.
  if (p.unionMember && pendingTail !== undefined && isSetOpCode(p.code())) {
    return p.failAt('trailing-token', p.index)
  }
  if (inDerived) {
    // The inner select ends at its closing parenthesis. The outer parser checks what follows.
    if (p.code() !== C_RP) return p.failAt('derived-close', p.index)
    // The inner FROM must be one table: a plain table with no alias and no join, or one derived
    // table (nested). No comma list. Peggy's inner tableList and columnList would differ otherwise.
    // A scalar `( SELECT ... )` operand is the exception (wave 2h): its reader applies the inner
    // alias map to the shared column list at the merge (see parseSubqueryOperand), so a joined or
    // aliased inner FROM is modeled there; any other derived body keeps the old decline.
    // WP-D2 exception: a flat join CHAIN of plain un-aliased tables. The snapshot is
    // collectTables of the chain (parse order, the same names the one global tableList set holds),
    // and the inner column entries merge in parse order like the single-table case, so the lists
    // match Peggy (corpus ctas_types/join_nullability.sql#69). Aliased or derived/group items keep
    // declining: their entries would need the alias rewrite of the scalar-operand route.
    if (p.collectMeta && from !== null && !p.scalarSubquery) {
      const only = from[0]
      // A JSON_TABLE body item is derived-like: it contributes no tableList name, so an alias on
      // it does not change the snapshot either.
      if (from.length === 1) {
        if (isGroup(only) || (!isDerived(only) && !isDual(only) && !isJsonTable(only) && (only.as !== null || only.join !== undefined))) {
          return p.fail('derived-inner-from', null)
        }
      } else if (!from.every((item, i) => !isGroup(item) && !isDerived(item) && !isDual(item) && !isJsonTable(item)
        && item.as === null && (i === 0 ? item.join === undefined : item.join !== undefined))) {
        return p.fail('derived-inner-from', null)
      }
    }
    // Star-with-items is modeled like the top level: a bare `*` head item defers its `(.*)` entry
    // to after the clause (column_clause's head action), and later stars keep source order (2i).
    // A derived table's tableList is a snapshot of its own tables. IN subqueries are not modeled
    // there; a subquery operand body (subqueryDepth > 0) merges its nested names through the
    // operand merge (WP-C3b B15).
    if (p.collectMeta && p.subqueryTables.length > 0 && p.subqueryDepth === 0) return p.fail('subquery-derived', null)
    return { distinct, options, columns, from, where, groupby, having, orderby, limit, into, window, locking_read: lockingRead, collate: stmtCollate, ...(pendingTail !== undefined ? { pendingTail } : {}) }
  }
  if (parenClose) {
    if (p.code() !== C_RP) return p.failAt('paren-close', p.index)
  } else if (!streamEnded(p) && !atOnDuplicate(p)) {
    return p.failAt('trailing-token', p.index)
  }
  // A bare star as the first column item has already been recorded after the other items of the
  // clause above (the column_clause head action); every other star sits at its source position.
  // A subquery operand's entries were rewritten by the operand's own alias map when they merged,
  // and the map is accumulated in p.subqueryAliases, which finishColumnList applies to the whole
  // list, so an outer alias beside a subquery no longer needs a decline here.
  // In a UNION chain, the earlier branches' FROM items come first, so the alias map and the
  // tableList cover the whole chain. Outside a chain, chainFrom is empty.
  // The AST-only route keeps no lists. It accepts only input whose lists cannot change a
  // decision here (see parseSelectAstOnly), so the empty lists are never read.
  if (!p.collectMeta) {
    // finishColumnList's alias-conflict decline depends only on the FROM items, so it runs here.
    if (buildAliasMap(p, from, true) === NO_MATCH) return NO_MATCH
    if (!inDerived && !parenClose) {
      // Experiment A: build the FINAL SelectAst from the clause locals, mirroring selectAst
      // (ast.ts:390-439) in its exact key order: the 15 base keys, with null at top level, options
      // normalized to null when empty, into a fresh `{ position: null }` when absent, from through
      // soleLeadingGroup (a sole parenthesized join group stays a bare object, as Peggy gives it);
      // then optimizer_hints (only when the block has hints), then the pendingTail keys _orderby /
      // _limit / _locking_read. parentheses_symbol and the chain marks never exist on a top-level
      // AST-only block, so their branches are not reproduced. No intermediate body, no dummy
      // columnList/tableList, no spread temp: only the returned node (and `into`) is allocated.
      const ast: SelectAst = {
        with         : null,
        type         : 'select',
        options      : options.length > 0 ? options : null,
        distinct,
        columns,
        into         : into ?? { position: null },
        from         : soleLeadingGroup(from),
        where,
        groupby,
        having,
        orderby,
        limit,
        locking_read : lockingRead,
        window,
        collate      : stmtCollate,
      }
      if (hints !== null) ast.optimizer_hints = hints
      if (pendingTail !== undefined) {
        ast._orderby = pendingTail.orderby
        if (pendingTail.limit !== null) ast._limit = pendingTail.limit
        if (pendingTail.lock !== null) ast._locking_read = pendingTail.lock
      }
      return ast
    }
    return { distinct, options, columns, from, where, groupby, having, orderby, limit, into, window, locking_read: lockingRead, collate: stmtCollate, ...(pendingTail !== undefined ? { pendingTail } : {}), columnList: [], tableList: [] }
  }
  const allFrom: FromItem[] = [...p.chainFrom, ...(from ?? [])]
  const finalList = finishColumnList(p, allFrom, true)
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
    collate: stmtCollate,
    ...(pendingTail !== undefined ? { pendingTail } : {}),
    columnList: finalList,
    tableList: p.buildTableList ? collectTables(allFrom, p.subqueryTables, preFromSubqueryCount) : [],
  }
}

// The alias map of the FROM items: each table name and alias maps to its real table name. A name
// that maps to two different tables declines (see finishColumnList). The AST-only route calls this
// too, so it makes the same decline without the column entries. Exported for the DELETE forms,
// whose table_ref_list registers aliases with the same rule.
// One tableAlias registration: a name already mapped to a different table is a conflict.
function registerAlias(alias: Map<string, string>, key: string, table: string): boolean {
  const prior = alias.get(key)
  if (prior !== undefined && prior !== table) return false
  alias.set(key, table)
  return true
}

export function buildAliasMap(p: ParseContext, from: FromItem[] | null, groupAliases = false): Map<string, string> | NoMatch {
  const alias = new Map<string, string>()
  for (const item of from ?? []) {
    // A derived operand has no table name. Its alias maps to itself, so an outer qualifier
    // `x.col` keeps `x`, as Peggy's output shows. Any other FROM name that matches the alias
    // is a conflict, and it declines, because Peggy's rewrite depends on the order there.
    // A JSON_TABLE alias is handled as a derived alias. A plain table that shares its name declines.
    if (isGroup(item)) {
      // `registerFromAliases` runs on the items of every plain (non-ODBC) group, so group-item
      // aliases enter the map there. An ODBC escape registers nothing; its tables keep the
      // identity entries the pre-2g1 map used.
      const pairs: Array<[string, string]> = []
      if (groupAliases) collectGroupAliasItems(item, pairs)
      else for (const inner of groupTables(item)) pairs.push([inner.table, inner.table])
      for (const [key, table] of pairs) if (!registerAlias(alias, key, table)) return p.fail('alias-conflict', null)
    } else if (isDual(item)) {
      // DUAL is not a table, so it adds no alias entry.
    } else if (isDerived(item) || isJsonTable(item)) {
      if (item.as !== null && !registerAlias(alias, item.as, item.as)) return p.fail('alias-conflict', null)
    } else if (item.as === null) {
      if (!registerAlias(alias, item.table, item.table)) return p.fail('alias-conflict', null)
    } else {
      if (!registerAlias(alias, item.table, item.table)) return p.fail('alias-conflict', null)
      if (!registerAlias(alias, item.as, item.table)) return p.fail('alias-conflict', null)
    }
  }

  return alias
}

// The alias-map entries of one group item, as the grammar's group actions register them: the
// tables of a plain group (table to table, alias to table), skipping ODBC subtrees, which never
// register anything.
function collectGroupAliasItems(group: GroupNode, pairs: Array<[string, string]>): void {
  const visit = (item: FromItem): void => {
    if (isGroup(item)) {
      if (item.odbc_outer_join === true) {
        for (const inner of groupTables(item)) pairs.push([inner.table, inner.table])
        return
      }
      for (const member of item.expr) visit(member)
      for (const joined of item.joins ?? []) visit(joined)
      return
    }
    if (isDerived(item) || isJsonTable(item) || isDual(item)) return
    pairs.push([item.table, item.table])
    if (item.as !== null) pairs.push([item.as, item.table])
  }
  visit(group)
}

// Sentinel for rewriteEntryQualifier's decline return (NO_MATCH is a symbol, reused here).
const FAIL: typeof NO_MATCH = NO_MATCH

// Rewrites one internal column entry's qualifier (its second QSEP part) through the alias map,
// exactly as refreshColumnList does: the unescaped qualifier is looked up, a different real name
// is escaped back into the entry, an Object.prototype-member qualifier declines (null returned
// through FAIL after recording the decline), and an entry the map leaves alone is returned
// unchanged (null) so the caller keeps the original string. A malformed single-part entry (no
// producer writes one) declines through FAIL like the old code crashed on it — unreachable for
// generated entries; the split path below covers any exotic part count faithfully.
function rewriteEntryQualifier(p: ParseContext, entry: string, alias: Map<string, string>): string | typeof FAIL | null {
  const a = entry.indexOf('\u0000s')
  if (a < 0) return entry
  const b = entry.indexOf('\u0000s', a + 2)
  if (b < 0) {
    // Two-part entry (no producer writes one): keep the old split-rewrite-join behavior.
    const parts = entry.split(QSEP)
    const qualifier = unescData(parts[1])
    if (qualifier !== '') {
      if (OBJECT_PROTOTYPE_NAMES.has(qualifier)) { p.fail('prototype-name', null); return FAIL }
      const real = alias.get(qualifier)
      if (real !== undefined && real !== qualifier) parts[1] = escData(real)
    }
    return parts.join(QSEP)
  }
  const raw = entry.slice(a + 2, b)
  if (raw === '') return null
  const qualifier = raw.indexOf('\u0000') < 0 ? raw : unescData(raw)
  // The grammar reads aliases from a plain object, so a qualifier that names an
  // Object.prototype member gets a prototype value there. Such input declines.
  if (OBJECT_PROTOTYPE_NAMES.has(qualifier)) { p.fail('prototype-name', null); return FAIL }
  const real = alias.get(qualifier)
  if (real === undefined || real === qualifier) return null
  return entry.slice(0, a + 2) + escData(real) + entry.slice(b)
}

// Replays the grammar's refreshColumnList on an entry array: each qualifier is rewritten through
// the alias map, and a rewritten entry that equals an earlier one is dropped at the earlier
// position (the shared Set's clear-and-re-add). An Object.prototype member qualifier declines,
// exactly as finishColumnList does.
function refreshEntries(p: ParseContext, entries: ColumnListEntry[], alias: Map<string, string>): ColumnListEntry[] | NoMatch {
  const out: ColumnListEntry[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const changed = rewriteEntryQualifier(p, entry, alias)
    if (changed === FAIL) return NO_MATCH
    const joined = changed === null ? entry : changed
    if (!seen.has(joined)) {
      seen.add(joined)
      out.push(joined)
    }
  }
  return out
}

// Folds a subquery operand's alias map into the statement-level map. Peggy's tableAlias registers
// one name once per meaning: a name that would map to two different tables makes the per-ref
// refresh order observable, so such input declines.
function accumulateSubqueryAliases(p: ParseContext, alias: Map<string, string>): null | NoMatch {
  for (const [key, table] of alias) {
    const prior = p.subqueryAliases.get(key)
    if (prior !== undefined && prior !== table) return p.fail('subquery-alias', null)
    p.subqueryAliases.set(key, table)
  }
  return null
}

// Builds the final columnList the way the grammar does. Each FROM item records its real table
// name and alias. Each entry `select::<q>::<rest>` has its qualifier replaced by the real table
// name when q is an alias. The result keeps the first occurrence of each entry.
function finishColumnList(p: ParseContext, from: FromItem[] | null, groupAliases = false): ColumnListEntry[] | NoMatch {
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
  const alias = buildAliasMap(p, from, groupAliases)
  if (alias === NO_MATCH) return NO_MATCH
  // A subquery operand's names stay in Peggy's tableAlias for the whole statement, so the final
  // rewrite covers entries parsed after the operand as well. Same-name same-meaning entries are
  // already merged at the operand's own refresh; a conflicting name declined there, and one that
  // this list's refs remap declines here.
  for (const [key, table] of p.subqueryAliases) {
    const prior = alias.get(key)
    if (prior !== undefined && prior !== table) return p.fail('subquery-alias', null)
    alias.set(key, table)
  }
  // WITH-body (and earlier-branch operand-seed) names are registered before this list's own refs,
  // so a name registered here keeps this list's meaning; a body-only name rewrites remaining
  // entries with the body's final value (last body wins), as Peggy's one tableAlias object does.
  for (const [key, table] of p.bodyAliases) {
    if (!alias.has(key)) alias.set(key, table)
  }

  // Each entry is `action::qualifier::column`. Only the qualifier can change, so the entry is
  // reused as is unless the alias map rewrites it. entries stays free of duplicates, as the
  // grammar's Set is.
  // Entries stay QSEP-joined, so the qualifier is always a whole identifier. Duplicates are
  // dropped only by the public serializer, on the joined `::` text.
  const entries: string[] = []
  for (const entry of p.columnList) {
    const changed = rewriteEntryQualifier(p, entry, alias)
    if (changed === FAIL) return NO_MATCH
    entries.push(changed === null ? entry : changed)
  }
  return entries
}

// tableList in the grammar is a Set of `select::<db or null>::<table>` strings. A derived
// table contributes the inner select's tables. Peggy's order puts every derived table's inner
// names first, in FROM order, and then the plain table names, also in FROM order.
function collectTables(from: FromItem[] | null, subqueryTables: readonly string[] = [], preFromCount = 0): string[] {
  // A Set-backed list has the same first-wins order an array keeps with a membership test. FROM
  // lists are tiny (the grammar's table refs run to single digits), so the linear scan beats the
  // Set construction, and the array is already in final form: no Array.from copy.
  const names: string[] = []
  const add = (name: string): void => {
    if (!names.includes(name)) names.push(name)
  }
  // A subquery operand read before the FROM clause (a scalar in the column clause) registers its
  // tables at that point in the grammar, ahead of every FROM name: the first `preFromCount`
  // entries of the parse-ordered operand list sit before the derived names below.
  for (const name of subqueryTables.slice(0, preFromCount)) add(name)
  for (const item of from ?? []) addDerivedNames(item, add)
  // IN subquery tables from the clauses after FROM follow the derived tables and come before the
  // plain tables.
  for (const name of subqueryTables.slice(preFromCount)) add(name)
  // A join group's plain tables sit in FROM order with the plain tables; the group's derived
  // members were already added by the first pass (Peggy's global set takes every derived
  // table_stmt's names before the plain table_list entries it reaches afterwards).
  for (const item of from ?? []) {
    if (isDerived(item) || isJsonTable(item) || isDual(item)) continue
    if (isGroup(item)) {
      for (const inner of groupTables(item)) add(`select::${inner.db}::${inner.table}`)
    } else {
      add(`select::${item.db}::${item.table}`)
    }
  }
  return names
}

// The derived items of a FROM item, in FROM order: a derived item contributes its pinned inner
// names, and a join group contributes the names of derived items nested in its members and in
// its trailing joins (nested groups recurse). Every other item contributes nothing.
function addDerivedNames(item: FromItem, add: (name: string) => void): void {
  if (isDerived(item)) {
    for (const name of operandTables.get(item.expr) ?? []) add(name)
    return
  }
  if (isGroup(item)) {
    for (const inner of item.expr) addDerivedNames(inner, add)
    for (const joined of item.joins ?? []) addDerivedNames(joined, add)
  }
}


// Returns { columns, columnList } on success, or { decline: { reason, pos, token } }.
// A scan failure always declines, even when the parser reached what looked like the end of
// the input. The failure is found by reading to the end, so a successful parse also checks
// that the rest of the input scans cleanly.
export function parseSelectWithoutFrom(input: string, buildTableList = true): SelectParse | SelectDecline {
  const stream = new TokenStream(input)
  if (stream.codeAt(0) === C_WITH) return parseWithClause(stream)
  return parseUnionChain(stream, 0, null, null, false, buildTableList)
}

// The CTEs of a WITH clause that the outer statement reads. Their column entries and table names
// go ahead of the outer statement's own entries, in Peggy's order. The WITH+DELETE route (step 2c)
// uses the same seed, and wave 2d (UPDATE) reads it the same way. `aliases` is the alias map every
// CTE body registered: Peggy's tableAlias is global and keeps those names for the outer statement's
// final rewrite, so the SELECT route seeds its parsers with it (wave 2h). The DML routes do not
// read it.
export interface CteSeed {
  nodes: CteNode[]
  tables: string[]
  entries: ColumnListEntry[]
  aliases: Map<string, string>
}

interface CteParse {
  node: CteNode
  tables: string[]
  entries: ColumnListEntry[]
  aliases: Map<string, string>
}

// `WITH [RECURSIVE] name [(col, ...)] AS (SELECT ...) [, ...] SELECT ...`. Each CTE body is a
// plain select that ends at its `)`. A UNION body, a derived table, a subquery, a qualified column
// or a column list that does not match the body declines, and Peggy parses the statement.
function parseWithClause(stream: TokenStream): SelectParse | SelectDecline {
  const started = readCteSeed(stream)
  if ('decline' in started) return started
  return parseSelectFromSeed(stream, started.seed, started.index)
}

// The WITH keyword and its CTE list, read from the token where WITH sits (`withIndex`). Returns
// the token index just after the CTE list, where the outer statement's verb starts.
function readCteSeed(stream: TokenStream, withIndex = 0): { seed: CteSeed, index: number } | SelectDecline {
  const p = new FastSelectParser(stream)
  p.index = withIndex + 1
  const recursive = p.code() === C_RECURSIVE
  if (recursive) p.index += 1
  const seed: CteSeed = { nodes: [], tables: [], entries: [], aliases: new Map() }
  const names = new Set<string>()
  for (;;) {
    const cte = parseCte(p, recursive && seed.nodes.length === 0, seed.aliases)
    if (cte === NO_MATCH) return { decline: p.decline ?? stream.failed }
    const key = cte.node.name.value.toLowerCase()
    if (names.has(key)) return { decline: { reason: 'cte-duplicate-name', pos: null, token: null } }
    names.add(key)
    seed.nodes.push(cte.node)
    seed.tables.push(...cte.tables)
    seed.entries.push(...cte.entries)
    // Body aliases accumulate with last-registration-wins, exactly like Peggy's one global
    // tableAlias object: each body's entries were already rewritten by its own refresh when the
    // body finished, so only the final value of a repeated name is ever observed afterwards.
    for (const [aliasName, aliasTable] of cte.aliases) seed.aliases.set(aliasName, aliasTable)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return { seed, index: p.index }
}

// Reads a WITH clause from the statement text and hands back the seed with its token stream, so
// the caller can dispatch on the outer verb (SELECT here, DELETE in the step 2c route).
export function parseWithSeed(input: string): { stream: TokenStream, seed: CteSeed, index: number } | SelectDecline {
  const stream = new TokenStream(input)
  const started = readCteSeed(stream)
  if ('decline' in started) return started
  return { stream, ...started }
}

// The select route after a WITH clause: the union chain reads the seed entries as its starting
// column list, and the seed tables lead the statement tableList, as Peggy's one shared set keeps.
export function parseSelectFromSeed(stream: TokenStream, seed: CteSeed, index: number, end: { index: number, parser?: FastSelectParser } | null = null, stopAtOnDuplicate = false): SelectParse | SelectDecline {
  const parsed = parseUnionChain(stream, index, seed, end, stopAtOnDuplicate)
  if ('decline' in parsed) return parsed
  const tableList = Array.from(new Set([...seed.tables, ...parsed.tableList]))
  return { ...parsed, with: seed.nodes, tableList }
}

// A WITH-seeded SELECT source for INSERT and REPLACE (WP-C3b B6): `INSERT INTO t (c) WITH x AS
// (...) SELECT ... [ON DUPLICATE KEY UPDATE ...]`. `start` is the WITH token index; the source may
// stop before an ON DUPLICATE tail like parseSelectBeforeOnDuplicate does. `aliases` collects the
// names Peggy's global tableAlias holds by the time the tail parses: the CTE-body aliases and the
// FROM aliases of every chain branch (not just the last one's, as the INSERT collision guards
// read the whole map; the join-group-alias regression).
export function parseCteSourceBeforeOnDuplicate(stream: TokenStream, start: number, aliases: string[]): (SelectParse & { end: number }) | SelectDecline {
  const started = readCteSeed(stream, start)
  if ('decline' in started) return started
  const end: { index: number, parser?: FastSelectParser, aliases: string[] } = { index: 0, aliases: [] }
  const parsed = parseSelectFromSeed(stream, started.seed, started.index, end, true)
  if ('decline' in parsed) return parsed
  aliases.push(...started.seed.aliases.keys())
  aliases.push(...end.aliases)
  return { ...parsed, end: end.index }
}

// One `name [(col, ...)] AS (SELECT ...)` item. The body parser stops at the closing `)`. Only
// plain word names are modeled. A quoted name declines, as Peggy's name value is not checked here.
function parseCte(p: FastSelectParser, recursive: boolean, prevAliases: Map<string, string>): CteParse | NoMatch {
  const nameIndex = p.index
  const nameCode = p.code()
  if (CODE_IS_WORD[nameCode] !== 1 || p.stream.isReservedAt(nameIndex)) return p.failAt('cte-name', nameIndex)
  // trap 2: the CTE name payload is kept as the TEXT string (it is read at the three node-build
  // sites below, after the body parse moved p.index); one textAt read, ordinal-independent.
  const nameText = p.stream.textAt(nameIndex)
  p.index += 1
  let names: string[] | null = null
  if (p.code() === C_LP) {
    p.index += 1
    names = []
    for (;;) {
      const tokenIndex = p.index
      const tokenCode = p.code()
      if (CODE_IS_WORD[tokenCode] !== 1 || p.stream.isReservedAt(tokenIndex)) return p.failAt('cte-column-name', tokenIndex)
      names.push(p.stream.textAt(tokenIndex))
      p.index += 1
      if (p.code() !== C_COMMA) break
      p.index += 1
    }
    if (p.code() !== C_RP) return p.failAt('cte-column-list', p.index)
    p.index += 1
  }
  if (p.code() !== C_AS) return p.failAt('cte-as', p.index)
  p.index += 1
  if (p.code() !== C_LP) return p.failAt('cte-open', p.index)
  p.index += 1
  // The value_clause alternative of cte_definition's body (wave 2i): `WITH c AS (VALUES ROW(1),
  // ...)`. The stored stmt is the bare value_clause node — no { ast } wrapper, no parentheses,
  // no fixed prefix — and the body registers no tables and no alias names.
  if (p.code() === C_VALUES || p.code() === C_VALUE) {
    p.index += 1
    const listBefore = p.columnList.length
    const rows = readValueRows(p)
    if (rows === NO_MATCH) return NO_MATCH
    const rowEntries = p.columnList.slice(listBefore)
    if (p.code() !== C_RP) return p.failAt('cte-close', p.index)
    p.index += 1
    const stmt: ValuesSource = { type: 'values', values: rows }
    let valuesColumns: CteNode['columns'] = null
    const entries: ColumnListEntry[] = []
    if (names !== null) {
      const seenNames = new Set<string>()
      for (const name of names) {
        const key = name.toLowerCase()
        if (seenNames.has(key)) return p.fail('cte-column-duplicate', null)
        seenNames.add(key)
      }
      valuesColumns = names.map((name) => ({ type: 'column_ref', table: null, column: name, collate: null }))
      for (const name of names) entries.push(`select${QSEP}null${QSEP}${escData(name)}`)
    }
    entries.push(...rowEntries)
    const node: CteNode = { name: { type: 'default', value: nameText }, stmt, columns: valuesColumns }
    if (recursive) node.recursive = true
    return { node, tables: [], entries, aliases: new Map(prevAliases) }
  }
  const bodyStart = p.index
  // A `(`-wrapped CTE body (wave 2i): `WITH c AS ((SELECT a FROM t) UNION (SELECT b)) SELECT ...`.
  // The chain engine models the parenthesized operands; when it declines, the plain body parse
  // below produces the original not-select decline at the body token, unchanged.
  if (p.stream.codeAt(bodyStart) === C_LP) {
    const chain = parseSetOpChainAt(p.stream, bodyStart, { expectClose: true, aliases: prevAliases })
    if (!('decline' in chain)) {
      for (const parser of chain.parsers) {
        if (parser.subqueryTables.length > 0 || parser.sawSubquery) return p.fail('cte-subquery', null)
        if (parser.sawJsonTable) return p.fail('cte-json-table', null)
      }
      const chainResult = chain.body
      if (chainResult.into !== undefined) return p.failAt('cte-tail', chain.end)
      p.index = chain.end + 1
      if (chainResult.from !== null && chainResult.from.some((item) => isDerived(item) || isGroup(item) || isJsonTable(item) || isDual(item))) {
        return p.fail('cte-from', null)
      }
      const chainEntries: ColumnListEntry[] = []
      let chainColumns: CteNode['columns'] = null
      if (names !== null) {
        if (chainResult.columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')) {
          return p.fail('cte-column-star', null)
        }
        if (names.length !== chainResult.columns.length) return p.fail('cte-column-count', null)
        const chainSeen = new Set<string>()
        for (const name of names) {
          const key = name.toLowerCase()
          if (chainSeen.has(key)) return p.fail('cte-column-duplicate', null)
          chainSeen.add(key)
        }
        chainColumns = names.map((name) => ({ type: 'column_ref', table: null, column: name, collate: null }))
        for (const name of names) chainEntries.push(`select${QSEP}null${QSEP}${escData(name)}`)
      }
      chainEntries.push(...chain.columnList)
      const chainRefs: FromItem[] = []
      let chainNode: SelectBody | undefined = chainResult
      while (chainNode !== undefined) {
        if (chainNode.from !== null && chainNode.from.some((item) => isDerived(item) || isGroup(item) || isJsonTable(item) || isDual(item))) return p.fail('cte-from', null)
        chainRefs.push(...(chainNode.from ?? []))
        chainNode = chainNode.next?.body
      }
      const chainAlias = buildAliasMap(p, chainRefs, true)
      if (chainAlias === NO_MATCH) return NO_MATCH
      const chainNode2: CteNode = { name: { type: 'default', value: nameText }, stmt: { ast: chain.ast }, columns: chainColumns }
      if (recursive) chainNode2.recursive = true
      return { node: chainNode2, tables: chain.tableList, entries: chainEntries, aliases: chainAlias }
    }
  }
  const body = new FastSelectParser(p.stream)
  body.index = bodyStart
  // A union member stops at its UNION token. The chain parser then takes over.
  body.unionMember = true
  body.unionIndex = 0
  // Peggy's tableAlias is global across the WITH list: a name registered by an earlier CTE body
  // rewrites the entries of a later body (wave 2h).
  for (const [key, table] of prevAliases) body.bodyAliases.set(key, table)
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
    // The body parser already read the first branch, so the chain continues from it. Re-parsing
    // the branch would consume its hint comment a second time from raw text after the scanner
    // already passed it; the reuse path keeps the hints the body parser attached at its first pass.
    const end = { index: bodyStart }
    const chain = parseUnionChainAt(p.stream, bodyStart, { nodes: [], tables: [], entries: [], aliases: new Map(prevAliases) }, true, end, { parser: body, result: single })
    if ('decline' in chain) {
      p.decline = chain.decline
      return NO_MATCH
    }
    result = chain
    closeIndex = end.index
  }
  if (p.stream.codeAt(closeIndex) !== C_RP) return p.failAt('cte-close', closeIndex)
  // A locking clause on the last operand of the body is kept as written (wave 2i); an INTO clause
  // in the body still declines (its node placement in this reader is not pinned).
  if (result.into !== undefined) return p.failAt('cte-tail', closeIndex)
  p.index = closeIndex + 1
  if (body.subqueryTables.length > 0 || body.sawSubquery) return p.fail('cte-subquery', null)
  if (body.sawJsonTable) return p.fail('cte-json-table', null)
  if (result.from !== null && result.from.some((item) => isDerived(item) || isGroup(item) || isJsonTable(item) || isDual(item))) {
    return p.fail('cte-from', null)
  }
  // Qualified entries are kept. The body's own finishColumnList already rewrote them through the
  // body alias map (wave 2g1's replay), and the outer statement's finishColumnList re-runs the
  // rewrite over the carried entries exactly where the grammar's per-ref refreshColumnList would:
  // a self-reference `cte.n` keeps `cte` (the outer FROM registers it), and an outer alias of the
  // same name rewrites it, as Peggy's global tableAlias does. A map that changes a name twice is
  // the alias-conflict decline, unchanged here.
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
  // The names this body registered (its own FROM refs and aliases, across chain branches). The
  // outer statement's final rewrite applies them as well, from Peggy's one global tableAlias.
  const bodyRefs: FromItem[] = []
  let chainNode: SelectBody | undefined = result
  while (chainNode !== undefined) {
    bodyRefs.push(...(chainNode.from ?? []))
    chainNode = chainNode.next?.body
  }
  const alias = buildAliasMap(p, bodyRefs, true)
  if (alias === NO_MATCH) return NO_MATCH
  const node: CteNode = { name: { type: 'default', value: nameText }, stmt: { ast: selectAst(result) }, columns }
  if (recursive) node.recursive = true
  return { node, tables: result.tableList, entries, aliases: alias }
}

// A top-level chain `SELECT ... {UNION [ALL | DISTINCT] SELECT ...}`. Each branch stops at its
// UNION token, and the next branch runs on a new parser that starts from the columnList and
// FROM items the earlier branches left. Peggy's lists are one cumulative set, so the entries
// carry over in order. Only the last branch keeps an ORDER BY or LIMIT (checked when the branch
// stops). A branch with a derived table or a subquery declines.
function parseUnionChain(stream: TokenStream, start: number, seed: CteSeed | null, end: { index: number, parser?: FastSelectParser, aliases?: string[] } | null = null, stopAtOnDuplicate = false, buildTableList = true): SelectParse | SelectDecline {
  return parseUnionChainAt(stream, start, seed, false, end, null, false, stopAtOnDuplicate, false, buildTableList)
}

// True for a branch that ran to the end of its select, which carries the column and table lists.
function isFullParse(result: SelectBody | SelectParse): result is SelectParse {
  return 'columnList' in result
}

// `parenClose` makes the last branch end at a `)`, as a CTE body does. `end` receives the token
// index where the last branch stopped and the parser that stopped there (its raw column list is
// the cumulative one). `first` is a first branch the caller already parsed, with the parser that
// parsed it. It stops at a UNION, so the chain continues from it without a re-parse. `parenLock`
// lets the last branch of a parenthesized chain keep a locking clause (see lockingAllowed).
function parseUnionChainAt(
  stream: TokenStream,
  start: number,
  seed: CteSeed | null,
  parenClose: boolean,
  end: { index: number, parser?: FastSelectParser, aliases?: string[] } | null,
  first: { parser: FastSelectParser, result: SelectBody | SelectParse } | null = null,
  parenLock = false,
  stopAtOnDuplicate = false,
  allowValuesCall = false,
  buildTableList = true,
): SelectParse | SelectDecline {
  const branches: SelectBody[] = []
  const ops: SetOp[] = []
  let carried: ColumnListEntry[] = seed ? seed.entries.slice() : []
  let fromSoFar: FromItem[] = []
  // Subquery alias keys registered by earlier branches stay in Peggy's global tableAlias for the
  // whole statement (WP-C3b B4); later branches seed from this map.
  const chainSubAliases = new Map<string, string>()
  let index = start
  for (;;) {
    const reuse = first !== null && branches.length === 0
    const parser: FastSelectParser = reuse ? first.parser : new FastSelectParser(stream)
    if (!reuse) {
      parser.index = index
      parser.unionMember = true
      parser.unionIndex = branches.length
      parser.chainFrom = fromSoFar
      parser.parenLockOk = parenLock
      parser.stopAtOnDuplicate = stopAtOnDuplicate
      parser.allowValuesCall = allowValuesCall
      parser.buildTableList = buildTableList
      for (const entry of carried) parser.addColumnEntry(entry)
      // A WITH seed's CTE-body alias names stay in Peggy's global tableAlias for the whole
      // statement; the chain branches' final rewrite must see them (wave 2h).
      if (seed !== null) for (const [key, table] of seed.aliases) parser.bodyAliases.set(key, table)
      for (const [key, table] of chainSubAliases) parser.subqueryAliases.set(key, table)
    }
    const result = reuse ? first.result : parser.parseSelect(false, parenClose)
    if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
    if (end !== null) {
      end.index = parser.index
      end.parser = parser
      // Every branch's registered aliases live in Peggy's one global tableAlias for the whole
      // statement, not just the last branch's (the INSERT ... SELECT alias-target collision check).
      // A subquery operand's aliases are in the same global map by the time the INSERT target
      // registers, so their keys are collected too: an operand alias equal to the insert target
      // rewrites the insert column entries in Peggy (b50), a shape the fast path does not model.
      if (end.aliases !== undefined) {
        for (const name of parser.tableAliases) end.aliases.push(name)
        for (const key of parser.subqueryAliases.keys()) end.aliases.push(key)
      }
    }
    // A branch subquery (WP-C3b B4) merges through the same per-branch collectTables pass the
    // derived tables use: the branch's inner names land between its derived and plain names, in
    // branch order, which is the order Peggy's global set takes (the operand registers before the
    // branch's select_stmt_nake action). Subquery alias keys fold into the chain's global map; a
    // key that changes table between branches declines. Derived tables stay modeled as before.
    const stopsAtUnion = !('columnList' in result)
    for (const [key, table] of parser.subqueryAliases) {
      const prior = chainSubAliases.get(key)
      if (prior !== undefined && prior !== table) {
        return { decline: { reason: 'union-subquery-alias', pos: null, token: null } }
      }
      chainSubAliases.set(key, table)
    }
    if (buildTableList) {
      // Only the full parse route reads the per-branch subquery tables (chainTableList merges them).
      // The AST-only route gates chainTableList off, so skip the capture too — no decline depends on it.
      const metaBody = result as SelectBody & { subTables?: string[], subTablesPreFrom?: number }
      metaBody.subTables = parser.subqueryTables.slice()
      metaBody.subTablesPreFrom = parser.unionPreFromCount
    }
    if (stopsAtUnion || branches.length > 0) {
      if (parser.sawJsonTable) {
        return { decline: { reason: 'union-json-table', pos: null, token: null } }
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
      let next = parser.index + 1
      let op: SetOp = setOpFromCode(parser.code())
      const quantCode = stream.codeAt(next)
      if (quantCode === C_ALL || quantCode === C_DISTINCT) {
        // Peggy takes an ALL or DISTINCT quantifier only after UNION. The other operators with one
        // decline, so Peggy parses and rejects the statement.
        if (op !== 'union') return { decline: { reason: 'set-op-quantifier', pos: null, token: null } }
        if (quantCode === C_ALL) op = 'union all'
        else op = 'union distinct'
        next += 1
      }
      ops.push(op)
      index = next
      continue
    }
    // Only the top-level chain checks for trailing input. A CTE body stops at its `)`, and the scan
    // would read into the outer query and decline the outer hint before its owner consumes it.
    if (!parenClose) {
      // trap 3: the old `at(MAX_SAFE_INTEGER) === undefined && stream.failed` drain check is
      // streamFailedAfterDrain(), which fills to EOF preserving done/failed/tailPos. The
      // short-circuit order (skip the drain when parenClose) is kept — a parenClose chain must
      // not scan past its `)`.
      const drainFail = stream.streamFailedAfterDrain()
      if (drainFail !== null) return { decline: drainFail }
    }
    if (branches.length === 0) return result
    // A set_op_stmt tail read after the last branch's COLLATE goes on the head node.
    if (result.pendingTail !== undefined) {
      branches[0].pendingTail = result.pendingTail
      delete result.pendingTail
    }
    // Alias+qualifier chains are modeled: the last branch's finishColumnList runs over the
    // cumulative list with the whole chain's alias map (p.chainFrom), and two branches mapping one
    // alias to two tables declines there as an alias conflict (Peggy's branch-local refresh rewrites
    // those differently, so the conflict case still falls back).
    // Link each branch to the next. The last branch is `result`. selectAst emits the links as
    // `_next` and `set_op`, and the top branch carries the statement's lists.
    const all: SelectBody[] = [...branches, result]
    for (let i = all.length - 2; i >= 0; i -= 1) {
      all[i].next = { op: ops[i], body: all[i + 1] }
    }
    return { ...all[0], columnList: result.columnList, tableList: buildTableList ? chainTableList(all) : [] }
  }
}

// A chain's tableList follows the grammar's per-query-block collection: each select_stmt_nake
// action collects its own FROM after its inner selects have run, so a branch contributes its own
// derived-first names (collectTables) in branch order, deduplicated across the whole chain. The
// last branch's own collectTables(allFrom) would hoist a later branch's derived name over an
// earlier branch's plain one, so the chain merges the per-branch lists instead. A branch's
// subquery names (attached as `subTables` in parseUnionChainAt) split at its pre-FROM count: names
// read before the FROM clause (a column-clause scalar subquery) lead the branch ahead of its derived
// names, exactly as the single-select collectTables orders them; names read after FROM sit between
// the derived and plain names. Dropping that split (the old preFromCount=0) hoisted a later derived
// name over an earlier pre-FROM one, misordering `e` behind `c` for
// `SELECT (SELECT ... FROM e) FROM a JOIN (SELECT ... FROM c) y USING(id) UNION ALL SELECT 1`.
function chainTableList(all: SelectBody[]): string[] {
  const names: string[] = []
  for (const body of all) {
    const typed = body as SelectBody & { subTables?: string[], subTablesPreFrom?: number }
    const pre = typed.subTablesPreFrom ?? 0
    for (const name of collectTables(body.from, typed.subTables ?? [], pre)) {
      if (!names.includes(name)) names.push(name)
    }
  }
  return names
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

// True when the token at `index` starts the set_op_stmt tail clauses (ORDER BY, LIMIT or a
// locking clause) that parseParenTail reads after a parenthesized operand's `)`. All four words
// are dedicated codes (isParenTailStartCode reads a code the caller already fetched).
function isParenTailStartAt(stream: TokenStream, index: number): boolean {
  return isParenTailStartCode(stream.codeAt(index))
}

// The set_op_stmt tail after a single parenthesized operand or a parenthesized chain:
// `(SELECT ... [ORDER BY ...] [LIMIT ...]) [ORDER BY ...] [LIMIT ...] [locking]`. The grammar
// reads ORDER BY, LIMIT and the locking clause at the statement level in that order; the trailing
// ORDER BY and LIMIT stay on the tail (the operand's own copies are untouched), and the lock text
// goes on the top node as `_locking_read`, exactly as written. Nothing may follow the tail except
// a `;`. The old `(SELECT ...) <lock>` shape is the all-but-lock-empty case of this reader.
function parseParenTail(
  stream: TokenStream,
  branch: FastSelectParser,
  inner: SelectParse,
  innerRaw: ColumnListEntry[],
  innerFroms: FromItem[],
  innerChain: boolean,
  start: number,
  buildTableList = true,
): ParenUnionParse | SelectDecline {
  const tail = new FastSelectParser(stream)
  tail.index = start
  for (const entry of innerRaw) tail.addColumnEntry(entry)
  const orderby = parseOrderByClause(tail)
  if (orderby === NO_MATCH) return { decline: tail.decline ?? stream.failed }
  const limit = parseLimitClause(tail)
  if (limit === NO_MATCH) return { decline: tail.decline ?? stream.failed }
  let lock: string | null = null
  if (tail.code() === C_FOR || tail.code() === C_LOCK) {
    const read = parseLockingRead(tail)
    if (read === NO_MATCH) return { decline: tail.decline ?? stream.failed }
    lock = read
  }
  if (orderby === null && limit === null && lock === null) {
    return { decline: { reason: 'locking-position', pos: null, token: null } }
  }
  const drainFail = stream.streamFailedAfterDrain()
  if (drainFail !== null) return { decline: drainFail }
  if (!streamEnded(tail)) {
    // The old second condition `!isOp(tail.current(), ';')` is provably dead: ';' has no code in
    // the frozen codebook (the scanner declines at it, which makes atEnd true). A readable token
    // can never be ';', so the trailing-token decline fires exactly as before. declineAt keeps the
    // hand-built {pos,text} shape (no stream.failed fallback), like the old literal.
    return declineAt(stream, 'trailing-token', tail.index)
  }
  if (branch.subqueryTables.length > 0 || branch.sawSubquery || branch.sawJsonTable) {
    return { decline: { reason: 'union-subquery', pos: null, token: null } }
  }
  if (innerFroms.some((item) => isDerived(item))) return { decline: { reason: 'union-derived', pos: null, token: null } }
  if (innerFroms.some((item) => !isGroup(item) && !isDerived(item) && !isDual(item) && item.as !== null)) {
    return { decline: { reason: 'union-alias', pos: null, token: null } }
  }
  if (tail.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')) {
    return { decline: { reason: 'union-qualifier', pos: null, token: null } }
  }
  const head = parenHeadAst(inner, innerChain)
  const ast = {
    ...head.top,
    ...(orderby !== null ? { _orderby: orderby } : {}),
    ...(limit !== null ? { _limit: limit } : {}),
    ...(lock !== null ? { _locking_read: lock } : {}),
  } as unknown as SelectAst
  return { tableList: buildTableList ? collectTables(innerFroms) : [], columnList: tail.columnList, ast }
}

// The FROM items of a UNION chain result, walking the branch links.
function chainFromItems(chain: SelectParse): FromItem[] {
  const out: FromItem[] = []
  let node: SelectBody | undefined = chain
  let first = true
  while (node !== undefined) {
    if (!first) out.push(...(node.from ?? []))
    else {
      out.push(...(node.from ?? []))
      first = false
    }
    node = node.next?.body
  }
  return out
}

// The first operand's AST for the parenthesized-union route. A single parenthesized select gets
// `parentheses_symbol` on its top node (select_stmt's own parenthesis rule). A chain inside the
// parentheses carries set_op_chain's markers instead: `_open_parens` on the head node and
// `_close_parens` on the last one, which is also where the outer link is attached.
function parenHeadAst(inner: SelectParse, innerChain: boolean): { top: Record<string, unknown>, link: Record<string, unknown> } {
  const top = selectAst(inner) as unknown as Record<string, unknown>
  if (!innerChain) {
    top.parentheses_symbol = true
    return { top, link: top }
  }
  top._open_parens = 1
  let last = top
  while (typeof last._next === 'object' && last._next !== null) last = last._next as Record<string, unknown>
  last._close_parens = 1
  return { top, link: last }
}

export function parseParenUnion(input: string, buildTableList = true): ParenUnionParse | SelectDecline {
  const stream = new TokenStream(input)
  if (stream.codeAt(0) !== C_LP) return { decline: { reason: 'paren-union-start', pos: null, token: null } }
  const first = new FastSelectParser(stream)
  first.index = 1
  first.unionMember = true
  first.unionIndex = 0
  first.buildTableList = buildTableList
  // A parenthesized operand may keep its own locking clause (set_op_chain allows it on a node
  // that carries parentheses_symbol or _close_parens), as does the last branch inside `( A UNION B )`.
  first.parenLockOk = true
  const firstResult = first.parseSelect(false, true)
  if (firstResult === NO_MATCH) return { decline: first.decline ?? stream.failed }
  // The first operand is a single select ending at its `)`, or a UNION chain whose last branch
  // ends at the `)`. The chain form `(SELECT ... UNION SELECT ... [lock])` keeps a locking
  // clause on its last branch node, as set_op_chain allows for `_close_parens` nodes.
  let closeIndex: number
  let inner: SelectParse
  let innerRaw: ColumnListEntry[]
  let innerFroms: FromItem[]
  let innerChain: boolean
  let innerParser: FastSelectParser
  if ('columnList' in firstResult) {
    closeIndex = first.index
    inner = firstResult
    innerRaw = first.columnList
    innerFroms = firstResult.from ?? []
    innerChain = false
    innerParser = first
  } else {
    const end: { index: number, parser?: FastSelectParser } = { index: first.index }
    const chain = parseUnionChainAt(stream, 1, null, true, end, { parser: first, result: firstResult }, true, false, false, buildTableList)
    if ('decline' in chain) return chain
    if (end.parser === undefined || stream.codeAt(end.index) !== C_RP) {
      return declineAt(stream, 'paren-close', end.index)
    }
    closeIndex = end.index
    inner = chain
    innerRaw = end.parser.columnList
    innerFroms = chainFromItems(chain)
    innerChain = true
    innerParser = end.parser
  }
  // The parser stopped on its `)`. The UNION token, or the set_op_stmt tail (a trailing
  // ORDER BY, LIMIT or locking clause), follows it.
  let next = closeIndex + 1
  if (isParenTailStartAt(stream, next)) {
    return parseParenTail(stream, innerParser, inner, innerRaw, innerFroms, innerChain, next, buildTableList)
  }
  if (!isSetOpCode(stream.codeAt(next))) return { decline: { reason: 'paren-union-only', pos: null, token: null } }
  let op: SetOp = setOpFromCode(stream.codeAt(next))
  next += 1
  const quantCode = stream.codeAt(next)
  if (quantCode === C_ALL || quantCode === C_DISTINCT) {
    // The grammar takes a quantifier only after UNION; the others decline to Peggy, which rejects.
    if (op !== 'union') return { decline: { reason: 'set-op-quantifier', pos: null, token: null } }
    op = quantCode === C_ALL ? 'union all' : 'union distinct'
    next += 1
  }
  if (stream.codeAt(next) === C_SELECT) return parseParenBareUnion(stream, inner, innerRaw, innerFroms, innerChain, innerChain ? null : first, next, op, buildTableList)
  if (stream.codeAt(next) !== C_LP) return { decline: { reason: 'paren-union-branch', pos: null, token: null } }
  const second = new FastSelectParser(stream)
  second.index = next + 1
  second.chainFrom = innerFroms
  second.buildTableList = buildTableList
  // The last parenthesized branch keeps a locking clause of its own, like the first (see above).
  second.parenLockOk = true
  for (const entry of innerRaw) second.addColumnEntry(entry)
  const secondResult = second.parseSelect(false, true)
  if (secondResult === NO_MATCH || !('columnList' in secondResult)) return { decline: second.decline ?? stream.failed }
  // Subqueries, derived tables, JSON_TABLE and ODBC groups in a branch are not modeled in a union.
  for (const branch of [first, second]) {
    if (branch.subqueryTables.length > 0 || branch.sawSubquery) return { decline: { reason: 'union-subquery', pos: null, token: null } }
    if (branch.sawJsonTable) return { decline: { reason: 'union-json-table', pos: null, token: null } }
  }
  for (const from of [innerFroms, secondResult.from ?? []]) {
    if (from.some((item) => isDerived(item))) return { decline: { reason: 'union-derived', pos: null, token: null } }
    if (from.some((item) => isGroup(item) && item.odbc_outer_join === true)) {
      return { decline: { reason: 'union-odbc', pos: null, token: null } }
    }
  }
  // An alias or a qualified column in the union needs Peggy's alias rewrite, which this path does
  // not model. Any qualifier in either branch or in the outer clauses declines.
  const chainFrom = [...innerFroms, ...(secondResult.from ?? [])]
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
  // The statement-level locking clause (set_op_stmt's tail `locking_read?`) goes on the top node
  // as `_locking_read`, exactly as written. A malformed clause restores the tail position so the
  // old trailing-token decline at the clause start applies, as before this route read locks.
  let lock: string | null = null
  if (tail.code() === C_FOR || tail.code() === C_LOCK) {
    const lockStart = tail.index
    const savedDecline = tail.decline
    const read = parseLockingRead(tail)
    if (read === NO_MATCH) {
      tail.index = lockStart
      tail.decline = savedDecline
    } else {
      lock = read
    }
  }
  const drainFail = stream.streamFailedAfterDrain()
  if (drainFail !== null) return { decline: drainFail }
  if (!streamEnded(tail)) {
    return declineAt(stream, 'trailing-token', tail.index)
  }
  if (tail.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')) {
    return { decline: { reason: 'union-qualifier', pos: null, token: null } }
  }
  const secondAst = { ...selectAst(secondResult), _open_parens: 1, _close_parens: 1 } as unknown as SelectAst
  const head = parenHeadAst(inner, innerChain)
  head.link._next = secondAst
  head.link.set_op = op
  const ast = {
    ...head.top,
    ...(orderby !== null ? { _orderby: orderby } : {}),
    ...(limit !== null ? { _limit: limit } : {}),
    ...(lock !== null ? { _locking_read: lock } : {}),
  } as unknown as SelectAst
  return { tableList: buildTableList ? collectTables(chainFrom) : [], columnList: tail.columnList, ast }
}

// `(SELECT ...) UNION [ALL | DISTINCT] SELECT ...`: a parenthesized first branch and a bare last
// branch. The first branch keeps its own ORDER BY and LIMIT. A trailing ORDER BY and LIMIT apply to
// the whole union, so they go on the top node as `_orderby` and `_limit`, and the bare last branch
// keeps none. The last branch is not wrapped in parentheses, so it has no `_open_parens` or
// `_close_parens`.
function parseParenBareUnion(
  stream: TokenStream,
  inner: SelectParse,
  innerRaw: ColumnListEntry[],
  innerFroms: FromItem[],
  innerChain: boolean,
  firstParser: FastSelectParser | null,
  next: number,
  op: SetOp,
  buildTableList = true,
): ParenUnionParse | SelectDecline {
  const second = new FastSelectParser(stream)
  second.index = next
  second.chainFrom = innerFroms
  second.buildTableList = buildTableList
  for (const entry of innerRaw) second.addColumnEntry(entry)
  const secondResult = second.parseSelect()
  if (secondResult === NO_MATCH) return { decline: second.decline ?? stream.failed }
  if (!('columnList' in secondResult)) return { decline: { reason: 'paren-union-chain', pos: null, token: null } }
  const drainFail = stream.streamFailedAfterDrain()
  if (drainFail !== null) return { decline: drainFail }
  if (!streamEnded(second)) {
    return declineAt(stream, 'trailing-token', second.index)
  }
  if (second.sawSubquery || second.subqueryTables.length > 0) return { decline: { reason: 'union-subquery', pos: null, token: null } }
  if (second.sawJsonTable) return { decline: { reason: 'union-json-table', pos: null, token: null } }
  if (firstParser !== null && (firstParser.sawSubquery || firstParser.subqueryTables.length > 0 || firstParser.sawJsonTable)) {
    return { decline: { reason: 'union-subquery', pos: null, token: null } }
  }
  for (const from of [innerFroms, secondResult.from ?? []]) {
    if (from.some((item) => isDerived(item))) return { decline: { reason: 'union-derived', pos: null, token: null } }
    if (from.some((item) => isGroup(item) && item.odbc_outer_join === true)) {
      return { decline: { reason: 'union-odbc', pos: null, token: null } }
    }
  }
  const chainFrom = [...innerFroms, ...(secondResult.from ?? [])]
  const hasAlias = chainFrom.some((item) => !isGroup(item) && !isDerived(item) && !isDual(item) && item.as !== null)
  if (hasAlias) return { decline: { reason: 'union-alias', pos: null, token: null } }
  if (secondResult.columnList.some((entry) => entry.split(QSEP)[1] !== 'null')) {
    return { decline: { reason: 'union-qualifier', pos: null, token: null } }
  }
  const { orderby, limit, ...lastBranch } = secondResult
  const head = parenHeadAst(inner, innerChain)
  head.link._next = selectAst({ ...lastBranch, orderby: null, limit: null })
  head.link.set_op = op
  const ast = {
    ...head.top,
    ...(orderby !== null ? { _orderby: orderby } : {}),
    ...(limit !== null ? { _limit: limit } : {}),
  } as unknown as SelectAst
  return { tableList: buildTableList ? collectTables(chainFrom) : [], columnList: secondResult.columnList, ast }
}

// ---------------------------------------------------------------------------
// Wave 2i: the generalized set-operation chain engine.
//
// This models set_op_chain / set_op_operand / set_op_rhs / set_op_stmt in full: an operand is a
// bare select (select_stmt), a single select wrapped in parentheses, or a nested parenthesized
// chain, and set_op_stmt's trailing ORDER BY / LIMIT / locking clause moves to the head node as
// `_orderby` / `_limit` / `_locking_read` (with the head-parenthesized move rule for a bare last
// operand). It runs only as a FALLBACK after the existing narrower routes decline, so their
// accepts and decline positions are untouched. Every shape accepted here was dumped from the
// Peggy build first (step2i-ground.json) and is re-probed against it after every build.

interface ChainOperand {
  bodies: SelectBody[]
  parsers: FastSelectParser[] // aligned with bodies
  ops: SetOp[] // internal operators between the operand's own branches, length bodies.length - 1
  lastParser: FastSelectParser // parser whose columnList is the operand's final one
  end: number // token index after the operand
  froms: FromItem[] // every FROM item of the operand, in order
}

interface ChainParts {
  bodies: SelectBody[]
  parsers: FastSelectParser[] // aligned with bodies
  ops: SetOp[] // ops[i] joins bodies[i] to bodies[i + 1]
  lastParser: FastSelectParser
  end: number
  froms: FromItem[]
}

// Per-branch guards of a chain (same checks and reasons as parseUnionChainAt). Applied whenever
// more than one select node participates (chain members or a group's inner chain), which is the
// context where Peggy's cumulative list model differs from a branch snapshot.
function chainBranchGuard(parser: FastSelectParser, body: SelectBody): SelectDecline | null {
  if (parser.subqueryTables.length > 0 || parser.sawSubquery) {
    return { decline: { reason: 'union-subquery', pos: null, token: null } }
  }
  if (parser.sawJsonTable) {
    return { decline: { reason: 'union-json-table', pos: null, token: null } }
  }
  if (body.from !== null && body.from.some((item) => isDerived(item))) {
    return { decline: { reason: 'union-derived', pos: null, token: null } }
  }
  if (body.from !== null && body.from.some((item) => isGroup(item) && item.odbc_outer_join === true)) {
    return { decline: { reason: 'union-odbc', pos: null, token: null } }
  }
  return null
}

// One bare select operand at token index i. `closeStop` makes it end at the group's `)`.
function chainReadBare(
  stream: TokenStream, i: number, carried: ColumnListEntry[], fromSoFar: FromItem[],
  aliases: Map<string, string> | null, branchCount: number, closeStop: boolean,
  buildTableList = true,
): { operand: ChainOperand, stoppedAtSetOp: boolean } | SelectDecline {
  const parser = new FastSelectParser(stream)
  parser.index = i
  parser.unionMember = true
  parser.unionIndex = branchCount
  parser.chainFrom = [...fromSoFar]
  parser.parenLockOk = closeStop
  parser.buildTableList = buildTableList
  for (const entry of carried) parser.addColumnEntry(entry)
  if (aliases !== null) for (const [key, table] of aliases) parser.bodyAliases.set(key, table)
  const result = parser.parseSelect(false, closeStop)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  const stoppedAtSetOp = !isFullParse(result)
  if (stoppedAtSetOp || branchCount > 0) {
    const guard = chainBranchGuard(parser, result)
    if (guard !== null) return guard
  }
  return {
    operand: { bodies: [result], parsers: [parser], ops: [], lastParser: parser, end: parser.index, froms: result.from !== null ? [...result.from] : [] },
    stoppedAtSetOp,
  }
}

// select_stmt at token index i: a bare select ending at `)`, or a `(`-wrapped select_stmt (the
// grammar's own parenthesis rule, which sets `parentheses_symbol` on the node). Returns the
// parsed body, its parser, and the index of the token after its text (the caller checks the
// wrapping `)`).
function chainReadSelectStmt(
  stream: TokenStream, i: number, carried: ColumnListEntry[], fromSoFar: FromItem[],
  aliases: Map<string, string> | null, branchCount: number, depth: number,
  buildTableList = true,
): { body: SelectParse, parser: FastSelectParser, end: number } | null {
  if (depth >= MAX_GROUP_DEPTH) return null
  if (stream.codeAt(i) === C_LP) {
    const inner = chainReadSelectStmt(stream, i + 1, carried, fromSoFar, aliases, branchCount, depth + 1, buildTableList)
    if (inner === null || stream.codeAt(inner.end) !== C_RP) return null
    inner.body.symbolMark = true
    return { body: inner.body, parser: inner.parser, end: inner.end + 1 }
  }
  if (stream.codeAt(i) !== C_SELECT) return null
  const parser = new FastSelectParser(stream)
  parser.index = i
  parser.unionMember = true
  parser.unionIndex = branchCount
  parser.chainFrom = [...fromSoFar]
  parser.parenLockOk = true
  parser.buildTableList = buildTableList
  for (const entry of carried) parser.addColumnEntry(entry)
  if (aliases !== null) for (const [key, table] of aliases) parser.bodyAliases.set(key, table)
  const result = parser.parseSelect(false, true)
  if (result === NO_MATCH || !isFullParse(result)) return null
  return { body: result, parser, end: parser.index }
}

// One operand starting at `(`. `first` picks the grammar order: set_op_operand tries the wrapped
// chain before the select alternative; set_op_rhs tries the wrapped single select first.
function chainReadParen(
  stream: TokenStream, i: number, first: boolean, carried: ColumnListEntry[], fromSoFar: FromItem[],
  aliases: Map<string, string> | null, branchCount: number, depth: number,
  buildTableList = true,
): ChainOperand | SelectDecline {
  if (depth >= MAX_GROUP_DEPTH) return { decline: null }
  const trySingle = (forHead: boolean): ChainOperand | null => {
    const single = chainReadSelectStmt(stream, i + 1, carried, fromSoFar, aliases, branchCount, depth + 1, buildTableList)
    if (single === null || stream.codeAt(single.end) !== C_RP) return null
    const body = single.body
    if (forHead) {
      body.symbolMark = true
    } else {
      body.openMark = (body.openMark ?? 0) + 1
      body.closeMark = (body.closeMark ?? 0) + 1
    }
    return { bodies: [body], parsers: [single.parser], ops: [], lastParser: single.parser, end: single.end + 1, froms: body.from !== null ? [...body.from] : [] }
  }
  const tryChain = (): ChainOperand | null => {
    const parts = chainOperands(stream, i + 1, true, carried, fromSoFar, aliases, branchCount, depth + 1, buildTableList)
    if ('decline' in parts) return null
    if (parts.bodies.length < 2 || stream.codeAt(parts.end) !== C_RP) return null
    parts.bodies[0].openMark = (parts.bodies[0].openMark ?? 0) + 1
    const last = parts.bodies[parts.bodies.length - 1]
    last.closeMark = (last.closeMark ?? 0) + 1
    return { bodies: parts.bodies, parsers: parts.parsers, ops: parts.ops, lastParser: parts.lastParser, end: parts.end + 1, froms: parts.froms }
  }
  const attempts: Array<() => ChainOperand | null> = first
    ? [tryChain, () => trySingle(true)]
    : [() => trySingle(false), tryChain]
  for (const attempt of attempts) {
    const out = attempt()
    if (out !== null) return out
  }
  return { decline: null }
}

// The operand list of one chain level. `closeStop` stops after an operand whose next token is
// `)` (the group's closer); otherwise a bare last operand runs to the end of the statement.
function chainOperands(
  stream: TokenStream, start: number, closeStop: boolean,
  seedEntries: ColumnListEntry[], seedFroms: FromItem[],
  aliases: Map<string, string> | null, baseIndex: number, depth: number,
  buildTableList = true,
): ChainParts | SelectDecline {
  const bodies: SelectBody[] = []
  const parsers: FastSelectParser[] = []
  const ops: SetOp[] = []
  let carried = seedEntries.slice()
  let fromSoFar = seedFroms.slice()
  let index = start
  let lastParser: FastSelectParser | null = null
  for (;;) {
    const first = bodies.length === 0
    let operand: ChainOperand
    if (stream.codeAt(index) === C_LP) {
      const read = chainReadParen(stream, index, first, carried, fromSoFar, aliases, bodies.length + baseIndex, depth, buildTableList)
      if ('decline' in read) return read
      operand = read
    } else {
      const read = chainReadBare(stream, index, carried, fromSoFar, aliases, bodies.length + baseIndex, closeStop, buildTableList)
      if ('decline' in read) return read
      operand = read.operand
      if (!read.stoppedAtSetOp && operand.bodies.length === 1) {
        // A fully parsed bare operand ends the chain.
        bodies.push(...operand.bodies)
        parsers.push(...operand.parsers)
        ops.push(...operand.ops)
        fromSoFar = [...fromSoFar, ...operand.froms]
        lastParser = operand.lastParser
        index = operand.end
        break
      }
    }
    bodies.push(...operand.bodies)
    parsers.push(...operand.parsers)
    ops.push(...operand.ops)
    carried = operand.lastParser.columnList.slice()
    fromSoFar = [...fromSoFar, ...operand.froms]
    lastParser = operand.lastParser
    index = operand.end
    const joinerCode = stream.codeAt(index)
    if (joinerCode === C_EOF || joinerCode === C_FAIL || !isSetOpCode(joinerCode)) break
    let next = index + 1
    let op: SetOp = setOpFromCode(joinerCode)
    const quantCode2 = stream.codeAt(next)
    if (quantCode2 === C_ALL || quantCode2 === C_DISTINCT) {
      if (op !== 'union') return { decline: { reason: 'set-op-quantifier', pos: null, token: null } }
      op = quantCode2 === C_ALL ? 'union all' : 'union distinct'
      next += 1
    }
    ops.push(op)
    index = next
  }
  if (lastParser === null) return { decline: null }
  return { bodies, parsers, ops, lastParser, end: index, froms: fromSoFar }
}

export interface SetChainParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: SelectAst
  // The head body with the branch links (the SelectParse parseUnionChainAt would return).
  body: SelectParse
  // Per-branch parsers (aligned with the linked branches), for the caller's own guards.
  parsers: FastSelectParser[]
  // Token index where the statement (or, with expectClose, the group) stopped.
  end: number
}

// The full engine entry. `expectClose` models a CTE body: the chain stops at its `)` after the
// tail clauses, and `end` is the index of that `)`. `seedEntries` / `seedFroms` carry a WITH
// clause's CTE-list column entries and tables into the chain, like parseUnionChainAt's seed.
export interface SetChainOpts {
  expectClose?: boolean
  aliases?: Map<string, string> | null
  seedEntries?: ColumnListEntry[]
  seedFroms?: FromItem[]
  // False in the AST-only route: the branch parsers skip building the tableList (which selectAst /
  // astify never reads). Gates only list construction, never a decline, so routing and the AST hold.
  buildTableList?: boolean
}

export function parseSetOpChain(input: string, opts: SetChainOpts = {}): SetChainParse | SelectDecline {
  const stream = new TokenStream(input)
  return parseSetOpChainAt(stream, 0, opts)
}

export function parseSetOpChainAt(stream: TokenStream, start: number, opts: SetChainOpts = {}): SetChainParse | SelectDecline {
  const buildTableList = opts.buildTableList !== false
  const parts = chainOperands(stream, start, opts.expectClose === true, opts.seedEntries ?? [], opts.seedFroms ?? [], opts.aliases ?? null, 0, 0, buildTableList)
  if ('decline' in parts) return parts
  if (parts.bodies.length === 0) return { decline: null }
  // A chain of more than one select node must keep the branch guards (subqueries, derived tables,
  // JSON_TABLE and ODBC groups in a branch are not modeled against the cumulative lists).
  if (parts.bodies.length > 1) {
    for (let i = 0; i < parts.bodies.length; i += 1) {
      const guard = chainBranchGuard(parts.parsers[i], parts.bodies[i])
      if (guard !== null) return guard
    }
  }
  // Link the operands into one branch chain.
  for (let i = parts.bodies.length - 2; i >= 0; i -= 1) {
    parts.bodies[i].next = { op: parts.ops[i], body: parts.bodies[i + 1] }
  }
  const head = parts.bodies[0]
  const last = parts.bodies[parts.bodies.length - 1]
  if (last.pendingTail !== undefined) {
    if (head.pendingTail === undefined) head.pendingTail = last.pendingTail
    delete last.pendingTail
  }
  // set_op_stmt tail: ORDER BY, LIMIT, locking, read on a parser seeded with the final lists.
  const tail = new FastSelectParser(stream)
  tail.index = parts.end
  for (const entry of parts.lastParser.columnList) tail.addColumnEntry(entry)
  const orderby = parseOrderByClause(tail)
  if (orderby === NO_MATCH) return { decline: tail.decline ?? stream.failed }
  const limit = parseLimitClause(tail)
  if (limit === NO_MATCH) return { decline: tail.decline ?? stream.failed }
  let lock: string | null = null
  if (tail.code() === C_FOR || tail.code() === C_LOCK) {
    const read = parseLockingRead(tail)
    if (read === NO_MATCH) return { decline: tail.decline ?? stream.failed }
    lock = read
  }
  // set_op_stmt's move rule: a head that is a parenthesized single select takes the bare last
  // operand's own ORDER BY / LIMIT (the last node keeps neither).
  let finalOrderby = orderby
  let finalLimit = limit
  if (head.symbolMark && last !== head && !last.symbolMark && last.closeMark === undefined) {
    finalOrderby = last.orderby ?? orderby
    finalLimit = last.limit ?? limit
    last.orderby = null
    last.limit = null
  }
  const hasTail = finalOrderby !== null || finalLimit !== null || lock !== null
  const chainFrom = parts.froms
  const hasAlias = chainFrom.some((item) => !isGroup(item) && !isDerived(item) && !isDual(item) && item.as !== null)
  const allEntries = tail.columnList
  const hasQualifier = allEntries.some((entry) => entryQualSegment(entry) !== 'null')
  if (hasAlias && hasQualifier) return { decline: { reason: 'union-alias-qualifier', pos: null, token: null } }
  if (hasTail && hasAlias) return { decline: { reason: 'union-alias', pos: null, token: null } }
  const drainFail = stream.streamFailedAfterDrain()
  if (drainFail !== null) return { decline: drainFail }
  if (opts.expectClose === true) {
    if (stream.codeAt(tail.index) !== C_RP) return { decline: { reason: 'chain-close', pos: null, token: null } }
  } else if (!streamEnded(tail)) {
    return declineAt(stream, 'trailing-token', tail.index)
  }
  if (!isFullParse(last)) return { decline: null }
  const tableList = [...last.tableList]
  const baseAst = selectAst(head)
  const ast = {
    ...baseAst,
    ...(finalOrderby !== null ? { _orderby: finalOrderby } : {}),
    ...(finalLimit !== null ? { _limit: finalLimit } : {}),
    ...(lock !== null ? { _locking_read: lock } : {}),
  } as unknown as SelectAst
  return {
    tableList,
    columnList: allEntries,
    ast,
    body: { ...head, columnList: allEntries, tableList },
    parsers: parts.parsers,
    end: tail.index,
  }
}

// True when the first non-space character is `(`. Used to route a parenthesized union.
export function startsWithParen(input: string): boolean {
  const stream = new TokenStream(input)
  return stream.codeAt(0) === C_LP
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
export function parseSelectAstOnly(input: string): SelectAst | typeof RESTART {
  const stream = new TokenStream(input)
  const parser = new FastSelectParser(stream)
  parser.collectMeta = false
  // Direct call (not parser.parseSelect): on this route parseSelectBlock completes by building the
  // final SelectAst at its two top-level exits, so the typed gate replaces the old `'columnList' in
  // result` test. Only NO_MATCH (a decline/fail before completion) can come back otherwise: the
  // union-branch stop needs p.unionMember (chain routes only), the derived stop needs inDerived, and
  // the full-route return needs collectMeta — none reachable for this fresh top-level parser. The
  // `'type' in result` check is the type-guard for that proof, never taken at runtime.
  const result = parseSelectStatement(parser)
  if (result === NO_MATCH || !('type' in result)) return RESTART
  if (stream.streamFailedAfterDrain() !== null) return RESTART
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
  const drainFail = stream.streamFailedAfterDrain()
  if (drainFail !== null) {
    return { decline: drainFail }
  }
  // Subquery operand aliases are in Peggy's one global tableAlias too (see the union chain above):
  // an operand alias equal to the INSERT target makes Peggy rewrite the insert column entries, a
  // shape the fast path declines instead of modeling (b50).
  if (aliases) aliases.push(...parser.tableAliases, ...parser.subqueryAliases.keys())
  return result
}

// Parses a top-level select for INSERT ... SELECT. The select may end before a trailing
// ON DUPLICATE KEY UPDATE, and `end` is the token index where it stopped. The caller checks the
// rest of the input. A scan failure after the select is caught by the caller at the end of input.
// The source is a full set_op_stmt (grammar `insert_value_clause`), so a UNION chain is read here
// too; the chain branches merge their lists as the SELECT route does (WP-C3b B11).
export function parseSelectBeforeOnDuplicate(stream: TokenStream, start: number, aliases: string[]): (SelectParse & { end: number }) | SelectDecline {
  // The INSERT route's alias-collision guards read every alias Peggy's global tableAlias holds by
  // the time the tail parses, so the union chain collects all branches' table aliases, not just
  // the last branch's (an earlier branch's alias colliding with the INSERT target otherwise
  // reaches the fast lists with the wrong rewrite; the join-group-alias regression).
  const end: { index: number, parser?: FastSelectParser, aliases: string[] } = { index: 0, aliases: [] }
  const parsed = parseUnionChain(stream, start, null, end, true)
  if ('decline' in parsed) return parsed
  aliases.push(...end.aliases)
  return { ...parsed, end: end.index }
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

