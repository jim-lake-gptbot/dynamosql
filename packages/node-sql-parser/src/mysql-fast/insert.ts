import { QSEP } from './ast'
import { NO_MATCH, isDerived, isDual, isGroup, isJsonTable, escData, unescData, unaryNode } from './ast'
import type { ColumnListEntry, Expr, ExprResult, FromItem, FromNode, NoMatch, SelectAst } from './ast'
import { selectAst } from './ast'
import type { OptimizerHintItem } from './hints'
import { ParseContext } from './context'
import { parseDmlSubquery, parseSelectBeforeOnDuplicate } from './select'
import { parsePartitionList } from './partition'
import { TokenStream, isOp, isWord } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { numericLiteral } from './number'
import { isDigit, isIdentPart, isIdentStart, scanNumber, scanQuoted, skipSpace } from './scanner'
import type { DeclineInfo, Token } from './scanner'
import { isHintVerbToken } from './hints'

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
const PRIORITY_WORDS: ReadonlySet<string> = new Set(['LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED'])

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
  table: null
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

// Bare non-reserved word, or backtick identifier. A name containing ':' declines, because the
// column-list rewrite splits entries on QSEP.
export function identAt(p: ParseContext, token: Token | undefined): string | NoMatch {
  if (token?.kind === 'word') {
    if (RESERVED_WORDS.has(token.upper)) return p.fail('reserved-word', token)
    return token.text
  }
  if (token?.kind === 'qident') {
    if (token.value.includes(':')) return p.fail('ident-colon', token)
    return token.value
  }
  return p.fail('identifier', token)
}

// Peggy's table_base starts with KW_DUAL with no word-boundary check, so a bare table name
// whose text starts with DUAL (dualas, dualx, DUAL_t) makes the reference fail wherever a
// table_ref is parsed: SELECT/JOIN, UPDATE, DELETE, SHOW, DROP and CTAS FROM. INSERT and
// CREATE TABLE names do not reach table_base, and the baseline accepts them. Backtick names
// are not affected. Callers check the first name part with this before reading the name.
export function isDualPrefix(token: Token | undefined): boolean {
  return token?.kind === 'word' && token.upper.startsWith('DUAL')
}

// `tbl` or `db.tbl`. Peggy also accepts a variable here, which declines. The dotted part uses
// table_ident_without_dq, which has no reserved-word check (`db.table` is legal); the leading
// part keeps the reserved-word rule of table_ident.
export function parseTableName(p: ParseContext): { db: string | null, table: string } | NoMatch {
  const first = identAt(p, p.current())
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  if (!isOp(p.current(), '.')) return { db: null, table: first }
  p.index += 1
  const secondTok = p.current()
  const second = secondTok?.kind === 'word' ? secondTok.text : identAt(p, secondTok)
  if (second === NO_MATCH) return NO_MATCH
  p.index += 1
  if (isOp(p.current(), '.')) return p.fail('table-ref', p.current())
  return { db: first, table: second }
}

// `( [col [, col]*] )`. The current token must be '('. An empty list returns [].
function parseColumnList(p: ParseContext): string[] | NoMatch {
  p.index += 1
  const columns: string[] = []
  if (isOp(p.current(), ')')) {
    p.index += 1
    return columns
  }
  for (;;) {
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    columns.push(name)
    p.index += 1
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('column-list', p.current())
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
// that ended the cell, `close` is the position of the row's closing paren, exactly one valid
// (-1 invalid) whenever cursorCell returns a node. Single-threaded use only (see NUM).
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
function cursorTail(input: string, end: number, node: Expr): Expr | null {
  const pos = skipSpace(input, end)
  const code = input.charCodeAt(pos)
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
// Literal tuple run (Task 2): when a sink array is passed and a row closes entirely through the
// cursor, the next rows are consumed directly across `), (`: the closing paren, the row comma and
// the next opening paren are scanned from the statement text, never tokenized, and no compaction
// or seek happens between rows. Each fully scanned row is committed to the sink exactly once at
// its close. The run stops on the first delimiter that is not a plain `), (` pair (whitespace
// between is allowed; a comment, a ROW prefix or anything else ends it) or on the first
// nonliteral cell of a row. On a clean stop the last committed row's `)` is seekTo'd and re-read
// as a token, so every token after the run keeps its true prev context; on a mid-row stop the
// general reader resumes at that cell with the cells already scanned, and finishRow closes that
// row through the stream. Neither path rescans an earlier row. With the kept first-row `(` as the
// only buffered token, the prev context at any mid-row resume is an operator that is not `)`,
// which is what the real prev (this row's `(` or a cell comma) also is, so lexToken decides the
// word split identically. Declines, error offsets, scan failures and the standalone VALUES /
// VALUE semantics are unchanged: callers that pass no sink never take the run.
//
// Retention: compactKeepLast drops all tokens before the row's `(` at each parseRow entry. The
// watermark proof: every read the parser makes after that point is at or after p.index (peekAt
// uses non-negative offsets only), and the only index rewinds reachable from a VALUES cell set
// p.index back to a position captured when the enclosing expression construct began — the
// function-name token of a call inside this row (functions.ts parseDateIntervalFunction), a
// sub-parse's own start in a fresh parser (select.ts inner.index), or a forward scan position
// (expressions.ts parseColumnRef, select.ts table-ref lists). All are ≥ this row's `(`. Top-level
// routes that assign absolute indices (parseWithClause, parseParenUnion) run on their own streams
// and never appear inside a VALUES row. Declines store {pos, text} values, never token objects.
// So no read ever reaches a dropped index, and a long statement retains O(one row) of tokens.
// The row tail after the cursor loop decided: with `scanCells`, the ordinary reader continues at
// the stream's current position (the first non-qualifying cell, or a bare `)` of an empty row was
// not found there). The row must close at `)`, re-read as a token so every following token keeps
// its true prev. Returns the row node.
function finishRow(p: ParseContext, values: Expr[], scanCells: boolean): ExprListNode | NoMatch {
  if (scanCells) {
    for (;;) {
      // A bare DEFAULT item is the baseline's origin node. Other DEFAULT uses decline in parseExpr.
      const next = p.peekAt(1)
      if (isWord(p.current(), 'DEFAULT') && (isOp(next, ',') || isOp(next, ')'))) {
        values.push({ type: 'origin', value: 'default' })
        p.index += 1
      } else {
        const value = p.parseExpr()
        if (value === NO_MATCH) return NO_MATCH
        values.push(value)
      }
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
  }
  if (!isOp(p.current(), ')')) return p.fail('row', p.current())
  p.index += 1
  return { type: 'expr_list', value: values, prefix: null }
}

// The literal tuple run started from a cursor-closed row at `closePos`. Consume the next rows as
// plain literal tuples across `), (`, committing each completed row to `sink`. A delimiter pair
// that is not plain (after whitespace only) or a nonliteral cell ends the run: on a cell stop the
// ordinary reader resumes at that cell with its cells so far and the finished row goes to the
// sink; on a delimiter stop the stream is re-anchored at the last committed row's `)` and that
// one character is re-read as a token. Returns the first row (its cells are `firstCells`).
function literalTupleRun(p: ParseContext, input: string, sink: ExprListNode[],
  closePos: number, firstCells: Expr[]): ExprListNode | NoMatch {
  const first: ExprListNode = { type: 'expr_list', value: firstCells, prefix: null }
  let cells: Expr[] = firstCells
  for (;;) {
    const comma = skipSpace(input, closePos + 1)
    if (input.charCodeAt(comma) !== 44) break
    const open = skipSpace(input, comma + 1)
    if (input.charCodeAt(open) !== 40) break
    cells = []
    let pos = open + 1
    let stop = -1
    for (;;) {
      const at = skipSpace(input, pos)
      const node = cursorCell(input, at)
      if (node === null) { stop = at; break }
      cells.push(node)
      if (CELL.close >= 0) { stop = -2; closePos = CELL.close; break }
      pos = CELL.comma
    }
    if (stop === -2) {
      sink.push({ type: 'expr_list', value: cells, prefix: null })
      continue
    }
    // A nonliteral cell at `stop`: resume the ordinary reader on this row. The kept `(` is the
    // only buffered token; as lexToken's prev it decides exactly as the real prev (this row's
    // `(` or a cell comma) would.
    p.stream.seekTo(p.index, stop)
    const row = finishRow(p, cells, cells.length > 0 || !isOp(p.current(), ')'))
    if (row === NO_MATCH) return NO_MATCH
    sink.push(row)
    return first
  }
  // Delimiter stop: re-read the last committed row's `)` so the caller continues from the same
  // stream state a single-row close leaves.
  p.stream.seekTo(p.index, closePos)
  if (!isOp(p.current(), ')')) return p.fail('row', p.current())
  p.index += 1
  return first
}

export function parseRow(p: ParseContext, sink?: ExprListNode[]): ExprListNode | NoMatch {
  const open = p.current()
  if (!isOp(open, '(')) return p.fail('row', open)
  p.index += 1
  p.index -= p.stream.compactKeepLast()
  const input = p.stream.source
  const values: Expr[] = []
  let pos = open.end
  let started = false
  for (;;) {
    const at = skipSpace(input, pos)
    const node = cursorCell(input, at)
    if (node === null) {
      // Abandon: the cursor consumed nothing at `at`; the ordinary reader sees exactly what it
      // saw before. !started keeps the original empty-row guard: `()` closes with no cell
      // attempted, while `(1,)` stays a decline because the loop must see the bare `)`.
      p.stream.seekTo(p.index, at)
      return finishRow(p, values, started || !isOp(p.current(), ')'))
    }
    values.push(node)
    started = true
    if (CELL.close >= 0) {
      // The row shape is proven: cursor cells only, closed by the cursor's `)`.
      if (sink !== undefined) return literalTupleRun(p, input, sink, CELL.close, values)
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
// qualified by the row alias: Peggy keeps that qualifier as written. Only the entries this value
// adds are checked.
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

// `col = expr`. A qualified column declines, as in update.ts, unless it is the row alias.
function parseAssignment(p: ParseContext, rowAlias: string | null, selectQualifiers: readonly string[]): InsertSetItem | NoMatch {
  const column = identAt(p, p.current())
  if (column === NO_MATCH) return NO_MATCH
  p.index += 1
  if (isOp(p.current(), '.')) return p.fail('set-qualifier', p.current())
  if (!isOp(p.current(), '=')) return p.fail('set-form', p.current())
  p.index += 1
  const value = parseAssignedValue(p, rowAlias, selectQualifiers)
  if (value === NO_MATCH) return NO_MATCH
  return { column, value, table: null }
}

// `assignment [, assignment]*`. Stops before a token that is not a comma.
function parseAssignmentList(p: ParseContext, rowAlias: string | null, selectQualifiers: readonly string[]): InsertSetItem[] | NoMatch {
  const items: InsertSetItem[] = []
  for (;;) {
    const item = parseAssignment(p, rowAlias, selectQualifiers)
    if (item === NO_MATCH) return NO_MATCH
    items.push(item)
    if (!isOp(p.current(), ',')) break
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
  if (p.current()?.kind !== 'word') return p.fail('row-alias-name', p.current())
  const name = identAt(p, p.current())
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  let columns: string[] | null = null
  if (isOp(p.current(), '(')) {
    const list = parseColumnList(p)
    if (list === NO_MATCH) return NO_MATCH
    if (list.length === 0) return p.fail('row-alias-columns', p.current())
    columns = list
  }
  return { name, columns }
}

// `ON DUPLICATE KEY UPDATE assignment-list`. The current token must be ON. Any other form
// after ON declines. REPLACE takes no ODKU, and Peggy throws on it. `rowAlias` is the insert's
// `AS alias` — read before ON in both the VALUES/VALUE and SET forms — or null.
function parseOnDuplicate(p: ParseContext, isReplace: boolean, rowAlias: RowAlias | null, selectQualifiers: readonly string[]): OnDuplicateUpdate | NoMatch {
  if (isReplace) return p.fail('replace-on-duplicate', p.current())
  p.index += 1
  if (!isWord(p.current(), 'DUPLICATE')) return p.fail('on-duplicate', p.current())
  p.index += 1
  if (!isWord(p.current(), 'KEY')) return p.fail('on-duplicate', p.current())
  p.index += 1
  if (!isWord(p.current(), 'UPDATE')) return p.fail('on-duplicate', p.current())
  p.index += 1
  const set = parseAssignmentList(p, rowAlias?.name ?? null, selectQualifiers)
  if (set === NO_MATCH) return NO_MATCH
  return { keyword: 'on duplicate key update', row_alias: rowAlias, set }
}

// Reads the whole INSERT or REPLACE statement. Returns NO_MATCH with the first decline recorded on p.
function parseInsertStatement(p: ParseContext): InsertParse | NoMatch {
  // The hint comment right after the verb. It is read before any modifier, as in Peggy.
  const hints = isHintVerbToken(p.current()) ? p.stream.readHints(p.index) : null
  return parseInsertStatementBody(p, hints)
}

function parseInsertStatementBody(p: ParseContext, hints: OptimizerHintItem[] | null): InsertParse | NoMatch {
  const verb = p.current()
  const isReplace = isWord(verb, 'REPLACE')
  if (!isReplace && !isWord(verb, 'INSERT')) return p.fail('not-insert', verb)
  p.index += 1
  const modifiers: string[] = []
  // At most one priority keyword, before IGNORE. MySQL 8.4 rejects a second one and any priority
  // after IGNORE (1064), so the fast path declines when a priority word appears in another place.
  const first = p.current()
  if (first?.kind === 'word' && PRIORITY_WORDS.has(first.upper)) {
    modifiers.push(first.upper.toLowerCase())
    p.index += 1
  }
  if (!isReplace && isWord(p.current(), 'IGNORE')) {
    modifiers.push('ignore')
    p.index += 1
  }
  if (isWord(p.current(), 'INTO')) {
    modifiers.push('into')
    p.index += 1
  }
  const prefix = modifiers.join(' ')
  if (!(isReplace ? REPLACE_PREFIXES : ALLOWED_PREFIXES).has(prefix)) return p.fail('modifier-form', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  // `PARTITION (name, ...)` sits between the table name and the column list, SET, VALUE/VALUES or
  // SELECT, on every insert form (grammar `insert_partition`, identical to the FROM reference's).
  const partition = parsePartitionList(p)
  if (partition === NO_MATCH) return NO_MATCH
  let columns: string[] | null = null
  if (isOp(p.current(), '(')) {
    const list = parseColumnList(p)
    if (list === NO_MATCH) return NO_MATCH
    columns = list
  }
  const table = name.table
  if (isWord(p.current(), 'SET')) {
    if (columns !== null) return p.fail('insert-form', p.current())
    p.index += 1
    const set = parseAssignmentList(p, null, [])
    if (set === NO_MATCH) return NO_MATCH
    // `AS alias` sits between the SET list and ON DUPLICATE, inside the ODKU node, as in the
    // VALUES path. Peggy throws on REPLACE with an alias and on an alias without the ODKU tail.
    let rowAlias: RowAlias | null = null
    if (isWord(p.current(), 'AS')) {
      if (isReplace) return p.fail('replace-row-alias', p.current())
      p.index += 1
      const alias = parseRowAlias(p)
      if (alias === NO_MATCH) return NO_MATCH
      rowAlias = alias
    }
    const hasTail = isWord(p.current(), 'ON')
    if (rowAlias !== null && !hasTail) return p.fail('row-alias-without-odku', p.current())
    if (!hasTail && !p.atEnd()) return p.fail('trailing-token', p.current())
    let onDuplicate: OnDuplicateUpdate | null = null
    if (hasTail) {
      const tail = parseOnDuplicate(p, isReplace, rowAlias, [])
      if (tail === NO_MATCH) return NO_MATCH
      onDuplicate = tail
      if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  if (isWord(p.current(), 'SELECT')) {
    // The select may end before a top-level ON DUPLICATE KEY UPDATE. Peggy throws on REPLACE with
    // that tail, so REPLACE declines there. Any other tail after the select declines.
    const aliases: string[] = []
    const body = parseSelectBeforeOnDuplicate(p.stream, p.index, aliases)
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
    if (isWord(p.current(), 'ON')) {
      // The unqualified-column marker is the string 'null'. A select alias named exactly `null` makes
      // Peggy drop ODKU entries that the fast path keeps, so that shape declines here. MySQL 8.4
      // rejects some of these statements and accepts the rest. Peggy answers.
      if (aliases.includes('null')) return p.fail('insert-select-null-alias', null)
      const tail = parseOnDuplicate(p, isReplace, null, selectQualifiers(body.from))
      if (tail === NO_MATCH) return NO_MATCH
      onDuplicate = tail
    }
    if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  // VALUE (singular) is a VALUES synonym (grammar `insert_value_clause`), same node.
  if (!isWord(p.current(), 'VALUES') && !isWord(p.current(), 'VALUE')) return p.fail('insert-form', p.current())
  p.index += 1
  const rows: ExprListNode[] = []
  // Scratch for the literal tuple run (see literalTupleRun): rows after the first, consumed
  // directly across `), (`. Cleared and drained once per parseRow call.
  const runRows: ExprListNode[] = []
  for (;;) {
    // Each row's `(` may carry a ROW keyword (grammar `insert_value_item` → `value_item`).
    // Peggy lowercases the matched text, so the prefix is always `row`. The word is consumed
    // through the ordinary stream, which keeps the direct cursor's `(` anchor and the
    // compactKeepLast token retention exactly as before (the word is one more dropped token).
    // A ROW-prefixed row also ends any previous run, so the prefix applies to the frame's first
    // row only; run rows after it are plain `(` tuples with `prefix: null`.
    const rowPrefix = isWord(p.current(), 'ROW') ? 'row' as const : null
    if (rowPrefix !== null) p.index += 1
    runRows.length = 0
    const row = parseRow(p, runRows)
    if (row === NO_MATCH) return NO_MATCH
    if (rowPrefix !== null) row.prefix = rowPrefix
    rows.push(row)
    for (let i = 0; i < runRows.length; i++) rows.push(runRows[i])
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  // `AS alias` sits before ON DUPLICATE KEY UPDATE (grammar `on_duplicate_update_stmt`), and only
  // INSERT takes it. Peggy throws on an alias with no ON, and on an alias after REPLACE.
  let rowAlias: RowAlias | null = null
  if (isWord(p.current(), 'AS')) {
    if (isReplace) return p.fail('replace-row-alias', p.current())
    p.index += 1
    const alias = parseRowAlias(p)
    if (alias === NO_MATCH) return NO_MATCH
    rowAlias = alias
  }
  const hasTail = isWord(p.current(), 'ON')
  if (rowAlias !== null && !hasTail) return p.fail('row-alias-without-odku', p.current())
  if (!hasTail && !p.atEnd()) return p.fail('trailing-token', p.current())
  // Peggy checks each row's width against the column count and throws on a mismatch.
  if (columns !== null) {
    for (const row of rows) {
      if (row.value.length !== columns.length) return p.fail('value-count', p.current())
    }
  }
  if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
  // A qualified column reference inside VALUES adds a select:: entry that Peggy rewrites by table
  // alias. That rewrite is not replayed here, so such an entry declines. An unqualified reference is
  // kept as written. This check runs before the ODKU tail, so the tail's entries never reach it.
  if (p.outerQualifiedEntries > 0) return p.fail('value-column-ref', p.current())
  let onDuplicate: OnDuplicateUpdate | null = null
  if (hasTail) {
    const tail = parseOnDuplicate(p, isReplace, rowAlias, [])
    if (tail === NO_MATCH) return NO_MATCH
    onDuplicate = tail
    if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
