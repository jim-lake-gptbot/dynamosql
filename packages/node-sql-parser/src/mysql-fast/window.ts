import { NO_MATCH } from './ast'
import type { Expr, NoMatch, WindowClause } from './ast'
import type { ParseContext } from './context'
import { isWord, isOp } from './tokens'
import type { Token, WordToken } from './scanner'
import { parseOrderByClause } from './orderby'
import RESERVED_WORDS from './reserved-words'

// Words that start the body of a window specification, so they cannot be a base window name.
const WINDOW_SPEC_KEYWORDS: ReadonlySet<string> = new Set(['PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS'])

// window_specification as Peggy returns it: optional base name, partition, order and frame.
type WindowSpec = {
  name: string | null
  partitionby: Array<{ expr: Expr, as: null }> | null
  orderby: unknown
  window_frame_clause: Record<string, unknown> | null
}

// Window-only function names. Without OVER they decline, because Peggy's plain function node
// for them is not reproduced here. With OVER they use the same argument form as any function.
export const WINDOW_FUNCTIONS: ReadonlySet<string> = new Set([
  'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'PERCENT_RANK', 'CUME_DIST', 'LAG', 'LEAD',
  'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE', 'NTILE',
])

// over_partition with an inline specification: OVER ( [PARTITION BY expr, ...] [ORDER BY item, ...] ).
// The caller has consumed the closing parenthesis of the function call. Returns null when the
// next token is not OVER, so the caller keeps `over: null`.
//
// Shapes verified against Peggy: OVER () gives all-null keys, PARTITION BY items are
// { expr, as: null }, and ORDER BY items are { expr, type } with type null, 'ASC' or 'DESC'.
// A frame clause is ROWS or RANGE, with one bound or BETWEEN a AND b. Bounds are a plain integer
// with PRECEDING or FOLLOWING, UNBOUNDED PRECEDING or FOLLOWING, and CURRENT ROW. Peggy keeps
// the bound text as written, so other spellings decline. GROUPS declines.
// A named window (OVER w, OVER (w ...)) and anything else after the specification decline.
// Frame clause after ROWS or RANGE, with the keyword already consumed. The unit is the lower case
// word, as Peggy keeps it. BETWEEN gives a binary_expr; a single bound gives { type, expr }.
function parseFrameClause(p: ParseContext, unit: 'rows' | 'range'): Record<string, unknown> | NoMatch {
  if (isWord(p.current(), 'BETWEEN')) {
    p.index += 1
    const start = parseFrameBound(p, true)
    if (start === NO_MATCH) return NO_MATCH
    if (!isWord(p.current(), 'AND')) return p.fail('window', p.current())
    p.index += 1
    const end = parseFrameBound(p, true)
    if (end === NO_MATCH) return NO_MATCH
    return {
      type: 'binary_expr',
      operator: 'BETWEEN',
      left: { type: 'origin', value: unit },
      right: { type: 'expr_list', value: [start, end] },
    }
  }
  const bound = parseFrameBound(p, false)
  if (bound === NO_MATCH) return NO_MATCH
  return { type: unit, expr: bound }
}

// PRECEDING, or FOLLOWING when allowed. Peggy rejects FOLLOWING in a single bound, so that
// position passes allowFollowing as false. BETWEEN allows it at both ends.
function isDirection(token: Token | undefined, allowFollowing: boolean): token is WordToken {
  return isWord(token, 'PRECEDING') || (allowFollowing && isWord(token, 'FOLLOWING'))
}

// One frame bound. CURRENT ROW is an origin node with the lower case text. UNBOUNDED is an origin
// node with the upper case text. A plain integer is a number node holding the digits and the
// upper case direction, and leading zeros decline. Any other bound declines.
function parseFrameBound(p: ParseContext, allowFollowing: boolean): Record<string, unknown> | NoMatch {
  const token = p.current()
  if (isWord(token, 'CURRENT')) {
    if (!isWord(p.peekAt(1), 'ROW')) return p.fail('window', p.peekAt(1))
    p.index += 2
    return { type: 'origin', value: 'current row' }
  }
  if (isWord(token, 'UNBOUNDED')) {
    const direction = p.peekAt(1)
    if (!isDirection(direction, allowFollowing)) return p.fail('window', direction)
    p.index += 2
    return { type: 'origin', value: `UNBOUNDED ${direction.upper}` }
  }
  if (token?.kind === 'number' && /^(0|[1-9][0-9]*)$/.test(token.text)) {
    // Peggy emits a bigint node at and above MAX_SAFE_INTEGER, so those bounds decline.
    if (BigInt(token.text) >= BigInt(Number.MAX_SAFE_INTEGER)) return p.fail('window', token)
    const direction = p.peekAt(1)
    if (!isDirection(direction, allowFollowing)) return p.fail('window', direction)
    p.index += 2
    return { type: 'number', value: `${token.text} ${direction.upper}` }
  }
  return p.fail('window', token)
}

// True for OVER and any longer word that starts with OVER (Peggy has no identifier boundary there).
export function startsWithOver(token: Token | undefined): boolean {
  return token?.kind === 'word' && token.upper.startsWith('OVER')
}

// A word that can name a window: a plain identifier, not reserved. Quoted names decline.
function windowNameToken(token: Token | undefined): WordToken | null {
  if (token?.kind !== 'word' || RESERVED_WORDS.has(token.upper)) return null
  return token
}

// The inside of window_specification: [base name] [PARTITION BY ...] [ORDER BY ...] [frame].
// The caller has consumed the opening parenthesis and checks the closing one. The base name keeps
// its input spelling, as Peggy keeps it.
function parseWindowSpecBody(p: ParseContext): WindowSpec | NoMatch {
  let name: string | null = null
  const first = p.current()
  if (first?.kind === 'word' && !WINDOW_SPEC_KEYWORDS.has(first.upper)) {
    const base = windowNameToken(first)
    if (base === null) return p.fail('window', first)
    name = base.text
    p.index += 1
  }
  let partitionby: Array<{ expr: Expr, as: null }> | null = null
  const keysStart = p.index
  if (isWord(p.current(), 'PARTITION') && isWord(p.peekAt(1), 'BY')) {
    p.index += 2
    partitionby = []
    for (;;) {
      const expr = p.parseExpr()
      if (expr === NO_MATCH) return NO_MATCH
      partitionby.push({ expr, as: null })
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
  }
  const orderby = parseOrderByClause(p)
  if (orderby === NO_MATCH) return NO_MATCH
  // Peggy adds string literals in PARTITION BY and ORDER BY to columnList, and the fast path does not
  // reproduce that order yet, so any string or double-quoted token in the key list declines.
  for (let i = keysStart; i < p.index; i += 1) {
    const kind = p.tokenAt(i)?.kind
    if (kind === 'string' || kind === 'dq') return p.fail('window', p.tokenAt(i))
  }
  let frame: Record<string, unknown> | null = null
  const unitToken = p.current()
  if (isWord(unitToken, 'ROWS') || isWord(unitToken, 'RANGE')) {
    p.index += 1
    const parsed = parseFrameClause(p, unitToken.upper === 'ROWS' ? 'rows' : 'range')
    if (parsed === NO_MATCH) return NO_MATCH
    frame = parsed
  }
  return { name, partitionby, orderby, window_frame_clause: frame }
}

export function parseOverClause(p: ParseContext): Record<string, unknown> | null | NoMatch {
  // Peggy matches OVER without an identifier boundary, so `OVERd` after a call is OVER with the
  // named window d. The scanner reads one word, so a longer word starting with OVER declines.
  if (startsWithOver(p.current())) {
    if (!isWord(p.current(), 'OVER')) return p.fail('window', p.current())
  }
  if (!isWord(p.current(), 'OVER')) return null
  p.index += 1
  if (!isOp(p.current(), '(')) {
    // OVER name refers to a window of the WINDOW clause. The name keeps its input spelling.
    const ref = windowNameToken(p.current())
    if (ref === null) return p.fail('window', p.current())
    p.index += 1
    return { type: 'window', as_window_specification: ref.text }
  }
  p.index += 1
  const spec = parseWindowSpecBody(p)
  if (spec === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('window', p.current())
  p.index += 1
  return {
    type: 'window',
    as_window_specification: {
      window_specification: spec,
      parentheses: true,
    },
  }
}

// window_clause: WINDOW name AS (spec) [, name AS (spec)]. The caller is at WINDOW. A repeated
// name (compared without case) declines, so Peggy handles it.
export function parseWindowClause(p: ParseContext): WindowClause | NoMatch {
  p.index += 1
  const expr: WindowClause['expr'] = []
  const seen = new Set<string>()
  for (;;) {
    const nameToken = windowNameToken(p.current())
    if (nameToken === null) return p.fail('window', p.current())
    if (seen.has(nameToken.upper)) return p.fail('window', nameToken)
    seen.add(nameToken.upper)
    p.index += 1
    if (!isWord(p.current(), 'AS')) return p.fail('window', p.current())
    p.index += 1
    if (!isOp(p.current(), '(')) return p.fail('window', p.current())
    p.index += 1
    const spec = parseWindowSpecBody(p)
    if (spec === NO_MATCH) return NO_MATCH
    if (!isOp(p.current(), ')')) return p.fail('window', p.current())
    p.index += 1
    expr.push({ name: nameToken.text, as_window_specification: { window_specification: spec, parentheses: true } })
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  return { keyword: 'window', type: 'window', expr }
}

// OVER tokens are lexed from the stream's own text, so a token whose upper is 'OVER' is impossible
// when the text contains no case-insensitive `over` substring. windowReferencesMatch then finds no
// reference: an empty refs passes both early checks and the definition loop runs zero times, so the
// result is true whatever the window clause is. This gate is exact, not a heuristic: quoted
// identifiers, comments and hint bodies that spell the letters still match it and take the scan.
const OVER_TEXT_RE = /over/i

// Checks that the OVER references of the statement match its WINDOW clause. Every OVER name, and
// every base name inside OVER (...), must be defined, and every defined name must be used. The scan
// covers the tokens from the SELECT keyword to the current position. A second SELECT in that range
// declines, so an OVER inside a subquery cannot count for this select.
export function windowReferencesMatch(p: ParseContext, selectStart: number, window: WindowClause | null): boolean {
  if (!OVER_TEXT_RE.test(p.stream.source)) return true
  // Collect the window names this select refers to. An inline OVER (...) with no base name has
  // nothing to match, so a select without a WINDOW clause and without named references passes.
  const refs = new Set<string>()
  let nestedSelect = false
  for (let i = selectStart + 1; i < p.index; i += 1) {
    const token = p.tokenAt(i)
    if (isWord(token, 'SELECT')) nestedSelect = true
    if (!isWord(token, 'OVER')) continue
    const next = p.tokenAt(i + 1)
    if (next?.kind === 'word') {
      refs.add(next.upper)
    } else if (isOp(next, '(')) {
      const base = p.tokenAt(i + 2)
      if (base?.kind === 'word' && !WINDOW_SPEC_KEYWORDS.has(base.upper)) refs.add(base.upper)
    }
  }
  if (window === null && refs.size === 0) return true
  // A named reference inside a nested select could belong to that select's own WINDOW clause, so
  // the statement declines rather than guess which select owns it.
  if (nestedSelect && refs.size > 0) return false
  // MySQL accepts a WINDOW definition that no OVER uses, and Peggy does too. A reference with no
  // definition is rejected by MySQL but accepted by Peggy, so that case still declines.
  const defined = new Set<string>((window?.expr ?? []).map((item) => item.name.toUpperCase()))
  for (const name of refs) {
    if (!defined.has(name)) return false
  }
  return true
}
