import { NO_MATCH, QSEP, binaryNode, escData, varNode } from './ast'
import type { ColumnListEntry, Expr, ExprResult, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { isSpace } from './scanner'
import type { DeclineInfo, Token, WordToken } from './scanner'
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
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}

// -----------------------------------------------------------------------------
// CALL

// A `proc_func_name` part node: bare ident (any word, reserved included, as the grammar's
// ident_name_type) or a backtick identifier.
function procNameNode(token: Token | undefined): IdentNode | null {
  if (token?.kind === 'word') return { type: 'default', value: token.text }
  if (token?.kind === 'qident') return { type: 'backticks_quote_string', value: token.value }
  return null
}

// `name` or `schema.name` from `proc_func_name`. Returns the built name object exactly as the
// grammar's action orders its keys: `{ name: [...] }`, plus `schema` only for the dotted form.
function parseProcFuncName(p: OtherDmlParser): Record<string, unknown> | NoMatch {
  const first = procNameNode(p.current())
  if (first === null) return p.fail('call-name', p.current())
  p.index += 1
  if (!isOp(p.current(), '.')) return { name: [first] }
  const second = procNameNode(p.peekAt(1))
  if (second === null) return p.fail('call-name', p.peekAt(1) ?? p.current())
  p.index += 2
  return { name: [second], schema: first }
}

// The `proc_func_call_args` alternative tail, at the `(`. An empty list keeps Peggy's
// `{ type: 'expr_list', value: null }` node.
function parseProcCallArgs(p: OtherDmlParser, name: Expr): Expr | NoMatch {
  p.index += 1
  let value: Expr[] | null = null
  if (!isOp(p.current(), ')')) {
    value = []
    for (;;) {
      const arg = parseProcPrimary(p)
      if (arg === NO_MATCH) return NO_MATCH
      value.push(arg)
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
    if (!isOp(p.current(), ')')) return p.fail('call-args', p.current())
  }
  p.index += 1
  return { type: 'function', name, args: { type: 'expr_list', value } } as unknown as Expr
}

// `proc_additive_expr`: `proc_multiplicative_expr` with `+`/`-` tails.
function parseProcAdditive(p: OtherDmlParser): Expr | NoMatch {
  let left = parseProcMultiplicative(p)
  if (left === NO_MATCH) return NO_MATCH
  for (;;) {
    const token = p.current()
    if (!isOp(token, '+') && !isOp(token, '-')) return left
    p.index += 1
    const right = parseProcMultiplicative(p)
    if (right === NO_MATCH) return NO_MATCH
    left = binaryNode(token.text, left, right) as unknown as Expr
  }
}

// `proc_multiplicative_expr`: `proc_primary` with the grammar's wider multiplicative operator
// set, `DIV` and `MOD` included (uppercase in the node, as the grammar uppercases them).
function parseProcMultiplicative(p: OtherDmlParser): Expr | NoMatch {
  let left = parseProcPrimary(p)
  if (left === NO_MATCH) return NO_MATCH
  for (;;) {
    const operator = procMultiplicativeOp(p.current())
    if (operator === null) return left
    p.index += 1
    const right = parseProcPrimary(p)
    if (right === NO_MATCH) return NO_MATCH
    left = binaryNode(operator, left, right) as unknown as Expr
  }
}

function procMultiplicativeOp(token: Token | undefined): string | null {
  if (!token) return null
  if (token.kind === 'op') {
    switch (token.text) {
      case '*': case '/': case '%': case '||': case '&': case '>>': case '<<': case '^': case '|':
        return token.text
      default:
        return null
    }
  }
  if (token.kind === 'word' && (token.upper === 'DIV' || token.upper === 'MOD')) return token.upper
  return null
}

// One `proc_primary`, in the grammar's alternative order: a call with args (any name, reserved
// included), a literal, a variable, a column reference, a name without args, `?`, or a
// parenthesized `proc_additive_expr`. There are no comparison, unary-operator, interval or
// subquery forms here, so anything else declines.
function parseProcPrimary(p: OtherDmlParser): Expr | NoMatch {
  const token = p.current()
  if (!token) return p.fail('unexpected-end', null)

  // (1) proc_func_call_args — tried first, so `IF(1,2,3)` and `VALUES(x)` are plain calls here.
  if (token.kind === 'word' || token.kind === 'qident') {
    const start = p.index
    const named = parseProcFuncName(p)
    if (named === NO_MATCH) return NO_MATCH
    if (isOp(p.current(), '(')) return parseProcCallArgs(p, named as unknown as Expr)
    p.index = start
  }

  // (2) literal (literal_basic / literal_numeric), minus the forms the scanner does not keep.
  if (token.kind === 'word') {
    const literal = parseProcLiteral(p, token)
    if (literal === NO_MATCH) return NO_MATCH
    if (literal !== null) return literal
  }
  if (token.kind === 'number') {
    p.index += 1
    return numericLiteral('', token.parts) as unknown as Expr
  }
  if (isOp(token, '+') || isOp(token, '-')) {
    // The grammar's `number` folds an adjacent sign into the integer part only; a signed
    // leading-dot value is not a literal there, so it declines.
    const num = p.peekAt(1)
    if (num && num.kind === 'number' && num.pos === token.end && num.parts.intDigits !== '') {
      p.index += 2
      return numericLiteral(token.text, num.parts) as unknown as Expr
    }
    return p.fail('proc-literal', num ?? token)
  }
  if (token.kind === 'string') return parseStringRun(p)
  if (token.kind === 'dq') return parseDoubleQuoteRun(p, token)
  if (token.kind === 'lit') {
    // `0b..` has no alternative in the grammar's literal_string (only X'..', b'..' and 0x..).
    if (token.type === 'bit_string' && token.text.charCodeAt(0) === 48) return p.fail('proc-literal', token)
    return parseHexOrBitLiteral(p, token)
  }

  // (3) var_decl — no COLLATE suffix is read here; `@v COLLATE x` is a syntax error in the grammar.
  if (token.kind === 'var') {
    if (isRejectedSystemVariable(token)) return p.fail('system-variable-form', token)
    p.index += 1
    return varNode(token.prefix, token.name, token.members, token.varForm, token.quote) as unknown as Expr
  }

  // (4) column_ref — the grammar's own rule, COLLATE suffix included.
  // (5) proc_fun_call_without_args — only reachable for a reserved bare word, because the
  // column alternative takes every other name first. The saved decline keeps the fallback's
  // decline record clean when the column read declines.
  if (token.kind === 'word' || token.kind === 'qident') {
    const saved = p.decline
    const column = parseColumnRef(p)
    if (column !== NO_MATCH) return column
    p.decline = saved
    if (token.kind === 'word' && RESERVED_WORDS.has(token.upper)) {
      // A reserved word is still a legal qualifier: `table.col_name` is the grammar's column_ref
      // dotted alternative, whose names are read as plain ident_name. parseColumnRef keeps its
      // conservative first-part rule, so the qualified shape is read here.
      if (isOp(p.peekAt(1), '.')) {
        const qualified = parseQualifiedProcColumn(p)
        if (qualified !== NO_MATCH) return qualified
      }
      p.index += 1
      return {
        type: 'function',
        name: { name: [{ type: 'default', value: token.text }] },
        args: null,
      } as unknown as Expr
    }
    return NO_MATCH
  }

  // (6) '?' — the bare marker. The grammar's node is the origin form.
  if (token.kind === 'param') {
    p.index += 1
    return { type: 'origin', value: '?' }
  }

  // (7) ( proc_additive_expr ) — the parentheses flag lands on the operand node itself.
  if (isOp(token, '(')) {
    p.index += 1
    const inner = parseProcAdditive(p)
    if (inner === NO_MATCH) return NO_MATCH
    if (!isOp(p.current(), ')')) return p.fail('call-paren', p.current())
    p.index += 1
    ;(inner as { parentheses?: boolean }).parentheses = true
    return inner
  }

  return p.fail('proc-primary', token)
}

// `literal` forms the word alternatives can start: NULL, TRUE/FALSE, DATE/TIME/TIMESTAMP with one
// literal, the charset introducer and BINARY prefixes, and `N'x'`. The nodes carry no COLLATE
// except where literal_basic's own `ca` part reads one (via the shared string/dq readers).
function parseProcLiteral(p: OtherDmlParser, token: WordToken): Expr | null | NoMatch {
  if (token.upper === 'NULL') {
    p.index += 1
    return { type: 'null', value: null }
  }
  if (token.upper === 'TRUE' || token.upper === 'FALSE') {
    p.index += 1
    return { type: 'bool', value: token.upper === 'TRUE' }
  }
  const next = p.peekAt(1)
  if ((token.upper === 'DATE' || token.upper === 'TIME' || token.upper === 'TIMESTAMP') &&
      (next?.kind === 'string' || next?.kind === 'dq')) {
    p.index += 2
    return { type: token.upper.toLowerCase(), value: next.value } as unknown as Expr
  }
  if (token.upper === 'N' && next?.kind === 'string' && next.pos === token.end) {
    p.index += 2
    return { type: 'natural_string', value: next.value } as unknown as Expr
  }
  // charset_introducer: `_` plus a bare charset name, then one string or double-quoted literal.
  // The prefix keeps the typed spelling, and the string run with its COLLATE suffix follows.
  const text = token.text
  if (text.charCodeAt(0) === 95 && isIntroducerName(text) && (next?.kind === 'string' || next?.kind === 'dq')) {
    p.index += 1
    const node = next.kind === 'string' ? parseStringRun(p) : parseDoubleQuoteRun(p, next)
    if (node === NO_MATCH) return NO_MATCH
    ;(node as { prefix?: string }).prefix = text
    return node
  }
  // literal_basic's second alternative takes the bare BINARY keyword with a lowercased prefix.
  // `_BINARY` never reaches here: the introducer rule above matches it first, as Peggy's order does.
  if (token.upper === 'BINARY' && (next?.kind === 'string' || next?.kind === 'dq')) {
    p.index += 1
    const node = next.kind === 'string' ? parseStringRun(p) : parseDoubleQuoteRun(p, next)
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
  const parts: Array<{ text: string, quoted: boolean }> = []
  for (;;) {
    const part = p.current()
    if (part?.kind === 'word') parts.push({ text: part.text, quoted: false })
    else if (part?.kind === 'qident') parts.push({ text: part.value, quoted: true })
    else return p.fail('column-reference', part ?? null)
    p.index += 1
    if (!isOp(p.current(), '.')) break
    p.index += 1
    if (parts.length === 3) return p.fail('column-reference', p.current())
  }
  if (parts.length < 2) return p.fail('column-reference', p.current())
  if (isWord(p.current(), 'COLLATE')) return p.fail('proc-column-collate', p.current())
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
  if (!isWord(p.current(), 'CALL')) return p.fail('not-call', p.current())
  p.index += 1
  const named = parseProcFuncName(p)
  if (named === NO_MATCH) return NO_MATCH
  let expr: Expr
  if (isOp(p.current(), '(')) {
    const args = parseProcCallArgs(p, named as unknown as Expr)
    if (args === NO_MATCH) return NO_MATCH
    expr = args
  } else {
    p.index += 1
    expr = { type: 'function', name: named, args: null } as unknown as Expr
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  if (!isWord(p.current(), 'TABLE')) return p.fail('not-table', p.current())
  p.index += 1
  // table_name's third alternative is a var_decl, and the table_stmt action reads only the var's
  // own name: it sets `db = null` and `table = name`, dropping the dotted members (wave 2i).
  const lead = p.current()
  let name: { db: string | null, table: string } | NoMatch
  if (lead?.kind === 'var') {
    name = { db: null, table: lead.name }
    p.index += 1
  } else {
    name = parseTableName(p)
  }
  if (name === NO_MATCH) return NO_MATCH
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  if (!isWord(p.current(), 'VALUES') && !isWord(p.current(), 'VALUE')) return p.fail('not-values', p.current())
  p.index += 1
  const rows: ExprListNode[] = []
  for (;;) {
    const rowPrefix = isWord(p.current(), 'ROW') ? 'row' as const : null
    if (rowPrefix !== null) p.index += 1
    const row = parseRow(p)
    if (row === NO_MATCH) return NO_MATCH
    if (row.value.length === 0) return p.fail('values-empty-row', p.current())
    if (rowPrefix !== null) row.prefix = rowPrefix
    rows.push(row)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  const token = p.current()
  if (token?.kind === 'word') {
    p.index += 1
    return { type: 'default', value: token.text }
  }
  if (token?.kind === 'qident') {
    p.index += 1
    return { type: 'backticks_quote_string', value: token.value }
  }
  if (token?.kind === 'string') {
    const raw = p.stream.source.slice(token.pos + 1, token.end - 1)
    if (raw.includes('\'')) return p.fail('load-quoted-text', token)
    p.index += 1
    return { type: 'single_quote_string', value: raw }
  }
  if (token?.kind === 'dq') {
    const raw = p.stream.source.slice(token.pos + 1, token.end - 1)
    if (raw.length === 0 || raw.includes('"')) return p.fail('load-quoted-text', token)
    p.index += 1
    return { type: 'double_quote_string', value: raw }
  }
  return p.fail('load-identifier', token)
}

// `KEYWORD BY ident_without_kw_type` for one FIELDS/ESCAPED sub-clause. The caller has matched
// the keyword; the node carries the constant uppercase prefix the grammar stamps on it.
function parseLoadByValue(p: OtherDmlParser): IdentNode | NoMatch {
  const keyword = p.current() as Token & { upper: string }
  p.index += 1
  if (!isWord(p.current(), 'BY')) return p.fail('load-clause', p.current())
  p.index += 1
  const node = parseIdentWithoutKwType(p)
  if (node === NO_MATCH) return NO_MATCH
  node.prefix = `${keyword.upper} BY`
  return node
}

// `load_data_field`: FIELDS|COLUMNS with the fixed TERMINATED, [OPTIONALLY] ENCLOSED, ESCAPED
// order. A sub-clause keyword that starts a pair must complete it; the grammar's atomic groups
// fail the whole clause otherwise, which lands on the same decline.
function parseLoadDataField(p: OtherDmlParser): LoadDataField | NoMatch | null {
  const keyword = p.current()
  if (keyword?.kind !== 'word' || (keyword.upper !== 'FIELDS' && keyword.upper !== 'COLUMNS')) return null
  p.index += 1
  const field: LoadDataField = { keyword: keyword.text, terminated: null, enclosed: null, escaped: null }
  if (isWord(p.current(), 'TERMINATED')) {
    const value = parseLoadByValue(p)
    if (value === NO_MATCH) return NO_MATCH
    field.terminated = value
  }
  if (isWord(p.current(), 'ENCLOSED') || isWord(p.current(), 'OPTIONALLY')) {
    let optionally = false
    if (isWord(p.current(), 'OPTIONALLY')) {
      if (!isWord(p.peekAt(1), 'ENCLOSED')) return p.fail('load-clause', p.peekAt(1) ?? p.current())
      optionally = true
      p.index += 1
    }
    p.index += 1 // ENCLOSED
    if (!isWord(p.current(), 'BY')) return p.fail('load-clause', p.current())
    p.index += 1
    const node = parseIdentWithoutKwType(p)
    if (node === NO_MATCH) return NO_MATCH
    node.prefix = optionally ? 'OPTIONALLY ENCLOSED BY' : 'ENCLOSED BY'
    field.enclosed = node
  }
  if (isWord(p.current(), 'ESCAPED')) {
    const value = parseLoadByValue(p)
    if (value === NO_MATCH) return NO_MATCH
    field.escaped = value
  }
  return field
}

// `load_data_line_starting`: STARTING|TERMINATED BY value. Null when the next token starts no
// pair. A same-type pair twice is Peggy's thrown error, so it declines here.
function parseLoadLineStarting(p: OtherDmlParser): { key: 'starting' | 'terminated', node: IdentNode } | null | NoMatch {
  const keyword = p.current()
  if (keyword?.kind !== 'word') return null
  if (keyword.upper !== 'STARTING' && keyword.upper !== 'TERMINATED') return null
  const node = parseLoadByValue(p)
  if (node === NO_MATCH) return NO_MATCH
  return { key: keyword.upper.toLowerCase() as 'starting' | 'terminated', node }
}

function parseLoadDataLine(p: OtherDmlParser): LoadDataLine | NoMatch | null {
  const keyword = p.current()
  if (!isWord(keyword, 'LINES')) return null
  p.index += 1
  const line: LoadDataLine = { keyword: keyword.text }
  const first = parseLoadLineStarting(p)
  if (first === NO_MATCH) return NO_MATCH
  if (first !== null) line[first.key] = first.node
  const second = parseLoadLineStarting(p)
  if (second === NO_MATCH) return NO_MATCH
  if (second !== null) {
    if (first !== null && first.key === second.key) return p.fail('load-lines-twice', p.current())
    line[second.key] = second.node
  }
  return line
}

// `IGNORE n LINES|ROWS`: the count is a `literal_numeric` (a sign may touch the digits, and a
// big integer passes through as the bigint node), and the suffix keyword keeps its typed text.
function parseLoadIgnore(p: OtherDmlParser): { count: Expr, suffix: string } | NoMatch | null {
  if (!isWord(p.current(), 'IGNORE')) return null
  p.index += 1
  const countToken = p.current()
  let count: Expr | null = null
  if (countToken?.kind === 'number') {
    p.index += 1
    count = numericLiteral('', countToken.parts) as unknown as Expr
  } else if (isOp(countToken, '+') || isOp(countToken, '-')) {
    const num = p.peekAt(1)
    if (num && num.kind === 'number' && num.pos === countToken.end && num.parts.intDigits !== '') {
      p.index += 2
      count = numericLiteral(countToken.text, num.parts) as unknown as Expr
    }
  }
  if (count === null) return p.fail('load-ignore-count', p.current())
  const suffix = p.current()
  if (suffix?.kind !== 'word' || (suffix.upper !== 'LINES' && suffix.upper !== 'ROWS')) {
    return p.fail('load-ignore-suffix', p.current())
  }
  p.index += 1
  return { count, suffix: suffix.text }
}

// `column_clause` at the LOAD DATA position. The first item may also be the bare `ALL`/`*`
// wildcard head; every other item is a `column_list_item`, which the shared select-item reader
// builds with identical nodes and column-list entries. Subquery items depend on the alias map the
// grammar rewrites the list with, so they decline.
function parseLoadColumnClause(p: OtherDmlParser): LoadColumnItem[] | null | NoMatch {
  const items: LoadColumnItem[] = []
  let index = 0
  for (;;) {
    const token = p.current()
    if (index === 0 && isWord(token, 'ALL')) {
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
    if (!isOp(p.current(), ',')) break
    p.index += 1
    index += 1
  }
  if (p.dmlSawSubquery) return p.fail('load-column-subquery', p.current())
  return items
}

// One `set_item` of the LOAD DATA SET list. The grammar's qualifier is a free ident, so the
// update reader's name and table checks are satisfied by the item's own names.
function parseLoadSetItem(p: OtherDmlParser): SetItem | NoMatch {
  const first = p.current()
  const names: string[] = []
  const tables: string[] = []
  const nameOf = (token: Token | undefined): string | null => {
    if (token?.kind === 'word') return token.text
    if (token?.kind === 'qident') return token.value
    return null
  }
  if (first && (first.kind === 'word' || first.kind === 'qident') && isOp(p.peekAt(1), '.')) {
    const firstName = nameOf(first)
    if (isOp(p.peekAt(3), '.')) {
      const middle = nameOf(p.peekAt(2))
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
  p.columnList.length = s.columnCount
  p.outerColumnEntries = s.outerColumns
  p.outerQualifiedEntries = s.outerQualified
  p.dmlSubqueryTables.length = s.subTables
  p.dmlSawSubquery = s.sawSubquery
}

// The whole `load_data_stmt`. The clause order is the grammar's fixed sequence; file paths are
// read as data only — the reader never touches the filesystem.
function parseLoadDataStatement(p: OtherDmlParser): LoadDataParse | NoMatch {
  if (!isWord(p.current(), 'LOAD')) return p.fail('not-load', p.current())
  p.index += 1
  if (!isWord(p.current(), 'DATA')) return p.fail('load-data', p.current())
  p.index += 1
  let mode: string | null = null
  let local: string | null = null
  const modeToken = p.current()
  if (modeToken?.kind === 'word' && (modeToken.upper === 'LOW_PRIORITY' || modeToken.upper === 'CONCURRENT')) {
    mode = modeToken.text
    p.index += 1
  }
  const localToken = p.current()
  if (isWord(localToken, 'LOCAL')) {
    local = localToken.text
    p.index += 1
  }
  if (!isWord(p.current(), 'INFILE')) return p.fail('load-infile', p.current())
  p.index += 1
  const file = parseIdentWithoutKwType(p)
  if (file === NO_MATCH) return NO_MATCH
  let replaceIgnore: 'insert' | 'replace' | null = null
  const riToken = p.current()
  if (isWord(riToken, 'INSERT') || isWord(riToken, 'REPLACE')) {
    replaceIgnore = riToken.upper === 'INSERT' ? 'insert' : 'replace'
    p.index += 1
  }
  if (!isWord(p.current(), 'INTO')) return p.fail('load-into', p.current())
  p.index += 1
  if (!isWord(p.current(), 'TABLE')) return p.fail('load-into', p.current())
  p.index += 1
  const table = parseTableName(p)
  if (table === NO_MATCH) return NO_MATCH
  const partition = parsePartitionList(p)
  if (partition === NO_MATCH) return NO_MATCH
  let characterSet: [string, string[], IdentNode] | null = null
  if (isWord(p.current(), 'CHARACTER') && isWord(p.peekAt(1), 'SET')) {
    const setToken = p.peekAt(1) as Token & { end: number }
    p.index += 2
    const valueToken = p.current()
    const value = parseIdentWithoutKwType(p)
    if (value === NO_MATCH) return NO_MATCH
    // `__` between the keyword and the value: the grammar keeps every whitespace character in
    // the array. A comment in the gap yields a nested match array, so it declines.
    let gapOk = true
    const gap = p.stream.source.slice(setToken.end, valueToken ? valueToken.pos : p.stream.source.length)
    for (let i = 0; i < gap.length; i += 1) {
      if (!isSpace(gap.charCodeAt(i))) { gapOk = false; break }
    }
    if (!gapOk || valueToken === undefined) return p.fail('load-charset-gap', valueToken ?? null)
    characterSet = ['CHARACTER SET', gap.split(''), value]
  }
  const fields = parseLoadDataField(p)
  if (fields === NO_MATCH) return NO_MATCH
  const lines = parseLoadDataLine(p)
  if (lines === NO_MATCH) return NO_MATCH
  const ignore = parseLoadIgnore(p)
  if (ignore === NO_MATCH) return NO_MATCH
  let column: LoadColumnItem[] | null = null
  if (!isWord(p.current(), 'PARTITION')) {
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
  if (isWord(p.current(), 'SET')) {
    p.index += 1
    const list: SetItem[] = []
    for (;;) {
      const item = parseLoadSetItem(p)
      if (item === NO_MATCH) return NO_MATCH
      list.push(item)
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
    set = list
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
