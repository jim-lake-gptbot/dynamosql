import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { CollateNode, Expr, ExprResult, NoMatch } from './ast'
import type { ParseContext } from './context'
import { isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { SIMPLE_FUNCTIONS, CAST_TARGETS, INTERVAL_UNITS, DATE_INTERVAL_FUNCTIONS } from './constants'
import { WINDOW_FUNCTIONS, parseOverClause, startsWithOver } from './window'
import { parseOrderByClause } from './orderby'
import { numericLiteral } from './number'
import { parseCollateSuffix } from './collate'
import type { DeclineInfo, Token, WordToken } from './scanner'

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

export function parseFunction(p: ParseContext, nameToken: WordToken, valuesCall = false): ExprResult {
  if (DATE_INTERVAL_FUNCTIONS.has(nameToken.upper)) return parseDateIntervalFunction(p, nameToken)
  if (nameToken.upper === 'CHAR' && !valuesCall) return parseCharFunction(p, nameToken)
  if (SESSION_USER_FUNCTIONS.has(nameToken.upper) && !valuesCall) return parseSessionUserCall(p, nameToken)
  if (!valuesCall && nameToken.upper === 'SUBSTRING') {
    const substringCall = tryParseSubstringCall(p, nameToken)
    if (substringCall !== null) return substringCall
  }

  const windowOnly = WINDOW_FUNCTIONS.has(nameToken.upper)
  if (!valuesCall && !windowOnly && !SIMPLE_FUNCTIONS.has(nameToken.upper)) {
    // proc_func_name starts from ident_name, so a reserved word is not a generic name, and the
    // grammar's guard drops the reserved-function and date-interval names listed above.
    if (RESERVED_WORDS.has(nameToken.upper) || GENERIC_DENY.has(nameToken.upper)) return p.fail('function', nameToken)
    if (!isOp(p.peekAt(1), '(')) return p.fail('function', nameToken)
  }
  return parseSimpleCall(p, nameToken)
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
function tryParseSubstringCall(p: ParseContext, nameToken: WordToken): ExprResult | null {
  const start = p.index
  const hadDecline = p.decline
  p.index += 2 // SUBSTRING (
  fastProbe.substringFirstArg += 1

  // SUBSTRING() with no arguments: the shared first-argument site has nothing parsed, so hand the
  // empty call to the generic path. There is no nested subtree to re-parse, so delegating is linear.
  if (isOp(p.current(), ')')) {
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
  const next = p.current()
  if (next !== undefined && next.kind === 'word' && next.upper === 'FROM') {
    return tryParseSubstringFromForm(p, nameToken, str, start, hadDecline)
  }
  // Comma form, single-argument form, and any non-FROM tail: the generic call form built from the
  // already-parsed first argument. p.decline is restored to its entry value first, exactly as the
  // old failToGeneric rewind did, so the generic tail re-derives the same decline for malformed
  // shapes (or a row first argument) instead of inheriting a decline from a recovered speculative
  // parse inside the first argument.
  p.decline = hadDecline
  return genericCallTail(p, nameToken, str, start + 2)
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
  nameToken: WordToken,
  first: Expr,
  firstTokIndex: number,
): ExprResult {
  const node = first as unknown as { type: string, parentheses?: boolean }
  if (node.type === 'expr_list' && node.parentheses === true) return p.fail('function-row-argument', p.tokenAt(firstTokIndex))
  const args: Expr[] = [first]
  while (isOp(p.current(), ',')) {
    p.index += 1
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg as Expr)
  }
  return finishSimpleCall(p, nameToken, args)
}

// The FROM form, entered with `str` parsed and the FROM token current. Shares the closing-paren and
// COLLATE-suffix handling shape with the generic call tail, but the grammar's substring node
// hardcodes over null, so no OVER clause is read. A mismatch hands the call to genericCallTail
// (reusing `str`) with the index restored to the FROM token and the decline restored to `hadDecline`,
// which is what the pre-reuse rewind-then-reparse produced.
function tryParseSubstringFromForm(
  p: ParseContext,
  nameToken: WordToken,
  str: Expr,
  start: number,
  hadDecline: DeclineInfo | null,
): ExprResult {
  const fromIndex = p.index // the FROM token, immediately after `str`
  const toGeneric = (): ExprResult => {
    p.index = fromIndex
    p.decline = hadDecline
    return genericCallTail(p, nameToken, str, start + 2)
  }
  p.index += 1 // FROM
  const pos = p.parseExpr()
  if (pos === NO_MATCH) return toGeneric()
  const forTok = p.current()
  const args: Expr[] = [str, pos as Expr]
  let separator: unknown = ' FROM '
  if (forTok !== undefined && forTok.kind === 'word' && forTok.upper === 'FOR') {
    p.index += 1
    const len = p.parseExpr()
    if (len === NO_MATCH) return toGeneric()
    args.push(len as Expr)
    separator = [
      { type: 'origin', value: 'FROM' },
      { type: 'origin', value: 'FOR' },
    ]
  }
  if (!isOp(p.current(), ')')) return toGeneric()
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

function parseSessionUserCall(p: ParseContext, nameToken: WordToken): ExprResult {
  if (!isOp(p.peekAt(1), '(') || !isOp(p.peekAt(2), ')')) return p.fail('function', nameToken)
  p.index += 3
  if (startsWithOver(p.current()) || isWord(p.current(), 'COLLATE')) return p.fail('function', p.current())
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: nameToken.upper }] },
    args: { type: 'expr_list', value: [] },
    over: null,
  } as unknown as Expr
}

// `NOT (args)` as a primary. Peggy parses it as a generic function named NOT, keeping the input
// spelling, with OVER and COLLATE allowed after it. The caller has checked that `(` follows.
export function parseNotCall(p: ParseContext, nameToken: WordToken): ExprResult {
  return parseSimpleCall(p, nameToken)
}

// The argument list, OVER and the node for a generic call. The caller has checked the name.
function parseSimpleCall(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  return finishSimpleCall(p, nameToken, args)
}

// The call tail after the argument list is read: closing parenthesis, optional OVER, then the
// COLLATE suffix that sits on the function node after `over`, as Peggy places it. A COLLATE after
// an OVER clause is not probed, so it declines. Shared with the SUBSTRING comma form.
function finishSimpleCall(p: ParseContext, nameToken: WordToken, args: Expr[]): ExprResult {
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // A window-only name is a function only with OVER. Without it, Peggy's output is not reproduced.
  if (WINDOW_FUNCTIONS.has(nameToken.upper) && over === null) return p.fail('function', nameToken)
  const collate = parseCollateSuffix(p)
  if (collate === NO_MATCH) return NO_MATCH
  if (collate !== null && over !== null) return p.fail('collate', p.current())
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: nameToken.text }] },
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
  if (isOp(p.current(), ')')) return args
  const first = parseArg(p)
  if (first === NO_MATCH) return NO_MATCH
  args.push(first)
  while (isOp(p.current(), ',')) {
    p.index += 1
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg)
  }
  return args
}

// One argument expression. Rejects a parenthesized row (expr_list with parentheses true).
function parseArg(p: ParseContext): Expr | NoMatch {
  const start = p.current()
  const arg = p.parseExpr()
  if (arg === NO_MATCH) return NO_MATCH
  const node = arg as unknown as { type: string, parentheses?: boolean }
  if (node.type === 'expr_list' && node.parentheses === true) return p.fail('function-row-argument', start)
  return arg
}

// CHAR(n [, n] [USING cs]). The USING charset applies to the last argument only. Peggy puts it on
// that argument as `suffix: 'USING <CHARSET>'` with the charset uppercased. USING after any other
// argument declines, and so does a charset that is missing or a reserved word. The grammar rule
// assigns onto `l.value[last]` whatever expr_list produced, so any argument type can carry the
// suffix; the same node keys stay untouched. The USING form has no over_partition in the grammar
// (`over: null` is hardcoded), so it does not consume a following OVER.
function parseCharFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  // The Peggy rule for CHAR(... USING cs) hardcodes the name 'CHAR', so only the USING form
  // uses the uppercase name. The plain call keeps the input spelling.
  let usingForm = false
  if (isWord(p.current(), 'USING')) {
    const charset = p.peekAt(1)
    if (!charset || charset.kind !== 'word' || RESERVED_WORDS.has(charset.upper)) return p.fail('char-charset', charset ?? p.current())
    if (!isOp(p.peekAt(2), ')') || args.length === 0) return p.fail('char-charset', p.current())
    const last = args[args.length - 1]
    args[args.length - 1] = { ...last, suffix: 'USING ' + charset.upper } as unknown as Expr
    p.index += 2
    usingForm = true
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (usingForm) {
    // A COLLATE suffix lands on the CHAR(... USING cs) node, as jsonb_expr attaches it.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: nameToken.upper }] },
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
  if (suffix !== null && over !== null) return p.fail('collate', p.current())
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: nameToken.text }] },
    args: { type: 'expr_list', value: args },
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// DEFAULT(col). Same shape as a function call, with the name type `default` and the input spelling.
// Only the call form is handled. DEFAULT without parentheses declines at the reserved-word check.
export function parseDefaultFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the function node; a COLLATE after an OVER declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.fail('collate', p.current())
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: nameToken.text }] },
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

export function parseUtcFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  return parseNiladicCall(p, nameToken, 'origin', true)
}

export function parseCurrentTimeFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  return parseNiladicCall(p, nameToken, 'default', false)
}

// `parenNameType` is the Peggy name type used when the call has parentheses. `bareHasArgsKey`
// says whether the bare form carries an own `args: undefined` key. Peggy keeps that key for the
// UTC functions and drops it for CURRENT_*, LOCALTIME and LOCALTIMESTAMP.
function parseNiladicCall(
  p: ParseContext,
  nameToken: WordToken,
  parenNameType: 'origin' | 'default',
  bareHasArgsKey: boolean,
): ExprResult {
  const name = { name: [{ type: 'origin', value: nameToken.upper }] }
  if (!isOp(p.peekAt(1), '(')) {
    if (isWord(p.peekAt(1), 'OVER')) return p.fail('function', p.peekAt(1) ?? nameToken)
    p.index += 1
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    const bare = bareHasArgsKey ? { type: 'function', name, args: undefined, over: null } : { type: 'function', name, over: null }
    return (suffix === null ? bare : { ...bare, collate: suffix }) as unknown as Expr
  }
  p.index += 2
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  if (over !== null) return p.fail('function', nameToken)
  // jsonb_expr reads the COLLATE suffix into the parenthesized call node.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type: 'function',
    name: { name: [{ type: parenNameType, value: nameToken.upper }] },
    args: { type: 'expr_list', value: args },
    over,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// date_interval_func_call: DATE_ADD, DATE_SUB, ADDDATE or SUBDATE with two arguments, where
// the second is a bare INTERVAL expression. Any other second argument declines, and so does
// OVER. The name keeps the spelling it has in the input, as Peggy does.
function parseDateIntervalFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  const start = p.index
  p.index += 2
  const first = p.parseExpr()
  if (first === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ',')) return p.fail('unexpected-token', p.current())
  const commaIndex = p.index // the comma that follows the first argument
  p.index += 1
  if (!isWord(p.current(), 'INTERVAL')) {
    // ADDDATE and SUBDATE take any second argument in Peggy and build a plain function call.
    // DATE_ADD and DATE_SUB throw on one, so those decline. The call is rebuilt from the ALREADY
    // parsed first argument (genericCallTail) instead of rewinding to `start` and re-running
    // parseSimpleCall, which re-parsed the whole first-argument subtree and made nested ADDDATE /
    // SUBDATE calls cost 2^depth visits (measured). Rewinding to the comma and running the shared
    // generic tail yields the identical node and the identical first-argument row-guard decline.
    if (nameToken.upper !== 'ADDDATE' && nameToken.upper !== 'SUBDATE') return p.fail('date-interval-argument', p.current())
    p.index = commaIndex
    return genericCallTail(p, nameToken, first, start + 2)
  }
  const interval = parseIntervalExpr(p)
  if (interval === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (startsWithOver(p.current())) return p.fail('window', p.current())
  // A COLLATE suffix lands on the date-interval call node, as jsonb_expr attaches it.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: nameToken.text }] },
    args : { type: 'expr_list', value: [first, interval] },
    over : null,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// interval_expr: INTERVAL expr unit. The unit must be one of INTERVAL_UNITS, in any casing.
// Peggy's unit aliases (W, WK, WEEKS, DAYS) and quoted units decline. The stored unit is
// lowercase, as Peggy stores it. An INTERVAL inside the value expr declines.
export function parseIntervalExpr(p: ParseContext): ExprResult {
  p.index += 1
  const valueStart = p.index
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  for (let i = valueStart; i < p.index; i += 1) {
    if (isWord(p.tokenAt(i), 'INTERVAL')) return p.fail('interval-nested', p.tokenAt(i))
  }
  const unit = p.current()
  if (unit?.kind !== 'word' || !INTERVAL_UNITS.has(unit.upper)) return p.fail('interval-unit', unit ?? null)
  p.index += 1
  return { type: 'interval', expr: value, unit: unit.upper.toLowerCase() } as unknown as Expr
}

// aggr_fun_count / aggr_fun_smma for COUNT, SUM, AVG, MIN and MAX. COUNT(*) gives a star node.
// Otherwise the argument is one expression, optionally after DISTINCT. A comma list, an empty
// argument, GROUP_CONCAT's extras, and OVER decline.
export function parseAggregate(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const name = nameToken.upper
  if (name === 'COUNT' && isOp(p.current(), '*')) {
    p.index += 1
    if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
    p.index += 1
    const starOver = parseOverClause(p)
    if (starOver === NO_MATCH) return NO_MATCH
    // jsonb_expr reads a COLLATE suffix into the aggr node; after an OVER it declines.
    const starSuffix = parseCollateSuffix(p)
    if (starSuffix === NO_MATCH) return NO_MATCH
    if (starSuffix !== null && starOver !== null) return p.fail('collate', p.current())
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
  if (isWord(p.current(), 'DISTINCT')) {
    distinct = 'DISTINCT'
    p.index += 1
  } else if (name === 'COUNT' && isWord(p.current(), 'ALL') && !isOp(p.peekAt(1), '(')) {
    p.index += 1
    if (isOp(p.current(), '*')) {
      p.index += 1
      if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
      p.index += 1
      const allStarOver = parseOverClause(p)
      if (allStarOver === NO_MATCH) return NO_MATCH
      const allStarSuffix = parseCollateSuffix(p)
      if (allStarSuffix === NO_MATCH) return NO_MATCH
      if (allStarSuffix !== null && allStarOver !== null) return p.fail('collate', p.current())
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
  if (name === 'COUNT' && distinct !== null && isOp(p.current(), ',')) {
    const value: Expr[] = [expr]
    while (isOp(p.current(), ',')) {
      p.index += 1
      const next = p.parseExpr()
      if (next === NO_MATCH) return NO_MATCH
      value.push(next)
    }
    expr = { type: 'expr_list', value } as unknown as Expr
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the aggr node after `over`; after an OVER it declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.fail('collate', p.current())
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
export function parseStatAggregate(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const name = nameToken.upper
  const isJson = name === 'JSON_ARRAYAGG' || name === 'JSON_OBJECTAGG'
  let distinct: 'DISTINCT' | null = null
  if (isWord(p.current(), 'DISTINCT')) {
    if (isJson) return p.fail('aggregate-argument', p.current())
    distinct = 'DISTINCT'
    p.index += 1
  }
  const first = p.parseExpr()
  if (first === NO_MATCH) return NO_MATCH
  let args: Record<string, unknown>
  if (name === 'JSON_OBJECTAGG') {
    if (!isOp(p.current(), ',')) return p.fail('unexpected-token', p.current())
    p.index += 1
    const second = p.parseExpr()
    if (second === NO_MATCH) return NO_MATCH
    args = { expr: { type: 'expr_list', value: [first, second] } }
  } else if (distinct) {
    args = { distinct, expr: first }
  } else {
    args = { expr: first }
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the aggr node after `over`; after an OVER it declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.fail('collate', p.current())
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
  p.index += 2
  let distinct: 'DISTINCT' | null = null
  if (isWord(p.current(), 'DISTINCT')) {
    distinct = 'DISTINCT'
    p.index += 1
  }
  let expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  if (isOp(p.current(), ',')) {
    const value: Expr[] = [expr]
    while (isOp(p.current(), ',')) {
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
  const keywordTok = p.current()
  if (isWord(keywordTok, 'SEPARATOR')) {
    keyword = keywordTok.text
    p.index += 1
  }
  const lit = p.current()
  if (lit?.kind === 'string' || lit?.kind === 'dq') {
    const type = lit.kind === 'string' ? 'single_quote_string' : 'double_quote_string'
    separator = { keyword, value: { type, value: lit.value } }
    p.index += 1
  } else if (keyword !== null) {
    return p.fail('group-concat-separator', lit ?? null)
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the aggr node after `over`; after an OVER it declines.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null && over !== null) return p.fail('collate', p.current())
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
  p.index += 2
  const expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  if (!isWord(p.current(), 'AS')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const typeToken = p.current()
  if (typeToken?.kind !== 'word' || !CAST_TARGETS.has(typeToken.upper)) {
    return p.fail('cast-target', typeToken ?? null)
  }
  p.index += 1
  let dataType = typeToken.upper
  if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && isWord(p.current(), 'INTEGER')) {
    p.index += 1
  }
  // DOUBLE PRECISION is the same node as DOUBLE in Peggy's output.
  if (dataType === 'DOUBLE' && isWord(p.current(), 'PRECISION')) p.index += 1
  // Length and scale. Only DECIMAL(p[,s]), CHAR(n), TIME(n), DATETIME(n), BINARY(n) and FLOAT(n) are handled, with plain unsigned integers.
  let length: number | null = null
  let scale: number | null = null
  if (isOp(p.current(), '(')) {
    if (dataType !== 'DECIMAL' && dataType !== 'DEC' && dataType !== 'CHAR' && dataType !== 'NCHAR' && dataType !== 'TIME'
      && dataType !== 'DATETIME' && dataType !== 'BINARY' && dataType !== 'FLOAT') {
      return p.fail('cast-target', p.current())
    }
    const parsedLength = plainLength(p.peekAt(1))
    if (parsedLength === null) return p.fail('cast-target', p.current())
    // DATETIME(n) takes a fractional precision from 0 to 6. MySQL rejects 7 and above.
    if (dataType === 'DATETIME' && parsedLength.value > 6) return p.fail('cast-target', p.peekAt(1))
    const lengthToken = p.peekAt(1)
    // BINARY(n) takes n up to 4294967295. MySQL rejects 4294967296 and above (error 1439).
    if (dataType === 'BINARY' && parsedLength.value > 4294967295) return p.fail('cast-target', lengthToken ?? null)
    length = parsedLength.value
    p.index += 2
    if ((dataType === 'CHAR' || dataType === 'NCHAR' || dataType === 'TIME' || dataType === 'DATETIME' || dataType === 'BINARY' || dataType === 'FLOAT')
      && !isOp(p.current(), ')')) {
      return p.fail('cast-target', p.current())
    }
    if ((dataType === 'DECIMAL' || dataType === 'DEC') && isOp(p.current(), ',')) {
      const parsedScale = plainLength(p.peekAt(1))
      if (parsedScale === null) return p.fail('cast-target', p.current())
      scale = parsedScale.value
      p.index += 2
    }
    if (!isOp(p.current(), ')')) return p.fail('cast-target', p.current())
    p.index += 1
  }
  // A charset clause follows CHAR only, as MySQL 8.4 accepts it. Other targets decline.
  let charset: Array<Record<string, unknown>> | null = null
  if (dataType === 'CHAR' && (isWord(p.current(), 'CHARSET') || (isWord(p.current(), 'CHARACTER') && isWord(p.peekAt(1), 'SET')))) {
    const parsed = parseCastCharset(p)
    if (parsed === NO_MATCH) return NO_MATCH
    charset = parsed
  }
  // CHAR takes one text suffix, ASCII, UNICODE or BINARY, after its optional length. Peggy keeps the
  // upper-case word as an origin token in the suffix list.
  let textSuffix: string | null = null
  const suffixWord = p.current()
  if (charset === null && dataType === 'CHAR' && suffixWord?.kind === 'word'
    && (suffixWord.upper === 'ASCII' || suffixWord.upper === 'UNICODE' || suffixWord.upper === 'BINARY')) {
    textSuffix = suffixWord.upper
    p.index += 1
  }
  // CHAR BYTE and CHAR(n) BYTE mean BINARY (cast_char_byte_target), any length allowed.
  let byteForm = false
  if (charset === null && textSuffix === null && dataType === 'CHAR' && isWord(p.current(), 'BYTE')) {
    byteForm = true
    p.index += 1
  }
  if (charset === null && (isWord(p.current(), 'CHARACTER') || isWord(p.current(), 'CHARSET')
    || isWord(p.current(), 'BINARY') || isWord(p.current(), 'ASCII') || isWord(p.current(), 'UNICODE'))) {
    return p.fail('cast-target', p.current())
  }
  // cast_target: any base target takes a trailing ARRAY (the multi-valued index cast). CONVERT
  // does not: it uses cast_target_base directly, so the ARRAY check lives here only.
  const arraySuffix = isWord(p.current(), 'ARRAY')
  if (arraySuffix) p.index += 1
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  // DECIMAL and DEC take a precision up to 65 and a scale up to 30 and at most the precision. MySQL rejects the rest.
  if ((dataType === 'DECIMAL' || dataType === 'DEC') && length !== null && !convertSizeInRange('DECIMAL', length, scale)) {
    return p.fail('cast-target', typeToken)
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
// allowed, as Peggy reads them. The value must stay within the safe integer range.
function plainLength(token: Token | undefined): { value: number } | null {
  if (token?.kind !== 'number') return null
  const { intDigits, dot, exp, fracDigits } = token.parts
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
  p.index += 2
  const columns: Expr[] = []
  for (;;) {
    const column = p.parseExpr()
    if (column === NO_MATCH) return NO_MATCH
    if (column.type !== 'column_ref' || column.column === '*' || (column.collate !== undefined && column.collate !== null)) {
      return p.fail('match-column', p.current())
    }
    columns.push(column)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (!isWord(p.current(), 'AGAINST') || !isOp(p.peekAt(1), '(')) return p.fail('unexpected-token', p.current())
  p.index += 2
  const operand = p.current()
  const after = p.peekAt(1)
  let expr: Expr
  if (operand?.kind === 'string' && after?.kind !== 'string') {
    expr = { type: 'single_quote_string', value: operand.value } as unknown as Expr
  } else if (operand?.kind === 'dq' && after?.kind !== 'dq') {
    expr = { type: 'double_quote_string', value: operand.value } as unknown as Expr
  } else if (operand?.kind === 'param' && after?.kind !== 'param') {
    expr = { type: 'origin', value: '?' } as unknown as Expr
  } else {
    return p.fail('match-operand', operand ?? null)
  }
  p.index += 1
  if (isWord(p.current(), 'COLLATE')) return p.fail('match-operand', p.current())
  let mode: { type: 'origin', value: string } | null = null
  if (!isOp(p.current(), ')')) {
    const words: string[] = []
    for (let i = 0; ; i += 1) {
      const token = p.peekAt(i)
      if (token?.kind !== 'word' || !MATCH_MODE_WORDS.has(token.upper)) break
      words.push(token.upper)
    }
    const text = words.join(' ')
    if (!MATCH_MODES.includes(text)) return p.fail('match-mode', p.current())
    p.index += words.length
    mode = { type: 'origin', value: text }
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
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

  const origin = isWord(p.current(), 'CHARSET') ? 'CHARSET' : 'CHARACTER SET'
  p.index += origin === 'CHARSET' ? 1 : 2
  const name = p.current()
  let value: Record<string, unknown>
  if (name?.kind === 'word' && (!RESERVED_WORDS.has(name.upper) || name.upper === 'BINARY')) {
    value = { type: 'default', value: name.text }
  } else if (name?.kind === 'string') {
    value = { type: 'single_quote_string', value: name.value }
  } else if (name?.kind === 'dq') {
    value = { type: 'double_quote_string', value: name.value }
  } else {
    return p.fail('cast-target', name ?? null)
  }
  if (name?.kind === 'string' && p.peekAt(1)?.kind === 'string') return p.fail('cast-target', p.peekAt(1) ?? null)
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
  if (!isWord(p.current(), 'WHEN')) {
    const parsed = p.parseExpr()
    if (parsed === NO_MATCH) return NO_MATCH
    operand = parsed
  }
  const args: Array<Record<string, unknown>> = []
  while (isWord(p.current(), 'WHEN')) {
    p.index += 1
    const cond = p.parseExpr()
    if (cond === NO_MATCH) return NO_MATCH
    if (isOp(p.current(), ',')) return p.fail('case-condition-list', p.current())
    if (!isWord(p.current(), 'THEN')) return p.fail('unexpected-token', p.current())
    p.index += 1
    const result = p.parseExpr()
    if (result === NO_MATCH) return NO_MATCH
    args.push({ type: 'when', cond, result })
  }
  if (args.length === 0) return p.fail('unexpected-token', p.current())
  if (isWord(p.current(), 'ELSE')) {
    p.index += 1
    const result = p.parseExpr()
    if (result === NO_MATCH) return NO_MATCH
    args.push({ type: 'else', result })
  }
  if (!isWord(p.current(), 'END')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (isWord(p.current(), 'CASE')) return p.fail('case-end-case', p.current())
  // Peggy puts a COLLATE suffix after END on the case node as a direct `collate` key.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = { type: 'case', expr: operand, args }
  return (suffix === null ? node : { ...node, collate: suffix }) as unknown as Expr
}

// json_value_func: JSON_VALUE with exactly two arguments, then an optional RETURNING type, then
// ON EMPTY and ON ERROR in that order. The grammar's node always has returning, on_empty and
// on_error keys. Other argument counts, a reversed or repeated ON clause, and OVER decline.
export function parseJsonValue(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const doc = p.parseExpr()
  if (doc === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ',')) return p.fail('function', p.current())
  p.index += 1
  const path = p.parseExpr()
  if (path === NO_MATCH) return NO_MATCH
  let returning: Record<string, unknown> | null = null
  if (isWord(p.current(), 'RETURNING')) {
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
        if (second.kind !== 'ERROR') return p.fail('unexpected-token', p.current())
        onError = second.node
      }
    } else {
      onError = first.node
    }
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (startsWithOver(p.current())) return p.fail('window', p.current())
  // A COLLATE suffix lands on the json_value node as a direct `collate` key after `over`, as
  // jsonb_expr attaches it (b30 ORDER BY JSON_VALUE(...) COLLATE).
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: nameToken.text }] },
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
  p.index += 2
  const first = p.current()
  if (first?.kind === 'word' && !TRIM_POSITIONS.has(first.upper)
    && (first.upper.startsWith('BOTH') || first.upper.startsWith('LEADING') || first.upper.startsWith('TRAILING'))) {
    return p.fail('trim-position', first)
  }
  const args: Expr[] = []
  let position = false
  if (first?.kind === 'word' && TRIM_POSITIONS.has(first.upper)) {
    position = true
    args.push({ type: 'origin', value: first.text })
    p.index += 1
  }
  // The remove string, or the string itself when no FROM follows.
  let operand: Expr | null = null
  if (!isWord(p.current(), 'FROM')) {
    const parsed = p.parseExpr()
    if (parsed === NO_MATCH) return NO_MATCH
    operand = parsed
  }
  if (isWord(p.current(), 'FROM')) {
    if (operand !== null) args.push(operand)
    args.push({ type: 'origin', value: 'from' })
    p.index += 1
    const str = p.parseExpr()
    if (str === NO_MATCH) return NO_MATCH
    args.push(str)
  } else {
    if (position || operand === null) return p.fail('trim-from', p.current())
    args.push(operand)
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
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
  if (!isWord(p.current(), 'IN')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const str = p.parseExpr()
  if (str === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (startsWithOver(p.current())) return p.fail('window', p.current())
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
  p.index += 2
  const field = p.current()
  if (field?.kind !== 'word' || !EXTRACT_FIELDS.has(field.upper)) return p.fail('extract-field', field)
  p.index += 1
  if (!isWord(p.current(), 'FROM')) return p.fail('unexpected-token', p.current())
  p.index += 1
  let castType: string | null = null
  const castTok = p.current()
  if (castTok?.kind === 'word' && (EXTRACT_CAST_TYPES.has(castTok.upper) || castTok.upper === 'INTERVAL')) {
    if (!EXTRACT_CAST_TYPES.has(castTok.upper) || p.peekAt(1)?.kind !== 'string') {
      return p.fail('extract-cast', castTok)
    }
    castType = castTok.upper
    p.index += 1
  }
  const source = p.parseExpr()
  if (source === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const args = castType === null
    ? { field: field.text, source }
    : { field: field.text, cast_type: castType, source }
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
    || upper === 'TIMESTAMPDIFF' || upper === 'TIMESTAMPADD') return p.fail('function', p.current())
  const name: Record<string, unknown> = {
    name: [{ type: base.quoted ? 'backticks_quote_string' : 'default', value: base.text }],
    schema: { type: parts[0].quoted ? 'backticks_quote_string' : 'default', value: parts[0].text },
  }
  p.index += 1
  const args = parseArgList(p)
  if (args === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const over = parseOverClause(p)
  if (over === NO_MATCH) return NO_MATCH
  // jsonb_expr reads the COLLATE suffix into the function node, as for a plain call.
  const collate = parseCollateSuffix(p)
  if (collate === NO_MATCH) return NO_MATCH
  if (collate !== null && over !== null) return p.fail('collate', p.current())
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
export function parseDateTrunc(p: ParseContext, nameToken: WordToken): ExprResult {
  const start = p.index
  p.index += 2
  const first = p.parseExpr()
  if (first === NO_MATCH) { p.index = start; return p.fail('function', nameToken) }
  if (!isOp(p.current(), ',')) { p.index = start; return p.fail('function', nameToken) }
  p.index += 1
  const field = p.current()
  if (field?.kind !== 'word' || !EXTRACT_FIELDS.has(field.upper)) { p.index = start; return p.fail('function', nameToken) }
  p.index += 1
  if (!isOp(p.current(), ')')) { p.index = start; return p.fail('function', nameToken) }
  p.index += 1
  // A COLLATE suffix lands on the date_trunc node, as jsonb_expr attaches it.
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type: 'function',
    name: { name: [{ type: 'origin', value: 'date_trunc' }] },
    args: { type: 'expr_list', value: [first, { type: 'origin', value: field.text }] },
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
  const at = (i: number) => p.tokenAt(i)
  const isNamePart = (t: ReturnType<typeof at>): boolean =>
    t !== undefined && (t.kind === 'word' || t.kind === 'qident')
  const nameText = (t: Exclude<ReturnType<typeof at>, undefined>): string =>
    t.kind === 'qident' ? t.value : t.text
  const funcNameEnd = (i: number): number => {
    const first = at(i)
    if (!isNamePart(first)) return -1
    let j = i + 1
    if (isOp(at(j), '.')) {
      const second = at(j + 1)
      if (!isNamePart(second)) return i + 1 // `a.`: the name rule fails, nothing consumed here
      j += 2
    }
    return j
  }
  const primary = (i: number): number => {
    const t = at(i)
    if (t === undefined) return -1
    // proc_func_call_args: name ( list? )
    const nEnd = funcNameEnd(i)
    if (nEnd >= 0 && isOp(at(nEnd), '(')) {
      let j = nEnd + 1
      const head = primary(j)
      if (head >= 0) {
        j = head
        for (;;) {
          if (!isOp(at(j), ',')) break
          const next = primary(j + 1)
          if (next < 0) break
          j = next
        }
      }
      if (isOp(at(j), ')')) return j + 1
    }
    if (t.kind === 'number' || t.kind === 'string' || t.kind === 'dq' || t.kind === 'lit' || t.kind === 'var') return i + 1
    if (t.kind === 'word' && (t.upper === 'TRUE' || t.upper === 'FALSE' || t.upper === 'NULL')) return i + 1
    // column_ref: 1-3 dotted parts (the last part is any name). A single bare part must not be
    // reserved; dotted chains take their table parts from ident_name, which accepts any word.
    if (isNamePart(t)) {
      const parts: NonNullable<ReturnType<typeof at>>[] = [t]
      let k = i
      while (parts.length < 3 && isOp(at(k + 1), '.')) {
        const part = at(k + 2)
        if (!isNamePart(part)) break
        parts.push(part as NonNullable<ReturnType<typeof at>>)
        k += 2
      }
      const firstWordOk = t.kind === 'qident' || (t.kind === 'word' && !RESERVED_WORDS.has(t.upper))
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
        if (isWord(at(k + 1), 'COLLATE')) {
          const collateName = at(k + 2)
          if (collateName !== undefined && (collateName.kind === 'qident' || collateName.kind === 'dq' ||
            collateName.kind === 'string' || (collateName.kind === 'word' && !RESERVED_WORDS.has(collateName.upper)))) k += 2
        }
        return k + 1
      }
    }
    // proc_fun_call_without_args: a bare or dotted name, no column registration.
    if (nEnd >= 0) return nEnd
    if (t.kind === 'param') return i + 1
    if (isOp(t, '(')) {
      const inner = additive(i + 1)
      if (inner >= 0 && isOp(at(inner), ')')) return inner + 1
    }
    return -1
  }
  const multiplicative = (i: number): number => {
    let j = primary(i)
    if (j < 0) return -1
    for (;;) {
      const t = at(j)
      if (!(isOp(t, '*') || isOp(t, '/') || isOp(t, '%') || isWord(t, 'DIV') || isWord(t, 'MOD'))) break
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
      const t = at(j)
      if (!(isOp(t, '+') || isOp(t, '-'))) break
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
  if (isWord(p.current(), 'USING')) {
    // convert_args' USING alternative: the suffix lands on the whole operand node whatever its
    // type, and the charset is an ident_name, so a reserved word like BINARY is legal there.
    p.index += 1
    const charTok = p.current()
    if (charTok?.kind !== 'word') return p.fail('convert-charset', charTok ?? null)
    p.index += 1
    if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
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
    const suffixed = { ...(operand as object), suffix: `USING ${charTok.upper}` } as unknown as Expr
    return convertNode([suffixed], collate)
  }
  if (!isConvertOperand(operand)) return p.fail('convert-operand', p.current())
  if (!isOp(p.current(), ',')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const target = parseConvertTarget(p)
  if (target === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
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
  const tok = p.current()
  if (tok?.kind !== 'word') return p.fail('convert-target', tok ?? null)
  let dataType = tok.upper
  if (!CONVERT_TARGET_NAMES.has(dataType)) return p.fail('convert-target', tok)
  p.index += 1
  if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && isWord(p.current(), 'INTEGER')) p.index += 1
  if (dataType === 'DOUBLE' && isWord(p.current(), 'PRECISION')) {
    dataType = 'DOUBLE PRECISION'
    p.index += 1
  }
  let length: number | null = null
  let scale: number | null = null
  if (isOp(p.current(), '(')) {
    if (!CONVERT_SIZED.has(dataType)) return p.fail('convert-target', p.current())
    const parsedLength = plainLength(p.peekAt(1))
    if (parsedLength === null) return p.fail('convert-target', p.current())
    length = parsedLength.value
    p.index += 2
    if (dataType === 'DECIMAL' && isOp(p.current(), ',')) {
      const parsedScale = plainLength(p.peekAt(1))
      if (parsedScale === null) return p.fail('convert-target', p.current())
      scale = parsedScale.value
      p.index += 2
    }
    if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
    p.index += 1
  }
  if (length !== null && !convertSizeInRange(dataType, length, scale)) return p.fail('convert-target', tok)
  const datatype = (rest: Record<string, unknown>) => ({ type: 'datatype', dataType, ...rest })
  // CHAR suffixes. The convert_args action turns a target that carries a non-empty suffix list
  // into an origin node: CHARACTER SET keeps the name as `value` with a `prefix`-tagged suffix
  // object, and the CHARSET / ASCII / UNICODE / BINARY forms join the clause words into `value`.
  // CHAR BYTE folds to the plain BINARY datatype node because its suffix list is empty.
  if (dataType === 'CHAR') {
    const dataTypeStr = length === null ? 'CHAR' : `CHAR(${length})`
    if (isWord(p.current(), 'CHARSET') || (isWord(p.current(), 'CHARACTER') && isWord(p.peekAt(1), 'SET'))) {
      const cs = parseCastCharset(p)
      if (cs === NO_MATCH) return NO_MATCH
      if (cs[0].value === 'CHARACTER SET') {
        return { type: 'origin', value: dataTypeStr, suffix: { prefix: 'CHARACTER SET', ...(cs[1] as Record<string, unknown>) } }
      }
      return { type: 'origin', value: [dataTypeStr, ...cs.map((s) => s.value)].join(' ') }
    }
    const suffixWord = p.current()
    if (suffixWord?.kind === 'word'
      && (suffixWord.upper === 'ASCII' || suffixWord.upper === 'UNICODE' || suffixWord.upper === 'BINARY')) {
      p.index += 1
      return { type: 'origin', value: `${dataTypeStr} ${suffixWord.upper}` }
    }
    if (isWord(p.current(), 'BYTE')) {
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
      if (length !== null && dataType !== 'DATETIME') return p.fail('convert-target', tok)
      if (length !== null) return datatype({ length, parentheses: true, suffix: [] })
      return datatype({})
    case 'DOUBLE':
    case 'DOUBLE PRECISION':
      if (length !== null) return p.fail('convert-target', tok)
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
      return p.fail('convert-target', tok)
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
export function parseTimestampDiff(p: ParseContext, nameToken: WordToken): ExprResult {
  const unit = p.tokenAt(p.index + 2)
  // Compound units such as HOUR_SECOND are syntax errors in Peggy's output, so they decline.
  if (unit?.kind !== 'word' || !INTERVAL_UNITS.has(unit.upper) || unit.upper.includes('_')) {
    return p.fail('timestampdiff-unit', unit)
  }
  const after = p.tokenAt(p.index + 3)
  if (!isOp(after, ',') && !isOp(after, ')')) return p.fail('timestampdiff-unit', after)
  p.index += 3
  if (p.collectMeta) p.addColumnEntry(`select${QSEP}null${QSEP}${escData(unit.text)}`)
  const args: Expr[] = [{ type: 'origin', value: unit.text }]
  while (isOp(p.current(), ',')) {
    p.index += 1
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg)
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (startsWithOver(p.current())) return p.fail('window', p.current())
  // A COLLATE suffix lands on the timestampdiff/timestampadd node as a direct `collate` key after
  // `over`, as jsonb_expr attaches it (b31 ORDER BY TIMESTAMPDIFF(...) COLLATE).
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: nameToken.text }] },
    args : { type: 'expr_list', value: args },
    over : null,
    ...(suffix === null ? {} : { collate: suffix }),
  } as unknown as Expr
}

// INSERT(str, pos, len, newstr) and INTERVAL(n, a, b, ...). The baseline takes any number of
// arguments here, so this takes one or more expressions and declines an empty list. The name keeps
// its input spelling. OVER declines.
export function parseArgFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  if (isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  const args: Expr[] = []
  for (;;) {
    const arg = parseArg(p)
    if (arg === NO_MATCH) return NO_MATCH
    args.push(arg)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (startsWithOver(p.current())) return p.fail('window', p.current())
  // A COLLATE suffix lands on the call node, as jsonb_expr attaches it (INTERVAL( and INSERT().
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: nameToken.text }] },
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
  const typeToken = p.current()
  if (typeToken?.kind !== 'word' || !RETURNING_TYPES.has(typeToken.upper)) {
    return p.fail('cast-target', typeToken ?? null)
  }
  p.index += 1
  let dataType = typeToken.upper
  if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && isWord(p.current(), 'INTEGER')) {
    p.index += 1
  }
  if (dataType === 'DOUBLE' && isWord(p.current(), 'PRECISION')) {
    p.index += 1
    dataType = 'DOUBLE PRECISION'
  }
  let length: number | null = null
  let scale: number | null = null
  if (isOp(p.current(), '(')) {
    if (dataType !== 'DECIMAL' && dataType !== 'CHAR' && dataType !== 'TIME' && dataType !== 'DATETIME') {
      return p.fail('cast-target', p.current())
    }
    const parsedLength = plainLength(p.peekAt(1))
    if (parsedLength === null) return p.fail('cast-target', p.current())
    // DATETIME takes a fractional precision from 0 to 6, as in CAST.
    if (dataType === 'DATETIME' && parsedLength.value > 6) return p.fail('cast-target', p.peekAt(1))
    length = parsedLength.value
    p.index += 2
    if (dataType === 'DECIMAL' && isOp(p.current(), ',')) {
      const parsedScale = plainLength(p.peekAt(1))
      if (parsedScale === null) return p.fail('cast-target', p.current())
      scale = parsedScale.value
      p.index += 2
    }
    if (!isOp(p.current(), ')')) return p.fail('cast-target', p.current())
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
  if (!isWord(p.current(), 'CHARACTER') || !isWord(p.peekAt(1), 'SET')) return null
  const value = p.peekAt(2)
  if (!value || (value.kind !== 'word' && value.kind !== 'dq' && value.kind !== 'string' && value.kind !== 'qident')) {
    return p.fail('cast-target', value ?? null)
  }
  p.index += 3
  return value.kind === 'word' ? value.text : value.value
}

// One ON EMPTY or ON ERROR clause, as { kind, node }. Returns null when the next token does
// not start a behavior, and NO_MATCH when the clause is one this path does not handle.
function parseJsonOnClause(p: ParseContext): { kind: 'EMPTY' | 'ERROR', node: Record<string, unknown> } | null | NoMatch {
  const token = p.current()
  let behavior: 'ERROR' | 'NULL' | 'DEFAULT'
  let value: Expr | null = null
  if (isWord(token, 'NULL')) {
    behavior = 'NULL'
    p.index += 1
  } else if (isWord(token, 'ERROR')) {
    behavior = 'ERROR'
    p.index += 1
  } else if (isWord(token, 'DEFAULT')) {
    behavior = 'DEFAULT'
    p.index += 1
    const parsed = parseJsonDefaultValue(p)
    if (parsed === NO_MATCH) return NO_MATCH
    value = parsed
  } else {
    return null
  }
  if (!isWord(p.current(), 'ON')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const which = p.current()
  if (isWord(which, 'EMPTY')) {
    p.index += 1
    return { kind: 'EMPTY', node: { type: 'on empty', behavior, value } }
  }
  if (isWord(which, 'ERROR')) {
    p.index += 1
    return { kind: 'ERROR', node: { type: 'on error', behavior, value } }
  }
  return p.fail('unexpected-token', which ?? null)
}

// The DEFAULT value of an ON clause. Adjacent single-quoted strings concatenate. A sign counts
// only when it touches the digits, as in parseUnary. NULL, expressions and other forms decline.
function parseJsonDefaultValue(p: ParseContext): ExprResult {
  const token = p.current()
  if (token?.kind === 'string') {
    let value = ''
    let current: Token | undefined = token
    while (current?.kind === 'string') {
      value += current.value
      p.index += 1
      current = p.current()
    }
    return { type: 'single_quote_string', value } as unknown as Expr
  }
  if (token?.kind === 'dq') {
    p.index += 1
    return { type: 'double_quote_string', value: token.value } as unknown as Expr
  }
  if (token?.kind === 'number') {
    p.index += 1
    return numericLiteral('', token.parts) as unknown as Expr
  }
  if (token && isOp(token, '-')) {
    const next = p.peekAt(1)
    if (next?.kind === 'number' && next.pos === token.end && next.parts.intDigits !== '') {
      p.index += 2
      return numericLiteral(token.text, next.parts) as unknown as Expr
    }
    return p.fail('json-default', token)
  }
  if (isWord(token, 'TRUE') || isWord(token, 'FALSE')) {
    p.index += 1
    return { type: 'bool', value: token?.kind === 'word' && token.upper === 'TRUE' } as unknown as Expr
  }
  return p.fail('json-default', token ?? null)
}
