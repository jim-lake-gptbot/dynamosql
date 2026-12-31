import { QSEP } from './ast'
import { NO_MATCH, isDerived, isDual, isGroup, isJsonTable, escData, unescData, unaryNode } from './ast'
import type { ColumnListEntry, Expr, ExprResult, FromItem, FromNode, NoMatch, SelectAst } from './ast'
import { selectAst } from './ast'
import type { OptimizerHintItem } from './hints'
import { ParseContext } from './context'
import { parseCteSourceBeforeOnDuplicate, parseDmlSubquery, parseSelectBeforeOnDuplicate, parseSetOpChainAt } from './select'
import { parsePartitionList } from './partition'
import { TokenStream } from './tokens'
import {
  CODE_IS_WORD, CODE_UPPER, C_AS, C_COMMA, C_DEFAULT, C_DELETE, C_DELAYED, C_DOT, C_DUPLICATE, C_EQ,
  C_EOF, C_FAIL, C_HIGH_PRIORITY, C_IGNORE, C_INSERT, C_INTO, C_KEY, C_LOW_PRIORITY, C_LP, C_ON,
  C_QIDENT, C_REPLACE, C_ROW, C_RP, C_SELECT, C_SET, C_UPDATE, C_VALUE, C_VALUES, C_WITH,
} from './codes'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { numericLiteral } from './number'
import { isDigit, isIdentPart, isIdentStart, scanNumber, scanQuoted, skipSpace } from './scanner'
import type { DeclineInfo } from './scanner'

// INSERT and REPLACE for the subset:
//   INSERT [LOW_PRIORITY | HIGH_PRIORITY | DELAYED]* [IGNORE] [INTO] tbl [PARTITION (name [, name]*)]
//     [(col [, col]*)] VALUES row [, row]*  [AS alias [(col [, col]*)]] [ON DUPLICATE KEY UPDATE assignment [, assignment]*]
//   INSERT [modifiers] [INTO] tbl [PARTITION (...)] SET assignment [, assignment]* [AS alias] [ON DUPLICATE KEY UPDATE ...]
//   REPLACE [LOW_PRIORITY | DELAYED] [INTO] tbl [PARTITION (...)] [(col [, col]*)] VALUES row [, row]*
//   REPLACE [LOW_PRIORITY | DELAYED] [INTO] tbl [PARTITION (...)] SET assignment [, assignment]*
// INSERT/REPLACE ... SELECT is handled through the select route below the same clause list.
// VALUE (singular) is a VALUES synonym and produces the identical node. A row is
// `[ROW] (expr [, expr]*)` or `[ROW] ()`; an ROW prefix sets the expr_list `prefix` key to the
// lowercased 'row'. Every name is a bare non-reserved word or a backtick identifier. An assignment
// is `col = expr`. VALUES(col) is a function call only in an ODKU or SET value. The statement must
// end after the last row or assignment.
//
// Declines: a table alias, a qualified column in an assignment, an ODKU assignment target qualified
// by the row alias (`new.a = 1`; Peggy accepts it, but the shape is unmodeled), a backtick or
// reserved-word row-alias name, a reserved-word or digit-initial PARTITION name, a trailing `;`, a
// modifier combination outside the allowed prefixes, and ON DUPLICATE KEY UPDATE (or a row alias)
// on REPLACE. Peggy throws on a width mismatch, so the error must come from Peggy.

// QUICK is not an INSERT modifier in MySQL 8.4 (1064), so it is absent here and declines.
// The three priority words LOW_PRIORITY / HIGH_PRIORITY / DELAYED all carry dedicated codes in the
// frozen codebook, so the old PRIORITY_WORDS set test ports to direct code comparisons at its site.

// — v2 stream reads for this ported module (port-dml, patterns per bench-results/port-ef). Predicate
// reads go to p.codeAt/code/peekCode against the codes.ts constants; payload reads to the lazy
// textAt/upperAt/valueAt/partsAt accessors; declines to p.failAt. The direct VALUES cursor below
// (cursorIntRun/cursorNumber/cursorCell/cursorTail and the literalTupleRun cell scanner) keeps its
// raw-character logic VERBATIM — it never touches the token API — and the stream interactions stay
// at the existing seekTo/compactKeepLast call sites with the same p.index arithmetic.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant. codeAt never allocates, and C_EOF/C_FAIL are neither a word class nor an op code.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

// hints.ts isHintVerbToken over a resolved code: the five hint verbs are all dedicated, so a
// C_WORD / C_EOF / C_FAIL ordinal can never match — the old word-kind check is implied.
function isHintVerbCode(code: number): boolean {
  return code === C_SELECT || code === C_INSERT || code === C_REPLACE || code === C_UPDATE || code === C_DELETE
}

// The prefixes the Insert_Replace type in types/mysql.d.ts allows for INSERT. Any other
// modifier combination declines, because its output would fail the type guard.
const ALLOWED_PREFIXES: ReadonlySet<string> = new Set([
  '', 'ignore', 'into', 'ignore into',
  'low_priority', 'low_priority ignore', 'low_priority into', 'low_priority ignore into',
  'delayed', 'delayed ignore', 'delayed into', 'delayed ignore into',
  'high_priority', 'high_priority ignore', 'high_priority into', 'high_priority ignore into',
])

// REPLACE takes only LOW_PRIORITY or DELAYED, with or without INTO. Peggy throws on IGNORE,
// HIGH_PRIORITY and QUICK.
const REPLACE_PREFIXES: ReadonlySet<string> = new Set([
  '', 'into', 'low_priority into', 'delayed into', 'low_priority', 'delayed',
])

export interface ExprListNode {
  type: 'expr_list'
  value: Expr[]
  // 'row' when the row carried the ROW keyword; Peggy lowercases whatever spelling matched.
  prefix: 'row' | null
}

export interface InsertSetItem {
  column: string
  value: Expr
  // null for a bare target. A one-part qualified target (`tbl.col = ...`) keeps the qualifier as
  // written here (parseAssignment, set_item_qualifier; WP-C3b B5).
  table: string | null
}

export interface OnDuplicateUpdate {
  keyword: 'on duplicate key update'
  row_alias: RowAlias | null
  set: InsertSetItem[]
}

// Each form has its own key order, as Peggy's rule for that form builds it.
export interface InsertValuesAst {
  type: 'insert'
  table: FromNode[]
  columns: string[] | null
  values: { type: 'values', values: ExprListNode[] }
  partition: string[] | null
  prefix: string
  on_duplicate_update: OnDuplicateUpdate | null
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
}

export interface InsertSetAst {
  type: 'insert'
  table: FromNode[]
  columns: null
  partition: string[] | null
  prefix: string
  set: InsertSetItem[]
  on_duplicate_update: OnDuplicateUpdate | null
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
}

export interface ReplaceValuesAst {
  type: 'replace'
  table: FromNode[]
  columns: string[] | null
  partition: string[] | null
  prefix: string
  on_duplicate_update: null
  values: { type: 'values', values: ExprListNode[] }
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
}

export interface ReplaceSetAst {
  type: 'replace'
  table: FromNode[]
  columns: null
  partition: string[] | null
  prefix: string
  on_duplicate_update: null
  set: InsertSetItem[]
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
}

// INSERT ... SELECT. `values` holds the select node as the SELECT parser builds it.
export interface InsertSelectAst {
  type: 'insert'
  table: FromNode[]
  columns: string[] | null
  values: SelectAst
  partition: string[] | null
  prefix: string
  on_duplicate_update: OnDuplicateUpdate | null
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
}

export interface ReplaceSelectAst {
  type: 'replace'
  table: FromNode[]
  columns: string[] | null
  partition: string[] | null
  prefix: string
  on_duplicate_update: null
  values: SelectAst
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
}

export type InsertAst =
  | InsertValuesAst
  | InsertSetAst
  | ReplaceValuesAst
  | ReplaceSetAst
  | InsertSelectAst
  | ReplaceSelectAst

export interface InsertParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: InsertAst
}

// The ident-former-known-as-bridge identAt was removed in cleanup: zero importers remain after
// every grammar module ported to ordinals (see port-ddl residue audit).

// The identAt decision over a stream ordinal (port-dml): word class via CODE_IS_WORD with the
// reserved test via isReservedAt (the same RESERVED_WORDS membership — port-ef/wordmap verified
// dedicated equality), a qident's unescaped value via valueAt, and p.failAt diagnostics matching
// the old fail(token) branch for word / qident / EOF-fail / other-token targets alike.
export function identAtIndex(p: ParseContext, index: number): string | NoMatch {
  const stream = p.stream
  const code = stream.codeAt(index)
  if (CODE_IS_WORD[code] === 1) {
    if (stream.isReservedAt(index)) return p.failAt('reserved-word', index)
    return stream.textAt(index)
  }
  if (code === C_QIDENT) {
    const value = stream.valueAt(index)
    if (value.includes(':')) return p.failAt('ident-colon', index)
    return value
  }
  return p.failAt('identifier', index)
}

// `tbl` or `db.tbl`. Peggy also accepts a variable here, which declines. The dotted part uses
// table_ident_without_dq, which has no reserved-word check (`db.table` is legal); the leading
// part keeps the reserved-word rule of table_ident.
export function parseTableName(p: ParseContext): { db: string | null, table: string } | NoMatch {
  const first = identAtIndex(p, p.index)
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  if (p.code() !== C_DOT) return { db: null, table: first }
  p.index += 1
  const secondCode = p.code()
  const second = CODE_IS_WORD[secondCode] === 1 ? p.stream.textAt(p.index) : identAtIndex(p, p.index)
  if (second === NO_MATCH) return NO_MATCH
  p.index += 1
  if (p.code() === C_DOT) return p.failAt('table-ref', p.index)
  return { db: first, table: second }
}

// `( [col [, col]*] )`. The current token must be '('. An empty list returns [].
function parseColumnList(p: ParseContext): string[] | NoMatch {
  p.index += 1
  const columns: string[] = []
  if (p.code() === C_RP) {
    p.index += 1
    return columns
  }
  for (;;) {
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    columns.push(name)
    p.index += 1
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('column-list', p.index)
  p.index += 1
  return columns
}

// A bare unsigned integer digit run scanned by the direct cursor: the node, with the run's end
// written to NUM.end, or null when the run is not a qualifying int (it touches `.`, `e`/`E` or an
// identifier character, which scanNumber would fold into the token or reject, so the general
// path keeps those). The value accumulates in the same pass that finds the run's end: at most 15
// significant digits is below Number.MAX_SAFE_INTEGER, so the accumulated double is exact and
// equals parseFloat of the typed run (leading zeros contribute nothing, so `007` yields 7). At
// least 17 significant digits exceeds it and becomes the typed text as bigint, matching
// number.ts:78-79; an exactly-16-significant-digit run needs the MAX_SAFE_INTEGER boundary
// decision and delegates to numericLiteral itself, keeping number.ts as the single source of the
// semantics for that one case.
// Scratch for the direct cursor's scanned span end (see cursorNumber). Single-threaded use
// only: every caller reads it immediately after the call returns, the same pattern as the
// scanner's DECLINE_POS.
const NUM = { end: -1 }

function cursorIntRun(input: string, pos: number): Expr | null {
  const len = input.length
  let end = pos
  let significant = 0
  let value = 0
  while (end < len) {
    const code = input.charCodeAt(end)
    if (code < 48 || code > 57) break
    if (code !== 48 || significant > 0) {
      if (significant < 16) value = value * 10 + (code - 48)
      significant += 1
    }
    end += 1
  }
  const next = input.charCodeAt(end)
  if (end === pos || end === len || next === 46 || next === 101 || next === 69 || isIdentPart(next)) return null
  if (significant < 16) { NUM.end = end; return { type: 'number', value } }
  const digits = input.slice(pos, end)
  if (significant > 16) { NUM.end = end; return { type: 'bigint', value: digits } }
  NUM.end = end
  return numericLiteral('', { intDigits: digits, dot: false, fracDigits: '', exp: null })
}

// A signed or leading-dot numeric cell (step C). At `pos`: an optional single adjacent `+`/`-`,
// then the exact span the lexer's own scanNumber accepts — a digit run, an optional `.` with a
// second run, and an optional exponent — or a leading `.` with a digit run. The node is built by
// the same calls the general path makes on the same parts, so it is identical by construction
// (expressions.ts):
//   - `12.5`, `1e5`, `.5`   → numericLiteral('', parts)            (parsePrimary number branch)
//   - `-12.5`, `+7`, `1.e5` → numericLiteral(sign, parts)           (parseUnary folds an adjacent
//                             sign whenever the run has integer digits, which the scan enforces)
//   - `-.5`, `+.5e1`        → unaryNode(sign, numericLiteral(...))  (parseUnary: the fold needs
//                             intDigits, so a signed leading dot is always the unary wrapper)
// Returns null, having consumed nothing, for every form the general path must keep: a space
// between the sign and the run or two signs (`--7.25`), a sign before `(`/NULL/hex (wrapper
// shapes), a dot not followed by a digit, and every span scanNumber rejects (`1e`, `1x`, `7..1`
// tails, `.-1`, `1.e`) — those reach the general path so their lex-fail declines and `1x`-style
// column reads are unchanged. A bare unsigned integer run with no dot or exponent keeps the
// allocation-free cursorIntRun fast path above.
function cursorNumber(input: string, pos: number): Expr | null {
  let at = pos
  let sign = ''
  const head = input.charCodeAt(at)
  if (head === 43 || head === 45) {
    sign = head === 43 ? '+' : '-'
    at += 1
  }
  const first = input.charCodeAt(at)
  if (isDigit(first)) {
    if (sign === '') {
      const bare = cursorIntRun(input, at)
      if (bare !== null) return bare
    }
    // Plain `sign? int . frac` (Task 2 step 2c): the same span scanNumber accepts for that
    // shape, but the text is sliced once straight from the statement instead of rebuilt from
    // parts, and the number is decided by the identical parseFloat/toString round-trip test of
    // roundTripOrText — `numericLiteral(sign, parts)` with dot set and both runs non-empty is
    // roundTripOrText(sign + int + '.' + frac), which equals that span text. An exponent after
    // the frac (either case) keeps the general path below, and so does anything scanNumber's
    // own span rules move past this one (a sign, a leading dot, an empty int or frac run, or
    // an identifier character right after the run — the trailing check mirrors scanNumber).
    let d = at + 1
    while (d < input.length && isDigit(input.charCodeAt(d))) d += 1
    if (input.charCodeAt(d) === 46) {
      let f = d + 1
      while (f < input.length && isDigit(input.charCodeAt(f))) f += 1
      const tail = f < input.length ? input.charCodeAt(f) : -1
      if (f > d + 1 && tail !== 101 && tail !== 69 && (tail < 0 || !isIdentPart(tail))) {
        const text = input.slice(pos, f)
        const value = Number.parseFloat(text)
        NUM.end = f
        return { type: 'number', value: value.toString() === text ? value : text }
      }
    }
  } else if (first !== 46 || !isDigit(input.charCodeAt(at + 1))) {
    return null
  }
  const scanned = scanNumber(input, at)
  if (scanned === null) return null
  NUM.end = scanned.end
  const { parts } = scanned
  if (sign === '') return numericLiteral('', parts)
  if (parts.intDigits !== '') return numericLiteral(sign, parts)
  return unaryNode(sign, numericLiteral('', parts))
}

// One direct-cursor VALUES cell: the final node scanned straight from the statement text at `pos`.
// On success the resume position — after the row comma that ends the cell, or the row's closing
// paren — is in CELL.comma / CELL.close (exactly one valid). Returns null when the text at `pos`
// is not one qualifying literal cell followed by `,` or `)`, having consumed nothing: the ordinary
// token reader then resumes at `pos` and sees exactly what it saw before.
//
// The forms mirror the token path's literal gate (step 1A, widened for decimals in step C): `?`, a
// single- or double-quoted string decoded by the scanner's own scanQuoted, NULL, DEFAULT, and the
// numeric cells of cursorNumber (unsigned ints, signed and leading-dot decimals, `1.` tails, and
// exponents — every form scanNumber and parseUnary fold into a plain literal node). Anything
// scanNumber rejects or parseUnary wraps in an expression shape the cursor does not build falls
// through to the general path with its existing decline positions. The introducer forms
// (`_utf8mb4'x'`, `N'x'`) start with a word that is not NULL/DEFAULT and never qualify, as before.
// The gate reads the next significant character directly: a `,` or `)` character always lexes as
// that operator token, so it matches the token peek exactly, and everything else falls through.
// Scratch for the direct cursor's cell delimiter: `comma` is the position after the row comma
// that ended the cell,
// `close` is the position of the row's closing paren, exactly one valid (-1 invalid) whenever
// cursorCell returns a node. Single-threaded use only (see NUM).
const CELL = { comma: -1, close: -1 }

function cursorCell(input: string, pos: number): Expr | null {
  const code = input.charCodeAt(pos)
  if (code === 63) return cursorTail(input, pos + 1, { type: 'origin', value: '?' })
  if (code === 39 || code === 34) {
    const quoted = scanQuoted(input, pos, code)
    if (quoted === null) return null
    return cursorTail(input, quoted.end, code === 39
      ? { type: 'single_quote_string', value: quoted.value }
      : { type: 'double_quote_string', value: quoted.value })
  }
  if (isDigit(code) || code === 43 || code === 45 || (code === 46 && isDigit(input.charCodeAt(pos + 1)))) {
    const scanned = cursorNumber(input, pos)
    if (scanned === null) return null
    return cursorTail(input, NUM.end, scanned)
  }
  if (isIdentStart(code)) {
    let end = pos + 1
    while (end < input.length && isIdentPart(input.charCodeAt(end))) end += 1
    // Exact ASCII case-insensitive keyword tests, no slice and no toUpperCase. A run char
    // `c` satisfies (c|32) in [97,122] only when it is a letter, and maps A-Z to a-z, so the
    // compare matches `toUpperCase() === word` over the isIdentPart character set exactly.
    // `NULL` and `DEFAULT` never form a DIV/MOD split or a digit-split prefix, and the run end
    // is not an identifier character, so a match is the same word the token path accepts; any
    // other word (a wrong length, `NULL1`, `divx`, `_x`) falls through to the general reader
    // at `pos` having consumed nothing, as before.
    if (wordIs(input, pos, end, 'null')) return cursorTail(input, end, { type: 'null', value: null })
    if (wordIs(input, pos, end, 'default')) return cursorTail(input, end, { type: 'origin', value: 'default' })
  }
  return null
}

// Case-insensitive ASCII compare of the word span [pos,end) against a lowercase keyword, with
// the span length checked first. See cursorCell for why this equals slice+toUpperCase here.
function wordIs(input: string, pos: number, end: number, word: string): boolean {
  if (end - pos !== word.length) return false
  for (let i = 0; i < word.length; i += 1) {
    if ((input.charCodeAt(pos + i) | 32) !== word.charCodeAt(i)) return false
  }
  return true
}

// The `,`/`)` gate after a scanned cell body. Returns the node on a proven delimiter, writing
// the resume position to CELL; null when the cell is not followed by `,` or `)`.
// Task 3 E2a: the gate character at the body end is read directly first. Measured bulk shapes
// are packed (`1,2`), where the old unconditional skipSpace call did one provably-failing
// character test per cell; only when that character is not already a delimiter does the skip
// run. On a comma the skip for the next cell start happens here too, so callers pass CELL.comma
// straight to cursorCell instead of re-scanning whitespace at every cell boundary.
function cursorTail(input: string, end: number, node: Expr): Expr | null {
  let pos = end
  let code = input.charCodeAt(pos)
  if (code !== 44 && code !== 41) {
    pos = skipSpace(input, end)
    code = input.charCodeAt(pos)
  }
  if (code === 44) { CELL.comma = pos + 1; CELL.close = -1; return node }
  if (code === 41) { CELL.comma = -1; CELL.close = pos; return node }
  return null
}

// One row: `( expr [, expr]* )` or `()`. A ROW keyword before the `(` is consumed by the caller
// (VALUES/VALUE row loop) and stamped onto the returned node as `prefix: 'row'`.
//
// Direct cursor (step 1B; shared with REPLACE through parseRow): qualifying literal cells are
// scanned from the statement text, emitting the same final nodes as the token path, and no token
// is read or retained for them. The cursor starts at the end of the consumed `(` — after the
// per-row compaction that is also the stream's scan position and last buffered token, so the
// anchor accounts for the header's buffered lookahead exactly. The ordinary reader resumes at
// the first cell that does not qualify, and at each closed row exactly one character is re-read:
//
//   - Abandon: stream.seekTo(p.index, cell start). The cursor consumed nothing at the stopping
//     position, and no token is buffered past p.index (invariant: at parseRow entry and after
//     every cursor step, buffer.length == p.index), so the next read lexes exactly the token the
//     token path would produce there. The kept `(` serves as lexToken's prev; for every prev use
//     a `(` is indistinguishable from the `,` the cursor consumed before a later cell — both are
//     operators other than `)` (endsOperand false) and both are words for neither MODE exemption.
//   - Row close: stream.seekTo(p.index, position of `)`). The closing paren is re-read through
//     the stream as the current token, so every following token keeps its true prev. In
//     particular `(1) DIVx` still fails the lex with ambiguous-word from the drain, and a real
//     `)` is the prev the word-split rule needs.
//
// The cursor never rewinds: every stream position is ≥ the last consumed token, so a late bad
// row costs no re-lex of the prefix (the `late` bench shape). Declines keep their exact
// positions because every decline is recorded from a token or from the untouched stream failure,
// and the original statement text is unmodified, so Peggy still parses the whole statement.
//
// Literal tuple run (Task 2, hybridized by Task 3 E3): when a sink array is passed, rows are
// consumed across `), (` with the closing paren, the row comma and the next opening paren scanned
// from the statement text, never tokenized, and no seek between rows for literal cells. The run
// now also takes a row whose cells mix the cursor with the general reader: when cursorCell
// declines a cell, generalCell reads exactly that one cell through the stream (the same peek,
// DEFAULT exemption, parseExpr and delimiter gate finishRow applies — so declines are identical),
// and after a comma-terminated general cell the cursor resumes at the delimiter the parser
// itself saw. That delimiter is proven top-level: the expression engine consumes balanced parens,
// commas inside function arguments and whole subqueries, and stops only at the token ending the
// cell, so resume can never split a nested comma list. Each row is committed to the sink exactly
// once at its close, whether the close paren was cursor-proven (`CELL.close`, never tokenized) or
// the gate token after a final general cell (`GEN.close`, left buffered-unconsumed and dropped by
// the next seek). The run stops on the first delimiter that is not a plain `), (` pair after
// whitespace (a comment, a ROW prefix or anything else ends it); on the clean stop the last
// committed row's `)` is seekTo'd and re-read as a token, so every token after the run keeps its
// true prev context. With a cursor-closed or comma-anchored run the prev at any mid-row resume is
// an operator that is not `)` — the kept first-row `(` or a consumed cell comma — which is what
// the real prev (this row's `(` or a cell comma) also is, so lexToken decides the word split
// identically. The only `)`-kept state is a row that closed through its empty-row token paren
// (`(),`); the run then re-anchors the next row by consuming its `(` through the stream before
// the first general cell, restoring the operator prev. Declines, error offsets, scan failures and
// the standalone VALUES / VALUE semantics are unchanged: callers that pass no sink never take the
// hybrid route.
//
// Retention: compactKeepLast drops all tokens before the row's `(` at each parseRow entry, and
// inside a long hybrid run every 8192 tokens when generalCell re-anchors the stream — right after
// its seekTo, where buffer.length == p.index holds and the kept token is the true prev. The
// watermark proof: every read the parser makes
// after an entry point is at or after p.index (peekAt uses non-negative offsets only), and the
// only index rewinds reachable from a VALUES cell set p.index back to a position captured when
// the enclosing expression construct began — the function-name token of a call inside this row
// (functions.ts parseDateIntervalFunction), a sub-parse's own start in a fresh parser
// (select.ts inner.index), or a forward scan position (expressions.ts parseColumnRef, select.ts
// table-ref lists). All are ≥ the current row's `(`, and the between-rows compaction point never
// drops a token a later rewind can name: rewind targets are created after it. Top-level routes
// that assign absolute indices (parseWithClause, parseParenUnion) run on their own streams and
// never appear inside a VALUES row. Declines store {pos, text} values, never token objects. So
// no read ever reaches a dropped index, and a long statement retains O(one row) of tokens even
// when every row carries a general cell.
// The row tail after the cursor loop decided: with `scanCells`, the ordinary reader continues at
// the stream's current position (the first non-qualifying cell, or a bare `)` of an empty row was
// not found there). The row must close at `)`, re-read as a token so every following token keeps
// its true prev. Returns the row node.
function finishRow(p: ParseContext, values: Expr[], scanCells: boolean): ExprListNode | NoMatch {
  if (scanCells) {
    for (;;) {
      // A bare DEFAULT item is the baseline's origin node. Other DEFAULT uses decline in parseExpr.
      // (peekCode first fills index+1 exactly like the old peekAt(1) did, keeping the scan-failure
      // timing of this pair.)
      const next = p.peekCode(1)
      if (p.code() === C_DEFAULT && (next === C_COMMA || next === C_RP)) {
        values.push({ type: 'origin', value: 'default' })
        p.index += 1
      } else {
        const value = p.parseExpr()
        if (value === NO_MATCH) return NO_MATCH
        values.push(value)
      }
      if (p.code() !== C_COMMA) break
      p.index += 1
    }
  }
  if (p.code() !== C_RP) return p.failAt('row', p.index)
  p.index += 1
  return { type: 'expr_list', value: values, prefix: null }
}

// Scratch for generalCell/hybridCell: `resume` is the position after the row comma that ended the
// cell (no whitespace skip; the caller skips), `close` is the position of the token `)` that ended
// the row, still unconsumed and buffered (or the consumed paren of a token-closed empty row, see
// `tokenClose`). Exactly one of resume/close is valid (-1 invalid) when generalCell returns a
// node; hybridCell sets `tokenClose` to 1 when the row closed as an empty row through its token
// `)`, meaning the kept prev is a `)` and the next row needs the `(` anchor. Single-threaded use
// only (see NUM).
const GEN = { resume: -1, close: -1, tokenClose: 0 }

// One general (nonliteral) VALUES cell on the hybrid route (Task 3 E3). The stream is anchored at
// `at` — the cell text start, whitespace already skipped — and the cell is read by exactly the
// reader finishRow applies at that position: the same delimiter peek, the same bare-DEFAULT
// exemption, the same parseExpr and the same gate, so a failure records the identical decline
// (route, position, token, and any scan failure observed through the same peek). On success the
// cell ended at a top-level comma (consumed; buffer.length == p.index again, the kept comma is the
// true prev for the next general cell) or at the row's `)` (left buffered unconsumed; the next
// seekTo drops it). The cursor resumes from the reported position, so only this one cell pays the
// token path.
function generalCell(p: ParseContext, at: number): Expr | NoMatch {
  GEN.tokenClose = 0
  p.stream.seekTo(p.index, at)
  if (p.index > 8192) {
    // Retention bound for long hybrid runs (see the parseRow block): the seek restored
    // buffer.length == p.index with the kept token the true prev before `at`, so dropping the
    // older prefix is the same compaction parseRow entry applies per row.
    p.index -= p.stream.compactKeepLast()
  }
  // The peek and the DEFAULT exemption in finishRow's exact order and buffering, so a scan failure
  // at the peeked position lands in stream.failed at the same moment as today.
  const next = p.peekCode(1)
  let value: ExprResult
  if (p.code() === C_DEFAULT && (next === C_COMMA || next === C_RP)) {
    // A bare DEFAULT whose delimiter the cursor could not reach without a token skip (a comment
    // between word and delimiter is the only way here): finishRow's origin node, word consumed.
    p.index += 1
    value = { type: 'origin', value: 'default' }
  } else {
    const expr = p.parseExpr()
    if (expr === NO_MATCH) return NO_MATCH
    value = expr
  }
  // The old code inlined isOp over the gate token to keep TypeScript happy about the position
  // reads; over codes the gate is just the delimiter comparison, and the positions come from
  // startAt/endAt (the old token.pos/token.end of an op token are exactly these spans).
  const gate = p.code()
  if (gate !== C_COMMA) {
    if (gate !== C_RP) return p.failAt('row', p.index)
    GEN.resume = -1
    GEN.close = p.stream.startAt(p.index)
    return value
  }
  GEN.close = -1
  GEN.resume = p.stream.endAt(p.index)
  p.index += 1
  return value
}

// A cursor-declined cell on the hybrid route, factored out of the run loops (Task 3 E3) so the
// fully literal hot path stays small. Applies the empty-row guard through the stream when the row
// has no cells yet (a comment before the paren must read as the closing token, as finishRow's
// scanCells=false did), otherwise reads exactly this one cell through generalCell. Returns 0 when
// the row closed (close paren at GEN.close, sink push left to the caller, tokenClose flag at
// GEN.tokenClose), 1 when the cursor resumes at GEN.resume, and NO_MATCH on a decline.
function hybridCell(p: ParseContext, cells: Expr[], at: number): number | NoMatch {
  if (cells.length === 0) {
    p.stream.seekTo(p.index, at)
    if (p.code() === C_RP) {
      GEN.close = p.stream.startAt(p.index)
      GEN.resume = -1
      GEN.tokenClose = 1
      return 0
    }
  }
  const g = generalCell(p, at)
  if (g === NO_MATCH) return NO_MATCH
  cells.push(g)
  return GEN.close >= 0 ? 0 : 1
}

// The literal tuple run (see the parseRow block): `first` is the frame row, not yet committed
// anywhere (the caller commits it after the run returns), and `closePos` the close paren of that
// row. Subsequent `), (`-joined rows are consumed through the cursor, with a general-cell fallback
// per cell (generalCell) that lets the run continue instead of ending the frame. Rows are
// committed to `sink` (the caller's per-frame scratch list) once at their close; appending run
// rows directly into the statement's final array instead (Task 3 E1) measurably delayed V8's
// semi-space growth past the short-burst measurement window, costing the all-integer VALUES shape
// ~5% on the frozen before/after benchmark with no steady-state gain, so the scratch contract
// stays. The run ends on a non-plain `), (` delimiter: the
// last committed row's `)` is seekTo'd and re-read as a token, restoring the ordinary stream
// state. A decline returns NO_MATCH; rows already in `sink` die with the declined statement, the
// fallback never observes them. `tokenClose` marks the entry after an empty row closed through
// its token `)`, where the kept prev is a `)` and the next row's first general cell needs the
// row's `(` anchored through the stream first (see the parseRow block).
function literalTupleRun(p: ParseContext, input: string, sink: ExprListNode[],
  closePos: number, first: ExprListNode, tokenClose: boolean): ExprListNode | NoMatch {
  const len = input.length
  let anchored = !tokenClose
  for (;;) {
    const comma = skipSpace(input, closePos + 1)
    if (input.charCodeAt(comma) !== 44) break
    const open = skipSpace(input, comma + 1)
    if (input.charCodeAt(open) !== 40) break
    if (!anchored) {
      // Consume this row's `(` through the stream so a general cell after pure cursor cells sees
      // an operator prev, matching the true prev exactly (the empty row's `)` is the only token
      // with the other prev class). The read at p.index lands `(` in the slot under the cursor,
      // keeping the buffer.length == p.index invariant intact.
      p.stream.seekTo(p.index, open)
      if (p.code() !== C_LP) return p.failAt('row', p.index)
      p.index += 1
      anchored = true
    }
    const cells: Expr[] = []
    let pos = open + 1
    for (;;) {
      const at = skipSpace(input, pos)
      // Task 2 E3a: inline hot literal cell. The four cell kinds are scanned directly in the
      // tuple loop — each branch replicates cursorCell's matching case verbatim (the int loop
      // mirrors cursorIntRun including its end/dot/exponent/ident-char rejections and the
      // significant-digit bound, the quote branch calls the same scanQuoted, the word branch the
      // same run + wordIs, `?` the same fixed node), and the `,`/`)` gate below mirrors
      // cursorTail without the CELL/NUM scratch round trips or the per-cell call boundary.
      // Nothing is committed unless the gate is proven, so when the inline scan declines (a `.`/`e`
      // tail, ≥16 significant digits, digits at the input end, a failed scanQuoted, a word that is
      // not NULL/DEFAULT, or a gate that is neither `,` nor `)`) the untouched general path below
      // runs from exactly `at`, as before.
      const code = input.charCodeAt(at)
      let hotNode: Expr | null = null
      let hotEnd = -1
      if (code >= 48 && code <= 57) {
        let end = at + 1
        let significant = code !== 48 ? 1 : 0
        let value = code - 48
        while (end < len) {
          const c = input.charCodeAt(end)
          if (c < 48 || c > 57) break
          if (c !== 48 || significant > 0) {
            if (significant < 16) value = value * 10 + (c - 48)
            significant += 1
          }
          end += 1
        }
        if (input.charCodeAt(end) === 46) {
          // Task 2 E3c: unsigned plain `int.frac` — cursorNumber's step-2c block verbatim (same
          // runs, tail rules and parseFloat round-trip), so the node and hotEnd equal what the
          // general cursor would produce for this cell.
          let f = end + 1
          while (f < len && isDigit(input.charCodeAt(f))) f += 1
          const tail = f < len ? input.charCodeAt(f) : -1
          if (f > end + 1 && tail !== 101 && tail !== 69 && (tail < 0 || !isIdentPart(tail))) {
            const text = input.slice(at, f)
            const num = Number.parseFloat(text)
            hotNode = { type: 'number', value: num.toString() === text ? num : text }
            hotEnd = f
          }
        } else if (significant < 16 && end < len) {
          const nx = input.charCodeAt(end)
          if (nx !== 101 && nx !== 69 && !isIdentPart(nx)) {
            hotNode = { type: 'number', value }
            hotEnd = end
          }
        }
      } else if (code === 39 || code === 34) {
        const quoted = scanQuoted(input, at, code)
        if (quoted !== null) {
          hotNode = code === 39
            ? { type: 'single_quote_string', value: quoted.value }
            : { type: 'double_quote_string', value: quoted.value }
          hotEnd = quoted.end
        }
      } else if (code === 63) {
        hotNode = { type: 'origin', value: '?' }
        hotEnd = at + 1
      } else if (code === 43 || code === 45) {
        // Task 2 E3c: signed plain `int.frac` only — the same cursorNumber step-2c block with the
        // sign inside the sliced text. Bare signed ints, `- .`, spaced or doubled signs, exponents
        // and identifier-touching tails all decline here and keep the general cursor path, which
        // owns their unaryNode/scanNumber shapes. Ordered after `?` and the quotes so the E3a
        // dispatch stays identical for those cells (params regression, see the report).
        const a = at + 1
        const first = input.charCodeAt(a)
        if (first >= 48 && first <= 57) {
          let d = a + 1
          while (d < len && isDigit(input.charCodeAt(d))) d += 1
          if (input.charCodeAt(d) === 46) {
            let f = d + 1
            while (f < len && isDigit(input.charCodeAt(f))) f += 1
            const tail = f < len ? input.charCodeAt(f) : -1
            if (f > d + 1 && tail !== 101 && tail !== 69 && (tail < 0 || !isIdentPart(tail))) {
              const text = input.slice(at, f)
              const num = Number.parseFloat(text)
              hotNode = { type: 'number', value: num.toString() === text ? num : text }
              hotEnd = f
            }
          }
        }
      } else if (isIdentStart(code)) {
        let end = at + 1
        while (end < len && isIdentPart(input.charCodeAt(end))) end += 1
        if (wordIs(input, at, end, 'null')) {
          hotNode = { type: 'null', value: null }
          hotEnd = end
        } else if (wordIs(input, at, end, 'default')) {
          hotNode = { type: 'origin', value: 'default' }
          hotEnd = end
        }
      }
      if (hotNode !== null) {
        let g = hotEnd
        let gc = input.charCodeAt(g)
        if (gc !== 44 && gc !== 41) {
          g = skipSpace(input, hotEnd)
          gc = input.charCodeAt(g)
        }
        if (gc === 44) {
          cells.push(hotNode)
          pos = g + 1
          continue
        }
        if (gc === 41) {
          cells.push(hotNode)
          closePos = g
          sink.push({ type: 'expr_list', value: cells, prefix: null })
          break
        }
      }
      const node = cursorCell(input, at)
      if (node !== null) {
        cells.push(node)
        if (CELL.close >= 0) {
          closePos = CELL.close
          sink.push({ type: 'expr_list', value: cells, prefix: null })
          break
        }
        pos = CELL.comma
        continue
      }
      const st = hybridCell(p, cells, at)
      if (st === NO_MATCH) return NO_MATCH
      if (st === 0) {
        // Row committed: the close paren sits at GEN.close. An empty row consumed its `)` as a
        // token (GEN.tokenClose), so the next row needs the `(` anchor; a general close left the
        // buffered `)` for the next seek.
        closePos = GEN.close
        p.index += GEN.tokenClose
        sink.push({ type: 'expr_list', value: cells, prefix: null })
        if (GEN.tokenClose === 1) anchored = false
        break
      }
      pos = GEN.resume
    }
  }
  // Delimiter stop: re-read the last committed row's `)` so the caller continues from the same
  // stream state a single-row close leaves. A buffered unconsumed `)` from a general close is
  // dropped by the seek and re-lexed at the identical position.
  p.stream.seekTo(p.index, closePos)
  if (p.code() !== C_RP) return p.failAt('row', p.index)
  p.index += 1
  return first
}

export function parseRow(p: ParseContext, sink?: ExprListNode[]): ExprListNode | NoMatch {
  if (p.code() !== C_LP) return p.failAt('row', p.index)
  // The open paren's char end must be captured BEFORE the compaction below shifts the ordinals —
  // the old code held the materialized Token object across it, whose .end is a stable char offset.
  const openEnd = p.stream.endAt(p.index)
  p.index += 1
  p.index -= p.stream.compactKeepLast()
  const input = p.stream.source
  const values: Expr[] = []
  let pos = openEnd
  let started = false
  for (;;) {
    const at = skipSpace(input, pos)
    const node = cursorCell(input, at)
    if (node === null) {
      if (sink === undefined) {
        // Abandon (unchanged standalone route): the cursor consumed nothing at `at`; the ordinary
        // reader sees exactly what it saw before. !started keeps the original empty-row guard:
        // `()` closes with no cell attempted, while `(1,)` stays a decline because the loop must
        // see the bare `)`. (When started is true the short-circuit skips this fill, but finishRow
        // reads p.index at its first loop step anyway, so the filled state is identical.)
        p.stream.seekTo(p.index, at)
        return finishRow(p, values, started || p.code() !== C_RP)
      }
      // Hybrid cell (Task 3 E3): empty-row guard and one general cell through the stream, then
      // resume the cursor at the delimiter the parser itself found. A decline declines exactly
      // where today's finishRow would, and the statement-level fallback discards committed rows.
      const st = hybridCell(p, values, at)
      if (st === NO_MATCH) return NO_MATCH
      if (st === 0) {
        p.index += GEN.tokenClose
        const row: ExprListNode = { type: 'expr_list', value: values, prefix: null }
        return literalTupleRun(p, input, sink, GEN.close, row, GEN.tokenClose === 1)
      }
      started = true
      pos = GEN.resume
      continue
    }
    values.push(node)
    started = true
    if (CELL.close >= 0) {
      // The row shape is proven: cursor cells only, closed by the cursor's `)`.
      if (sink !== undefined) {
        const first: ExprListNode = { type: 'expr_list', value: values, prefix: null }
        return literalTupleRun(p, input, sink, CELL.close, first, false)
      }
      p.stream.seekTo(p.index, CELL.close)
      return finishRow(p, values, false)
    }
    pos = CELL.comma
  }
}

// The `AS alias [(col, ...)]` row alias, the first part of an ON DUPLICATE KEY UPDATE tail after
// a VALUES/VALUE insert or a SET insert. Its name is kept as written.
export interface RowAlias {
  name: string
  columns: string[] | null
}

// A value in an assignment or ODKU list. VALUES(col) is allowed here only, so the flag is set for
// this one expression and restored after it. A qualified column reference declines, except one
// qualified by the row alias and (for the VALUES/SET forms) by the target table name: MySQL 8.4
// takes `tbl.col` and `alias.col` as the existing-row and new-row references, and Peggy keeps the
// qualifier as written. Only the entries this value adds are checked.
// Table names that a column qualifier may use in the SELECT of INSERT ... SELECT: unaliased,
// unqualified base tables only. Peggy keeps the qualifier as written, so these match directly.
function selectQualifiers(from: FromItem[] | null): string[] {
  const names: string[] = []
  for (const item of from ?? []) {
    if (isDerived(item) || isGroup(item) || isJsonTable(item) || isDual(item)) continue
    if (item.db === null && item.as === null) names.push(item.table)
  }
  return names
}

function parseAssignedValue(p: ParseContext, rowAlias: string | null, selectQualifiers: readonly string[]): ExprResult {
  const saved = p.allowValuesCall
  const start = p.columnList.length
  p.allowValuesCall = true
  const value = p.parseExpr()
  p.allowValuesCall = saved
  if (value === NO_MATCH) return NO_MATCH
  for (const entry of p.columnList.slice(start)) {
    const qualifier = unescData(entry.split(QSEP)[1])
    if (qualifier !== 'null' && qualifier !== rowAlias && !selectQualifiers.includes(qualifier)) return p.fail('qualified-column', null)
  }
  return value
}

// `col = expr`, or `tbl.col = expr`. The grammar's set_item_qualifier takes any ident as the
// qualifier and keeps it as written (no target-table check, `set` adds no column entry), so a
// one-part `tbl.col` target is modeled (WP-C3b B5: `ON DUPLICATE KEY UPDATE uu.id = DEFAULT`).
// A two-part `db.tbl.col` target keeps declining, as does a non-ident after the dot.
function parseAssignment(p: ParseContext, rowAlias: string | null, selectQualifiers: readonly string[]): InsertSetItem | NoMatch {
  let column = identAtIndex(p, p.index)
  if (column === NO_MATCH) return NO_MATCH
  p.index += 1
  let table: string | null = null
  if (p.code() === C_DOT) {
    if (p.peekCode(2) === C_DOT) return p.failAt('set-qualifier', p.index + 2)
    const name = identAtIndex(p, p.index + 1)
    if (name === NO_MATCH) return NO_MATCH
    p.index += 2
    table = column
    column = name
  }
  if (p.code() !== C_EQ) return p.failAt('set-form', p.index)
  p.index += 1
  const value = parseAssignedValue(p, rowAlias, selectQualifiers)
  if (value === NO_MATCH) return NO_MATCH
  return { column, value, table }
}

// `assignment [, assignment]*`. Stops before a token that is not a comma.
function parseAssignmentList(p: ParseContext, rowAlias: string | null, selectQualifiers: readonly string[]): InsertSetItem[] | NoMatch {
  const items: InsertSetItem[] = []
  for (;;) {
    const item = parseAssignment(p, rowAlias, selectQualifiers)
    if (item === NO_MATCH) return NO_MATCH
    items.push(item)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return items
}

// `alias [(col [, col]*)]` after AS before the ODKU tail (VALUES/VALUE and SET inserts). An empty
// column list declines, because Peggy throws on `AS alias ()`.
function parseRowAlias(p: ParseContext): RowAlias | NoMatch {
  // Peggy's alias name is `ident_name / quoted_ident`, so it also accepts backtick/double-quoted
  // and digit-initial names. The fast path keeps the conservative subset: a bare non-reserved
  // word, matching the names the fixtures exercise. Anything else declines to Peggy.
  if (CODE_IS_WORD[p.code()] !== 1) return p.failAt('row-alias-name', p.index)
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  let columns: string[] | null = null
  if (p.code() === C_LP) {
    const list = parseColumnList(p)
    if (list === NO_MATCH) return NO_MATCH
    if (list.length === 0) return p.failAt('row-alias-columns', p.index)
    columns = list
  }
  return { name, columns }
}

// `ON DUPLICATE KEY UPDATE assignment-list`. The current token must be ON. Any other form
// after ON declines. REPLACE takes no ODKU, and Peggy throws on it. `rowAlias` is the insert's
// `AS alias` — read before ON in both the VALUES/VALUE and SET forms — or null.
function parseOnDuplicate(p: ParseContext, isReplace: boolean, rowAlias: RowAlias | null, selectQualifiers: readonly string[]): OnDuplicateUpdate | NoMatch {
  if (isReplace) return p.failAt('replace-on-duplicate', p.index)
  p.index += 1
  if (p.code() !== C_DUPLICATE) return p.failAt('on-duplicate', p.index)
  p.index += 1
  if (p.code() !== C_KEY) return p.failAt('on-duplicate', p.index)
  p.index += 1
  if (p.code() !== C_UPDATE) return p.failAt('on-duplicate', p.index)
  p.index += 1
  const set = parseAssignmentList(p, rowAlias?.name ?? null, selectQualifiers)
  if (set === NO_MATCH) return NO_MATCH
  return { keyword: 'on duplicate key update', row_alias: rowAlias, set }
}

// Reads the whole INSERT or REPLACE statement. Returns NO_MATCH with the first decline recorded on p.
function parseInsertStatement(p: ParseContext): InsertParse | NoMatch {
  // The hint comment right after the verb. It is read before any modifier, as in Peggy. The code
  // read fills the verb ordinal first, exactly like the old p.current() did, so readHints sees a
  // count covering p.index.
  const hints = isHintVerbCode(p.code()) ? p.stream.readHints(p.index) : null
  return parseInsertStatementBody(p, hints)
}

function parseInsertStatementBody(p: ParseContext, hints: OptimizerHintItem[] | null): InsertParse | NoMatch {
  const verbCode = p.code()
  const isReplace = verbCode === C_REPLACE
  if (!isReplace && verbCode !== C_INSERT) return p.failAt('not-insert', p.index)
  p.index += 1
  const modifiers: string[] = []
  // At most one priority keyword, before IGNORE. MySQL 8.4 rejects a second one and any priority
  // after IGNORE (1064), so the fast path declines when a priority word appears in another place.
  // All three priority words carry dedicated codes, so this is the exact PRIORITY_WORDS test.
  const firstCode = p.code()
  if (firstCode === C_LOW_PRIORITY || firstCode === C_HIGH_PRIORITY || firstCode === C_DELAYED) {
    modifiers.push((CODE_UPPER[firstCode] as string).toLowerCase())
    p.index += 1
  }
  if (!isReplace && p.code() === C_IGNORE) {
    modifiers.push('ignore')
    p.index += 1
  }
  if (p.code() === C_INTO) {
    modifiers.push('into')
    p.index += 1
  }
  const prefix = modifiers.join(' ')
  if (!(isReplace ? REPLACE_PREFIXES : ALLOWED_PREFIXES).has(prefix)) return p.failAt('modifier-form', p.index)
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  // `PARTITION (name, ...)` sits between the table name and the column list, SET, VALUE/VALUES or
  // SELECT, on every insert form (grammar `insert_partition`, identical to the FROM reference's).
  const partition = parsePartitionList(p)
  if (partition === NO_MATCH) return NO_MATCH
  let columns: string[] | null = null
  if (p.code() === C_LP) {
    const list = parseColumnList(p)
    if (list === NO_MATCH) return NO_MATCH
    columns = list
  }
  const table = name.table
  if (p.code() === C_SET) {
    if (columns !== null) return p.failAt('insert-form', p.index)
    p.index += 1
    const set = parseAssignmentList(p, null, [table])
    if (set === NO_MATCH) return NO_MATCH
    // `AS alias` sits between the SET list and ON DUPLICATE, inside the ODKU node, as in the
    // VALUES path. Peggy throws on REPLACE with an alias and on an alias without the ODKU tail.
    let rowAlias: RowAlias | null = null
    if (p.code() === C_AS) {
      if (isReplace) return p.failAt('replace-row-alias', p.index)
      p.index += 1
      const alias = parseRowAlias(p)
      if (alias === NO_MATCH) return NO_MATCH
      rowAlias = alias
    }
    const hasTail = p.code() === C_ON
    if (rowAlias !== null && !hasTail) return p.failAt('row-alias-without-odku', p.index)
    if (!hasTail && !streamEnded(p)) return p.failAt('trailing-token', p.index)
    let onDuplicate: OnDuplicateUpdate | null = null
    if (hasTail) {
      const tail = parseOnDuplicate(p, isReplace, rowAlias, [table])
      if (tail === NO_MATCH) return NO_MATCH
      onDuplicate = tail
      if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
    }
    if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
    p.addColumnEntry(`insert${QSEP}${escData(table)}${QSEP}(.*)`)
    const from: FromNode[] = [{ db: name.db, table, as: null }]
    const ast: InsertSetAst | ReplaceSetAst = isReplace
      ? { type: 'replace', ...(hints ? { optimizer_hints: hints } : {}), table: from, columns: null, partition, prefix, on_duplicate_update: null, set }
      : { type: 'insert', ...(hints ? { optimizer_hints: hints } : {}), table: from, columns: null, partition, prefix, set, on_duplicate_update: onDuplicate }
    return {
      tableList: [...p.dmlSubqueryTables, `insert::${name.db}::${table}`],
      columnList: p.columnList,
      ast,
    }
  }
  const sourceCode = p.code()
  if (sourceCode === C_SELECT || sourceCode === C_WITH) {
    // The select may end before a top-level ON DUPLICATE KEY UPDATE. Peggy throws on REPLACE with
    // that tail, so REPLACE declines there. Any other tail after the select declines. A WITH source
    // (`insert_value_clause` → set_op_stmt, which takes the WITH prefix; WP-C3b B6) is read through
    // the same route with the CTE seed.
    const aliases: string[] = []
    const body = sourceCode === C_WITH
      ? parseCteSourceBeforeOnDuplicate(p.stream, p.index, aliases)
      : parseSelectBeforeOnDuplicate(p.stream, p.index, aliases)
    if ('decline' in body) {
      if (!p.decline) p.decline = body.decline
      return NO_MATCH
    }
    if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
    // The baseline rewrites an insert entry's qualifier to the table of any select alias with the
    // target's exact text (database ignored). The fast path does not model that rewrite, so it declines.
    if (aliases.includes(table)) return p.fail('insert-select-alias-target', null)
    p.index = body.end
    // The select's entries come first in the baseline lists, then the ODKU entries, then the insert's entries.
    for (const entry of body.columnList) p.addColumnEntry(entry)
    let onDuplicate: OnDuplicateUpdate | null = null
    if (p.code() === C_ON) {
      // The unqualified-column marker is the string 'null'. A select alias named exactly `null` makes
      // Peggy drop ODKU entries that the fast path keeps, so that shape declines here. MySQL 8.4
      // rejects some of these statements and accepts the rest. Peggy answers.
      if (aliases.includes('null')) return p.fail('insert-select-null-alias', null)
      const tail = parseOnDuplicate(p, isReplace, null, selectQualifiers(body.from))
      if (tail === NO_MATCH) return NO_MATCH
      onDuplicate = tail
    }
    if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
    if (columns === null || columns.length === 0) {
      p.addColumnEntry(`insert${QSEP}${escData(table)}${QSEP}(.*)`)
    } else {
      for (const column of columns) p.addColumnEntry(`insert${QSEP}${escData(table)}${QSEP}${escData(column)}`)
    }
    const values: SelectAst = selectAst(body)
    const ast: InsertSelectAst | ReplaceSelectAst = isReplace
      ? { type: 'replace', ...(hints ? { optimizer_hints: hints } : {}), table: [{ db: name.db, table, as: null }], columns, partition, prefix, on_duplicate_update: null, values }
      : { type: 'insert', ...(hints ? { optimizer_hints: hints } : {}), table: [{ db: name.db, table, as: null }], columns, values, partition, prefix, on_duplicate_update: onDuplicate }
    return {
      tableList: [...body.tableList, `insert::${name.db}::${table}`],
      columnList: p.columnList,
      ast,
    }
  }
  // The parenthesized-operand source (WP-C3b B12): `INSERT INTO t (id) (SELECT ...) UNION ALL
  // (SELECT ...)`. The set-op chain engine models set_op_stmt's parenthesized operands; it ends
  // at the input end, so a source with a trailing ON DUPLICATE tail keeps declining here.
  if (p.code() === C_LP) {
    const chain = parseSetOpChainAt(p.stream, p.index)
    if ('decline' in chain) {
      if (!p.decline) p.decline = chain.decline ?? { reason: 'insert-form', pos: null, token: null }
      return NO_MATCH
    }
    if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
    const aliases = chain.parsers.flatMap((parser: { tableAliases: string[] }) => parser.tableAliases)
    if (aliases.includes(table)) return p.fail('insert-select-alias-target', null)
    p.index = chain.end
    for (const entry of chain.columnList) p.addColumnEntry(entry)
    if (columns === null || columns.length === 0) {
      p.addColumnEntry(`insert${QSEP}${escData(table)}${QSEP}(.*)`)
    } else {
      for (const column of columns) p.addColumnEntry(`insert${QSEP}${escData(table)}${QSEP}${escData(column)}`)
    }
    if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
    const ast: InsertSelectAst | ReplaceSelectAst = isReplace
      ? { type: 'replace', ...(hints ? { optimizer_hints: hints } : {}), table: [{ db: name.db, table, as: null }], columns, partition, prefix, on_duplicate_update: null, values: chain.ast }
      : { type: 'insert', ...(hints ? { optimizer_hints: hints } : {}), table: [{ db: name.db, table, as: null }], columns, values: chain.ast, partition, prefix, on_duplicate_update: null }
    return {
      tableList: [...chain.tableList, `insert::${name.db}::${table}`],
      columnList: p.columnList,
      ast,
    }
  }
  // VALUE (singular) is a VALUES synonym (grammar `insert_value_clause`), same node.
  const valuesCode = p.code()
  if (valuesCode !== C_VALUES && valuesCode !== C_VALUE) return p.failAt('insert-form', p.index)
  p.index += 1
  // The literal tuple run commits its rows to a per-frame scratch list (see literalTupleRun for
  // why not straight into `rows`); the frame's first row is the returned node. Copying after each
  // frame keeps the final array's growth out of the run.
  const rows: ExprListNode[] = []
  const runRows: ExprListNode[] = []
  for (;;) {
    // Each row's `(` may carry a ROW keyword (grammar `insert_value_item` → `value_item`).
    // Peggy lowercases the matched text, so the prefix is always `row`. The word is consumed
    // through the ordinary stream, which keeps the direct cursor's `(` anchor and the
    // compactKeepLast token retention exactly as before (the word is one more dropped token).
    // A ROW-prefixed row also ends any previous run, so the prefix applies to the frame's first
    // row only; run rows after it are plain `(` tuples with `prefix: null`. The prefix is stamped
    // on the returned first row before it is committed, as are the scratch run rows right after.
    const rowPrefix = p.code() === C_ROW ? 'row' as const : null
    if (rowPrefix !== null) p.index += 1
    runRows.length = 0
    const row = parseRow(p, runRows)
    if (row === NO_MATCH) return NO_MATCH
    if (rowPrefix !== null) row.prefix = rowPrefix
    rows.push(row)
    for (let i = 0; i < runRows.length; i++) rows.push(runRows[i])
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  // `AS alias` sits before ON DUPLICATE KEY UPDATE (grammar `on_duplicate_update_stmt`), and only
  // INSERT takes it. Peggy throws on an alias with no ON, and on an alias after REPLACE.
  let rowAlias: RowAlias | null = null
  if (p.code() === C_AS) {
    if (isReplace) return p.failAt('replace-row-alias', p.index)
    p.index += 1
    const alias = parseRowAlias(p)
    if (alias === NO_MATCH) return NO_MATCH
    rowAlias = alias
  }
  const hasTail = p.code() === C_ON
  if (rowAlias !== null && !hasTail) return p.failAt('row-alias-without-odku', p.index)
  if (!hasTail && !streamEnded(p)) return p.failAt('trailing-token', p.index)
  // Peggy checks each row's width against the column count and throws on a mismatch.
  if (columns !== null) {
    for (const row of rows) {
      if (row.value.length !== columns.length) return p.failAt('value-count', p.index)
    }
  }
  if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
  // A qualified column reference inside VALUES adds a select:: entry that Peggy rewrites by table
  // alias. That rewrite is not replayed here, so such an entry declines. An unqualified reference is
  // kept as written. This check runs before the ODKU tail, so the tail's entries never reach it.
  if (p.outerQualifiedEntries > 0) return p.failAt('value-column-ref', p.index)
  let onDuplicate: OnDuplicateUpdate | null = null
  if (hasTail) {
    const tail = parseOnDuplicate(p, isReplace, rowAlias, [table])
    if (tail === NO_MATCH) return NO_MATCH
    onDuplicate = tail
    if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  }
  if (columns === null || columns.length === 0) {
    p.addColumnEntry(`insert${QSEP}${escData(table)}${QSEP}(.*)`)
  } else {
    for (const column of columns) p.addColumnEntry(`insert${QSEP}${escData(table)}${QSEP}${escData(column)}`)
  }
  const values = { type: 'values' as const, values: rows }
  const ast: InsertValuesAst | ReplaceValuesAst = isReplace
    ? { type: 'replace', ...(hints ? { optimizer_hints: hints } : {}), table: [{ db: name.db, table, as: null }], columns, partition, prefix, on_duplicate_update: null, values }
    : { type: 'insert', ...(hints ? { optimizer_hints: hints } : {}), table: [{ db: name.db, table, as: null }], columns, values, partition, prefix, on_duplicate_update: onDuplicate }
  return {
    tableList: [...p.dmlSubqueryTables, `insert::${name.db}::${table}`],
    columnList: p.columnList,
    ast,
  }
}

class InsertParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSubquery(): ExprResult {
    return parseDmlSubquery(this)
  }
}

// Parses one whole INSERT or REPLACE statement. The token stream is read to the end, so a scan
// failure after the parser reached the end still declines, as in parseSelectWithoutFrom.
export function parseInsertTable(input: string): InsertParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new InsertParser(stream)
  const result = parseInsertStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}
