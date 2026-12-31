import { NO_MATCH } from './ast'
import type { Expr, NoMatch, WindowClause } from './ast'
import type { ParseContext } from './context'
import {
  CODE_COUNT, CODE_IS_WORD, CODE_UPPER, C_AND, C_AS, C_BETWEEN, C_BY, C_COMMA, C_CURRENT, C_DQ,
  C_FOLLOWING, C_INTERVAL, C_LP, C_NUM, C_OVER, C_PARTITION, C_PRECEDING, C_RANGE, C_RP, C_ROW, C_ROWS,
  C_STR, C_WORD,
} from './codes'
import { parseOrderByClause } from './orderby'
import { numericLiteral } from './number'
import { INTERVAL_UNITS } from './constants'

// Words that start the body of a window specification, so they cannot be a base window name.
// All five carry dedicated codes except GROUPS (codebook overflow, C_WORD upper compare).
const WINDOW_SPEC_KEYWORDS: ReadonlySet<string> = new Set(['PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS'])
const WINDOW_SPEC_CODES: Uint8Array = (() => {
  const table = new Uint8Array(CODE_COUNT)
  for (const [c, u] of CODE_UPPER.entries()) {
    if (u !== null && CODE_IS_WORD[c] === 1 && WINDOW_SPEC_KEYWORDS.has(u)) table[c] = 1
  }
  return table
})()

// window_specification as Peggy returns it: optional base name, partition, order and frame.
type WindowSpec = {
  name: string | null
  partitionby: Array<{ expr: Expr, as: null }> | null
  orderby: unknown
  window_frame_clause: Record<string, unknown> | null
}

// Window-only function names. Without OVER they decline, because Peggy's plain function node
// for them is not reproduced here. With OVER they use the same argument form as any function.
// Every name is codebook overflow (no dedicated code), so consumers test the set over upperAt
// behind a C_WORD gate (see functions.ts).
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
  if (p.code() === C_BETWEEN) {
    p.index += 1
    const start = parseFrameBound(p, true)
    if (start === NO_MATCH) return NO_MATCH
    if (p.code() !== C_AND) return p.failAt('window', p.index)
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
function isDirectionAt(p: ParseContext, index: number, allowFollowing: boolean): boolean {
  const code = p.stream.codeAt(index)
  return code === C_PRECEDING || (allowFollowing && code === C_FOLLOWING)
}

// One frame bound. CURRENT ROW is an origin node with the lower case text. UNBOUNDED is an origin
// node with the upper case text. A plain integer is a number node holding the digits and the
// upper case direction, and leading zeros decline. Any other bound declines.
function parseFrameBound(p: ParseContext, allowFollowing: boolean): Record<string, unknown> | NoMatch {
  const stream = p.stream
  const index = p.index
  const code = stream.codeAt(index)
  if (code === C_CURRENT) {
    const row = stream.codeAt(index + 1)
    if (row !== C_ROW) return p.failAt('window', index + 1)
    p.index += 2
    return { type: 'origin', value: 'current row' }
  }
  if (code === C_WORD && stream.upperAt(index) === 'UNBOUNDED') {
    // UNBOUNDED is codebook overflow (no dedicated code): the old isWord(token, 'UNBOUNDED') maps
    // to the C_WORD gate + exact upper, matching the scanner's classification.
    const dirIndex = index + 1
    if (!isDirectionAt(p, dirIndex, allowFollowing)) return p.failAt('window', dirIndex)
    p.index += 2
    return { type: 'origin', value: `UNBOUNDED ${stream.upperAt(dirIndex)}` }
  }
  if (code === C_NUM) {
    // The old code tested and emitted the number's token TEXT; numberTextAt returns exactly the
    // bridge text (plainInt ? intDigits : span slice) — see the tokens.ts doc comment.
    const text = stream.numberTextAt(index)
    if (/^(0|[1-9][0-9]*)$/.test(text)) {
      // Peggy emits a bigint node at and above MAX_SAFE_INTEGER, so those bounds decline.
      if (BigInt(text) >= BigInt(Number.MAX_SAFE_INTEGER)) return p.failAt('window', index)
      const dirIndex = index + 1
      if (!isDirectionAt(p, dirIndex, allowFollowing)) return p.failAt('window', dirIndex)
      p.index += 2
      return { type: 'number', value: `${text} ${stream.upperAt(dirIndex)}` }
    }
  }
  // interval_expr bound (WP-C3b B3): `RANGE [BETWEEN] INTERVAL 1 DAY PRECEDING ...`. The node is
  // the interval spread plus the uppercase origin suffix; only a plain number value is modeled,
  // and a parenthesized `INTERVAL (` (which the expression path reads as the function form) keeps
  // declining.
  if (code === C_INTERVAL) {
    const valueIndex = index + 1
    if (stream.codeAt(valueIndex) !== C_NUM) return p.failAt('window', valueIndex)
    const node = numericLiteral('', stream.partsAt(valueIndex))
    if (node.type !== 'number') return p.failAt('window', valueIndex)
    const unitIndex = index + 2
    // INTERVAL_UNITS is fully codebook overflow: the word test is the C_WORD gate + set lookup,
    // the same as the old `unit?.kind !== 'word' || !INTERVAL_UNITS.has(unit.upper)` pair.
    if (stream.codeAt(unitIndex) !== C_WORD || !INTERVAL_UNITS.has(stream.upperAt(unitIndex))) return p.failAt('window', unitIndex)
    const dirIndex = index + 3
    if (!isDirectionAt(p, dirIndex, allowFollowing)) return p.failAt('window', dirIndex)
    p.index += 4
    return {
      type: 'interval',
      expr: node,
      unit: stream.upperAt(unitIndex).toLowerCase(),
      suffix: { type: 'origin', value: stream.upperAt(dirIndex) },
    }
  }
  return p.failAt('window', index)
}

// True for OVER and any longer word that starts with OVER (Peggy has no identifier boundary
// there). C_OVER covers the exact spelling; only a generic C_WORD can be a longer OVER-prefixed
// word (no other dedicated word starts with OVER), so the slice runs only there. (The old
// exported startsWithOver(token) has no callers outside this module after the port.)
function startsWithOverAt(p: ParseContext, index: number): boolean {
  const code = p.stream.codeAt(index)
  return code === C_OVER || (code === C_WORD && p.stream.upperAt(index).startsWith('OVER'))
}

// A word that can name a window: a plain identifier, not reserved. Quoted names decline.
// The old windowNameToken returned the token; the port answers the predicate over the ordinal and
// the caller reads the text/upper payloads it needs (all on the accepted path).
function isWindowNameAt(p: ParseContext, index: number): boolean {
  const code = p.stream.codeAt(index)
  return CODE_IS_WORD[code] === 1 && !p.stream.isReservedAt(index)
}

// The inside of window_specification: [base name] [PARTITION BY ...] [ORDER BY ...] [frame].
// The caller has consumed the opening parenthesis and checks the closing one. The base name keeps
// its input spelling, as Peggy keeps it.
function parseWindowSpecBody(p: ParseContext): WindowSpec | NoMatch {
  const stream = p.stream
  let name: string | null = null
  const firstIndex = p.index
  const firstCode = stream.codeAt(firstIndex)
  if (CODE_IS_WORD[firstCode] === 1 && !(WINDOW_SPEC_CODES[firstCode] === 1 ||
    (firstCode === C_WORD && WINDOW_SPEC_KEYWORDS.has(stream.upperAt(firstIndex))))) {
    if (!isWindowNameAt(p, firstIndex)) return p.failAt('window', firstIndex)
    name = stream.textAt(firstIndex)
    p.index += 1
  }
  let partitionby: Array<{ expr: Expr, as: null }> | null = null
  const keysStart = p.index
  if (stream.codeAt(p.index) === C_PARTITION && stream.codeAt(p.index + 1) === C_BY) {
    p.index += 2
    partitionby = []
    for (;;) {
      const expr = p.parseExpr()
      if (expr === NO_MATCH) return NO_MATCH
      partitionby.push({ expr, as: null })
      if (p.code() !== C_COMMA) break
      p.index += 1
    }
  }
  const orderby = parseOrderByClause(p)
  if (orderby === NO_MATCH) return NO_MATCH
  // Peggy adds string literals in PARTITION BY and ORDER BY to columnList, and the fast path does not
  // reproduce that order yet, so any string or double-quoted token in the key list declines.
  for (let i = keysStart; i < p.index; i += 1) {
    const code = stream.codeAt(i)
    if (code === C_STR || code === C_DQ) return p.failAt('window', i)
  }
  let frame: Record<string, unknown> | null = null
  const unitCode = p.code()
  if (unitCode === C_ROWS || unitCode === C_RANGE) {
    p.index += 1
    const parsed = parseFrameClause(p, unitCode === C_ROWS ? 'rows' : 'range')
    if (parsed === NO_MATCH) return NO_MATCH
    frame = parsed
  }
  return { name, partitionby, orderby, window_frame_clause: frame }
}

export function parseOverClause(p: ParseContext): Record<string, unknown> | null | NoMatch {
  // Peggy matches OVER without an identifier boundary, so `OVERd` after a call is OVER with the
  // named window d. The scanner reads one word, so a longer word starting with OVER declines.
  if (startsWithOverAt(p, p.index)) {
    if (p.code() !== C_OVER) return p.failAt('window', p.index)
  }
  if (p.code() !== C_OVER) return null
  p.index += 1
  if (p.code() !== C_LP) {
    // OVER name refers to a window of the WINDOW clause. The name keeps its input spelling.
    const refIndex = p.index
    if (!isWindowNameAt(p, refIndex)) return p.failAt('window', refIndex)
    p.index += 1
    return { type: 'window', as_window_specification: p.stream.textAt(refIndex) }
  }
  p.index += 1
  const spec = parseWindowSpecBody(p)
  if (spec === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('window', p.index)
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
    const nameIndex = p.index
    if (!isWindowNameAt(p, nameIndex)) return p.failAt('window', nameIndex)
    const upper = p.stream.upperAt(nameIndex)
    if (seen.has(upper)) return p.failAt('window', nameIndex)
    seen.add(upper)
    p.index += 1
    if (p.code() !== C_AS) return p.failAt('window', p.index)
    p.index += 1
    if (p.code() !== C_LP) return p.failAt('window', p.index)
    p.index += 1
    const spec = parseWindowSpecBody(p)
    if (spec === NO_MATCH) return NO_MATCH
    if (p.code() !== C_RP) return p.failAt('window', p.index)
    p.index += 1
    expr.push({ name: p.stream.textAt(nameIndex), as_window_specification: { window_specification: spec, parentheses: true } })
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return { keyword: 'window', type: 'window', expr }
}
