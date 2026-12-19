// Shared classifier for the TRIM argument-list correction. Used by trim-approvals.mts and by the
// difftest suites that compare against the frozen baseline. It only decides whether one observed
// difference matches rule T1 or T2. It has no side effects, so importing it does not run any suite.
//
// The correction: TRIM( ... ) accepts only the trim_func_clause shapes. An empty argument list and a
// comma-separated argument list are syntax errors in MySQL 8.4. The frozen Peggy grammar accepted them
// through the generic function-call rule.
//
// T1 (accepted to rejected): baseline ok, candidate error. The SQL contains TRIM( whose argument list
//   is empty or has a comma at its top level, that TRIM( starts at or before the candidate error offset.
// T2 (error to error): both errors have the same name, found token, and offset, line and column. The
//   error offset is inside an unclosed TRIM( argument list. The candidate expected list is a
//   subsequence of the baseline expected list (nothing added, order kept), and each dropped entry is
//   either a duplicate of an entry that stays, or the literal "," or ")".

import type { ErrorSide, Side } from './ctas-empty-tail-classifier.mts'

export type TrimRule = 'T1' | 'T2'

const TRIM_START = /\bTRIM\s*\(/gi
const TRIM_OPEN_AT_END = /\bTRIM\s*\((?:[^()]|\([^()]*\))*$/i

// Scans the argument list whose '(' is at `open`. Quoted text is skipped. Returns whether a comma
// sits at depth 1 (the TRIM level) and whether the list is empty.
function scanTrimArgs(sql: string, open: number): { topComma: boolean; empty: boolean } {
  let depth = 0
  let topComma = false
  let quote: string | null = null
  for (let i = open; i < sql.length; i++) {
    const ch = sql[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) break
    } else if (ch === ',' && depth === 1) topComma = true
  }
  const empty = /^\(\s*\)/.test(sql.slice(open))
  return { topComma, empty }
}

// True when some TRIM( starting at or before `offset` has an empty argument list or a top-level comma.
function hasBadTrimCallAtOrBefore(sql: string, offset: number): boolean {
  TRIM_START.lastIndex = 0
  for (let m = TRIM_START.exec(sql); m !== null; m = TRIM_START.exec(sql)) {
    if (m.index > offset) break
    const open = m.index + m[0].length - 1
    const { topComma, empty } = scanTrimArgs(sql, open)
    if (topComma || empty) return true
  }
  return false
}

interface Expect {
  type: string
  text?: string
}

function same(a: Expect, b: Expect): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function isCommaOrParen(e: Expect): boolean {
  return e.type === 'literal' && (e.text === ',' || e.text === ')')
}

// True when `cand` is `base` with entries dropped, nothing added, order kept, and each dropped entry
// is a duplicate of a kept entry or a comma or close-paren literal.
function isTrimReduction(base: Expect[], cand: Expect[]): boolean {
  const memo = new Map<string, boolean>()
  const go = (i: number, j: number): boolean => {
    if (j === cand.length) {
      // Every remaining base entry must be droppable.
      return base.slice(i).every((e, n) => isCommaOrParen(e) || base.some((f, k) => k !== i + n && same(f, e)))
    }
    if (i === base.length) return false
    const key = `${i},${j}`
    const hit = memo.get(key)
    if (hit !== undefined) return hit
    const keep = same(base[i], cand[j]) && go(i + 1, j + 1)
    // Dropping base[i] is allowed only when it is a comma or close paren, or when the baseline lists
    // the same expectation more than once (the generic call path repeated it).
    const droppable =
      isCommaOrParen(base[i]) ||
      base.some((e, k) => k !== i && same(e, base[i]))
    const drop = droppable && go(i + 1, j)
    const result = keep || drop
    memo.set(key, result)
    return result
  }
  return go(0, 0)
}

function isT1(sql: string, cand: ErrorSide): boolean {
  return hasBadTrimCallAtOrBefore(sql, cand.location.start.offset)
}

function isT2(sql: string, base: ErrorSide, cand: ErrorSide): boolean {
  const a = base.location.start
  const b = cand.location.start
  if (base.name !== cand.name || base.found !== cand.found) return false
  if (a.offset !== b.offset || a.line !== b.line || a.column !== b.column) return false
  if (JSON.stringify(base.expected) === JSON.stringify(cand.expected) && base.message === cand.message) return false
  if (!TRIM_OPEN_AT_END.test(sql.slice(0, a.offset))) return false
  return isTrimReduction(base.expected, cand.expected)
}

// Returns the rule that accepts the baseline/candidate difference for `sql`, or null.
export function classifyTrim(sql: string, base: Side, cand: Side): TrimRule | null {
  if (base.ok && !cand.ok) return isT1(sql, cand.err) ? 'T1' : null
  if (!base.ok && !cand.ok) return isT2(sql, base.err, cand.err) ? 'T2' : null
  return null
}

// Index of the ')' that closes the argument list whose '(' is at `open`, or -1 when it is unclosed.
// Quoted text is skipped, as in scanTrimArgs.
function matchingClose(sql: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < sql.length; i++) {
    const ch = sql[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

// True when the candidate error offset `offset` lies in one TRIM( argument list: after its '(' and
// at or before its matching ')', or, when the SQL continues with '(' after that ')', at the ')' or
// at that following '(' (whitespace allowed between them). An unclosed list runs to the end of input.
function offsetInTrimArgs(sql: string, offset: number): boolean {
  const start = new RegExp(TRIM_START.source, 'gi')
  for (let m = start.exec(sql); m !== null; m = start.exec(sql)) {
    const open = m.index + m[0].length - 1
    if (open >= offset) break
    const close = matchingClose(sql, open)
    if (close === -1 || offset <= close) return true
    const rest = sql.slice(close + 1)
    const ws = /^\s*/.exec(rest)?.[0].length ?? 0
    if (rest[ws] === '(' && offset <= close + 1 + ws) return true
  }
  return false
}

// T3 (error to error, location moves): both sides reject. The SQL has a TRIM( call. The candidate
// error offset is inside that call's argument list (see offsetInTrimArgs). The baseline error offset
// is at or after the candidate offset, because the generic call path let Peggy read further.
function isT3(sql: string, base: ErrorSide, cand: ErrorSide): boolean {
  const b = base.location.start.offset
  const c = cand.location.start.offset
  if (b < c) return false
  if (!/\bTRIM\s*\(/i.test(sql)) return false
  return offsetInTrimArgs(sql, c)
}

// The shared T1/T2 rules, plus T3 for error to error differences where the location moves. Kept
// apart from classifyTrim so that callers of classifyTrim see no change.
export type TrimRuleExtended = TrimRule | 'T3'

export function classifyTrimExtended(sql: string, base: Side, cand: Side): TrimRuleExtended | null {
  const rule = classifyTrim(sql, base, cand)
  if (rule !== null) return rule
  if (!base.ok && !cand.ok && isT3(sql, base.err, cand.err)) return 'T3'
  return null
}
