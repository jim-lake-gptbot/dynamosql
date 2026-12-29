import { NO_MATCH, varNode } from './ast'
import type { Expr, ExprResult, NoMatch, VarNode } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import type { StreamMode } from './tokens'
import type { DeclineInfo, Token } from './scanner'
import { identAt } from './insert'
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
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}

// USE db. The name follows the same rules as a table name: a bare non-reserved word or a
// backtick identifier.
function parseUseStatement(p: MiscParser): UseParse | NoMatch {
  if (!isWord(p.current(), 'USE')) return p.fail('not-use', p.current())
  p.index += 1
  const db = identAt(p, p.current())
  if (db === NO_MATCH) return NO_MATCH
  p.index += 1
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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

function setScopeOf(token: Token | undefined): SetScope | null {
  if (token?.kind !== 'word') return null
  switch (token.upper) {
    case 'GLOBAL': return 'GLOBAL'
    case 'SESSION': return 'SESSION'
    case 'LOCAL': return 'LOCAL'
    case 'PERSIST': return 'PERSIST'
    case 'PERSIST_ONLY': return 'PERSIST_ONLY'
    default: return null
  }
}

// A plain variable name. Peggy reads the name as ident_name, so reserved words are accepted.
// A name that starts with NAMES or CHARSET and is longer also declines: Peggy splits it there.
function parseSetName(p: MiscParser): string | NoMatch {
  const token = p.current()
  if (token?.kind !== 'word') return p.fail('set-name', token)
  if (SET_OTHER_FORMS.has(token.upper) || token.upper.startsWith('NAMES') || token.upper.startsWith('CHARSET')) {
    return p.fail('set-form', token)
  }
  p.index += 1
  return token.text
}

// The value of a SET assignment. ON, OFF and DEFAULT are values only when nothing else follows
// them in the item, so `ON + 1` still goes through the expression parser (and then declines).
// ON and OFF give a bool node, as Peggy does. DEFAULT gives an origin node with the text 'default'.
// A user variable target (@x) takes an expression only, so ON and OFF decline there, as Peggy does.
// The value rule is the same for both symbols: `SET x := ON` gives the bool node (grammar
// set_stmt_sys_value), while `SET @x := ON` declines, as `SET @x = ON` does.
function parseSetValue(p: MiscParser, userVariable: boolean): ExprResult {
  const token = p.current()
  const isSetWord = isWord(token, 'ON') || isWord(token, 'OFF') || isWord(token, 'DEFAULT')
  if (!isSetWord) return p.parseExpr()
  if (userVariable && !isWord(token, 'DEFAULT')) return p.fail('set-value', token)
  const next = p.peekAt(1)
  if (next !== undefined && !isOp(next, ',')) return p.fail('set-value', token)
  p.index += 1
  if (token?.kind !== 'word') return p.fail('set-value', token)
  if (token.upper === 'DEFAULT') return { type: 'origin', value: 'default' }
  return { type: 'bool', value: token.upper === 'ON' }
}

// `name = expr`, `name := expr`, `@name = expr` or `@name := expr`. Peggy's set_stmt_assign takes
// `KW_ASSIGN / KW_ASSIGIN_EQUAL` (':=' or '=') for both the system-variable and the user-variable
// alternative, and records the typed symbol on the assign node.
// MySQL rejects a `@` or `@@` target after a scope keyword, and an `@@` target that the
// expression parser also declines.
function parseSetAssign(p: MiscParser, scope: SetScope | null): SetAssign | NoMatch {
  const token = p.current()
  let left: SetVar
  if (token?.kind === 'var') {
    if (scope !== null) return p.fail('set-scope-variable', token)
    if (isRejectedSystemVariable(token)) return p.fail('system-variable-form', token)
    p.index += 1
    left = varNode(token.prefix, token.name, token.members, token.varForm, token.quote)
  } else {
    const name = parseSetName(p)
    if (name === NO_MATCH) return NO_MATCH
    if (isOp(p.current(), '.')) return p.fail('set-qualifier', p.current())
    left = { type: 'var', name, members: [], prefix: null }
  }
  let symbol: SetAssign['symbol'] = '='
  if (isOp(p.current(), ':=')) symbol = ':='
  else if (!isOp(p.current(), '=')) return p.fail('set-form', p.current())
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
  if (!isWord(p.current(), 'SET')) return p.fail('not-set', p.current())
  p.index += 1
  const scope = setScopeOf(p.current())
  if (scope !== null) p.index += 1
  const items: SetAssign[] = []
  for (;;) {
    const item = parseSetAssign(p, scope)
    if (item === NO_MATCH) return NO_MATCH
    items.push(item)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  const token = p.current()
  if (isWord(token, 'READ')) {
    const next = p.peekAt(1)
    if (isWord(next, 'ONLY')) {
      p.index += 2
      return { type: 'origin', value: 'read only' }
    }
    if (isWord(next, 'WRITE')) {
      p.index += 2
      return { type: 'origin', value: 'read write' }
    }
    return p.fail('transaction-mode', next)
  }
  if (isWord(token, 'WITH') && isWord(p.peekAt(1), 'CONSISTENT') && isWord(p.peekAt(2), 'SNAPSHOT')) {
    p.index += 3
    return { type: 'origin', value: 'with consistent snapshot' }
  }
  return p.fail('transaction-mode', token)
}

// A comma-separated mode list. Peggy throws when it mixes READ ONLY and READ WRITE, so that
// case declines.
function parseTransactionModes(p: MiscParser): TransactionMode[] | NoMatch {
  const modes: TransactionMode[] = []
  for (;;) {
    const mode = parseTransactionMode(p)
    if (mode === NO_MATCH) return NO_MATCH
    modes.push(mode)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  const access = new Set(modes.map(mode => mode.value).filter(value => value.startsWith('read ')))
  if (access.size > 1) return p.fail('transaction-mode-conflict', null)
  return modes
}

// START TRANSACTION [modes]. A bare START declines.
function parseStartTransaction(p: MiscParser): TransactionParse | NoMatch {
  const keyword = p.current()
  if (!isWord(keyword, 'TRANSACTION')) return p.fail('start-form', keyword)
  p.index += 1
  let modes: TransactionMode[] | null = null
  const first = p.current()
  if (isWord(first, 'READ') || isWord(first, 'WITH')) {
    const parsed = parseTransactionModes(p)
    if (parsed === NO_MATCH) return NO_MATCH
    modes = parsed
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: 'start' }, keyword: keyword.upper, modes } },
  }
}

// BEGIN [WORK]. The action is always the lowercase literal 'begin'.
function parseBegin(p: MiscParser): TransactionParse | NoMatch {
  p.index += 1
  let keyword: string | null = null
  const work = p.current()
  if (isWord(work, 'WORK')) {
    keyword = work.upper
    p.index += 1
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: 'begin' }, keyword } },
  }
}

// COMMIT or ROLLBACK, with optional WORK and an optional TO [SAVEPOINT] name. The action keeps
// the typed text.
function parseEnd(p: MiscParser, action: Token): TransactionParse | NoMatch {
  p.index += 1
  let keyword: string | null = null
  const work = p.current()
  if (isWord(work, 'WORK')) {
    keyword = work.upper
    p.index += 1
  }
  let savepoint: string | null = null
  if (isWord(p.current(), 'TO')) {
    p.index += 1
    if (isWord(p.current(), 'SAVEPOINT')) p.index += 1
    // A savepoint name that starts with SAVEPOINT and is longer declines. Peggy splits it there,
    // so `savepoint1` is a syntax error and `savepoint_foo` gives the name `_foo`.
    const first = p.current()
    if (first?.kind === 'word' && first.upper.startsWith('SAVEPOINT')) return p.fail('savepoint-name', first)
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    savepoint = name
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: action.text }, keyword, savepoint } },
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
    if (!isWord(p.current(), 'SAVEPOINT')) return p.fail('release-form', p.current())
    p.index += 1
  }
  const token = p.current()
  let name: string | NoMatch
  if (token?.kind === 'string') {
    name = token.text === `'${token.value}'` && token.value.length > 0 && !token.value.includes("'")
      ? token.value
      : p.fail('savepoint-name', token)
  } else if (token?.kind === 'dq') {
    name = token.text === `"${token.value}"` && token.value.length > 0 && !token.value.includes('"')
      ? token.value
      : p.fail('savepoint-name', token)
  } else {
    name = identAt(p, token)
  }
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return {
    tableList: [],
    columnList: [],
    ast: { type: 'transaction', expr: { action: { type: 'origin', value: release ? 'release' : 'savepoint' }, savepoint: name } },
  }
}

function parseTransactionStatement(p: MiscParser): TransactionParse | NoMatch {
  const token = p.current()
  if (isWord(token, 'BEGIN')) return parseBegin(p)
  if ((isWord(token, 'COMMIT') || isWord(token, 'ROLLBACK')) && token) return parseEnd(p, token)
  if (isWord(token, 'SAVEPOINT')) return parseSavepoint(p, false)
  if (isWord(token, 'RELEASE')) return parseSavepoint(p, true)
  if (isWord(token, 'START')) {
    p.index += 1
    return parseStartTransaction(p)
  }
  return p.fail('not-transaction', token)
}

export function parseTransactionText(input: string): TransactionParse | { decline: DeclineInfo | null } {
  return runMisc(input, parseTransactionStatement)
}
