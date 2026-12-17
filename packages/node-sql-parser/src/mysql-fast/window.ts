import { NO_MATCH } from './ast'
import type { Expr, NoMatch } from './ast'
import type { ParseContext } from './context'
import { isWord, isOp } from './tokens'
import type { Token, WordToken } from './scanner'
import { parseOrderByClause } from './orderby'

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

export function parseOverClause(p: ParseContext): Record<string, unknown> | null | NoMatch {
  // Peggy matches OVER without an identifier boundary, so `OVERd` after a call is OVER with the
  // named window d. The scanner reads one word, so a longer word starting with OVER declines.
  if (startsWithOver(p.current())) {
    if (!isWord(p.current(), 'OVER')) return p.fail('window', p.current())
  }
  if (!isWord(p.current(), 'OVER')) return null
  p.index += 1
  if (!isOp(p.current(), '(')) return p.fail('window', p.current())
  p.index += 1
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
  if (!isOp(p.current(), ')')) return p.fail('window', p.current())
  p.index += 1
  return {
    type: 'window',
    as_window_specification: {
      window_specification: { name: null, partitionby, orderby, window_frame_clause: frame },
      parentheses: true,
    },
  }
}
