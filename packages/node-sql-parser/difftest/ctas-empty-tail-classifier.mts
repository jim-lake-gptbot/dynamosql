// Shared classifier for the CREATE TABLE empty-tail correction. Used by ctas-empty-tail-approvals.mts and
// by the difftest suites that compare against the frozen baseline. It only decides whether one observed
// difference matches rule R1 or R2. It has no side effects, so importing it does not run any suite.
//
// R1 (accepted to rejected): baseline ok, candidate error. The SQL, with trailing whitespace and ';'
//   removed, is CREATE [TEMPORARY] TABLE ... ending in AS, IGNORE or REPLACE (optionally IGNORE AS or
//   REPLACE AS). The candidate error is at end of input.
// R2 (error to error, message only): both errors have the same name, found token, and offset, line
//   and column. The candidate expected list is the baseline list minus some subset of ";", "GO", end
//   of input, the whitespace class, "/*", "--" and "#". Nothing is added and the order is kept. The SQL
//   before the error offset is CREATE [TEMPORARY] TABLE ... followed by AS, IGNORE or REPLACE, with
//   whitespace allowed.

export interface Pos {
  offset: number
  line: number
  column: number
}
export interface Expect {
  type: string
  text?: string
  parts?: string[]
  inverted?: boolean
}
export interface ErrorSide {
  name: string
  message: string
  location: { start: Pos; end: Pos }
  found: string | null
  expected: Expect[]
}
export type Side = { ok: true } | { ok: false; err: ErrorSide }
export type Rule = 'R1' | 'R2'

const WS_PARTS = [' ', '\t', '\n', '\r']
const REMOVABLE_LITERALS = new Set([';', 'GO', '/*', '--', '#'])

export function removable(e: Expect): boolean {
  if (e.type === 'end') return true
  if (e.type === 'literal') return REMOVABLE_LITERALS.has(e.text ?? '')
  if (e.type === 'class') return e.inverted === false && JSON.stringify(e.parts) === JSON.stringify(WS_PARTS)
  return false
}

// True when `cand` is `base` with some removable entries deleted and nothing added or reordered.
function canReduce(base: Expect[], cand: Expect[]): boolean {
  const memo = new Map<string, boolean>()
  const go = (i: number, j: number): boolean => {
    if (j === cand.length) return base.slice(i).every(removable)
    if (i === base.length) return false
    const key = `${i},${j}`
    const hit = memo.get(key)
    if (hit !== undefined) return hit
    const keep = JSON.stringify(base[i]) === JSON.stringify(cand[j]) && go(i + 1, j + 1)
    const drop = removable(base[i]) && go(i + 1, j)
    const result = keep || drop
    memo.set(key, result)
    return result
  }
  return go(0, 0)
}

const CREATE_TABLE_START = /^\s*CREATE\s+(?:TEMPORARY\s+)?TABLE\b/i
const EMPTY_TAIL_END = /\b(?:AS|IGNORE|REPLACE)(?:\s+AS)?$/i
const EMPTY_TAIL_BEFORE_OFFSET = /\b(?:AS|IGNORE|REPLACE)\s*$/i

function isR1(sql: string, cand: ErrorSide): boolean {
  const trimmed = sql.replace(/[\s;]+$/, '')
  return (
    CREATE_TABLE_START.test(trimmed) &&
    EMPTY_TAIL_END.test(trimmed) &&
    cand.location.start.offset === trimmed.length
  )
}

function isR2(sql: string, base: ErrorSide, cand: ErrorSide): boolean {
  const a = base.location.start
  const b = cand.location.start
  if (base.name !== cand.name || base.found !== cand.found) return false
  if (a.offset !== b.offset || a.line !== b.line || a.column !== b.column) return false
  if (cand.expected.length >= base.expected.length) return false
  if (!canReduce(base.expected, cand.expected)) return false
  const prefix = sql.slice(0, a.offset)
  return CREATE_TABLE_START.test(prefix) && EMPTY_TAIL_BEFORE_OFFSET.test(prefix)
}

// Returns the rule that accepts the baseline/candidate difference for `sql`, or null when neither rule
// matches. Identical outcomes return null, because they are not corrections.
export function classifyCorrection(sql: string, base: Side, cand: Side): Rule | null {
  if (base.ok && !cand.ok) return isR1(sql, cand.err) ? 'R1' : null
  if (!base.ok && !cand.ok) return isR2(sql, base.err, cand.err) ? 'R2' : null
  return null
}
