import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { CollateNode, Expr, ExprResult, NoMatch } from './ast'
import type { ParseContext } from './context'
import {
  CODE_IS_WORD, CODE_UPPER,
  C_AGAINST, C_ALL, C_ARRAY, C_AS, C_ASCII, C_BINARY, C_BIT, C_BYTE, C_CASE, C_CHARSET, C_CHARACTER, C_COLLATE, C_COMMA,
  C_DASH, C_DEFAULT, C_DISTINCT, C_DIV, C_DOT, C_DQ, C_ELSE, C_EMPTY, C_END, C_EOF, C_ERROR, C_FAIL, C_FOR, C_FROM,
  C_FALSE, C_HEX, C_IN, C_INTEGER, C_INTERVAL, C_LP, C_MOD, C_NULL, C_NUM, C_ON, C_OVER, C_PARAM, C_PERCENT, C_PLUS, C_PRECISION,
  C_QIDENT, C_RP, C_RETURNING, C_SET, C_SLASH, C_STAR, C_STR, C_TRUE, C_UNICODE, C_USING, C_VAR, C_WHEN, C_WORD,
} from './codes'
import { SIMPLE_FUNCTIONS, CAST_TARGETS, INTERVAL_UNITS, DATE_INTERVAL_FUNCTIONS } from './constants'
import { WINDOW_FUNCTIONS, parseOverClause } from './window'
import { parseOrderByClause } from './orderby'
import { numericLiteral } from './number'
import { parseCollateSuffix } from './collate'
import type { DeclineInfo } from './scanner'

// — v2 stream reads for this ported module (bench-results/design/token-stream-v1.md §Grammar
// consumption). Predicate reads go to codeAt/upperAt/isReservedAt; payload reads (name spelling,
// literal value, numeric parts, var fields) go to the lazy textAt/valueAt/partsAt/varAt accessors.
// The name-index-taking exported signatures (parseFunction & friends) replaced WordToken params:
// only expressions.ts calls them, always with the current word token, so the index is p.index.

// window.ts startsWithOver over the stream: word class + OVER-prefixed upper. C_OVER covers the
// exact spelling; only a generic C_WORD can be a longer OVER-prefixed word (no dedicated word
// starts with OVER), so the slice runs only there.
function startsWithOverAt(p: ParseContext, index: number): boolean {
  const code = index === p.index ? p.code() : p.stream.codeAt(index)
  return code === C_OVER || (code === C_WORD && p.stream.upperAt(index).startsWith('OVER'))
}

// Function-call forms: the generic function list, aggregates, CAST, CASE and INTERVAL.
// Each takes the per-call context. Expressions inside the call go through p.parseExpr(),
// so this module does not import expressions.ts.

// Generic function call. Names in SIMPLE_FUNCTIONS are accepted, and any other bare non-reserved
// name reaches the grammar's final generic branch (func_call's proc_func_name alternative,
// pegjs/mysql.pegjs:5886) with the same node shape, so it is accepted here too. Names with another
// grammar branch are refused: the special parsers (TRIM, POSITION, EXTRACT, CONVERT, GROUP_CONCAT,
// JSON_VALUE, TIMESTAMPDIFF, CHAR, UTC, aggregates) are routed before this function by the caller,
// and GENERIC_DENY mirrors the grammar's own guard list (reservedFunctionName at :372 plus the
// scalar_func/GET_FORMAT branches) for names no earlier route claims. PASSWORD is not a reserved
// word in the scanner table but IS a reserved function name, so it must stay in this list.
// The DATE_ADD family takes its INTERVAL second argument through parseDateIntervalFunction.
// valuesCall admits VALUES(col) in an ODKU or SET value, where VALUES is not reserved. Its
// arguments parse like any other function call.
const GENERIC_DENY: ReadonlySet<string> = new Set([
  'LOCALTIME', 'LOCALTIMESTAMP', 'GET_FORMAT',
  'AVG', 'SUM', 'COUNT', 'CONVERT', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG', 'MAX', 'MIN',
  'GROUP_CONCAT', 'STD', 'VARIANCE', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP',
  'CURRENT_USER', 'USER', 'SESSION_USER', 'SYSTEM_USER', 'PASSWORD',
])

export function parseFunction(p: ParseContext, nameIndex: number, valuesCall = false): ExprResult {
  const stream = p.stream
  const upper = stream.upperAt(nameIndex)
  if (DATE_INTERVAL_FUNCTIONS.has(upper)) return parseDateIntervalFunction(p, nameIndex)
  if (upper === 'CHAR' && !valuesCall) return parseCharFunction(p, nameIndex)
  if (SESSION_USER_FUNCTIONS.has(upper) && !valuesCall) return parseSessionUserCall(p, nameIndex)
  if (!valuesCall && upper === 'SUBSTRING') {
    const substringCall = tryParseSubstringCall(p, nameIndex)
    if (substringCall !== null) return substringCall
  }

  const windowOnly = WINDOW_FUNCTIONS.has(upper)
  if (!valuesCall && !windowOnly && !SIMPLE_FUNCTIONS.has(upper)) {
    // proc_func_name starts from ident_name, so a reserved word is not a generic name, and the
    // grammar's guard drops the reserved-function and date-interval names listed above.
    if (stream.isReservedAt(nameIndex) || GENERIC_DENY.has(upper)) return p.failAt('function', nameIndex)
    if (stream.codeAt(nameIndex + 1) !== C_LP) return p.failAt('function', nameIndex)
  }
  return parseSimpleCall(p, nameIndex)
}

// Test-only probe counter. Incremented once each time the unified SUBSTRING site in
// tryParseSubstringCall parses a call's first argument. difftest/substring-complexity.mts
// requires the count to grow linearly with SUBSTRING nesting depth: re-parsing the first
// argument per form would double it per level. Nothing in the parser reads this value.
export const fastProbe = { substringFirstArg: 0 }

// SUBSTRING(str FROM pos [FOR len]) and SUBSTRING(str, pos [, len]) — the grammar's
// substring_func_clause (pegjs/mysql.pegjs:5820) and the generic func_call branch for the comma
// form. The first argument is parsed exactly once here, at the shared site fastProbe counts; the
// delimiter (comma, FROM, or the closing paren) then picks the form. A shape the special FROM form
// does not build — the comma form, the single-argument form, and every non-FROM tail — is the
// generic call form, and it is produced by REUSING the already-parsed first argument
// (genericCallTail) rather than by rewinding and re-parsing the whole call.
//
// Rewinding-and-reparsing was the source of an exponential blowup: when the leaf of a nested
// SUBSTRING forces a decline (for example a reserved word like GROUPING, which only has meaning
// under WITH ROLLUP and which the fast path declines), the inner subtree was re-parsed once per
// nesting level on the way back out, costing 2^depth visits. Parsing the first argument once and
// reusing it makes the shared site linear in depth even across a declining leaf, and a first-argument
// parse failure is returned as NO_MATCH directly (no re-entry) because the generic path would parse
// the same first argument and decline identically.
//
// The FROM form's node keys follow the grammar action: the name is the fixed lowercase origin
// 'substring', the separator is the string ' FROM ' without a FOR part, or the fixed-uppercase
// origin pair [FROM, FOR] with one. Both forms attach the shared jsonb_expr COLLATE suffix as the
// node's final key, the same single slot the comma form gets through finishSimpleCall; the FROM
// form reads no OVER, because the grammar's clause hardcodes over null. On any FROM-form mismatch
// the decline is handed to genericCallTail with the index restored to just after the first
// argument and p.decline restored to its entry value, so the reported first decline is the same the
// generic re-parse produced (the FROM token is neither a comma nor a closing paren), preserving the
// generic path as the decline authority without re-parsing the first-argument subtree.
function tryParseSubstringCall(p: ParseContext, nameIndex: number): ExprResult | null {
  const start = p.index
  const hadDecline = p.decline
  p.index += 2 // SUBSTRING (
  fastProbe.substringFirstArg += 1

  // SUBSTRING() with no arguments: the shared first-argument site has nothing parsed, so hand the
  // empty call to the generic path. There is no nested subtree to re-parse, so delegating is linear.
  if (p.code() === C_RP) {
    p.index = start
    p.decline = hadDecline
    return null
  }
  const str = p.parseExpr()
  if (str === NO_MATCH) {
    // The first argument did not parse. The generic path would call p.parseExpr on the very same
    // token and decline identically, and its argument guard would reject a row here too, so the
    // decline already recorded at this parse is the correct first decline. Return NO_MATCH without
    // rewinding and re-entering: parseFunction sees a non-null result and stops, so a failing leaf
    // does not re-parse each enclosing SUBSTRING's inner subtree.
    p.index = start
    return NO_MATCH
  }
  if (p.code() === C_FROM) {
    return tryParseSubstringFromForm(p, nameIndex, str, start, hadDecline)
  }
  // Comma form, single-argument form, and any non-FROM tail: the generic call form built from the
  // already-parsed first argument. p.decline is restored to its entry value first, exactly as the
  // old failToGeneric rewind did, so the generic tail re-derives the same decline for malformed
  // shapes (or a row first argument) instead of inheriting a decline from a recovered speculative
  // parse inside the first argument.
  p.decline = hadDecline
  return genericCallTail(p, nameIndex, str, start + 2)
}

// The generic call tail with the first argument `first` already parsed and the index sitting just
// after it. This reproduces parseArgList + finishSimpleCall for `name(first [, arg]...)` without
// re-parsing `first`: the row-constructor guard parseArg applies to the first argument, the
// comma-separated remaining arguments (parsed fresh, as the generic path does), then the shared
// closing-paren / OVER / COLLATE tail. It is shared by the SUBSTRING site and the ADDDATE/SUBDATE
// rewind in parseDateIntervalFunction, both of which otherwise rewound and re-parsed `first` through
// parseSimpleCall. `firstTokIndex` is the index of `first`'s first token, used as the decline
// position for the first-argument row guard.
function genericCallTail(
  p: ParseContext,
  nameIndex: number,
  first: Expr,
  firstTokIndex: number,
): ExprResult {
  const node = first as unknown as { type: string, parentheses?: boolean }
  if (node.type === 'expr_list' && node.parentheses === true) return p.failAt('function-row-argument', firstTokIndex)
  const args: Expr[] = [first]
  while (p.code() === C_COMMA) {
    p.index += 1
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg as Expr)
  }
  return finishSimpleCall(p, nameIndex, args)
}

// The FROM form, entered with `str` parsed and the FROM token current. Shares the closing-paren and
// COLLATE-suffix handling shape with the generic call tail, but the grammar's substring node
// hardcodes over null, so no OVER clause is read. A mismatch hands the call to genericCallTail
// (reusing `str`) with the index restored to the FROM token and the decline restored to `hadDecline`,
// which is what the pre-reuse rewind-then-reparse produced.
function tryParseSubstringFromForm(
  p: ParseContext,
  nameIndex: number,
  str: Expr,
  start: number,
  hadDecline: DeclineInfo | null,
): ExprResult {
  const fromIndex = p.index // the FROM token, immediately after `str`
  const toGeneric = (): ExprResult => {
    p.index = fromIndex
    p.decline = hadDecline
    return genericCallTail(p, nameIndex, str, start + 2)
  }
  p.index += 1 // FROM
  const pos = p.parseExpr()
  if (pos === NO_MATCH) return toGeneric()
  const args: Expr[] = [str, pos as Expr]
  let separator: unknown = ' FROM '
  if (p.code() === C_FOR) {
    p.index += 1
    const len = p.parseExpr()
    if (len === NO_MATCH) return toGeneric()
    args.push(len as Expr)
    separator = [
      { type: 'origin', value: 'FROM' },
      { type: 'origin', value: 'FOR' },
    ]
  }
  if (p.code() !== C_RP) return toGeneric()
  p.index += 1
  // A COLLATE suffix lands after `separator`, as jsonb_expr attaches it. Anything the shared suffix
  // reader declines falls back to the generic tail (which sees the FROM token and declines there),
  // keeping the generic path the decline authority for malformed text after the clause.
  const collate = parseCollateSuffix(p)
  if (collate === NO_MATCH) return toGeneric()
  return {
    type: 'function',
    name: { name: [{ type: 'origin', value: 'substring' }] },
    args: { type: 'expr_list', value: args },
    over: null,
    separator,
    ...(collate === null ? {} : { collate }),
  } as unknown as Expr
}

// USER(), CURRENT_USER(), SESSION_USER() and SYSTEM_USER() with empty parentheses. Peggy names
// them in upper case whatever the input spelling. Arguments, OVER and COLLATE decline.
const SESSION_USER_FUNCTIONS: ReadonlySet<string> = new Set(['USER', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER'])

function parseSessionUserCall(p: ParseContext, nameIndex: number): ExprResult {
  const stream = p.stream
  if (stream.codeAt(nameIndex + 1) !== C_LP || stream.codeAt(nameIndex + 2) !== C_RP) return p.failAt('function', nameIndex)
  p.index += 3
  if (startsWithOverAt(p, p.index) || p.code() === C_COLLATE) return p.failAt('function', p.index)
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: stream.upperAt(nameIndex) }] },
    args: { type: 'expr_list', value: [] },
    over: null,
  } as unknown as Expr
}

// `NOT (args)` as a primary. Peggy parses it as a generic function named NOT, keeping the input
// spelling, with OVER and COLLATE allowed after it. The caller has checked that `(` follows.
export function parseNotCall(p: ParseContext, nameIndex: number): ExprResult {
  return parseSimpleCall(p, nameIndex)
}

// The argument list, OVER and the node for a generic call. The caller has checked the name.
function parseSimpleCall(p: ParseContext, nameIndex: number): ExprResult {
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  return finishSimpleCall(p, nameIndex, args)
}

// The call tail after the argument list is read: closing parenthesis, optional OVER, then the
// COLLATE suffix that sits on the function node after `over`, as Peggy places it. A COLLATE after
// an OVER clause is not probed, so it declines. Shared with the SUBSTRING comma form.
function finishSimpleCall(p: ParseContext, nameIndex: number, args: Expr[]): ExprResult {
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // A window-only name is a function only with OVER. Without it, Peggy's output is not reproduced.
  // WINDOW_FUNCTIONS holds no dedicated word, so the C_WORD gate skips the slice for those names.
  if (p.stream.codeAt(nameIndex) === C_WORD && WINDOW_FUNCTIONS.has(p.stream.upperAt(nameIndex)) && over === null) return p.failAt('function', nameIndex)
  const collate = parseCollateSuffix(p)
  if (collate === NO_MATCH) return NO_MATCH
  if (collate !== null && over !== null) return p.failAt('collate', p.index)
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: p.stream.textAt(nameIndex) }] },
    args : { type: 'expr_list', value: args },
    over,
    ...(collate === null ? {} : { collate }),
  } as unknown as Expr
}

// The comma-separated expressions between a call's parentheses. Stops before the closing parenthesis.
// A row constructor argument, such as CONCAT((a, b)), declines. Peggy splits it into separate
// arguments, and the fast path does not reproduce that split.
function parseArgList(p: ParseContext): Expr[] | NoMatch {
  const args: Expr[] = []
  if (p.code() === C_RP) return args
  const first = parseArg(p)
  if (first === NO_MATCH) return NO_MATCH
  args.push(first)
  while (p.code() === C_COMMA) {
    p.index += 1
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg)
  }
  return args
}

// One argument expression. Rejects a parenthesized row (expr_list with parentheses true).
function parseArg(p: ParseContext): Expr | NoMatch {
  const startIndex = p.index
  const arg = p.parseExpr()
  if (arg === NO_MATCH) return NO_MATCH
  const node = arg as unknown as { type: string, parentheses?: boolean }
  if (node.type === 'expr_list' && node.parentheses === true) return p.failAt('function-row-argument', startIndex)
  return arg
}

// CHAR(n [, n] [USING cs]). The USING charset applies to the last argument only. Peggy puts it on
// that argument as `suffix: 'USING <CHARSET>'` with the charset uppercased. USING after any other
// argument declines, and so does a charset that is missing or a reserved word. The grammar rule
// assigns onto `l.value[last]` whatever expr_list produced, so any argument type can carry the
// suffix; the same node keys stay untouched. The USING form has no over_partition in the grammar
// (`over: null` is hardcoded), so it does not consume a following OVER.
function parseCharFunction(p: ParseContext, nameIndex: number): ExprResult {
  const stream = p.stream
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  // The Peggy rule for CHAR(... USING cs) hardcodes the name 'CHAR', so only the USING form
  // uses the uppercase name. The plain call keeps the input spelling.
  let usingForm = false
  if (p.code() === C_USING) {
    const csIndex = p.index + 1
    const csCode = stream.codeAt(csIndex)
    if (csCode === C_EOF || csCode === C_FAIL) return p.failAt('char-charset', p.index)
    if (CODE_IS_WORD[csCode] !== 1 || stream.isReservedAt(csIndex)) return p.failAt('char-charset', csIndex)
    if (stream.codeAt(p.index + 2) !== C_RP || args.length === 0) return p.failAt('char-charset', p.index)
    const last = args[args.length - 1]
    args[args.length - 1] = { ...last, suffix: 'USING ' + stream.upperAt(csIndex) } as unknown as Expr
    p.index += 2
    usingForm = true
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (usingForm) {
    // A COLLATE suffix lands on the CHAR(... USING cs) node, as jsonb_expr attaches it.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: stream.upperAt(nameIndex) }] },
      args: { type: 'expr_list', value: args },
      over: null,
      ...(suffix === null ? {} : { collate: suffix }),
    } as unknown as Expr
  }
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the function node; a COLLATE after an OVER declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.failAt('collate', p.index)
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: stream.textAt(nameIndex) }] },
    args: { type: 'expr_list', value: args },
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// DEFAULT(col). Same shape as a function call, with the name type `default` and the input spelling.
// Only the call form is handled. DEFAULT without parentheses declines at the reserved-word check.
export function parseDefaultFunction(p: ParseContext, nameIndex: number): ExprResult {
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the function node; a COLLATE after an OVER declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.failAt('collate', p.index)
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: p.stream.textAt(nameIndex) }] },
    args: { type: 'expr_list', value: args },
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// DEFAULT(col) and the UTC_DATE, UTC_TIME and UTC_TIMESTAMP functions. Peggy's name node has type
// `origin` for the UTC names, uppercased, and type `default` for DEFAULT, keeping the input spelling.
// Without parentheses, UTC_* gives a node with no `args` key, and it must not be followed by OVER.
// A call with OVER declines. Only the plain call shape is handled here.
export const UTC_FUNCTIONS: ReadonlySet<string> = new Set(['UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP'])

// CURRENT_DATE, CURRENT_TIME, CURRENT_TIMESTAMP, LOCALTIME and LOCALTIMESTAMP. Peggy names them
// like the UTC functions when there are no parentheses, but with a `default` name node when there
// are parentheses.
export const CURRENT_TIME_FUNCTIONS: ReadonlySet<string> = new Set([
  'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP',
])

export function parseUtcFunction(p: ParseContext, nameIndex: number): ExprResult {
  return parseNiladicCall(p, nameIndex, 'origin', true)
}

export function parseCurrentTimeFunction(p: ParseContext, nameIndex: number): ExprResult {
  return parseNiladicCall(p, nameIndex, 'default', false)
}

// `parenNameType` is the Peggy name type used when the call has parentheses. `bareHasArgsKey`
// says whether the bare form carries an own `args: undefined` key. Peggy keeps that key for the
// UTC functions and drops it for CURRENT_*, LOCALTIME and LOCALTIMESTAMP.
function parseNiladicCall(
  p: ParseContext,
  nameIndex: number,
  parenNameType: 'origin' | 'default',
  bareHasArgsKey: boolean,
): ExprResult {
  const stream = p.stream
  const name = { name: [{ type: 'origin', value: stream.upperAt(nameIndex) }] }
  if (stream.codeAt(nameIndex + 1) !== C_LP) {
    if (stream.codeAt(nameIndex + 1) === C_OVER) return p.failAt('function', nameIndex + 1)
    p.index += 1
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    const bare = bareHasArgsKey ? { type: 'function', name, args: undefined, over: null } : { type: 'function', name, over: null }
    return (suffix === null ? bare : { ...bare, collate: suffix }) as unknown as Expr
  }
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  if (over !== null) return p.failAt('function', nameIndex)
  // jsonb_expr reads the COLLATE suffix into the parenthesized call node.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type: 'function',
    name: { name: [{ type: parenNameType, value: stream.upperAt(nameIndex) }] },
    args: { type: 'expr_list', value: args },
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// date_interval_func_call: DATE_ADD, DATE_SUB, ADDDATE or SUBDATE with two arguments, where
// the second is a bare INTERVAL expression. Any other second argument declines, and so does
// OVER. The name keeps the spelling it has in the input, as Peggy does.
function parseDateIntervalFunction(p: ParseContext, nameIndex: number): ExprResult {
  const stream = p.stream
  const start = p.index
  p.index += 2
  const first = p.parseExpr()
  if (first === NO_MATCH) return NO_MATCH
  if (p.code() !== C_COMMA) return p.failAt('unexpected-token', p.index)
  const commaIndex = p.index // the comma that follows the first argument
  p.index += 1
  if (p.code() !== C_INTERVAL) {
    // ADDDATE and SUBDATE take any second argument in Peggy and build a plain function call.
    // DATE_ADD and DATE_SUB throw on one, so those decline. The call is rebuilt from the ALREADY
    // parsed first argument (genericCallTail) instead of rewinding to `start` and re-running
    // parseSimpleCall, which re-parsed the whole first-argument subtree and made nested ADDDATE /
    // SUBDATE calls cost 2^depth visits (measured). Rewinding to the comma and running the shared
    // generic tail yields the identical node and the identical first-argument row-guard decline.
    const nameUpper = stream.upperAt(nameIndex)
    if (nameUpper !== 'ADDDATE' && nameUpper !== 'SUBDATE') return p.failAt('date-interval-argument', p.index)
    p.index = commaIndex
    return genericCallTail(p, nameIndex, first, start + 2)
  }
  const interval = parseIntervalExpr(p)
  if (interval === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (startsWithOverAt(p, p.index)) return p.failAt('window', p.index)
  // A COLLATE suffix lands on the date-interval call node, as jsonb_expr attaches it.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: stream.textAt(nameIndex) }] },
    args : { type: 'expr_list', value: [first, interval] },
    over : null,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// interval_expr: INTERVAL expr unit. The unit must be one of INTERVAL_UNITS, in any casing.
// Peggy's unit aliases (W, WK, WEEKS, DAYS) and quoted units decline. The stored unit is
// lowercase, as Peggy stores it. An INTERVAL inside the value expr declines.
export function parseIntervalExpr(p: ParseContext): ExprResult {
  const stream = p.stream
  p.index += 1
  const valueStart = p.index
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  for (let i = valueStart; i < p.index; i += 1) {
    if (stream.codeAt(i) === C_INTERVAL) return p.failAt('interval-nested', i)
  }
  const unitIndex = p.index
  const unitCode = stream.codeAt(unitIndex)
  if (CODE_IS_WORD[unitCode] !== 1 || !INTERVAL_UNITS.has(stream.upperAt(unitIndex))) return p.failAt('interval-unit', unitIndex)
  p.index += 1
  return { type: 'interval', expr: value, unit: stream.upperAt(unitIndex).toLowerCase() } as unknown as Expr
}

// aggr_fun_count / aggr_fun_smma for COUNT, SUM, AVG, MIN and MAX. COUNT(*) gives a star node.
// Otherwise the argument is one expression, optionally after DISTINCT. A comma list, an empty
// argument, GROUP_CONCAT's extras, and OVER decline.
export function parseAggregate(p: ParseContext, nameIndex: number): ExprResult {
  p.index += 2
  const name = p.stream.upperAt(nameIndex)
  if (name === 'COUNT' && p.code() === C_STAR) {
    p.index += 1
    if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
    p.index += 1
    const starOver = parseOverClause(p)
    if (starOver === NO_MATCH) return NO_MATCH
    // jsonb_expr reads a COLLATE suffix into the aggr node; after an OVER it declines.
    const starSuffix = parseCollateSuffix(p)
    if (starSuffix === NO_MATCH) return NO_MATCH
    if (starSuffix !== null && starOver !== null) return p.failAt('collate', p.index)
    return {
      type: 'aggr_func',
      name,
      args: { expr: { type: 'star', value: '*' } },
      over: starOver,
      ...(starSuffix === null ? {} : { collate: starSuffix }),
    } as unknown as Expr
  }
  // count_only_arg. DISTINCT takes a comma list; `COUNT(a, b)` without it is a grammar error.
  // ALL is a COUNT-only form: `COUNT(ALL *)` lands on the plain star node without a distinct key,
  // and `COUNT(ALL expr)` keeps `distinct: null`. The plain-expression alternative (which may read
  // `ALL (...)` as the generic function call of that name) is tried first, so an ALL directly
  // before a parenthesis is left to the expression path instead of being consumed here.
  let distinct: 'DISTINCT' | null = null
  if (p.code() === C_DISTINCT) {
    distinct = 'DISTINCT'
    p.index += 1
  } else if (name === 'COUNT' && p.code() === C_ALL && p.peekCode(1) !== C_LP) {
    p.index += 1
    if (p.code() === C_STAR) {
      p.index += 1
      if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
      p.index += 1
      const allStarOver = parseOverClause(p)
      if (allStarOver === NO_MATCH) return NO_MATCH
      const allStarSuffix = parseCollateSuffix(p)
      if (allStarSuffix === NO_MATCH) return NO_MATCH
      if (allStarSuffix !== null && allStarOver !== null) return p.failAt('collate', p.index)
      return {
        type: 'aggr_func',
        name,
        args: { expr: { type: 'star', value: '*' } },
        over: allStarOver,
        ...(allStarSuffix === null ? {} : { collate: allStarSuffix }),
      } as unknown as Expr
    }
  }
  let expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  // A bare or qualified unquoted * never reaches this point, because parseColumnRef needs a word or
  // backtick part. A backtick `*` column is valid in COUNT, so only a wildcard node declines here.
  if (expr.type === 'column_ref' && expr.column === '*' && expr.quoted_star !== true) return NO_MATCH
  // DISTINCT takes a comma list (the COUNT rule drops the plain-list guard when DISTINCT is set).
  // SUM, AVG, MIN and MAX take one expression, and `COUNT(a, b)` without DISTINCT is a grammar
  // error, so the comma declines there.
  if (name === 'COUNT' && distinct !== null && p.code() === C_COMMA) {
    const value: Expr[] = [expr]
    while (p.code() === C_COMMA) {
      p.index += 1
      const next = p.parseExpr()
      if (next === NO_MATCH) return NO_MATCH
      value.push(next)
    }
    expr = { type: 'expr_list', value } as unknown as Expr
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the aggr node after `over`; after an OVER it declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.failAt('collate', p.index)
  // COUNT keeps the orderby and separator keys that its grammar rule always sets. SUM, AVG,
  // MIN and MAX do not have them.
  const args = name === 'COUNT'
    ? { distinct, expr, orderby: null, separator: null }
    : (distinct ? { distinct, expr } : { expr })
  return {
    type: 'aggr_func',
    name,
    args,
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// aggr_fun_stat for BIT_OR, BIT_AND and BIT_XOR, and aggr_fun_json for JSON_ARRAYAGG and
// JSON_OBJECTAGG. A BIT form takes an optional DISTINCT and one expression. JSON_ARRAYAGG takes
// one expression and JSON_OBJECTAGG takes two, with no DISTINCT. Star arguments, comma lists in
// the BIT forms, other argument counts, and any other shape decline. The name is upper case, as
// Peggy stores it. Each form may end with OVER.
export function parseStatAggregate(p: ParseContext, nameIndex: number): ExprResult {
  p.index += 2
  const name = p.stream.upperAt(nameIndex)
  const isJson = name === 'JSON_ARRAYAGG' || name === 'JSON_OBJECTAGG'
  let distinct: 'DISTINCT' | null = null
  if (p.code() === C_DISTINCT) {
    if (isJson) return p.failAt('aggregate-argument', p.index)
    distinct = 'DISTINCT'
    p.index += 1
  }
  const first = p.parseExpr()
  if (first === NO_MATCH) return NO_MATCH
  let args: Record<string, unknown>
  if (name === 'JSON_OBJECTAGG') {
    if (p.code() !== C_COMMA) return p.failAt('unexpected-token', p.index)
    p.index += 1
    const second = p.parseExpr()
    if (second === NO_MATCH) return NO_MATCH
    args = { expr: { type: 'expr_list', value: [first, second] } }
  } else if (distinct) {
    args = { distinct, expr: first }
  } else {
    args = { expr: first }
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the aggr node after `over`; after an OVER it declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.failAt('collate', p.index)
  return {
    type: 'aggr_func',
    name,
    args,
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// GROUP_CONCAT(... ) from aggr_fun_count. Shape: [DISTINCT] expr [, expr ...] [ORDER BY items]
// [[SEPARATOR] 'str' | "str"], then the closing paren and an optional OVER clause. count_arg takes
// one or_and_where_expr, and the shared expr reads a comma list as an unparenthesized expr_list,
// so a plain multi-argument list is modeled by joining the entries into one. The keyword keeps the
// casing the statement used, or null when it is omitted. Only a plain string or double-quoted
// separator is accepted. `*`, a missing separator value after SEPARATOR, and any other separator
// literal decline.
export function parseGroupConcat(p: ParseContext): ExprResult {
  const stream = p.stream
  p.index += 2
  let distinct: 'DISTINCT' | null = null
  if (p.code() === C_DISTINCT) {
    distinct = 'DISTINCT'
    p.index += 1
  }
  let expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  if (p.code() === C_COMMA) {
    const value: Expr[] = [expr]
    while (p.code() === C_COMMA) {
      p.index += 1
      const next = p.parseExpr()
      if (next === NO_MATCH) return NO_MATCH
      value.push(next)
    }
    expr = { type: 'expr_list', value } as unknown as Expr
  }
  const orderby = parseOrderByClause(p)
  if (orderby === NO_MATCH) return NO_MATCH
  let separator: Record<string, unknown> | null = null
  let keyword: string | null = null
  // SEPARATOR is a generic word code, so the upper compare is the membership test (one slice).
  if (p.code() === C_WORD && stream.upperAt(p.index) === 'SEPARATOR') {
    keyword = stream.textAt(p.index)
    p.index += 1
  }
  const litIndex = p.index
  const litCode = stream.codeAt(litIndex)
  if (litCode === C_STR || litCode === C_DQ) {
    const type = litCode === C_STR ? 'single_quote_string' : 'double_quote_string'
    separator = { keyword, value: { type, value: stream.valueAt(litIndex) } }
    p.index += 1
  } else if (keyword !== null) {
    return p.failAt('group-concat-separator', litIndex)
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the aggr node after `over`; after an OVER it declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.failAt('collate', p.index)
  const args = { distinct, expr, orderby, separator }
  return {
    type: 'aggr_func',
    name: 'GROUP_CONCAT',
    args,
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// cast_expr for CHAR, SIGNED, UNSIGNED, DECIMAL, DATE, DATETIME, DOUBLE, TIME and JSON. DECIMAL(p[,s]),
// CHAR(n), TIME(n) and DATETIME(n) take plain integer lengths, and DATETIME(n) stops at 6. SIGNED INTEGER and UNSIGNED INTEGER give the bare type name
// in the grammar's node. DOUBLE PRECISION gives the DOUBLE node. Any other target, a charset,
// binary or ASCII suffix, or an array suffix declines.
export function parseCast(p: ParseContext): ExprResult {
  const node = parseCastBody(p)
  if (node === NO_MATCH) return NO_MATCH
  // Peggy puts a COLLATE suffix on the cast node as a direct `collate` key, after `target`.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return suffix === null ? node : ({ ...(node as object), collate: suffix } as unknown as Expr)
}

function parseCastBody(p: ParseContext): ExprResult {
  const stream = p.stream
  p.index += 2
  const expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  if (p.code() !== C_AS) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const typeIndex = p.index
  const typeCode = stream.codeAt(typeIndex)
  if (CODE_IS_WORD[typeCode] !== 1 || !CAST_TARGETS.has(stream.upperAt(typeIndex))) {
    return p.failAt('cast-target', typeIndex)
  }
  p.index += 1
  let dataType = stream.upperAt(typeIndex)
  if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && p.code() === C_INTEGER) {
    p.index += 1
  }
  // DOUBLE PRECISION is the same node as DOUBLE in Peggy's output.
  if (dataType === 'DOUBLE' && p.code() === C_PRECISION) p.index += 1
  // Length and scale. Only DECIMAL(p[,s]), CHAR(n), TIME(n), DATETIME(n), BINARY(n) and FLOAT(n) are handled, with plain unsigned integers.
  let length: number | null = null
  let scale: number | null = null
  if (p.code() === C_LP) {
    if (dataType !== 'DECIMAL' && dataType !== 'DEC' && dataType !== 'CHAR' && dataType !== 'NCHAR' && dataType !== 'TIME'
      && dataType !== 'DATETIME' && dataType !== 'BINARY' && dataType !== 'FLOAT') {
      return p.failAt('cast-target', p.index)
    }
    const parsedLength = plainLengthAt(p, p.index + 1)
    if (parsedLength === null) return p.failAt('cast-target', p.index)
    // DATETIME(n) takes a fractional precision from 0 to 6. MySQL rejects 7 and above.
    if (dataType === 'DATETIME' && parsedLength.value > 6) return p.failAt('cast-target', p.index + 1)
    // BINARY(n) takes n up to 4294967295. MySQL rejects 4294967296 and above (error 1439).
    if (dataType === 'BINARY' && parsedLength.value > 4294967295) return p.failAt('cast-target', p.index + 1)
    length = parsedLength.value
    p.index += 2
    if ((dataType === 'CHAR' || dataType === 'NCHAR' || dataType === 'TIME' || dataType === 'DATETIME' || dataType === 'BINARY' || dataType === 'FLOAT')
      && p.code() !== C_RP) {
      return p.failAt('cast-target', p.index)
    }
    if ((dataType === 'DECIMAL' || dataType === 'DEC') && p.code() === C_COMMA) {
      const parsedScale = plainLengthAt(p, p.index + 1)
      if (parsedScale === null) return p.failAt('cast-target', p.index)
      scale = parsedScale.value
      p.index += 2
    }
    if (p.code() !== C_RP) return p.failAt('cast-target', p.index)
    p.index += 1
  }
  // A charset clause follows CHAR only, as MySQL 8.4 accepts it. Other targets decline.
  let charset: Array<Record<string, unknown>> | null = null
  if (dataType === 'CHAR' && (p.code() === C_CHARSET || (p.code() === C_CHARACTER && p.peekCode(1) === C_SET))) {
    const parsed = parseCastCharset(p)
    if (parsed === NO_MATCH) return NO_MATCH
    charset = parsed
  }
  // CHAR takes one text suffix, ASCII, UNICODE or BINARY, after its optional length. Peggy keeps the
  // upper-case word as an origin token in the suffix list. All three spellings carry dedicated
  // codes, so the code test stands for the whole old chain and CODE_UPPER holds the upper spelling.
  let textSuffix: string | null = null
  const suffixCode = p.code()
  if (charset === null && dataType === 'CHAR' && (suffixCode === C_ASCII || suffixCode === C_UNICODE || suffixCode === C_BINARY)) {
    textSuffix = CODE_UPPER[suffixCode] as string
    p.index += 1
  }
  // CHAR BYTE and CHAR(n) BYTE mean BINARY (cast_char_byte_target), any length allowed.
  let byteForm = false
  if (charset === null && textSuffix === null && dataType === 'CHAR' && p.code() === C_BYTE) {
    byteForm = true
    p.index += 1
  }
  if (charset === null && (p.code() === C_CHARACTER || p.code() === C_CHARSET
    || p.code() === C_BINARY || p.code() === C_ASCII || p.code() === C_UNICODE)) {
    return p.failAt('cast-target', p.index)
  }
  // cast_target: any base target takes a trailing ARRAY (the multi-valued index cast). CONVERT
  // does not: it uses cast_target_base directly, so the ARRAY check lives here only.
  const arraySuffix = p.code() === C_ARRAY
  if (arraySuffix) p.index += 1
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  // DECIMAL and DEC take a precision up to 65 and a scale up to 30 and at most the precision. MySQL rejects the rest.
  if ((dataType === 'DECIMAL' || dataType === 'DEC') && length !== null && !convertSizeInRange('DECIMAL', length, scale)) {
    return p.failAt('cast-target', typeIndex)
  }
  let target: Record<string, unknown>
  if (charset !== null) target = { dataType: length === null ? 'CHAR' : `CHAR(${length})`, suffix: charset }
  else if (textSuffix !== null) target = { dataType: length === null ? 'CHAR' : `CHAR(${length})`, suffix: [{ type: 'origin', value: textSuffix }] }
  else if (byteForm) target = { dataType: 'BINARY', length: length === null ? 1 : length, parentheses: true, suffix: [] }
  else if (dataType === 'DOUBLE') target = { dataType, suffix: [] }
  else if (dataType === 'DECIMAL' || dataType === 'DEC') {
    // DECIMAL's grammar node always has a suffix key, empty when there is no suffix.
    target = length === null ? { dataType, suffix: [] } : { dataType, length, scale, parentheses: true, suffix: [] }
  } else if (dataType === 'TIME') {
    // TIME's grammar node always has a suffix key, null in both forms.
    target = length === null ? { dataType, suffix: null } : { dataType, length, parentheses: true, suffix: null }
  } else if (dataType === 'DATETIME' && length !== null) {
    target = { dataType, length, parentheses: true, suffix: [] }
  } else if (dataType === 'REAL') {
    // BINARY, FLOAT and REAL take a suffix key in Peggy's node; bare BINARY and YEAR do not.
    target = { dataType, suffix: [] }
  } else if (dataType === 'FLOAT') {
    target = length === null ? { dataType, suffix: [] } : { dataType, length, scale: null, parentheses: true, suffix: [] }
  } else if (dataType === 'BINARY' && length !== null) {
    target = { dataType, length, parentheses: true, suffix: [] }
  } else if ((dataType === 'CHAR' || dataType === 'NCHAR') && length !== null) {
    target = { dataType, length, parentheses: true, suffix: null }
  } else target = { dataType }
  if (arraySuffix) target.array_suffix = true
  return castNode(expr, [target])
}

// Unsigned integer token of digits only, with no sign, dot or exponent. Leading zeros are
// allowed, as Peggy reads them. The value must stay within the safe integer range. The parts are
// the number's payload, read through the stream (never the bridge).
function plainLengthAt(p: ParseContext, index: number): { value: number } | null {
  if (p.stream.codeAt(index) !== C_NUM) return null
  const { intDigits, dot, exp, fracDigits } = p.stream.partsAt(index)
  if (dot || exp || fracDigits || intDigits === '' || !/^[0-9]+$/.test(intDigits)) return null
  const value = Number(intDigits)
  if (!Number.isSafeInteger(value)) return null
  return { value }
}

// fulltext_search: MATCH (col[, col]...) AGAINST (expr [search_modifier]). The AGAINST operand is a
// single string, double-quoted string or `?`. Peggy's expr is a general expression, but a
// wider operand declines here so IN and WITH cannot be read as operators. The modifiers are the
// four forms MySQL 8.4 accepts, with words upper-cased and joined by one space, as Peggy stores them.
const MATCH_MODES: ReadonlyArray<string> = [
  'IN NATURAL LANGUAGE MODE', 'IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION',
  'IN BOOLEAN MODE', 'WITH QUERY EXPANSION',
]
const MATCH_MODE_WORDS: ReadonlySet<string> = new Set(['IN', 'NATURAL', 'LANGUAGE', 'MODE', 'BOOLEAN', 'WITH', 'QUERY', 'EXPANSION'])

export function parseMatch(p: ParseContext): ExprResult {
  const stream = p.stream
  p.index += 2
  const columns: Expr[] = []
  for (;;) {
    const column = p.parseExpr()
    if (column === NO_MATCH) return NO_MATCH
    if (column.type !== 'column_ref' || column.column === '*' || (column.collate !== undefined && column.collate !== null)) {
      return p.failAt('match-column', p.index)
    }
    columns.push(column)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (p.code() !== C_AGAINST || p.peekCode(1) !== C_LP) return p.failAt('unexpected-token', p.index)
  p.index += 2
  const operandIndex = p.index
  const operandCode = stream.codeAt(operandIndex)
  const afterCode = stream.codeAt(operandIndex + 1)
  let expr: Expr
  if (operandCode === C_STR && afterCode !== C_STR) {
    expr = { type: 'single_quote_string', value: stream.valueAt(operandIndex) } as unknown as Expr
  } else if (operandCode === C_DQ && afterCode !== C_DQ) {
    expr = { type: 'double_quote_string', value: stream.valueAt(operandIndex) } as unknown as Expr
  } else if (operandCode === C_PARAM && afterCode !== C_PARAM) {
    expr = { type: 'origin', value: '?' } as unknown as Expr
  } else {
    return p.failAt('match-operand', operandIndex)
  }
  p.index += 1
  if (p.code() === C_COLLATE) return p.failAt('match-operand', p.index)
  let mode: { type: 'origin', value: string } | null = null
  if (p.code() !== C_RP) {
    const words: string[] = []
    for (let i = 0; ; i += 1) {
      const tokenCode = stream.codeAt(p.index + i)
      if (CODE_IS_WORD[tokenCode] !== 1 || !MATCH_MODE_WORDS.has(stream.upperAt(p.index + i))) break
      words.push(stream.upperAt(p.index + i))
    }
    const text = words.join(' ')
    if (!MATCH_MODES.includes(text)) return p.failAt('match-mode', p.index)
    p.index += words.length
    mode = { type: 'origin', value: text }
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  // A COLLATE suffix lands on the fulltext node, as jsonb_expr attaches it. A bare MATCH column
  // in the select list is different: the grammar's column_list_item commits to the fulltext branch
  // there, so the tail collate belongs to the statement slot, not the node. parseItem in select.ts
  // rewinds this suffix when it is exactly that bare form.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = { against: 'against', columns, expr, match: 'match', mode, type: 'fulltext_search', as: null } as unknown as Expr
  return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
}

// A charset name: a bare word, a single-quoted or a double-quoted string.
function parseCastCharset(p: ParseContext): Array<Record<string, unknown>> | NoMatch {
  const stream = p.stream
  const origin = p.code() === C_CHARSET ? 'CHARSET' : 'CHARACTER SET'
  p.index += origin === 'CHARSET' ? 1 : 2
  const nameIndex = p.index
  const nameCode = stream.codeAt(nameIndex)
  let value: Record<string, unknown>
  if (CODE_IS_WORD[nameCode] === 1 && (!stream.isReservedAt(nameIndex) || nameCode === C_BINARY)) {
    value = { type: 'default', value: stream.textAt(nameIndex) }
  } else if (nameCode === C_STR) {
    value = { type: 'single_quote_string', value: stream.valueAt(nameIndex) }
  } else if (nameCode === C_DQ) {
    value = { type: 'double_quote_string', value: stream.valueAt(nameIndex) }
  } else {
    return p.failAt('cast-target', nameIndex)
  }
  if (nameCode === C_STR && stream.codeAt(nameIndex + 1) === C_STR) return p.failAt('cast-target', nameIndex + 1)
  p.index += 1
  return [{ type: 'origin', value: origin }, value]
}

function castNode(expr: Expr, target: Array<Record<string, unknown>>): Expr {
  return { type: 'cast', keyword: 'cast', expr, symbol: 'as', target } as unknown as Expr
}

// case_expr. The simple form has an operand before the first WHEN, and the searched form starts
// with WHEN. Each WHEN condition is one expression. A comma list in the condition declines,
// because the grammar's or_and_where_expr builds a different node for it. END CASE declines.
export function parseCase(p: ParseContext): ExprResult {
  p.index += 1
  let operand: Expr | null = null
  if (p.code() !== C_WHEN) {
    const parsed = p.parseExpr()
    if (parsed === NO_MATCH) return NO_MATCH
    operand = parsed
  }
  const args: Array<Record<string, unknown>> = []
  // THEN is a generic word code (codebook overflow), so its test keeps one upper compare.
  const atThen = (): boolean => p.code() === C_WORD && p.stream.upperAt(p.index) === 'THEN'
  while (p.code() === C_WHEN) {
    p.index += 1
    const cond = p.parseExpr()
    if (cond === NO_MATCH) return NO_MATCH
    if (p.code() === C_COMMA) return p.failAt('case-condition-list', p.index)
    if (!atThen()) return p.failAt('unexpected-token', p.index)
    p.index += 1
    const result = p.parseExpr()
    if (result === NO_MATCH) return NO_MATCH
    args.push({ type: 'when', cond, result })
  }
  if (args.length === 0) return p.failAt('unexpected-token', p.index)
  if (p.code() === C_ELSE) {
    p.index += 1
    const result = p.parseExpr()
    if (result === NO_MATCH) return NO_MATCH
    args.push({ type: 'else', result })
  }
  if (p.code() !== C_END) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (p.code() === C_CASE) return p.failAt('case-end-case', p.index)
  // Peggy puts a COLLATE suffix after END on the case node as a direct `collate` key.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = { type: 'case', expr: operand, args }
  return (suffix === null ? node : { ...node, collate: suffix }) as unknown as Expr
}

// json_value_func: JSON_VALUE with exactly two arguments, then an optional RETURNING type, then
// ON EMPTY and ON ERROR in that order. The grammar's node always has returning, on_empty and
// on_error keys. Other argument counts, a reversed or repeated ON clause, and OVER decline.
export function parseJsonValue(p: ParseContext, nameIndex: number): ExprResult {
  p.index += 2
  const doc = p.parseExpr()
  if (doc === NO_MATCH) return NO_MATCH
  if (p.code() !== C_COMMA) return p.failAt('function', p.index)
  p.index += 1
  const path = p.parseExpr()
  if (path === NO_MATCH) return NO_MATCH
  let returning: Record<string, unknown> | null = null
  if (p.code() === C_RETURNING) {
    p.index += 1
    const parsed = parseReturningType(p)
    if (parsed === NO_MATCH) return NO_MATCH
    returning = parsed
  }
  let onEmpty: Record<string, unknown> | null = null
  let onError: Record<string, unknown> | null = null
  const first = parseJsonOnClause(p)
  if (first === NO_MATCH) return NO_MATCH
  if (first !== null) {
    if (first.kind === 'EMPTY') {
      onEmpty = first.node
      // ON ERROR may follow ON EMPTY. Anything else falls through to the ')' check below.
      const second = parseJsonOnClause(p)
      if (second === NO_MATCH) return NO_MATCH
      if (second !== null) {
        if (second.kind !== 'ERROR') return p.failAt('unexpected-token', p.index)
        onError = second.node
      }
    } else {
      onError = first.node
    }
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (startsWithOverAt(p, p.index)) return p.failAt('window', p.index)
  // A COLLATE suffix lands on the json_value node as a direct `collate` key after `over`, as
  // jsonb_expr attaches it (b30 ORDER BY JSON_VALUE(...) COLLATE).
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: p.stream.textAt(nameIndex) }] },
    args : { type: 'expr_list', value: [doc, path] },
    returning,
    on_empty: onEmpty,
    on_error: onError,
    over : null,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

const TRIM_POSITIONS: ReadonlySet<string> = new Set(['BOTH', 'LEADING', 'TRAILING'])

// trim_func_clause: TRIM([{BOTH | LEADING | TRAILING}] [remstr] FROM str) or TRIM(str). The
// position keyword keeps the spelling it has in the input. The FROM keyword is always lowercase
// in the output, as Peggy writes it. Peggy's position keyword has no word boundary, so a word
// that starts with BOTH, LEADING or TRAILING and is not exactly that word declines
// (TRIM(BOTHER FROM s) is BOTH with the column ER in Peggy). A position without FROM, a comma
// argument, and an empty argument list decline. The node has no over key.
export function parseTrim(p: ParseContext): ExprResult {
  const stream = p.stream
  p.index += 2
  // BOTH/LEADING/TRAILING are all generic word codes, so the two old word branches are reachable
  // for C_WORD ordinals only; a dedicated word can never match either set or prefix test.
  const firstCode = p.code()
  const firstUpper = firstCode === C_WORD ? stream.upperAt(p.index) : ''
  if (firstCode === C_WORD && !TRIM_POSITIONS.has(firstUpper)
    && (firstUpper.startsWith('BOTH') || firstUpper.startsWith('LEADING') || firstUpper.startsWith('TRAILING'))) {
    return p.failAt('trim-position', p.index)
  }
  const args: Expr[] = []
  let position = false
  if (firstCode === C_WORD && TRIM_POSITIONS.has(firstUpper)) {
    position = true
    args.push({ type: 'origin', value: stream.textAt(p.index) })
    p.index += 1
  }
  // The remove string, or the string itself when no FROM follows.
  let operand: Expr | null = null
  if (p.code() !== C_FROM) {
    const parsed = p.parseExpr()
    if (parsed === NO_MATCH) return NO_MATCH
    operand = parsed
  }
  if (p.code() === C_FROM) {
    if (operand !== null) args.push(operand)
    args.push({ type: 'origin', value: 'from' })
    p.index += 1
    const str = p.parseExpr()
    if (str === NO_MATCH) return NO_MATCH
    args.push(str)
  } else {
    if (position || operand === null) return p.failAt('trim-from', p.index)
    args.push(operand)
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  // Peggy puts a COLLATE suffix on the trim node as a direct `collate` key.
  const collate = parseCollateSuffix(p)
  if (collate === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'origin', value: 'trim' }] },
    args : { type: 'expr_list', value: args },
    ...(collate === null ? {} : { collate }),
  } as unknown as Expr
}

// position_func_clause: POSITION(substr IN str). The first argument is an additive_expr, so the
// IN keyword is not read as a predicate. The node has separator ' IN ' and over null, and the
// name is lowercase. The operands are parsed by parseAdditiveExpr and parseExpr, so a COLLATE name
// on a column ref or string literal is attached by those primaries. Any other argument shape
// declines. OVER declines, as Peggy has no such form.
export function parsePosition(p: ParseContext): ExprResult {
  p.index += 2
  const sub = p.parseAdditiveExpr()
  if (sub === NO_MATCH) return NO_MATCH
  if (p.code() !== C_IN) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const str = p.parseExpr()
  if (str === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (startsWithOverAt(p, p.index)) return p.failAt('window', p.index)
  // A COLLATE suffix lands on the position node, as jsonb_expr attaches it.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'origin', value: 'position' }] },
    args : { type: 'expr_list', value: [sub, str] },
    over : null,
    separator : ' IN ',
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// extract_func: EXTRACT(field FROM source) and EXTRACT(field FROM {TIME|DATE|TIMESTAMP} 'str').
// The field must be one of the words in EXTRACT_FIELDS, matched as a whole word. TIMEZONE is
// not in the set, because Peggy rejects it. The node has args.field with the input casing,
// args.cast_type in uppercase (only for the typed form), and args.source. Typed form: the
// keyword must be directly followed by a string. INTERVAL and every other keyword with no
// string after it decline, because Peggy treats those as a column or a different form.
const EXTRACT_FIELDS: ReadonlySet<string> = new Set([
  'YEAR_MONTH', 'DAY_HOUR', 'DAY_MINUTE', 'DAY_SECOND', 'DAY_MICROSECOND', 'HOUR_MINUTE',
  'HOUR_SECOND', 'HOUR_MICROSECOND', 'MINUTE_SECOND', 'MINUTE_MICROSECOND',
  'SECOND_MICROSECOND', 'TIMEZONE_HOUR', 'TIMEZONE_MINUTE', 'CENTURY', 'DAY', 'DATE', 'DECADE',
  'DOW', 'DOY', 'EPOCH', 'HOUR', 'ISODOW', 'ISOWEEK', 'ISOYEAR', 'MICROSECONDS', 'MICROSECOND',
  'MILLENNIUM', 'MILLISECONDS', 'MINUTE', 'MONTH', 'QUARTER', 'SECOND', 'TIME', 'WEEK', 'YEAR',
])
const EXTRACT_CAST_TYPES: ReadonlySet<string> = new Set(['TIME', 'DATE', 'TIMESTAMP'])

export function parseExtract(p: ParseContext): ExprResult {
  const stream = p.stream
  p.index += 2
  const fieldIndex = p.index
  const fieldCode = stream.codeAt(fieldIndex)
  const fieldUpper = CODE_IS_WORD[fieldCode] === 1 ? stream.upperAt(fieldIndex) : ''
  if (CODE_IS_WORD[fieldCode] !== 1 || !EXTRACT_FIELDS.has(fieldUpper)) return p.failAt('extract-field', fieldIndex)
  p.index += 1
  if (p.code() !== C_FROM) return p.failAt('unexpected-token', p.index)
  p.index += 1
  let castType: string | null = null
  const castIndex = p.index
  const castCode = stream.codeAt(castIndex)
  const castUpper = CODE_IS_WORD[castCode] === 1 ? stream.upperAt(castIndex) : ''
  if (CODE_IS_WORD[castCode] === 1 && (EXTRACT_CAST_TYPES.has(castUpper) || castCode === C_INTERVAL)) {
    if (!EXTRACT_CAST_TYPES.has(castUpper) || stream.codeAt(castIndex + 1) !== C_STR) {
      return p.failAt('extract-cast', castIndex)
    }
    castType = castUpper
    p.index += 1
  }
  const source = p.parseExpr()
  if (source === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const fieldText = stream.textAt(fieldIndex)
  const args = castType === null
    ? { field: fieldText, source }
    : { field: fieldText, cast_type: castType, source }
  // A COLLATE suffix lands on the extract node, as jsonb_expr attaches it after the rule's keys.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return (suffix === null ? { type: 'extract', args } : { type: 'extract', args, collate: suffix }) as unknown as Expr
}

// The generic func_call branch for a schema-qualified name: `db.f(args)`. proc_func_name takes a
// bare or backticked ident in both positions with no reserved-word check, so the schema part may
// be a reserved word (`schema.f(x)`). The name node lists the function first and gains a `schema`
// key after it, as the rule's action builds it. Bases the dedicated rules claim or that
// reservedFunctionName rejects decline; the caller keeps its old decline for them.
export function parseQualifiedCall(p: ParseContext, parts: Array<{ text: string, quoted: boolean }>): ExprResult {
  const base = parts[1]
  const upper = base.text.toUpperCase()
  if (RESERVED_FUNCTION_NAMES.has(upper) || DATE_ADD_INTERVAL_NAMES.has(upper)
    || upper === 'TIMESTAMPDIFF' || upper === 'TIMESTAMPADD') return p.failAt('function', p.index)
  const name: Record<string, unknown> = {
    name: [{ type: base.quoted ? 'backticks_quote_string' : 'default', value: base.text }],
    schema: { type: parts[0].quoted ? 'backticks_quote_string' : 'default', value: parts[0].text },
  }
  p.index += 1
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the function node, as for a plain call.
  const collate = parseCollateSuffix(p)
  if (collate === NO_MATCH) return NO_MATCH
  if (collate !== null && over !== null) return p.failAt('collate', p.index)
  return {
    type: 'function',
    name,
    args: { type: 'expr_list', value: args },
    over,
    ...(collate === null ? {} : { collate }),
  } as unknown as Expr
}

// date_trunc, an alternative of extract_func: DATE_TRUNC(expr, unit). The name node is an origin
// with the lowercase text, the unit keeps its input spelling as an origin, and over is null. Any
// other shape (a different argument count, a quoted or non-unit second argument) declines here;
// Peggy then tries the generic function branch, which the fast whitelist declines the same way.
export function parseDateTrunc(p: ParseContext, nameIndex: number): ExprResult {
  const stream = p.stream
  const start = p.index
  p.index += 2
  const first = p.parseExpr()
  if (first === NO_MATCH) { p.index = start; return p.failAt('function', nameIndex) }
  if (p.code() !== C_COMMA) { p.index = start; return p.failAt('function', nameIndex) }
  p.index += 1
  const fieldIndex = p.index
  const fieldCode = stream.codeAt(fieldIndex)
  if (CODE_IS_WORD[fieldCode] !== 1 || !EXTRACT_FIELDS.has(stream.upperAt(fieldIndex))) { p.index = start; return p.failAt('function', nameIndex) }
  p.index += 1
  if (p.code() !== C_RP) { p.index = start; return p.failAt('function', nameIndex) }
  p.index += 1
  // A COLLATE suffix lands on the date_trunc node, as jsonb_expr attaches it.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type: 'function',
    name: { name: [{ type: 'origin', value: 'date_trunc' }] },
    args: { type: 'expr_list', value: [first, { type: 'origin', value: stream.textAt(fieldIndex) }] },
    over: null,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// Names the grammar's generic proc_func_call branch rejects (reservedFunctionName) or that a
// dedicated rule claims. A qualified call `db.f(...)` whose base is listed here declines; so do
// the DATE_ADD and DATE_SUB forms, which the date_interval rule claims.
export const RESERVED_FUNCTION_NAMES: ReadonlySet<string> = new Set([
  'AVG', 'SUM', 'COUNT', 'CONVERT', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG', 'MAX', 'MIN', 'GROUP_CONCAT',
  'STD', 'VARIANCE', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'USER',
  'SESSION_USER', 'SYSTEM_USER', 'PASSWORD',
])
export const DATE_ADD_INTERVAL_NAMES: ReadonlySet<string> = new Set(['DATE_ADD', 'DATE_SUB'])

// convert_args: CONVERT(operand USING charset) and CONVERT(additive_expr, type). The USING form
// puts the charset on the operand as a string suffix, "USING " plus the uppercase name. The
// grammar reads `or_and_where_expr __ MY_KW_USING __ ident_name`, so any additive operand node
// carries the suffix and the charset word may be a reserved word (`USING BINARY`); other token
// kinds decline. The type form keeps the narrow operand list below. The type form takes the
// datatype shapes probed on the baseline. Bounds follow MySQL's limits. Anything outside them
// declines.
// Leaf operand types that match Peggy's proc_additive_expr for CONVERT. A binary `+` or `-` is
// accepted only when both sides are leaves of these types. Everything else declines, including
// function calls (aggregates and ordinary calls differ from the baseline node shape), unary
// expressions, parenthesized operands, CASE and OVER.
const CONVERT_LEAVES: ReadonlySet<string> = new Set(['column_ref', 'single_quote_string', 'number', 'null'])
const CONVERT_SIZED: ReadonlySet<string> = new Set(['CHAR', 'DECIMAL', 'DATETIME', 'TIME', 'BINARY'])

function isConvertOperand(node: unknown): boolean {
  const n = node as { type: string, operator?: string, left?: unknown, right?: unknown }
  if (CONVERT_LEAVES.has(n.type)) return true
  return n.type === 'binary_expr' && (n.operator === '+' || n.operator === '-') &&
    CONVERT_LEAVES.has((n.left as { type: string }).type) && CONVERT_LEAVES.has((n.right as { type: string }).type)
}

// The proc_additive_expr chain of convert_args' comma branch, replayed token-wise to collect the
// column_list registrations its column_ref alternatives make before the branch fails. Ordered
// choice and backtracking follow the grammar: proc_primary = proc_func_call_args / literal /
// var_decl / column_ref / proc_fun_call_without_args / '?' / ( proc_additive ). The function-name
// parts and the qualified column parts accept any word (no reserved check, as proc_func_name and
// column_without_kw do); a single bare column part must not be a reserved word.
function probeConvertProcEntries(p: ParseContext, start: number): string[] {
  const adds: string[] = []
  const stream = p.stream
  const code = (i: number): number => stream.codeAt(i)
  const isNamePart = (i: number): boolean => {
    const c = code(i)
    return CODE_IS_WORD[c] === 1 || c === C_QIDENT
  }
  const nameText = (i: number): string => code(i) === C_QIDENT ? stream.valueAt(i) : stream.textAt(i)
  const funcNameEnd = (i: number): number => {
    if (!isNamePart(i)) return -1
    let j = i + 1
    if (code(j) === C_DOT) {
      if (!isNamePart(j + 1)) return i + 1 // `a.`: the name rule fails, nothing consumed here
      j += 2
    }
    return j
  }
  const primary = (i: number): number => {
    const t = code(i)
    if (t === C_EOF || t === C_FAIL) return -1
    // proc_func_call_args: name ( list? )
    const nEnd = funcNameEnd(i)
    if (nEnd >= 0 && code(nEnd) === C_LP) {
      let j = nEnd + 1
      const head = primary(j)
      if (head >= 0) {
        j = head
        for (;;) {
          if (code(j) !== C_COMMA) break
          const next = primary(j + 1)
          if (next < 0) break
          j = next
        }
      }
      if (code(j) === C_RP) return j + 1
    }
    if (t === C_NUM || t === C_STR || t === C_DQ || t === C_HEX || t === C_BIT || t === C_VAR) return i + 1
    if (t === C_TRUE || t === C_FALSE || t === C_NULL) return i + 1
    // column_ref: 1-3 dotted parts (the last part is any name). A single bare part must not be
    // reserved; dotted chains take their table parts from ident_name, which accepts any word.
    if (isNamePart(i)) {
      const parts: number[] = [i]
      let k = i
      while (parts.length < 3 && code(k + 1) === C_DOT) {
        if (!isNamePart(k + 2)) break
        parts.push(k + 2)
        k += 2
      }
      const firstWordOk = t === C_QIDENT || (CODE_IS_WORD[t] === 1 && !stream.isReservedAt(i))
      if (firstWordOk || parts.length > 1) {
        const column = nameText(parts[parts.length - 1])
        if (parts.length === 1) adds.push(`select${QSEP}null${QSEP}${escData(column)}`)
        else if (parts.length === 2) {
          const table = nameText(parts[0])
          adds.push(`select${QSEP}${escData(table)}${QSEP}${escData(column)}`)
        } else {
          const db = nameText(parts[0])
          const table = nameText(parts[1])
          adds.push(`select${QSEP}${escData(db)}${QSEP}${escData(table)}${QSEP}${escData(column)}`)
        }
        // column_ref's trailing `ce:(__ collate_expr)?`: `COLLATE <ident>` after the column name, where
        // ident is a non-reserved word (ident_name, dollar idents included) or a quoted name. When the
        // word COLLATE stands there but no ident follows, the optional suffix simply does not match and
        // the column name stays the end of the reference, exactly as before. Without this the probe
        // stops at the column name, reads COLLATE where the call wants `,` or `)`, treats the call as
        // failed, and the fallbacks register the function name as a phantom column (COUNT and friends
        // are not reserved to the column rule, so the name is accepted as a bare column_ref).
        if (code(k + 1) === C_COLLATE) {
          const cn = code(k + 2)
          if (cn !== C_EOF && cn !== C_FAIL && (cn === C_QIDENT || cn === C_DQ || cn === C_STR ||
            (CODE_IS_WORD[cn] === 1 && !stream.isReservedAt(k + 2)))) k += 2
        }
        return k + 1
      }
    }
    // proc_fun_call_without_args: a bare or dotted name, no column registration.
    if (nEnd >= 0) return nEnd
    if (t === C_PARAM) return i + 1
    if (t === C_LP) {
      const inner = additive(i + 1)
      if (inner >= 0 && code(inner) === C_RP) return inner + 1
    }
    return -1
  }
  const multiplicative = (i: number): number => {
    let j = primary(i)
    if (j < 0) return -1
    for (;;) {
      const t = code(j)
      if (!(t === C_STAR || t === C_SLASH || t === C_PERCENT || t === C_DIV || t === C_MOD)) break
      const next = primary(j + 1)
      if (next < 0) break
      j = next
    }
    return j
  }
  const additive = (i: number): number => {
    let j = multiplicative(i)
    if (j < 0) return -1
    for (;;) {
      const t = code(j)
      if (!(t === C_PLUS || t === C_DASH)) break
      const next = multiplicative(j + 1)
      if (next < 0) break
      j = next
    }
    return j
  }
  additive(start)
  return adds
}

export function parseConvert(p: ParseContext): ExprResult {
  p.index += 2
  // convert_args tries the comma form first (`proc_additive_expr COMMA cast_target_base`). Its
  // proc chain reaches `column_ref` (whose rule action registers the name in the global column
  // list) whenever the function-call alternative fails inside the operand — a star argument
  // (`CONVERT(COUNT(*) USING …)`, b65) or a cast-style tail (`CONVERT(CAST(x AS CHAR) USING …)`,
  // b39). The comma branch then fails and the USING alternative re-parses the operand for real,
  // but those registrations stay in Peggy's one global set, ahead of the operand's own entries.
  // The probe replays that token-wise; it moves no parser state.
  const operandColStart = p.columnList.length
  const phantom = p.collectMeta ? probeConvertProcEntries(p, p.index) : []
  const operand = p.parseAdditiveExpr()
  if (operand === NO_MATCH) return NO_MATCH
  if (p.code() === C_USING) {
    // convert_args' USING alternative: the suffix lands on the whole operand node whatever its
    // type, and the charset is an ident_name, so a reserved word like BINARY is legal there.
    p.index += 1
    const charIndex = p.index
    if (CODE_IS_WORD[p.stream.codeAt(charIndex)] !== 1) return p.failAt('convert-charset', charIndex)
    p.index += 1
    if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
    p.index += 1
    const collate = parseCollateSuffix(p)
    if (collate === NO_MATCH) return NO_MATCH
    if (phantom.length > 0) {
      // Register the failed comma attempt ahead of the operand's own entries. Re-adding through
      // addColumnEntry keeps the dedup (entries already present before the CONVERT stay first,
      // and the operand's entries dedup against the probe's).
      const operandAdds = p.columnList.slice(operandColStart)
      p.truncateColumnList(operandColStart)
      for (const entry of phantom) p.addColumnEntry(entry)
      for (const entry of operandAdds) p.addColumnEntry(entry)
    }
    const suffixed = { ...(operand as object), suffix: `USING ${p.stream.upperAt(charIndex)}` } as unknown as Expr
    return convertNode([suffixed], collate)
  }
  if (!isConvertOperand(operand)) return p.failAt('convert-operand', p.index)
  if (p.code() !== C_COMMA) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const target = parseConvertTarget(p)
  if (target === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const collate = parseCollateSuffix(p)
  if (collate === NO_MATCH) return NO_MATCH
  return convertNode([operand, target as unknown as Expr], collate)
}

// A COLLATE directly after the closing parenthesis lands on the function node (jsonb_expr's ce),
// one slot only: a second COLLATE belongs to the statement tail, so this reader declines it.
function convertNode(args: Expr[], collate: CollateNode | null): Expr {
  return {
    type: 'function',
    name: { name: [{ type: 'origin', value: 'convert' }] },
    args: { type: 'expr_list', value: args },
    ...(collate === null ? {} : { collate }),
  } as unknown as Expr
}

// The datatype node for the second CONVERT argument. Returns NO_MATCH (after p.fail) for any
// target not listed here.
function parseConvertTarget(p: ParseContext): Record<string, unknown> | NoMatch {
  const stream = p.stream
  const tokIndex = p.index
  const tokCode = stream.codeAt(tokIndex)
  if (CODE_IS_WORD[tokCode] !== 1) return p.failAt('convert-target', tokIndex)
  let dataType = stream.upperAt(tokIndex)
  if (!CONVERT_TARGET_NAMES.has(dataType)) return p.failAt('convert-target', tokIndex)
  p.index += 1
  if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && p.code() === C_INTEGER) p.index += 1
  if (dataType === 'DOUBLE' && p.code() === C_PRECISION) {
    dataType = 'DOUBLE PRECISION'
    p.index += 1
  }
  let length: number | null = null
  let scale: number | null = null
  if (p.code() === C_LP) {
    if (!CONVERT_SIZED.has(dataType)) return p.failAt('convert-target', p.index)
    const parsedLength = plainLengthAt(p, p.index + 1)
    if (parsedLength === null) return p.failAt('convert-target', p.index)
    length = parsedLength.value
    p.index += 2
    if (dataType === 'DECIMAL' && p.code() === C_COMMA) {
      const parsedScale = plainLengthAt(p, p.index + 1)
      if (parsedScale === null) return p.failAt('convert-target', p.index)
      scale = parsedScale.value
      p.index += 2
    }
    if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
    p.index += 1
  }
  if (length !== null && !convertSizeInRange(dataType, length, scale)) return p.failAt('convert-target', tokIndex)
  const datatype = (rest: Record<string, unknown>) => ({ type: 'datatype', dataType, ...rest })
  // CHAR suffixes. The convert_args action turns a target that carries a non-empty suffix list
  // into an origin node: CHARACTER SET keeps the name as `value` with a `prefix`-tagged suffix
  // object, and the CHARSET / ASCII / UNICODE / BINARY forms join the clause words into `value`.
  // CHAR BYTE folds to the plain BINARY datatype node because its suffix list is empty.
  if (dataType === 'CHAR') {
    const dataTypeStr = length === null ? 'CHAR' : `CHAR(${length})`
    if (p.code() === C_CHARSET || (p.code() === C_CHARACTER && p.peekCode(1) === C_SET)) {
      const cs = parseCastCharset(p)
      if (cs === NO_MATCH) return NO_MATCH
      if (cs[0].value === 'CHARACTER SET') {
        return { type: 'origin', value: dataTypeStr, suffix: { prefix: 'CHARACTER SET', ...(cs[1] as Record<string, unknown>) } }
      }
      return { type: 'origin', value: [dataTypeStr, ...cs.map((s) => s.value)].join(' ') }
    }
    // ASCII / UNICODE / BINARY all carry dedicated codes; CODE_UPPER is their fixed spelling.
    const suffixCode = p.code()
    if (suffixCode === C_ASCII || suffixCode === C_UNICODE || suffixCode === C_BINARY) {
      p.index += 1
      return { type: 'origin', value: `${dataTypeStr} ${CODE_UPPER[suffixCode]}` }
    }
    if (p.code() === C_BYTE) {
      p.index += 1
      return { type: 'datatype', dataType: 'BINARY', length: length === null ? 1 : length, parentheses: true, suffix: [] }
    }
  }
  switch (dataType) {
    case 'SIGNED':
    case 'UNSIGNED':
    case 'DATE':
    case 'DATETIME':
    case 'JSON':
      if (length !== null && dataType !== 'DATETIME') return p.failAt('convert-target', tokIndex)
      if (length !== null) return datatype({ length, parentheses: true, suffix: [] })
      return datatype({})
    case 'DOUBLE':
    case 'DOUBLE PRECISION':
      if (length !== null) return p.failAt('convert-target', tokIndex)
      return datatype({ suffix: [] })
    case 'DECIMAL':
      if (length === null) return datatype({ suffix: [] })
      return datatype({ length, scale, parentheses: true, suffix: [] })
    case 'CHAR':
      if (length === null) return datatype({})
      return datatype({ length, parentheses: true, suffix: null })
    case 'BINARY':
      if (length === null) return datatype({})
      return datatype({ length, parentheses: true, suffix: [] })
    case 'TIME':
      if (length === null) return datatype({ suffix: null })
      return datatype({ length, parentheses: true, suffix: null })
    default:
      return p.failAt('convert-target', tokIndex)
  }
}

const CONVERT_TARGET_NAMES: ReadonlySet<string> = new Set([
  'SIGNED', 'UNSIGNED', 'DATE', 'DATETIME', 'JSON', 'BINARY', 'DOUBLE', 'DOUBLE PRECISION',
  'DECIMAL', 'CHAR', 'TIME',
])

// Sized targets: CHAR up to 255, DATETIME and TIME fractional precision up to 6,
// DECIMAL precision up to 65 and scale up to 30 and at most the precision.
function convertSizeInRange(dataType: string, length: number, scale: number | null): boolean {
  if (dataType === 'CHAR') return length <= 255
  if (dataType === 'BINARY') return length <= 4294967295
  if (dataType === 'DATETIME' || dataType === 'TIME') return length <= 6
  if (dataType === 'DECIMAL') {
    if (length > 65) return false
    if (scale === null) return true
    return scale <= 30 && scale <= length
  }
  return false
}

// TIMESTAMPDIFF or TIMESTAMPADD (unit, expr [, expr ...]). Peggy rewrites a first argument that is a bare
// column name into { type: 'origin', value: <spelling as written> } and adds that name to
// columnList ahead of the other arguments. This handler takes only a single-word unit from
// INTERVAL_UNITS in that position. Quoted or backticked units, numbers, expressions, an
// empty argument list and OVER all decline, because Peggy's output for them is not
// reproduced here.
export function parseTimestampDiff(p: ParseContext, nameIndex: number): ExprResult {
  const stream = p.stream
  const unitIndex = p.index + 2
  const unitCode = stream.codeAt(unitIndex)
  const unitUpper = CODE_IS_WORD[unitCode] === 1 ? stream.upperAt(unitIndex) : ''
  // Compound units such as HOUR_SECOND are syntax errors in Peggy's output, so they decline.
  if (CODE_IS_WORD[unitCode] !== 1 || !INTERVAL_UNITS.has(unitUpper) || unitUpper.includes('_')) {
    return p.failAt('timestampdiff-unit', unitIndex)
  }
  const afterCode = stream.codeAt(unitIndex + 1)
  if (afterCode !== C_COMMA && afterCode !== C_RP) return p.failAt('timestampdiff-unit', unitIndex + 1)
  p.index += 3
  const unitText = stream.textAt(unitIndex)
  if (p.collectMeta) p.addColumnEntry(`select${QSEP}null${QSEP}${escData(unitText)}`)
  const args: Expr[] = [{ type: 'origin', value: unitText }]
  while (p.code() === C_COMMA) {
    p.index += 1
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg)
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (startsWithOverAt(p, p.index)) return p.failAt('window', p.index)
  // A COLLATE suffix lands on the timestampdiff/timestampadd node as a direct `collate` key after
  // `over`, as jsonb_expr attaches it (b31 ORDER BY TIMESTAMPDIFF(...) COLLATE).
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: stream.textAt(nameIndex) }] },
    args : { type: 'expr_list', value: args },
    over : null,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// INSERT(str, pos, len, newstr) and INTERVAL(n, a, b, ...). The baseline takes any number of
// arguments here, so this takes one or more expressions and declines an empty list. The name keeps
// its input spelling. OVER declines.
export function parseArgFunction(p: ParseContext, nameIndex: number): ExprResult {
  p.index += 2
  if (p.code() === C_RP) return p.failAt('unexpected-token', p.index)
  const args: Expr[] = []
  for (;;) {
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  if (startsWithOverAt(p, p.index)) return p.failAt('window', p.index)
  // A COLLATE suffix lands on the call node, as jsonb_expr attaches it (INTERVAL( and INSERT().
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: p.stream.textAt(nameIndex) }] },
    args : { type: 'expr_list', value: args },
    over : null,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// json_returning's data_type alternative covers the listed names on MySQL 8.4. REAL is accepted
// bare only: REAL(4) and REAL AS FLOAT are errors in the grammar, and REAL(4,2) is not probed.
const RETURNING_TYPES: ReadonlySet<string> = new Set([
  'SIGNED', 'UNSIGNED', 'DATE', 'DATETIME', 'JSON', 'YEAR', 'TIME', 'DOUBLE', 'DECIMAL', 'CHAR', 'REAL',
])

// The datatype after RETURNING. Each form gives the same keys as the grammar's datatype node.
// Only CHAR takes a `CHARACTER SET cs` suffix (json_returning's middle alternative); any other
// trailing suffix is not consumed here, so the caller's ')' check declines it.
function parseReturningType(p: ParseContext): Record<string, unknown> | NoMatch {
  const stream = p.stream
  const typeIndex = p.index
  const typeCode = stream.codeAt(typeIndex)
  if (CODE_IS_WORD[typeCode] !== 1 || !RETURNING_TYPES.has(stream.upperAt(typeIndex))) {
    return p.failAt('cast-target', typeIndex)
  }
  p.index += 1
  let dataType = stream.upperAt(typeIndex)
  if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && p.code() === C_INTEGER) {
    p.index += 1
  }
  if (dataType === 'DOUBLE' && p.code() === C_PRECISION) {
    p.index += 1
    dataType = 'DOUBLE PRECISION'
  }
  let length: number | null = null
  let scale: number | null = null
  if (p.code() === C_LP) {
    if (dataType !== 'DECIMAL' && dataType !== 'CHAR' && dataType !== 'TIME' && dataType !== 'DATETIME') {
      return p.failAt('cast-target', p.index)
    }
    const parsedLength = plainLengthAt(p, p.index + 1)
    if (parsedLength === null) return p.failAt('cast-target', p.index)
    // DATETIME takes a fractional precision from 0 to 6, as in CAST.
    if (dataType === 'DATETIME' && parsedLength.value > 6) return p.failAt('cast-target', p.index + 1)
    length = parsedLength.value
    p.index += 2
    if (dataType === 'DECIMAL' && p.code() === C_COMMA) {
      const parsedScale = plainLengthAt(p, p.index + 1)
      if (parsedScale === null) return p.failAt('cast-target', p.index)
      scale = parsedScale.value
      p.index += 2
    }
    if (p.code() !== C_RP) return p.failAt('cast-target', p.index)
    p.index += 1
  }
  if (dataType === 'DOUBLE' || dataType === 'DOUBLE PRECISION') {
    return { type: 'datatype', dataType, suffix: [] }
  }
  if (dataType === 'REAL') {
    // The grammar uppercases the type word into dataType and keeps an empty suffix list.
    return { type: 'datatype', dataType, suffix: [] }
  }
  if (dataType === 'DECIMAL') {
    if (length === null) return { type: 'datatype', dataType, suffix: [] }
    return { type: 'datatype', dataType, length, scale, parentheses: true, suffix: [] }
  }
  if (dataType === 'TIME') {
    if (length === null) return { type: 'datatype', dataType, suffix: null }
    return { type: 'datatype', dataType, length, parentheses: true, suffix: null }
  }
  if (dataType === 'DATETIME' && length !== null) {
    return { type: 'datatype', dataType, length, parentheses: true, suffix: [] }
  }
  if (dataType === 'CHAR') {
    const node: Record<string, unknown> = length !== null
      ? { type: 'datatype', dataType, length, parentheses: true, suffix: null }
      : { type: 'datatype', dataType }
    const cs = parseReturningCharset(p)
    if (cs === NO_MATCH) return NO_MATCH
    if (cs !== null) node.charset = cs
    return node
  }
  return { type: 'datatype', dataType }
}

// json_returning's character_string_type alternative: `CHARACTER SET cs` may follow CHAR [(n)].
// cs is an ident_without_kw_type: a bare word (reserved words included — it is ident_name, not
// ident), a double-quoted, single-quoted or backticked token, or a $-name. A number or any other
// token declines, as does the whole suffix when the keyword pair is absent.
function parseReturningCharset(p: ParseContext): string | null | NoMatch {
  const stream = p.stream
  if (p.code() !== C_CHARACTER || p.peekCode(1) !== C_SET) return null
  const valueIndex = p.index + 2
  const valueCode = stream.codeAt(valueIndex)
  if (!(CODE_IS_WORD[valueCode] === 1 || valueCode === C_DQ || valueCode === C_STR || valueCode === C_QIDENT)) {
    return p.failAt('cast-target', valueIndex)
  }
  p.index += 3
  return CODE_IS_WORD[valueCode] === 1 ? stream.textAt(valueIndex) : stream.valueAt(valueIndex)
}

// One ON EMPTY or ON ERROR clause, as { kind, node }. Returns null when the next token does
// not start a behavior, and NO_MATCH when the clause is one this path does not handle.
function parseJsonOnClause(p: ParseContext): { kind: 'EMPTY' | 'ERROR', node: Record<string, unknown> } | null | NoMatch {
  const tokenCode = p.code()
  let behavior: 'ERROR' | 'NULL' | 'DEFAULT'
  let value: Expr | null = null
  if (tokenCode === C_NULL) {
    behavior = 'NULL'
    p.index += 1
  } else if (tokenCode === C_ERROR) {
    behavior = 'ERROR'
    p.index += 1
  } else if (tokenCode === C_DEFAULT) {
    behavior = 'DEFAULT'
    p.index += 1
    const parsed = parseJsonDefaultValue(p)
    if (parsed === NO_MATCH) return NO_MATCH
    value = parsed
  } else {
    return null
  }
  if (p.code() !== C_ON) return p.failAt('unexpected-token', p.index)
  p.index += 1
  const whichIndex = p.index
  const whichCode = p.stream.codeAt(whichIndex)
  if (whichCode === C_EMPTY) {
    p.index += 1
    return { kind: 'EMPTY', node: { type: 'on empty', behavior, value } }
  }
  if (whichCode === C_ERROR) {
    p.index += 1
    return { kind: 'ERROR', node: { type: 'on error', behavior, value } }
  }
  return p.failAt('unexpected-token', whichIndex)
}

// The DEFAULT value of an ON clause. Adjacent single-quoted strings concatenate. A sign counts
// only when it touches the digits, as in parseUnary. NULL, expressions and other forms decline.
function parseJsonDefaultValue(p: ParseContext): ExprResult {
  const stream = p.stream
  const tokenIndex = p.index
  const tokenCode = stream.codeAt(tokenIndex)
  if (tokenCode === C_STR) {
    let value = ''
    while (p.code() === C_STR) {
      value += stream.valueAt(p.index)
      p.index += 1
    }
    return { type: 'single_quote_string', value } as unknown as Expr
  }
  if (tokenCode === C_DQ) {
    p.index += 1
    return { type: 'double_quote_string', value: stream.valueAt(tokenIndex) } as unknown as Expr
  }
  if (tokenCode === C_NUM) {
    p.index += 1
    return numericLiteral('', stream.partsAt(tokenIndex)) as unknown as Expr
  }
  if (tokenCode === C_DASH) {
    const nextIndex = tokenIndex + 1
    if (stream.codeAt(nextIndex) === C_NUM && stream.startAt(nextIndex) === stream.endAt(tokenIndex)
      && stream.partsAt(nextIndex).intDigits !== '') {
      p.index += 2
      return numericLiteral(stream.textAt(tokenIndex), stream.partsAt(nextIndex)) as unknown as Expr
    }
    return p.failAt('json-default', tokenIndex)
  }
  if (tokenCode === C_TRUE || tokenCode === C_FALSE) {
    p.index += 1
    return { type: 'bool', value: tokenCode === C_TRUE } as unknown as Expr
  }
  return p.failAt('json-default', tokenIndex)
}
