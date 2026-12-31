import { NO_MATCH, varNode } from './ast'
import type { Expr, ExprResult, NoMatch, VarNode } from './ast'
import { ParseContext } from './context'
import { TokenStream } from './tokens'
import type { StreamMode } from './tokens'
import {
  C_ASSIGN, C_BEGIN, C_COMMIT, C_COMMA, C_CONSISTENT, C_DEFAULT, C_DOT, C_DQ, C_EQ, C_EOF,
  C_FAIL, C_GLOBAL, C_LOCAL, C_OFF, C_ON, C_ONLY, C_PERSIST, C_PERSIST_ONLY, C_READ, C_RELEASE,
  C_SAVEPOINT, C_SESSION, C_SET, C_STR, C_TO, C_USE, C_VAR, C_WITH, C_WORK, C_WORD, CODE_IS_WORD,
} from './codes'
import type { DeclineInfo, VariableToken } from './scanner'
import { identAtIndex } from './insert'
import { parseExpression, isRejectedSystemVariable } from './expressions'
import { parseDmlSubquery } from './select'

// Statements that are not SELECT and have a small fixed shape:
//   USE db
//   SET [GLOBAL | SESSION | LOCAL | PERSIST | PERSIST_ONLY] var (=|:=) expr [, var (=|:=) expr]*
//   START TRANSACTION [READ ONLY | READ WRITE | WITH CONSISTENT SNAPSHOT [, ...]]
//   BEGIN [WORK]
//   COMMIT | ROLLBACK [WORK] [TO [SAVEPOINT] name]
//
// The output matches the Peggy grammar. Peggy echoes the typed text for the scope, the WORK
// and TRANSACTION keywords, and the COMMIT and ROLLBACK action. It always returns 'begin' and
// 'start' as literal lowercase text, and it normalizes the transaction mode text.
//
// A `@name` or `@@name` target is a var token, and its left side has the var node shape that
// Peggy builds. `@@scope.name` takes the scope word as the name and the rest as members, as Peggy does.
//
// Both assignment symbols are read: `=` gives symbol '=' and `:=` gives symbol ':=', as Peggy's
// set_stmt_assign does (`KW_ASSIGN / KW_ASSIGIN_EQUAL`).
// Declines: ON, OFF and DEFAULT values after a `@` target, a dotted or
// quoted plain SET name, the SET forms NAMES, CHARACTER SET, TRANSACTION, PASSWORD and ROLE, a
// trailing `;`, and a READ ONLY mixed with a READ WRITE.

// v2 stream reads (port-ddl, patterns per bench-results/port-ef): predicate reads via
// p.codeAt/code/peekCode, declines via p.failAt, var payloads via stream.varAt (never a
// materialized token). The five SET scopes, ON/OFF/DEFAULT, READ/ONLY/WITH/CONSISTENT, WORK, TO,
// SAVEPOINT, BEGIN/COMMIT/RELEASE/USE/SET are dedicated; TRANSACTION, ROLLBACK, START and WRITE
// overflow the codebook (wordmap.mts), so they are C_WORD + upperAt compares — intended.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

export interface UseParse {
  tableList: string[]
  columnList: string[]
  ast: { type: 'use', db: string }
}

export type SetScope = 'GLOBAL' | 'SESSION' | 'LOCAL' | 'PERSIST' | 'PERSIST_ONLY'

// A SET target: a var node. A bare name has prefix null, and a @ or @@ target has the var prefix.
// A digit-initial var target carries Peggy's `quoted: null` key, so the shape is the shared VarNode.
export type SetVar = VarNode

export interface SetAssign {
  type: 'assign'
  left: SetVar
  symbol: '=' | ':='
  right: Expr
}

// Peggy sets the scope as an own property of the assignment array, so the array carries it.
export type SetAssignList = SetAssign[] & { keyword: SetScope | null }

export interface SetParse {
  tableList: string[]
  columnList: string[]
  ast: { type: 'set', keyword: SetScope | null, expr: SetAssignList }
}

export interface TransactionMode {
  type: 'origin'
  value: 'read only' | 'read write' | 'with consistent snapshot'
}

export type TransactionExpr =
  | { action: { type: 'origin', value: 'start' }, keyword: string, modes: TransactionMode[] | null }
  | { action: { type: 'origin', value: 'begin' }, keyword: string | null }
  | { action: { type: 'origin', value: string }, keyword: string | null, savepoint: string | null }
  // Standalone SAVEPOINT / RELEASE SAVEPOINT. This node has no `keyword` key at all (the grammar
  // returns a two-key object for these two alternatives).
  | { action: { type: 'origin', value: 'savepoint' | 'release' }, savepoint: string }

export interface TransactionParse {
  tableList: never[]
  columnList: never[]
  ast: { type: 'transaction', expr: TransactionExpr }
}

class MiscParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSubquery(): ExprResult {
    return parseDmlSubquery(this)
  }
}

// Runs one parse over a fresh stream. A scan failure that the parser did not reach still
// declines, as it does in update.ts.
function runMisc<T>(
  input: string,
  parse: (p: MiscParser) => T | NoMatch,
  mode: StreamMode = null,
): T | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input, mode)
  const parser = new MiscParser(stream)
  const result = parse(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}

// USE db. The name follows the same rules as a table name: a bare non-reserved word or a
// backtick identifier.
function parseUseStatement(p: MiscParser): UseParse | NoMatch {
  if (p.code() !== C_USE) return p.failAt('not-use', p.index)
  p.index += 1
  const db = identAtIndex(p, p.index)
  if (db === NO_MATCH) return NO_MATCH
  p.index += 1
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return {
    tableList: [`use::${db}::null`],
    columnList: p.columnList,
    ast: { type: 'use', db },
  }
}

export function parseUseText(input: string): UseParse | { decline: DeclineInfo | null } {
  return runMisc(input, parseUseStatement)
}

// Words that start other SET forms in Peggy. Declining them keeps those forms on the grammar.
const SET_OTHER_FORMS: ReadonlySet<string> = new Set([
  'NAMES', 'CHARACTER', 'CHARSET', 'TRANSACTION', 'PASSWORD', 'ROLE', 'DEFAULT',
])

// The five scope words are all dedicated codes, so the old word-kind gate is implied.
function setScopeOfCode(code: number): SetScope | null {
  switch (code) {
    case C_GLOBAL: return 'GLOBAL'
    case C_SESSION: return 'SESSION'
    case C_LOCAL: return 'LOCAL'
    case C_PERSIST: return 'PERSIST'
    case C_PERSIST_ONLY: return 'PERSIST_ONLY'
    default: return null
  }
}

// A plain variable name. Peggy reads the name as ident_name, so reserved words are accepted.
// A name that starts with NAMES or CHARSET and is longer also declines: Peggy splits it there.
function parseSetName(p: MiscParser): string | NoMatch {
  const code = p.code()
  if (CODE_IS_WORD[code] !== 1) return p.failAt('set-name', p.index)
  const upper = p.stream.upperAt(p.index)
  if (SET_OTHER_FORMS.has(upper) || upper.startsWith('NAMES') || upper.startsWith('CHARSET')) {
    return p.failAt('set-form', p.index)
  }
  const text = p.stream.textAt(p.index)
  p.index += 1
  return text
}

// The value of a SET assignment. ON, OFF and DEFAULT are values only when nothing else follows
// them in the item, so `ON + 1` still goes through the expression parser (and then declines).
// ON and OFF give a bool node, as Peggy does. DEFAULT gives an origin node with the text 'default'.
// A user variable target (@x) takes an expression only, so ON and OFF decline there, as Peggy does.
// The value rule is the same for both symbols: `SET x := ON` gives the bool node (grammar
// set_stmt_sys_value), while `SET @x := ON` declines, as `SET @x = ON` does.
function parseSetValue(p: MiscParser, userVariable: boolean): ExprResult {
  const code = p.code()
  const isSetWord = code === C_ON || code === C_OFF || code === C_DEFAULT
  if (!isSetWord) return p.parseExpr()
  if (userVariable && code !== C_DEFAULT) return p.failAt('set-value', p.index)
  const nextCode = p.peekCode(1)
  if (nextCode !== C_EOF && nextCode !== C_FAIL && nextCode !== C_COMMA) return p.failAt('set-value', p.index)
  p.index += 1
  // Kept dead word-class guard from the old `token?.kind !== 'word'` re-test: the dedicated codes
  // above make it unreachable, but it stays as a table read so the decline text remains identical.
  if (CODE_IS_WORD[code] !== 1) return p.failAt('set-value', p.index - 1)
  if (code === C_DEFAULT) return { type: 'origin', value: 'default' }
  return { type: 'bool', value: code === C_ON }
}

// `name = expr`, `name := expr`, `@name = expr` or `@name := expr`. Peggy's set_stmt_assign takes
// `KW_ASSIGN / KW_ASSIGIN_EQUAL` (':=' or '=') for both the system-variable and the user-variable
// alternative, and records the typed symbol on the assign node.
// MySQL rejects a `@` or `@@` target after a scope keyword, and an `@@` target that the
// expression parser also declines.
function parseSetAssign(p: MiscParser, scope: SetScope | null): SetAssign | NoMatch {
  const code = p.code()
  let left: SetVar
  if (code === C_VAR) {
    if (scope !== null) return p.failAt('set-scope-variable', p.index)
    // The var fields arrive from the stream's lazy decode, never a materialized token (port-dml
    // feeds the same exported wrappers this way).
    const v = p.stream.varAt(p.index)
    if (isRejectedSystemVariable(v as unknown as VariableToken)) return p.failAt('system-variable-form', p.index)
    p.index += 1
    left = varNode(v.prefix, v.name, v.members, v.varForm, v.quote)
  } else {
    const name = parseSetName(p)
    if (name === NO_MATCH) return NO_MATCH
    if (p.code() === C_DOT) return p.failAt('set-qualifier', p.index)
    left = { type: 'var', name, members: [], prefix: null }
  }
  let symbol: SetAssign['symbol'] = '='
  if (p.code() === C_ASSIGN) symbol = ':='
  else if (p.code() !== C_EQ) return p.failAt('set-form', p.index)
  p.index += 1
  const value = parseSetValue(p, left.prefix === '@')
  if (value === NO_MATCH) return NO_MATCH
  return {
    type: 'assign',
    left,
    symbol,
    right: value,
  }
}

// A leading scope word is always a scope, as in Peggy, so `SET session = 1` declines
// instead of parsing `session` as a variable name.
function parseSetStatement(p: MiscParser): SetParse | NoMatch {
  if (p.code() !== C_SET) return p.failAt('not-set', p.index)
  p.index += 1
  const scope = setScopeOfCode(p.code())
  if (scope !== null) p.index += 1
  const items: SetAssign[] = []
  for (;;) {
    const item = parseSetAssign(p, scope)
    if (item === NO_MATCH) return NO_MATCH
    items.push(item)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return {
    tableList: [...p.dmlSubqueryTables],
    columnList: p.columnList,
    ast: { type: 'set', keyword: scope, expr: Object.assign(items, { keyword: scope }) },
  }
}

export function parseSetText(input: string): SetParse | { decline: DeclineInfo | null } {
  return runMisc(input, parseSetStatement, 'set-name')
}

// One START TRANSACTION mode. The mode text is normalized, as Peggy does.
function parseTransactionMode(p: MiscParser): TransactionMode | NoMatch {
  const code = p.code()
  if (code === C_READ) {
    const nextCode = p.peekCode(1)
    if (nextCode === C_ONLY) {
      p.index += 2
      return { type: 'origin', value: 'read only' }
    }
    // WRITE overflows the codebook (g2): generic word + memoized upper, one slice.
    if (nextCode === C_WORD && p.stream.upperAt(p.index + 1) === 'WRITE') {
      p.index += 2
      return { type: 'origin', value: 'read write' }
    }
    return p.failAt('transaction-mode', p.index + 1)
  }
  // SNAPSHOT overflows the codebook (g2) as well.
  if (code === C_WITH && p.peekCode(1) === C_CONSISTENT && p.peekCode(2) === C_WORD &&
    p.stream.upperAt(p.index + 2) === 'SNAPSHOT') {
    p.index += 3
    return { type: 'origin', value: 'with consistent snapshot' }
  }
  return p.failAt('transaction-mode', p.index)
}

// A comma-separated mode list. Peggy throws when it mixes READ ONLY and READ WRITE, so that
// case declines.
function parseTransactionModes(p: MiscParser): TransactionMode[] | NoMatch {
  const modes: TransactionMode[] = []
  for (;;) {
    const mode = parseTransactionMode(p)
    if (mode === NO_MATCH) return NO_MATCH
    modes.push(mode)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  const access = new Set(modes.map(mode => mode.value).filter(value => value.startsWith('read ')))
  if (access.size > 1) return p.fail('transaction-mode-conflict', null)
  return modes
}

// START TRANSACTION [modes]. A bare START declines.
function parseStartTransaction(p: MiscParser): TransactionParse | NoMatch {
  // TRANSACTION overflows the codebook (g2); the keyword echo is its memoized upper.
  const code = p.code()
  if (code !== C_WORD || p.stream.upperAt(p.index) !== 'TRANSACTION') return p.failAt('start-form', p.index)
  const keywordUpper = p.stream.upperAt(p.index)
  p.index += 1
  let modes: TransactionMode[] | null = null
  const first = p.code()
  if (first === C_READ || first === C_WITH) {
    const parsed = parseTransactionModes(p)
    if (parsed === NO_MATCH) return NO_MATCH
    modes = parsed
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: 'start' }, keyword: keywordUpper, modes } },
  }
}

// BEGIN [WORK]. The action is always the lowercase literal 'begin'.
function parseBegin(p: MiscParser): TransactionParse | NoMatch {
  p.index += 1
  let keyword: string | null = null
  if (p.code() === C_WORK) {
    keyword = p.stream.upperAt(p.index)
    p.index += 1
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: 'begin' }, keyword } },
  }
}

// COMMIT or ROLLBACK, with optional WORK and an optional TO [SAVEPOINT] name. The action keeps
// the typed text. `actionIndex` is the COMMIT/ROLLBACK ordinal, captured before the increment.
function parseEnd(p: MiscParser, actionIndex: number): TransactionParse | NoMatch {
  p.index += 1
  let keyword: string | null = null
  if (p.code() === C_WORK) {
    keyword = p.stream.upperAt(p.index)
    p.index += 1
  }
  let savepoint: string | null = null
  if (p.code() === C_TO) {
    p.index += 1
    if (p.code() === C_SAVEPOINT) p.index += 1
    // A savepoint name that starts with SAVEPOINT and is longer declines. Peggy splits it there,
    // so `savepoint1` is a syntax error and `savepoint_foo` gives the name `_foo`. The old test
    // matched ANY word kind, so the exact C_SAVEPOINT code counts here too — keep the class test.
    const firstCode = p.code()
    if (CODE_IS_WORD[firstCode] === 1 && p.stream.upperAt(p.index).startsWith('SAVEPOINT')) return p.failAt('savepoint-name', p.index)
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    savepoint = name
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: p.stream.textAt(actionIndex) }, keyword, savepoint } },
  }
}

// Standalone `SAVEPOINT name` and `RELEASE SAVEPOINT name` (wave 2i). The node omits the `keyword`
// key the COMMIT/ROLLBACK form always writes. The name is transaction_stmt's `ident`: a bare
// non-reserved word, a backtick name, or a single/double-quoted name with no quote character and no
// escape inside (Peggy's [^"]+/[^']+ content classes). `SAVEPOINT 1` and `RELEASE x` decline here
// and fail in the grammar too.
function parseSavepoint(p: MiscParser, release: boolean): TransactionParse | NoMatch {
  p.index += 1
  if (release) {
    if (p.code() !== C_SAVEPOINT) return p.failAt('release-form', p.index)
    p.index += 1
  }
  const code = p.code()
  let name: string | NoMatch
  const stream = p.stream
  if (code === C_STR) {
    // The scanner only assigns C_STR to a `'`-initial string, so the old `text === "'"+value+"'"`
    // check (grammar content-class round-trip) still has to run: it declines values that absorbed
    // doubled-quote or escape decoding.
    const text = stream.textAt(p.index)
    const value = stream.valueAt(p.index)
    name = text === `'${value}'` && value.length > 0 && !value.includes("'") ? value : p.failAt('savepoint-name', p.index)
  } else if (code === C_DQ) {
    const text = stream.textAt(p.index)
    const value = stream.valueAt(p.index)
    name = text === `"${value}"` && value.length > 0 && !value.includes('"') ? value : p.failAt('savepoint-name', p.index)
  } else {
    name = identAtIndex(p, p.index)
  }
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: release ? 'release' : 'savepoint' }, savepoint: name } },
  }
}

function parseTransactionStatement(p: MiscParser): TransactionParse | NoMatch {
  const code = p.code()
  if (code === C_BEGIN) return parseBegin(p)
  // ROLLBACK overflows the codebook (g2).
  if (code === C_COMMIT || (code === C_WORD && p.stream.upperAt(p.index) === 'ROLLBACK')) return parseEnd(p, p.index)
  if (code === C_SAVEPOINT) return parseSavepoint(p, false)
  if (code === C_RELEASE) return parseSavepoint(p, true)
  // START overflows the codebook (g2).
  if (code === C_WORD && p.stream.upperAt(p.index) === 'START') {
    p.index += 1
    return parseStartTransaction(p)
  }
  return p.failAt('not-transaction', p.index)
}

export function parseTransactionText(input: string): TransactionParse | { decline: DeclineInfo | null } {
  return runMisc(input, parseTransactionStatement)
}
