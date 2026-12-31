import { NO_MATCH, QSEP, binaryNode, escData, varNode } from './ast'
import type { ColumnListEntry, Expr, ExprResult, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream } from './tokens'
import {
  CODE_IS_WORD, CODE_UPPER, C_ALL, C_AMP, C_BINARY, C_BIT, C_BY, C_CALL, C_CARET, C_CHARACTER,
  C_COLLATE, C_COMMA, C_COLUMNS, C_CONCURRENT, C_DATA, C_DATE, C_DIV, C_DOT, C_DQ, C_ENCLOSED,
  C_EOF, C_ESCAPED, C_FAIL, C_FALSE, C_FIELDS, C_HEX, C_IGNORE, C_INFILE, C_INSERT, C_INTO, C_LP,
  C_LINES, C_LOAD, C_LOCAL, C_LOW_PRIORITY, C_DASH, C_MOD, C_N, C_NULL, C_NUM, C_OPTIONALLY, C_OR2,
  C_PARAM, C_PARTITION, C_PERCENT, C_PIPE, C_PLUS, C_QIDENT, C_REPLACE, C_RP, C_ROW, C_ROWS, C_SET,
  C_SHL, C_SHR, C_SLASH, C_STAR, C_STR, C_TABLE, C_TERMINATED, C_TIME, C_TIMESTAMP, C_TRUE,
  C_VALUE, C_VALUES, C_VAR,
} from './codes'
import { isSpace } from './scanner'
import type { DeclineInfo, DoubleQuoteToken, LiteralToken, VariableToken } from './scanner'
import { numericLiteral } from './number'
import { parseRow, parseTableName } from './insert'
import type { ExprListNode } from './insert'
import {
  isRejectedSystemVariable, parseAdditive, parseColumnRef, parseDoubleQuoteRun, parseExpression,
  parseHexOrBitLiteral, parseStringRun,
} from './expressions'
import { parseDmlSubquery, parseItem } from './select'
import { parseSetItem } from './update'
import type { SetItem } from './update'
import { parsePartitionList } from './partition'

// v2 stream reads (port-dml, patterns per bench-results/port-ef): predicate reads via codeAt +
// the code constants, payload reads via the lazy accessors, declines via p.failAt. STARTING is the
// one word used here with no dedicated code (codebook overflow) — it keeps its word-class gate +
// upperAt compare (the one C_WORD fallback); every other word test here compares dedicated codes.
// The dq/hex-bit wrapper payload casts hand the preserved exported wrappers their token
// value/type payload without materializing a Token.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant. codeAt never allocates, and C_EOF/C_FAIL are neither a word class nor an op code.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

// The remaining top-level DML statements that decline at `not-select` before this wave:
//   CALL name            pegjs/mysql.pegjs `call_stmt` → `proc_func_call`
//   TABLE tbl            `table_stmt` — astified as the `SELECT * FROM tbl` node
//   VALUES row [, row]*  `values_stmt` → `value_clause` (VALUE is its synonym)
//   LOAD DATA ...        `load_data_stmt`
// Every node is built to the grammar action's shape; the Peggy build is the reference. Anything
// the readers below cannot prove falls back to Peggy, so a decline is always allowed and a wrong
// accept never is. The INSERT cursor and parseRow semantics are unchanged (parseRow is shared
// verbatim); standalone VALUES additionally rejects the empty row that INSERT's grammar allows,
// because `value_clause` needs at least one expression per row.

export interface CallParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: { type: 'call', expr: Expr }
}

export interface TableAst {
  with: null
  type: 'select'
  options: null
  distinct: null
  columns: Array<{ expr: { type: 'star', value: '*' }, as: null }>
  from: Array<{ db: string | null, table: string, as: null }>
  where: null
  groupby: null
  having: null
  orderby: null
  limit: null
  into: { position: null }
  window: null
  collate: null
  locking_read: null
}

export interface TableParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: TableAst
}

export interface ValuesParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: { type: 'values', values: ExprListNode[] }
}

export interface IdentNode {
  type: 'default' | 'single_quote_string' | 'double_quote_string' | 'backticks_quote_string'
  value: string
  prefix?: string
}

export interface LoadDataField {
  keyword: string
  terminated: IdentNode | null
  enclosed: IdentNode | null
  escaped: IdentNode | null
}

export interface LoadDataLine {
  keyword: string
  starting?: IdentNode
  terminated?: IdentNode
}

export interface LoadColumnItem {
  expr: Expr
  as: string | null
}

export interface LoadDataAst {
  type: 'load_data'
  mode: string | null
  local: string | null
  file: IdentNode
  replace_ignore: 'insert' | 'replace' | null
  table: { db: string | null, table: string }
  partition: string[] | null
  character_set: [string, string[], IdentNode] | null
  fields: LoadDataField | null
  lines: LoadDataLine | null
  ignore: { count: Expr, suffix: string } | null
  column: LoadColumnItem[] | null
  set: SetItem[] | null
}

export interface LoadDataParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: LoadDataAst
}

// One shared expression-capable parser. The VALUES rows, the LOAD DATA column items and the
// LOAD DATA SET values all run on the general expression reader; CALL parses the narrower
// `proc_*` chain with its own functions below and never reaches `parseExpr` except through
// `parseColumnRef`, which does not call it.
class OtherDmlParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSubquery(): ExprResult {
    return parseDmlSubquery(this)
  }

  parseAdditiveExpr(): ExprResult {
    return parseAdditive(this)
  }
}

// Parses one whole statement. The token stream is read to the end, so a scan failure after the
// parser reached the end still declines, as in parseInsertTable.
function runOtherDml<T>(
  input: string,
  parse: (p: OtherDmlParser) => T | NoMatch,
): T | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new OtherDmlParser(stream)
  const result = parse(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}

// -----------------------------------------------------------------------------
// CALL

// A `proc_func_name` part node: bare ident (any word, reserved included, as the grammar's
// ident_name_type) or a backtick identifier. Over a stream ordinal (port-dml).
function procNameAt(p: OtherDmlParser, index: number): IdentNode | null {
  const stream = p.stream
  const code = stream.codeAt(index)
  if (CODE_IS_WORD[code] === 1) return { type: 'default', value: stream.textAt(index) }
  if (code === C_QIDENT) return { type: 'backticks_quote_string', value: stream.valueAt(index) }
  return null
}

// `name` or `schema.name` from `proc_func_name`. Returns the built name object exactly as the
// grammar's action orders its keys: `{ name: [...] }`, plus `schema` only for the dotted form.
function parseProcFuncName(p: OtherDmlParser): Record<string, unknown> | NoMatch {
  const first = procNameAt(p, p.index)
  if (first === null) return p.failAt('call-name', p.index)
  p.index += 1
  if (p.code() !== C_DOT) return { name: [first] }
  const second = procNameAt(p, p.index + 1)
  if (second === null) {
    // Old target was `p.peekAt(1) ?? p.current()`: a real second ordinal declines there, an
    // EOF/failed one declines at the FIRST (dot) ordinal — failAt reproduces both branches.
    const secondCode = p.peekCode(1)
    if (secondCode === C_EOF || secondCode === C_FAIL) return p.failAt('call-name', p.index)
    return p.failAt('call-name', p.index + 1)
  }
  p.index += 2
  return { name: [second], schema: first }
}

// The `proc_func_call_args` alternative tail, at the `(`. An empty list keeps Peggy's
// `{ type: 'expr_list', value: null }` node.
function parseProcCallArgs(p: OtherDmlParser, name: Expr): Expr | NoMatch {
  p.index += 1
  let value: Expr[] | null = null
  if (p.code() !== C_RP) {
    value = []
    for (;;) {
      const arg = parseProcPrimary(p)
      if (arg === NO_MATCH) return NO_MATCH
      value.push(arg)
      if (p.code() !== C_COMMA) break
      p.index += 1
    }
    if (p.code() !== C_RP) return p.failAt('call-args', p.index)
  }
  p.index += 1
  return { type: 'function', name, args: { type: 'expr_list', value } } as unknown as Expr
}

// `proc_additive_expr`: `proc_multiplicative_expr` with `+`/`-` tails.
function parseProcAdditive(p: OtherDmlParser): Expr | NoMatch {
  let left = parseProcMultiplicative(p)
  if (left === NO_MATCH) return NO_MATCH
  for (;;) {
    const token = p.code()
    if (token !== C_PLUS && token !== C_DASH) return left
    p.index += 1
    const right = parseProcMultiplicative(p)
    if (right === NO_MATCH) return NO_MATCH
    // An op token's text is its fixed spelling: CODE_UPPER of the dedicated op code.
    left = binaryNode(CODE_UPPER[token] as string, left, right) as unknown as Expr
  }
}

// `proc_multiplicative_expr`: `proc_primary` with the grammar's wider multiplicative operator
// set, `DIV` and `MOD` included (uppercase in the node, as the grammar uppercases them).
function parseProcMultiplicative(p: OtherDmlParser): Expr | NoMatch {
  let left = parseProcPrimary(p)
  if (left === NO_MATCH) return NO_MATCH
  for (;;) {
    const operator = procMultiplicativeOpCode(p.code())
    if (operator === null) return left
    p.index += 1
    const right = parseProcPrimary(p)
    if (right === NO_MATCH) return NO_MATCH
    left = binaryNode(operator, left, right) as unknown as Expr
  }
}

// The grammar's multiplicative operator set over codes: every op text is a dedicated operator
// code, and DIV/MOD are dedicated words whose CODE_UPPER equals the old token.upper. A C_EOF /
// C_FAIL / other ordinal matches nothing here, exactly like the old `!token` / kind fallthroughs.
function procMultiplicativeOpCode(code: number): string | null {
  switch (code) {
    case C_STAR: return '*'
    case C_SLASH: return '/'
    case C_PERCENT: return '%'
    case C_OR2: return '||'
    case C_AMP: return '&'
    case C_SHR: return '>>'
    case C_SHL: return '<<'
    case C_CARET: return '^'
    case C_PIPE: return '|'
    case C_DIV: return 'DIV'
    case C_MOD: return 'MOD'
    default: return null
  }
}

// One `proc_primary`, in the grammar's alternative order: a call with args (any name, reserved
// included), a literal, a variable, a column reference, a name without args, `?`, or a
// parenthesized `proc_additive_expr`. There are no comparison, unary-operator, interval or
// subquery forms here, so anything else declines.
function parseProcPrimary(p: OtherDmlParser): Expr | NoMatch {
  const stream = p.stream
  // `entry` is the ordinal of the primary's head token — the old materialized `token`. Every
  // payload/target read of the head goes through it, because parseColumnRef may leave p.index
  // advanced while the old code still used the head token's fields.
  const entry = p.index
  const token = p.code()
  if (token === C_EOF || token === C_FAIL) return p.failAt('unexpected-end', entry)
  const isWordTok = CODE_IS_WORD[token] === 1

  // (1) proc_func_call_args — tried first, so `IF(1,2,3)` and `VALUES(x)` are plain calls here.
  if (isWordTok || token === C_QIDENT) {
    const start = p.index
    const named = parseProcFuncName(p)
    if (named === NO_MATCH) return NO_MATCH
    if (p.code() === C_LP) return parseProcCallArgs(p, named as unknown as Expr)
    p.index = start
  }

  // (2) literal (literal_basic / literal_numeric), minus the forms the scanner does not keep.
  if (isWordTok) {
    const literal = parseProcLiteralAt(p, entry)
    if (literal === NO_MATCH) return NO_MATCH
    if (literal !== null) return literal
  }
  if (token === C_NUM) {
    const parts = stream.partsAt(entry)
    p.index += 1
    return numericLiteral('', parts) as unknown as Expr
  }
  if (token === C_PLUS || token === C_DASH) {
    // The grammar's `number` folds an adjacent sign into the integer part only; a signed
    // leading-dot value is not a literal there, so it declines.
    const numCode = p.peekCode(1)
    if (numCode === C_NUM && stream.startAt(entry + 1) === stream.endAt(entry) && stream.partsAt(entry + 1).intDigits !== '') {
      const parts = stream.partsAt(entry + 1)
      p.index += 2
      return numericLiteral(CODE_UPPER[token] as string, parts) as unknown as Expr
    }
    // Old target `num ?? token`: a real second ordinal declines there, an EOF/failed one declines
    // at the SIGN ordinal (the token was defined, so stream.failed never applied).
    if (numCode === C_EOF || numCode === C_FAIL) return p.failAt('proc-literal', p.index)
    return p.failAt('proc-literal', p.index + 1)
  }
  if (token === C_STR) return parseStringRun(p)
  if (token === C_DQ) {
    // The preserved wrapper reads only the token's decoded value as payload.
    return parseDoubleQuoteRun(p, { value: stream.valueAt(entry) } as unknown as DoubleQuoteToken)
  }
  if (token === C_HEX || token === C_BIT) {
    // `0b..` has no alternative in the grammar's literal_string (only X'..', b'..' and 0x..).
    // The bridge's lit type rule: C_BIT → bit_string, 0-prefixed C_HEX → full_hex_string.
    if (token === C_BIT && stream.source.charCodeAt(stream.startAt(entry)) === 48) return p.failAt('proc-literal', entry)
    const type = token === C_BIT ? 'bit_string'
      : (stream.source.charCodeAt(stream.startAt(entry)) === 48 ? 'full_hex_string' : 'hex_string')
    return parseHexOrBitLiteral(p, { type, value: stream.valueAt(entry) } as unknown as LiteralToken)
  }

  // (3) var_decl — no COLLATE suffix is read here; `@v COLLATE x` is a syntax error in the grammar.
  if (token === C_VAR) {
    const v = stream.varAt(entry)
    if (isRejectedSystemVariable(v as unknown as VariableToken)) return p.failAt('system-variable-form', entry)
    p.index += 1
    return varNode(v.prefix, v.name, v.members, v.varForm, v.quote) as unknown as Expr
  }

  // (4) column_ref — the grammar's own rule, COLLATE suffix included.
  // (5) proc_fun_call_without_args — only reachable for a reserved bare word, because the
  // column alternative takes every other name first. The saved decline keeps the fallback's
  // decline record clean when the column read declines.
  if (isWordTok || token === C_QIDENT) {
    const saved = p.decline
    const column = parseColumnRef(p)
    if (column !== NO_MATCH) return column
    p.decline = saved
    if (isWordTok && stream.isReservedAt(entry)) {
      // A reserved word is still a legal qualifier: `table.col_name` is the grammar's column_ref
      // dotted alternative, whose names are read as plain ident_name. parseColumnRef keeps its
      // conservative first-part rule, so the qualified shape is read here.
      if (p.peekCode(1) === C_DOT) {
        const qualified = parseQualifiedProcColumn(p)
        if (qualified !== NO_MATCH) return qualified
      }
      p.index += 1
      return {
        type: 'function',
        name: { name: [{ type: 'default', value: stream.textAt(entry) }] },
        args: null,
      } as unknown as Expr
    }
    return NO_MATCH
  }

  // (6) '?' — the bare marker. The grammar's node is the origin form.
  if (token === C_PARAM) {
    p.index += 1
    return { type: 'origin', value: '?' }
  }

  // (7) ( proc_additive_expr ) — the parentheses flag lands on the operand node itself.
  if (token === C_LP) {
    p.index += 1
    const inner = parseProcAdditive(p)
    if (inner === NO_MATCH) return NO_MATCH
    if (p.code() !== C_RP) return p.failAt('call-paren', p.index)
    p.index += 1
    ;(inner as { parentheses?: boolean }).parentheses = true
    return inner
  }

  return p.failAt('proc-primary', entry)
}

// `literal` forms the word alternatives can start: NULL, TRUE/FALSE, DATE/TIME/TIMESTAMP with one
// literal, the charset introducer and BINARY prefixes, and `N'x'`. The nodes carry no COLLATE
// except where literal_basic's own `ca` part reads one (via the shared string/dq readers).
function parseProcLiteralAt(p: OtherDmlParser, index: number): Expr | null | NoMatch {
  const stream = p.stream
  const code = stream.codeAt(index)
  if (code === C_NULL) {
    p.index += 1
    return { type: 'null', value: null }
  }
  if (code === C_TRUE || code === C_FALSE) {
    p.index += 1
    return { type: 'bool', value: code === C_TRUE }
  }
  const next = stream.codeAt(index + 1)
  const nextStr = next === C_STR
  const nextDq = next === C_DQ
  if ((code === C_DATE || code === C_TIME || code === C_TIMESTAMP) && (nextStr || nextDq)) {
    const value = stream.valueAt(index + 1)
    p.index += 2
    return { type: (CODE_UPPER[code] as string).toLowerCase(), value } as unknown as Expr
  }
  if (code === C_N && nextStr && stream.startAt(index + 1) === stream.endAt(index)) {
    const value = stream.valueAt(index + 1)
    p.index += 2
    return { type: 'natural_string', value } as unknown as Expr
  }
  // charset_introducer: `_` plus a bare charset name, then one string or double-quoted literal.
  // The prefix keeps the typed spelling, and the string run with its COLLATE suffix follows.
  const text = stream.textAt(index)
  if (text.charCodeAt(0) === 95 && isIntroducerName(text) && (nextStr || nextDq)) {
    p.index += 1
    const node = nextStr
      ? parseStringRun(p)
      : parseDoubleQuoteRun(p, { value: stream.valueAt(p.index) } as unknown as DoubleQuoteToken)
    if (node === NO_MATCH) return NO_MATCH
    ;(node as { prefix?: string }).prefix = text
    return node
  }
  // literal_basic's second alternative takes the bare BINARY keyword with a lowercased prefix.
  // `_BINARY` never reaches here: the introducer rule above matches it first, as Peggy's order does
  // (and _BINARY is codebook overflow, while the exact BINARY word is C_BINARY).
  if (code === C_BINARY && (nextStr || nextDq)) {
    p.index += 1
    const node = nextStr
      ? parseStringRun(p)
      : parseDoubleQuoteRun(p, { value: stream.valueAt(p.index) } as unknown as DoubleQuoteToken)
    if (node === NO_MATCH) return NO_MATCH
    ;(node as { prefix?: string }).prefix = text.toLowerCase()
    return node
  }
  return null
}

// `_` + charset name for the grammar's charset_introducer: a letter, then letters, digits and `_`.
function isIntroducerName(text: string): boolean {
  if (text.length < 2) return false
  const first = text.charCodeAt(1)
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return false
  for (let i = 2; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    const ok = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95
    if (!ok) return false
  }
  return true
}

// `column_ref` dotted alternatives with a reserved leading qualifier (CALL arg position only).
// Words become plain strings and backticks become nodes, as the grammar's actions do; the column
// name keeps its typed text and takes Peggy's quoted_star flag when backticked `*`. The entry
// mirrors the grammar's columnList.add. A COLLATE suffix is not read here; that form declines.
function parseQualifiedProcColumn(p: OtherDmlParser): Expr | NoMatch {
  const stream = p.stream
  const parts: Array<{ text: string, quoted: boolean }> = []
  for (;;) {
    const partCode = p.code()
    if (CODE_IS_WORD[partCode] === 1) parts.push({ text: stream.textAt(p.index), quoted: false })
    else if (partCode === C_QIDENT) parts.push({ text: stream.valueAt(p.index), quoted: true })
    else return p.failAt('column-reference', p.index)
    p.index += 1
    if (p.code() !== C_DOT) break
    p.index += 1
    if (parts.length === 3) return p.failAt('column-reference', p.index)
  }
  if (parts.length < 2) return p.failAt('column-reference', p.index)
  if (p.code() === C_COLLATE) return p.failAt('proc-column-collate', p.index)
  const column = parts[parts.length - 1].text
  const part = (index: number): string | Record<string, string> => {
    const p = parts[index]
    return p.quoted ? { type: 'backticks_quote_string', value: p.text } : p.text
  }
  const node: Record<string, unknown> = parts.length === 2
    ? { type: 'column_ref', table: part(0), column }
    : { type: 'column_ref', db: part(0), table: part(1), column }
  if (column === '*') node.quoted_star = true
  node.collate = null
  if (parts.length === 2) p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}${escData(column)}`)
  else p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}${escData(parts[1].text)}${QSEP}${escData(column)}`)
  return node as unknown as Expr
}

function parseCallStatement(p: OtherDmlParser): CallParse | NoMatch {
  if (p.code() !== C_CALL) return p.failAt('not-call', p.index)
  p.index += 1
  const named = parseProcFuncName(p)
  if (named === NO_MATCH) return NO_MATCH
  let expr: Expr
  if (p.code() === C_LP) {
    const args = parseProcCallArgs(p, named as unknown as Expr)
    if (args === NO_MATCH) return NO_MATCH
    expr = args
  } else {
    p.index += 1
    expr = { type: 'function', name: named, args: null } as unknown as Expr
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return { tableList: [], columnList: p.columnList, ast: { type: 'call', expr } }
}

export function parseCallText(input: string): CallParse | { decline: DeclineInfo | null } {
  return runOtherDml(input, parseCallStatement)
}

// -----------------------------------------------------------------------------
// TABLE

// `TABLE name` — the shorthand for `SELECT * FROM name`. The grammar reads exactly one table
// name and nothing after it: every trailing clause is a syntax error there, so the route ends
// with the name. The node is the select-without-FROM shape, built by `table_stmt` itself.
function parseTableStatement(p: OtherDmlParser): TableParse | NoMatch {
  if (p.code() !== C_TABLE) return p.failAt('not-table', p.index)
  p.index += 1
  // table_name's third alternative is a var_decl, and the table_stmt action reads only the var's
  // own name: it sets `db = null` and `table = name`, dropping the dotted members (wave 2i).
  let name: { db: string | null, table: string } | NoMatch
  if (p.code() === C_VAR) {
    name = { db: null, table: p.stream.varAt(p.index).name }
    p.index += 1
  } else {
    name = parseTableName(p)
  }
  if (name === NO_MATCH) return NO_MATCH
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  const ast: TableAst = {
    with      : null,
    type      : 'select',
    options   : null,
    distinct  : null,
    columns   : [{ expr: { type: 'star', value: '*' }, as: null }],
    from      : [{ db: name.db, table: name.table, as: null }],
    where     : null,
    groupby   : null,
    having    : null,
    orderby   : null,
    limit     : null,
    into      : { position: null },
    window    : null,
    collate   : null,
    locking_read: null,
  }
  return { tableList: [`select::${name.db}::${name.table}`], columnList: [], ast }
}

export function parseTableText(input: string): TableParse | { decline: DeclineInfo | null } {
  return runOtherDml(input, parseTableStatement)
}

// -----------------------------------------------------------------------------
// VALUES

// Standalone `VALUES [ROW] (expr, ...) [, ...]` — and the VALUE synonym. Rows run through the
// shared INSERT row reader (same `value_item` grammar node, `ROW` prefix semantics identical).
// The standalone `value_clause` requires a non-empty list per row, so an empty row declines and
// Peggy reports the syntax error.
function parseValuesStatement(p: OtherDmlParser): ValuesParse | NoMatch {
  const kw = p.code()
  if (kw !== C_VALUES && kw !== C_VALUE) return p.failAt('not-values', p.index)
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
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  // An inner select registers its table alias in the grammar's one global map, which then
  // rewrites an outer qualified entry. That rewrite is not modeled here, so the shape declines.
  if (p.dmlSawSubquery && p.outerQualifiedEntries > 0) return p.fail('values-subquery-alias', null)
  return { tableList: [...p.dmlSubqueryTables], columnList: p.columnList, ast: { type: 'values', values: rows } }
}

export function parseValuesText(input: string): ValuesParse | { decline: DeclineInfo | null } {
  return runOtherDml(input, parseValuesStatement)
}

// -----------------------------------------------------------------------------
// LOAD DATA

// The grammar's `ident_without_kw_type` for file names and clause values. Quoted forms keep the
// raw source text between the delimiters (this is `single_quoted_ident`, not a string literal),
// so a doubled delimiter inside the text — which the raw rule cannot match — declines instead.
function parseIdentWithoutKwType(p: OtherDmlParser): IdentNode | NoMatch {
  const stream = p.stream
  const code = p.code()
  const index = p.index
  if (CODE_IS_WORD[code] === 1) {
    p.index += 1
    return { type: 'default', value: stream.textAt(index) }
  }
  if (code === C_QIDENT) {
    p.index += 1
    return { type: 'backticks_quote_string', value: stream.valueAt(index) }
  }
  // The quoted raw forms take the source span between the delimiters (single_quoted_ident), not
  // the decoded string value — the span start/end are the old token.pos/token.end.
  if (code === C_STR) {
    const raw = stream.source.slice(stream.startAt(index) + 1, stream.endAt(index) - 1)
    if (raw.includes('\'')) return p.failAt('load-quoted-text', index)
    p.index += 1
    return { type: 'single_quote_string', value: raw }
  }
  if (code === C_DQ) {
    const raw = stream.source.slice(stream.startAt(index) + 1, stream.endAt(index) - 1)
    if (raw.length === 0 || raw.includes('"')) return p.failAt('load-quoted-text', index)
    p.index += 1
    return { type: 'double_quote_string', value: raw }
  }
  return p.failAt('load-identifier', index)
}

// `KEYWORD BY ident_without_kw_type` for one FIELDS/ESCAPED sub-clause. The caller has matched
// the keyword; the node carries the constant uppercase prefix the grammar stamps on it.
function parseLoadByValue(p: OtherDmlParser): IdentNode | NoMatch {
  // The caller matched the keyword word already; upperAt is the old token.upper (fixed spelling
  // for a dedicated code, memoized slice for the C_WORD STARTING overflow).
  const keywordUpper = p.stream.upperAt(p.index)
  p.index += 1
  if (p.code() !== C_BY) return p.failAt('load-clause', p.index)
  p.index += 1
  const node = parseIdentWithoutKwType(p)
  if (node === NO_MATCH) return NO_MATCH
  node.prefix = `${keywordUpper} BY`
  return node
}

// `load_data_field`: FIELDS|COLUMNS with the fixed TERMINATED, [OPTIONALLY] ENCLOSED, ESCAPED
// order. A sub-clause keyword that starts a pair must complete it; the grammar's atomic groups
// fail the whole clause otherwise, which lands on the same decline.
function parseLoadDataField(p: OtherDmlParser): LoadDataField | NoMatch | null {
  // FIELDS/COLUMNS are dedicated, so the code test is the old word-kind + upper pair exactly.
  const keywordCode = p.code()
  if (keywordCode !== C_FIELDS && keywordCode !== C_COLUMNS) return null
  const keywordText = p.stream.textAt(p.index)
  p.index += 1
  const field: LoadDataField = { keyword: keywordText, terminated: null, enclosed: null, escaped: null }
  if (p.code() === C_TERMINATED) {
    const value = parseLoadByValue(p)
    if (value === NO_MATCH) return NO_MATCH
    field.terminated = value
  }
  if (p.code() === C_ENCLOSED || p.code() === C_OPTIONALLY) {
    let optionally = false
    if (p.code() === C_OPTIONALLY) {
      const encl = p.peekCode(1)
      if (encl !== C_ENCLOSED) {
        // Old target `p.peekAt(1) ?? p.current()`: EOF/failed at the peek declines at the current
        // OPTIONALLY ordinal instead.
        if (encl === C_EOF || encl === C_FAIL) return p.failAt('load-clause', p.index)
        return p.failAt('load-clause', p.index + 1)
      }
      optionally = true
      p.index += 1
    }
    p.index += 1 // ENCLOSED
    if (p.code() !== C_BY) return p.failAt('load-clause', p.index)
    p.index += 1
    const node = parseIdentWithoutKwType(p)
    if (node === NO_MATCH) return NO_MATCH
    node.prefix = optionally ? 'OPTIONALLY ENCLOSED BY' : 'ENCLOSED BY'
    field.enclosed = node
  }
  if (p.code() === C_ESCAPED) {
    const value = parseLoadByValue(p)
    if (value === NO_MATCH) return NO_MATCH
    field.escaped = value
  }
  return field
}

// `load_data_line_starting`: STARTING|TERMINATED BY value. Null when the next token starts no
// pair. A same-type pair twice is Peggy's thrown error, so it declines here.
function parseLoadLineStarting(p: OtherDmlParser): { key: 'starting' | 'terminated', node: IdentNode } | null | NoMatch {
  const code = p.code()
  if (CODE_IS_WORD[code] !== 1) return null
  // STARTING carries no dedicated code (codebook overflow), so its test keeps the one-slice
  // upperAt compare behind the word-class gate; TERMINATED is dedicated and answers through the
  // same memoized upper. This is the file's only C_WORD fallback.
  const upper = p.stream.upperAt(p.index)
  if (upper !== 'STARTING' && upper !== 'TERMINATED') return null
  const node = parseLoadByValue(p)
  if (node === NO_MATCH) return NO_MATCH
  return { key: upper.toLowerCase() as 'starting' | 'terminated', node }
}

function parseLoadDataLine(p: OtherDmlParser): LoadDataLine | NoMatch | null {
  if (p.code() !== C_LINES) return null
  const keywordText = p.stream.textAt(p.index)
  p.index += 1
  const line: LoadDataLine = { keyword: keywordText }
  const first = parseLoadLineStarting(p)
  if (first === NO_MATCH) return NO_MATCH
  if (first !== null) line[first.key] = first.node
  const second = parseLoadLineStarting(p)
  if (second === NO_MATCH) return NO_MATCH
  if (second !== null) {
    if (first !== null && first.key === second.key) return p.failAt('load-lines-twice', p.index)
    line[second.key] = second.node
  }
  return line
}

// `IGNORE n LINES|ROWS`: the count is a `literal_numeric` (a sign may touch the digits, and a
// big integer passes through as the bigint node), and the suffix keyword keeps its typed text.
function parseLoadIgnore(p: OtherDmlParser): { count: Expr, suffix: string } | NoMatch | null {
  if (p.code() !== C_IGNORE) return null
  p.index += 1
  const stream = p.stream
  const countIndex = p.index
  const countCode = p.code()
  let count: Expr | null = null
  if (countCode === C_NUM) {
    const parts = stream.partsAt(countIndex)
    p.index += 1
    count = numericLiteral('', parts) as unknown as Expr
  } else if (countCode === C_PLUS || countCode === C_DASH) {
    const num = p.peekCode(1)
    if (num === C_NUM && stream.startAt(countIndex + 1) === stream.endAt(countIndex) && stream.partsAt(countIndex + 1).intDigits !== '') {
      const parts = stream.partsAt(countIndex + 1)
      p.index += 2
      count = numericLiteral(CODE_UPPER[countCode] as string, parts) as unknown as Expr
    }
  }
  if (count === null) return p.failAt('load-ignore-count', p.index)
  const suffixCode = p.code()
  if (suffixCode !== C_LINES && suffixCode !== C_ROWS) {
    return p.failAt('load-ignore-suffix', p.index)
  }
  const suffixText = stream.textAt(p.index)
  p.index += 1
  return { count, suffix: suffixText }
}

// `column_clause` at the LOAD DATA position. The first item may also be the bare `ALL`/`*`
// wildcard head; every other item is a `column_list_item`, which the shared select-item reader
// builds with identical nodes and column-list entries. Subquery items depend on the alias map the
// grammar rewrites the list with, so they decline.
function parseLoadColumnClause(p: OtherDmlParser): LoadColumnItem[] | null | NoMatch {
  const items: LoadColumnItem[] = []
  let index = 0
  for (;;) {
    if (index === 0 && p.code() === C_ALL) {
      p.index += 1
      p.addColumnEntry(`select${QSEP}null${QSEP}(.*)`)
      items.push({ expr: { type: 'column_ref', table: null, column: '*' } as unknown as Expr, as: null })
    } else {
      const item = parseItem(p)
      if (item === NO_MATCH) {
        if (index === 0) return null
        return NO_MATCH
      }
      items.push(item as LoadColumnItem)
    }
    if (p.code() !== C_COMMA) break
    p.index += 1
    index += 1
  }
  if (p.dmlSawSubquery) return p.failAt('load-column-subquery', p.index)
  return items
}

// One `set_item` of the LOAD DATA SET list. The grammar's qualifier is a free ident, so the
// update reader's name and table checks are satisfied by the item's own names.
function parseLoadSetItem(p: OtherDmlParser): SetItem | NoMatch {
  const stream = p.stream
  const firstCode = p.code()
  const names: string[] = []
  const tables: string[] = []
  const nameAt = (index: number): string | null => {
    const code = stream.codeAt(index)
    if (CODE_IS_WORD[code] === 1) return stream.textAt(index)
    if (code === C_QIDENT) return stream.valueAt(index)
    return null
  }
  const firstNameIsName = CODE_IS_WORD[firstCode] === 1 || firstCode === C_QIDENT
  if (firstNameIsName && p.peekCode(1) === C_DOT) {
    const firstName = nameAt(p.index)
    if (p.peekCode(3) === C_DOT) {
      const middle = nameAt(p.index + 2)
      if (middle !== null) tables.push(middle)
    } else if (firstName !== null) {
      names.push(firstName)
    }
  }
  return parseSetItem(p, names, tables)
}

interface LoadSnapshot {
  index: number
  decline: DeclineInfo | null
  columnCount: number
  outerColumns: number
  outerQualified: number
  subTables: number
  sawSubquery: boolean
}

function takeLoadSnapshot(p: OtherDmlParser): LoadSnapshot {
  return {
    index        : p.index,
    decline      : p.decline,
    columnCount  : p.columnList.length,
    outerColumns : p.outerColumnEntries,
    outerQualified: p.outerQualifiedEntries,
    subTables    : p.dmlSubqueryTables.length,
    sawSubquery  : p.dmlSawSubquery,
  }
}

function restoreLoadSnapshot(p: OtherDmlParser, s: LoadSnapshot): void {
  p.index = s.index
  p.decline = s.decline
  p.truncateColumnList(s.columnCount)
  p.outerColumnEntries = s.outerColumns
  p.outerQualifiedEntries = s.outerQualified
  p.dmlSubqueryTables.length = s.subTables
  p.dmlSawSubquery = s.sawSubquery
}

// The whole `load_data_stmt`. The clause order is the grammar's fixed sequence; file paths are
// read as data only — the reader never touches the filesystem.
function parseLoadDataStatement(p: OtherDmlParser): LoadDataParse | NoMatch {
  if (p.code() !== C_LOAD) return p.failAt('not-load', p.index)
  p.index += 1
  if (p.code() !== C_DATA) return p.failAt('load-data', p.index)
  p.index += 1
  let mode: string | null = null
  let local: string | null = null
  const modeCode = p.code()
  if (modeCode === C_LOW_PRIORITY || modeCode === C_CONCURRENT) {
    mode = p.stream.textAt(p.index)
    p.index += 1
  }
  if (p.code() === C_LOCAL) {
    local = p.stream.textAt(p.index)
    p.index += 1
  }
  if (p.code() !== C_INFILE) return p.failAt('load-infile', p.index)
  p.index += 1
  const file = parseIdentWithoutKwType(p)
  if (file === NO_MATCH) return NO_MATCH
  let replaceIgnore: 'insert' | 'replace' | null = null
  const riCode = p.code()
  if (riCode === C_INSERT || riCode === C_REPLACE) {
    replaceIgnore = riCode === C_INSERT ? 'insert' : 'replace'
    p.index += 1
  }
  if (p.code() !== C_INTO) return p.failAt('load-into', p.index)
  p.index += 1
  if (p.code() !== C_TABLE) return p.failAt('load-into', p.index)
  p.index += 1
  const table = parseTableName(p)
  if (table === NO_MATCH) return NO_MATCH
  const partition = parsePartitionList(p)
  if (partition === NO_MATCH) return NO_MATCH
  let characterSet: [string, string[], IdentNode] | null = null
  if (p.code() === C_CHARACTER && p.peekCode(1) === C_SET) {
    // The old `setToken.end` of the SET ordinal: endAt fills-if-needed and reads the span end.
    const setEnd = p.stream.endAt(p.index + 1)
    p.index += 2
    const valueIndex = p.index
    const valueCode = p.code()
    const valueReal = valueCode !== C_EOF && valueCode !== C_FAIL
    const value = parseIdentWithoutKwType(p)
    if (value === NO_MATCH) return NO_MATCH
    // `__` between the keyword and the value: the grammar keeps every whitespace character in
    // the array. A comment in the gap yields a nested match array, so it declines.
    let gapOk = true
    const gap = p.stream.source.slice(setEnd, valueReal ? p.stream.startAt(valueIndex) : p.stream.source.length)
    for (let i = 0; i < gap.length; i += 1) {
      if (!isSpace(gap.charCodeAt(i))) { gapOk = false; break }
    }
    // Old target `valueToken ?? null`: an EOF/failed ordinal declines through the stream failure
    // or as {null,null} — exactly what failAt does at that ordinal.
    if (!gapOk || !valueReal) return p.failAt('load-charset-gap', valueIndex)
    characterSet = ['CHARACTER SET', gap.split(''), value]
  }
  const fields = parseLoadDataField(p)
  if (fields === NO_MATCH) return NO_MATCH
  const lines = parseLoadDataLine(p)
  if (lines === NO_MATCH) return NO_MATCH
  const ignore = parseLoadIgnore(p)
  if (ignore === NO_MATCH) return NO_MATCH
  let column: LoadColumnItem[] | null = null
  if (p.code() !== C_PARTITION) {
    const snapshot = takeLoadSnapshot(p)
    const items = parseLoadColumnClause(p)
    if (items === NO_MATCH) {
      restoreLoadSnapshot(p, snapshot)
      column = null
    } else {
      column = items
    }
  }
  let set: SetItem[] | null = null
  if (p.code() === C_SET) {
    p.index += 1
    const list: SetItem[] = []
    for (;;) {
      const item = parseLoadSetItem(p)
      if (item === NO_MATCH) return NO_MATCH
      list.push(item)
      if (p.code() !== C_COMMA) break
      p.index += 1
    }
    set = list
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  // Same alias-map rewrite boundary as VALUES.
  if (p.dmlSawSubquery && p.outerQualifiedEntries > 0) return p.fail('load-subquery-alias', null)
  const ast: LoadDataAst = {
    type          : 'load_data',
    mode,
    local,
    file,
    replace_ignore: replaceIgnore,
    table,
    partition,
    character_set : characterSet,
    fields        : fields ?? null,
    lines         : lines ?? null,
    ignore        : ignore ?? null,
    column,
    set,
  }
  return { tableList: [...p.dmlSubqueryTables], columnList: p.columnList, ast }
}

export function parseLoadDataText(input: string): LoadDataParse | { decline: DeclineInfo | null } {
  return runOtherDml(input, parseLoadDataStatement)
}
