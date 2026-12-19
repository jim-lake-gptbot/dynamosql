// Approves the CREATE TABLE empty-tail changes under two narrow rules. Each rule is checked against the
// SQL text of the observation, not against hashes alone. Run from the package dir:
//   node --import tsx difftest/ctas-empty-tail-approvals.mts [candidate-output-path]
//
// R1 (accepted to rejected): baseline ok, candidate error. The SQL, with trailing whitespace and ';'
//   removed, is CREATE [TEMPORARY] TABLE ... ending in AS, IGNORE or REPLACE (optionally IGNORE AS or
//   REPLACE AS). The candidate error is at end of input.
// R2 (error to error, message only): both errors have the same name, found token, and offset, line
//   and column. The candidate expected list is the baseline list minus some subset of ";", "GO", end
//   of input, the whitespace class, "/*", "--" and "#". Nothing is added and the order is kept. The SQL
//   before the error offset is CREATE [TEMPORARY] TABLE ... followed by AS, IGNORE or REPLACE, with
//   whitespace allowed.
//
// Observations that differ and match neither rule are printed, and the script exits 1. Matched
// observations are written to a candidate file and merged after the existing entries of
// bench/approved-corrections.json. Existing entries are not changed.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeValue } from '../bench/oracle.mjs'
import { assertManifestIdentity, readFrozenIdentity } from '../bench/manifest.mjs'
import { variantsOf } from '../bench/investigation/task15-semantics.mjs'
import {
  APPROVALS_PATH,
  canonicalOutcome,
  keyOf,
  sha256,
  type Approval,
  type Observed,
  type Outcome,
} from '../bench/checked-corrections.mts'

const RESULTS_DIR = new URL('../bench-results/', import.meta.url).pathname
const OBSERVATIONS_SCHEMA = 'node-sql-parser-task15-observations/v1'
// Default mode only checks: it fails if merging would change bench/approved-corrections.json.
// Pass --write to update the tracked approvals file.
const WRITE = process.argv.includes('--write')
const CANDIDATE_OUT = process.argv.slice(2).find(a => !a.startsWith('--')) ?? '/tmp/ctas-empty-tail-candidates.json'

const VERIFICATION =
  'MySQL 8.4.11 returns ERROR 1064 (42000) for CREATE TABLE t1 AS, CREATE TABLE t2 IGNORE, and CREATE TABLE t3 REPLACE with no query after the keyword. Checked with the mysql CLI on the local server.'
const REASON_R1 =
  'R1 (accepted to rejected): CREATE TABLE ending in AS, IGNORE or REPLACE (optionally IGNORE AS or REPLACE AS) with no query after it. The frozen Peggy grammar accepted it because the query was optional. MySQL 8.4 rejects it with ERROR 1064 at end of input.'
const REASON_R2 =
  'R2 (error to error, message only): CREATE TABLE ending in AS, IGNORE or REPLACE with no query after it. The error location is unchanged. The candidate expected list drops only the statement-end and separator alternatives (";", "GO", end of input, whitespace, "/*", "--", "#"), which were valid only because the query was optional. MySQL 8.4 rejects the statement with ERROR 1064.'

interface Pos {
  offset: number
  line: number
  column: number
}
interface Expect {
  type: string
  text?: string
  parts?: string[]
  inverted?: boolean
}
interface ErrorSide {
  name: string
  message: string
  location: { start: Pos; end: Pos }
  found: string | null
  expected: Expect[]
}
type Side = { ok: true } | { ok: false; err: ErrorSide }
type Rule = 'R1' | 'R2'
interface Sample {
  sql: string
  base: Side
  cand: Side
}

const WS_PARTS = [' ', '\t', '\n', '\r']
const REMOVABLE_LITERALS = new Set([';', 'GO', '/*', '--', '#'])

function removable(e: Expect): boolean {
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

function classify(sql: string, base: Side, cand: Side): Rule | null {
  if (base.ok && !cand.ok) return isR1(sql, cand.err) ? 'R1' : null
  if (!base.ok && !cand.ok) return isR2(sql, base.err, cand.err) ? 'R2' : null
  return null
}

function sideOf(outcome: Outcome): Side {
  return outcome.ok ? { ok: true } : { ok: false, err: decodeValue(outcome.value) as ErrorSide }
}

function fmtExpect(e: Expect): string {
  if (e.type === 'end') return 'end of input'
  if (e.type === 'literal') return JSON.stringify(e.text)
  if (e.type === 'class') return `[${(e.parts ?? []).map(p => JSON.stringify(p).slice(1, -1)).join('')}]`
  return JSON.stringify(e)
}

function fmtSide(side: Side): string {
  if (side.ok) return 'ok'
  const { name, message, location, found, expected } = side.err
  const { offset, line, column } = location.start
  return [
    `${name}: ${message}`,
    `location offset=${offset} line=${line} column=${column}`,
    `found ${JSON.stringify(found)}`,
    `expected [${expected.map(fmtExpect).join(', ')}]`,
  ].join('\n    ')
}

function entryFor(o: Observed, rule: Rule): Approval {
  const reason = rule === 'R1' ? REASON_R1 : REASON_R2
  const original = { ok: o.baseline.ok, value: o.baseline.value }
  const corrected = { ok: o.candidate.ok, value: o.candidate.value, verification: VERIFICATION }
  const common = { sqlSha256: o.sqlSha256, options: { database: 'MySQL' as const }, reason, original, corrected }
  if (o.scope === 'corpus') return { scope: 'corpus', id: o.id, ...common } as Approval
  return { scope: 'variant', sourceSha256: o.sourceSha256, variant: o.variant, ...common } as Approval
}

function selfTest(r1: Sample, r2: Sample): void {
  assert.equal(classify(r1.sql, r1.base, r1.cand), 'R1', 'real R1 sample must classify as R1')
  assert.equal(classify(r2.sql, r2.base, r2.cand), 'R2', 'real R2 sample must classify as R2')

  // R2 mutations: each must be rejected.
  assert.ok(r2.cand.ok === false && r2.cand.err.expected.some(e => !removable(e)), 'R2 sample needs a non-removable expected entry')
  const missingToken = structuredClone(r2.cand) as { ok: false; err: ErrorSide }
  const idx = missingToken.err.expected.findIndex(e => !removable(e))
  missingToken.err.expected.splice(idx, 1)
  assert.equal(classify(r2.sql, r2.base, missingToken), null, 'R2 with an extra expected token removed must be rejected')

  const extraToken = structuredClone(r2.cand) as { ok: false; err: ErrorSide }
  extraToken.err.expected.push({ type: 'literal', text: 'ZZZ', ignoreCase: false })
  assert.equal(classify(r2.sql, r2.base, extraToken), null, 'R2 with an added expected token must be rejected')

  const moved = structuredClone(r2.cand) as { ok: false; err: ErrorSide }
  moved.err.location.start.offset += 1
  assert.equal(classify(r2.sql, r2.base, moved), null, 'R2 with a different location must be rejected')

  assert.equal(classify('SELECT 1 FROM t', r2.base, r2.cand), null, 'R2 with a non-CREATE SQL text must be rejected')

  // R1 mutations.
  assert.equal(classify('CREATE TABLE t1 (a INT)', r1.base, r1.cand), null, 'R1 without an AS/IGNORE/REPLACE tail must be rejected')
  const movedR1 = structuredClone(r1.cand) as { ok: false; err: ErrorSide }
  movedR1.err.location.start.offset += 1
  assert.equal(classify(r1.sql, r1.base, movedR1), null, 'R1 with an error not at end of input must be rejected')
  assert.equal(classify('SELECT 1 AS', r1.base, r1.cand), null, 'R1 with a non-CREATE SQL text must be rejected')
}

// ---- main ----

// Reads the newest checked-gate run. The observations file records no build hash, so run
// `npm run bench:gates:checked` on the build under review first.
const runDir = readdirSync(RESULTS_DIR)
  .filter(d => d.startsWith('run-') && existsSync(join(RESULTS_DIR, d, 'semantics-observations.json')))
  .sort()
  .at(-1)
if (!runDir) throw new Error('no run directory with semantics-observations.json')
const obsPath = join(RESULTS_DIR, runDir, 'semantics-observations.json')
const obsDoc = JSON.parse(readFileSync(obsPath, 'utf8')) as { schema: string; observations: Observed[] }
assert.equal(obsDoc.schema, OBSERVATIONS_SCHEMA, 'observations schema')

const manifest = assertManifestIdentity(readFrozenIdentity().identitySha256) as {
  inputs: { id: string; sql: string }[]
}
const sqlById = new Map<string, string>()
const sqlBySourceSha = new Map<string, string>()
for (const input of manifest.inputs) {
  sqlById.set(input.id, input.sql)
  sqlBySourceSha.set(sha256(input.sql), input.sql)
}

function sqlOf(o: Observed): string | undefined {
  if (o.scope === 'corpus') return o.id === undefined ? undefined : sqlById.get(o.id)
  if (o.sourceSha256 === undefined || o.variant === undefined) return undefined
  const source = sqlBySourceSha.get(o.sourceSha256)
  if (source === undefined) return undefined
  const found = (variantsOf(source) as { variant: string; sql: string }[]).find(v => v.variant === o.variant)
  return found?.sql
}

const differing = obsDoc.observations.filter(o => canonicalOutcome(o.baseline) !== canonicalOutcome(o.candidate))
const samples = differing.map(o => ({ o, sql: sqlOf(o) })).filter(x => x.sql !== undefined)
const r1Sample = samples.find(({ o, sql }) => classify(sql!, sideOf(o.baseline), sideOf(o.candidate)) === 'R1')
const r2Sample = samples.find(({ o, sql }) => classify(sql!, sideOf(o.baseline), sideOf(o.candidate)) === 'R2')
assert.ok(r1Sample && r2Sample, 'observations must contain at least one R1 and one R2 sample for the self-test')
selfTest(
  { sql: r1Sample.sql!, base: sideOf(r1Sample.o.baseline), cand: sideOf(r1Sample.o.candidate) },
  { sql: r2Sample.sql!, base: sideOf(r2Sample.o.baseline), cand: sideOf(r2Sample.o.candidate) },
)
console.log('self-test passed: real R1 and R2 samples classify, and 5 mutations are rejected')

const approvalsText = readFileSync(APPROVALS_PATH, 'utf8')
const approvalsDoc = JSON.parse(approvalsText) as { schema: string; approvals: Approval[] }
assert.equal(JSON.stringify(approvalsDoc, null, 2) + '\n', approvalsText, 'approvals file must round-trip in the existing format')
// Entries written by an earlier run of this script are not counted as existing approvals.
// Pre-existing approvals (every reason other than R1/R2) are matched by key. A match only counts when the
// observed baseline and candidate equal the approved original and corrected outcomes.
const isThisScriptEntry = (a: Approval): boolean => a.reason.startsWith('R1 (') || a.reason.startsWith('R2 (')
const preExisting = new Map<string, Approval>()
for (const a of approvalsDoc.approvals) {
  if (!isThisScriptEntry(a)) preExisting.set(keyOf(a), a)
}

const keyCounts = new Map<string, number>()
for (const o of obsDoc.observations) keyCounts.set(keyOf(o), (keyCounts.get(keyOf(o)) ?? 0) + 1)

const created: Approval[] = []
const unmatched: Observed[] = []
const counts: Record<Rule, number> = { R1: 0, R2: 0 }
let sameOutcome = 0
let preExistingCount = 0
for (const o of obsDoc.observations) {
  if (canonicalOutcome(o.baseline) === canonicalOutcome(o.candidate)) {
    sameOutcome += 1
    continue
  }
  const key = keyOf(o)
  const existing = preExisting.get(key)
  if (existing !== undefined) {
    const baseOk = canonicalOutcome(o.baseline) === canonicalOutcome(existing.original)
    const candOk = canonicalOutcome(o.candidate) === canonicalOutcome(existing.corrected)
    if (baseOk && candOk) {
      preExistingCount += 1
    } else {
      unmatched.push(o)
    }
    continue
  }
  const sql = sqlOf(o)
  const sqlOk = sql !== undefined && sha256(sql) === o.sqlSha256
  const rule = sqlOk && keyCounts.get(key) === 1 ? classify(sql, sideOf(o.baseline), sideOf(o.candidate)) : null
  if (rule === null) {
    unmatched.push(o)
    continue
  }
  counts[rule] += 1
  created.push(entryFor(o, rule))
}

writeFileSync(CANDIDATE_OUT, JSON.stringify({ schema: approvalsDoc.schema, approvals: created }, null, 2) + '\n')
// The checked gate requires pins in observation order within each scope. Corpus pins are not in
// the variant observations, so they keep their place at the front. Variant entries are ordered by
// observation position. Entries written by an earlier run of this script are dropped first, so
// reruns do not duplicate them.
const original = approvalsDoc.approvals.filter(a => !isThisScriptEntry(a))
const position = new Map<string, number>()
obsDoc.observations.forEach((o, i) => {
  if (!position.has(keyOf(o))) position.set(keyOf(o), i)
})
const corpusPins = original.filter(a => a.scope === 'corpus')
const variantPins = [...original.filter(a => a.scope !== 'corpus'), ...created].sort((x, y) => {
  const px = position.get(keyOf(x)) ?? Number.MAX_SAFE_INTEGER
  const py = position.get(keyOf(y)) ?? Number.MAX_SAFE_INTEGER
  return px - py
})
const ordered = [...corpusPins, ...variantPins]
const merged = { schema: approvalsDoc.schema, approvals: ordered }
const mergedText = JSON.stringify(merged, null, 2) + '\n'
if (WRITE) {
  writeFileSync(APPROVALS_PATH, mergedText)
} else if (readFileSync(APPROVALS_PATH, 'utf8') !== mergedText) {
  console.error('approvals file is out of date: rerun with --write after review')
  process.exitCode = 1
}

console.log(`observations: ${obsDoc.observations.length} from ${runDir}`)
console.log(`same outcome: ${sameOutcome}`)
console.log(`pre-existing: ${preExistingCount}`)
console.log(`R1 accepted to rejected: ${counts.R1}`)
console.log(`R2 error to error, message only: ${counts.R2}`)
console.log(`unmatched: ${unmatched.length}`)
console.log(`candidate file: ${CANDIDATE_OUT} (${created.length} entries)`)
console.log(`merged into: ${APPROVALS_PATH}`)

if (unmatched.length > 0) {
  console.log(`UNMATCHED: ${unmatched.length}`)
  for (const o of unmatched) {
    const sql = sqlOf(o)
    console.log('---')
    console.log(`scope ${o.scope} ${o.scope === 'corpus' ? `id ${o.id}` : `variant ${o.variant} source ${o.sourceSha256}`}`)
    console.log(`sql (JSON-quoted, exact text): ${JSON.stringify(sql ?? null)}`)
    console.log(`baseline: ${fmtSide(sideOf(o.baseline))}`)
    console.log(`candidate: ${fmtSide(sideOf(o.candidate))}`)
  }
  process.exitCode = 1
} else {
  console.log('UNMATCHED: 0')
}
