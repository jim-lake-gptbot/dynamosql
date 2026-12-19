// Approves the TRIM argument-list changes under two narrow rules. Each rule is checked against the SQL
// text of the observation, not against hashes alone. The matching logic is in difftest/trim-classifier.mts.
// Run from the package dir:
//   node --import tsx difftest/trim-approvals.mts [candidate-output-path]
//
// T1 (accepted to rejected): baseline ok, candidate error. A TRIM( call starts at or before the
//   candidate error offset, and its argument list is empty or has a comma at the TRIM level.
// T2 (error to error, message only): same name, found token, offset, line and column. The error is
//   inside an unclosed TRIM( argument list. The candidate expected list is the baseline list with some
//   entries dropped and nothing added or reordered. Dropped entries are duplicates or the "," and ")"
//   literals.
//
// Observations that differ and match neither rule are printed, and the script exits 1. Matched
// observations are written to a candidate file and merged into bench/approved-corrections.json. Existing
// entries are not changed.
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
import type { ErrorSide, Side } from './ctas-empty-tail-classifier.mts'
import { classifyTrim, type TrimRule } from './trim-classifier.mts'

const RESULTS_DIR = new URL('../bench-results/', import.meta.url).pathname
const OBSERVATIONS_SCHEMA = 'node-sql-parser-task15-observations/v1'
// Default mode only checks: it fails if merging would change bench/approved-corrections.json.
// Pass --write to update the tracked approvals file.
const WRITE = process.argv.includes('--write')
const CANDIDATE_OUT = process.argv.slice(2).find(a => !a.startsWith('--')) ?? '/tmp/trim-candidates.json'

const VERIFICATION =
  'MySQL 8.4.11 returns ERROR 1064 (42000) for SELECT TRIM("", ""), SELECT TRIM(), and SELECT TRIM("a","b","c"). Checked with the mysql CLI on the local server.'
const REASON_T1 =
  'T1 (accepted to rejected): TRIM( with an empty argument list or a comma-separated argument list. The frozen Peggy grammar accepted it through the generic function-call rule. MySQL 8.4 rejects it with ERROR 1064.'
const REASON_T2 =
  'T2 (error to error, message only): TRIM( with an argument list that the candidate grammar reads as a TRIM call only. The error location is unchanged. The candidate expected list drops only duplicate entries and the "," and ")" literals, which the generic function-call alternative allowed. MySQL 8.4 rejects the statement with ERROR 1064.'

type Sample = { sql: string; base: Side; cand: Side }

function sideOf(outcome: Outcome): Side {
  return outcome.ok ? { ok: true } : { ok: false, err: decodeValue(outcome.value) as ErrorSide }
}

function fmtExpect(e: { type: string; text?: string; parts?: unknown[] }): string {
  if (e.type === 'end') return 'end of input'
  if (e.type === 'literal') return JSON.stringify(e.text)
  if (e.type === 'class') return `[${(e.parts ?? []).map(p => (Array.isArray(p) ? p.join('-') : String(p))).join('')}]`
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

function entryFor(o: Observed, rule: TrimRule): Approval {
  const reason = rule === 'T1' ? REASON_T1 : REASON_T2
  const original = { ok: o.baseline.ok, value: o.baseline.value }
  const corrected = { ok: o.candidate.ok, value: o.candidate.value, verification: VERIFICATION }
  const common = { sqlSha256: o.sqlSha256, options: { database: 'MySQL' as const }, reason, original, corrected }
  if (o.scope === 'corpus') return { scope: 'corpus', id: o.id, ...common } as Approval
  return { scope: 'variant', sourceSha256: o.sourceSha256, variant: o.variant, ...common } as Approval
}

function selfTest(t1: Sample, t2: Sample): void {
  assert.equal(classifyTrim(t1.sql, t1.base, t1.cand), 'T1', 'real T1 sample must classify as T1')
  assert.equal(classifyTrim(t2.sql, t2.base, t2.cand), 'T2', 'real T2 sample must classify as T2')

  // T2 mutations: each must be rejected.
  const addedEntry = structuredClone(t2.cand) as { ok: false; err: ErrorSide }
  addedEntry.err.expected.push({ type: 'literal', text: 'ZZZ', ignoreCase: false } as never)
  assert.equal(classifyTrim(t2.sql, t2.base, addedEntry), null, 'T2 with an added expected token must be rejected')

  const moved = structuredClone(t2.cand) as { ok: false; err: ErrorSide }
  moved.err.location.start.offset += 1
  assert.equal(classifyTrim(t2.sql, t2.base, moved), null, 'T2 with a different location must be rejected')

  assert.equal(classifyTrim('SELECT 1 FROM t', t2.base, t2.cand), null, 'T2 with a non-TRIM SQL text must be rejected')

  // T1 mutations.
  assert.equal(classifyTrim('SELECT TRIM("a")', t1.base, t1.cand), null, 'T1 without an empty or comma argument list must be rejected')
  assert.equal(classifyTrim('SELECT 1 AS x', t1.base, t1.cand), null, 'T1 with a non-TRIM SQL text must be rejected')
  const reorderedT2 = structuredClone(t2.cand) as { ok: false; err: ErrorSide }
  reorderedT2.err.expected.reverse()
  assert.equal(classifyTrim(t2.sql, t2.base, reorderedT2), null, 'T2 with a reordered expected list must be rejected')
}

// ---- main ----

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
const t1Sample = samples.find(({ o, sql }) => classifyTrim(sql!, sideOf(o.baseline), sideOf(o.candidate)) === 'T1')
const t2Sample = samples.find(({ o, sql }) => classifyTrim(sql!, sideOf(o.baseline), sideOf(o.candidate)) === 'T2')
assert.ok(t1Sample && t2Sample, 'observations must contain at least one T1 and one T2 sample for the self-test')
selfTest(
  { sql: t1Sample.sql!, base: sideOf(t1Sample.o.baseline), cand: sideOf(t1Sample.o.candidate) },
  { sql: t2Sample.sql!, base: sideOf(t2Sample.o.baseline), cand: sideOf(t2Sample.o.candidate) },
)
console.log('self-test passed: real T1 and T2 samples classify, and the mutations are rejected')

const approvalsText = readFileSync(APPROVALS_PATH, 'utf8')
const approvalsDoc = JSON.parse(approvalsText) as { schema: string; approvals: Approval[] }
assert.equal(JSON.stringify(approvalsDoc, null, 2) + '\n', approvalsText, 'approvals file must round-trip in the existing format')
// Entries written by an earlier run of this script are not counted as existing approvals. Other entries
// (precedence and CTAS R1/R2) are matched by key, and a match counts only when the observed outcomes equal
// the approved ones.
const isThisScriptEntry = (a: Approval): boolean => a.reason.startsWith('T1 (') || a.reason.startsWith('T2 (')
const preExisting = new Map<string, Approval>()
for (const a of approvalsDoc.approvals) {
  if (!isThisScriptEntry(a)) preExisting.set(keyOf(a), a)
}

const keyCounts = new Map<string, number>()
for (const o of obsDoc.observations) keyCounts.set(keyOf(o), (keyCounts.get(keyOf(o)) ?? 0) + 1)

const created: Approval[] = []
const unmatched: Observed[] = []
const counts: Record<TrimRule, number> = { T1: 0, T2: 0 }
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
    if (baseOk && candOk) preExistingCount += 1
    else unmatched.push(o)
    continue
  }
  const sql = sqlOf(o)
  const sqlOk = sql !== undefined && sha256(sql) === o.sqlSha256
  const rule = sqlOk && keyCounts.get(key) === 1 ? classifyTrim(sql, sideOf(o.baseline), sideOf(o.candidate)) : null
  if (rule === null) {
    unmatched.push(o)
    continue
  }
  counts[rule] += 1
  created.push(entryFor(o, rule))
}

writeFileSync(CANDIDATE_OUT, JSON.stringify({ schema: approvalsDoc.schema, approvals: created }, null, 2) + '\n')
// The checked gate requires pins in observation order within each scope. Corpus pins are not in
// the variant observations, so they keep their place at the front. Entries written by an earlier
// run of this script are dropped first, so reruns do not duplicate them.
const original = approvalsDoc.approvals.filter(a => !isThisScriptEntry(a))
const position = new Map<string, number>()
obsDoc.observations.forEach((o, i) => {
  if (!position.has(keyOf(o))) position.set(keyOf(o), i)
})
const ordered = [
  ...original.filter(a => a.scope === 'corpus'),
  ...[...original.filter(a => a.scope !== 'corpus'), ...created].sort((x, y) => {
    const px = position.get(keyOf(x)) ?? Number.MAX_SAFE_INTEGER
    const py = position.get(keyOf(y)) ?? Number.MAX_SAFE_INTEGER
    return px - py
  }),
]
const mergedText = JSON.stringify({ schema: approvalsDoc.schema, approvals: ordered }, null, 2) + '\n'
if (WRITE) {
  writeFileSync(APPROVALS_PATH, mergedText)
} else if (readFileSync(APPROVALS_PATH, 'utf8') !== mergedText) {
  console.error('approvals file is out of date: rerun with --write after review')
  process.exitCode = 1
}

const byScope = (rule: TrimRule, scope: 'corpus' | 'variant'): number =>
  created.filter(a => a.scope === scope && a.reason.startsWith(`${rule} (`)).length

console.log(`observations: ${obsDoc.observations.length} from ${runDir}`)
console.log(`same outcome: ${sameOutcome}`)
console.log(`pre-existing: ${preExistingCount}`)
console.log(`T1 accepted to rejected: ${counts.T1} (corpus ${byScope('T1', 'corpus')}, variant ${byScope('T1', 'variant')})`)
console.log(`T2 error to error, message only: ${counts.T2} (corpus ${byScope('T2', 'corpus')}, variant ${byScope('T2', 'variant')})`)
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
