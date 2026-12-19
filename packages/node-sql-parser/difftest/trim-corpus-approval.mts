// Corpus-scope approval for correction 2 (TRIM with a comma list or no arguments).
//
// The variant approvals come from difftest/trim-approvals.mts, which reads only variant
// observations. The corpus observation comes from the committed oracle comparison, so this script
// handles it. It reads the frozen baseline oracle line and the latest candidate oracle line for
// each target ID, recomputes the SQL from the manifest, and checks the rule independently:
//   - baseline accepted, candidate rejected;
//   - the SQL contains TRIM( with a top-level comma or empty parentheses;
//   - the candidate error starts inside that argument list.
// With --write it adds or refreshes the pin in bench/approved-corrections.json, keeping the pin
// order the checked gate expects (corpus pins before variant pins, by manifest order). Without
// --write it fails when the file would change.
//
// Usage: node --import tsx difftest/trim-corpus-approval.mts [--write]
// Run `npm run bench:gates:checked -- --candidate-build build/mysql.mjs` first, so
// the newest bench-results/run-*/oracle-candidate.jsonl reflects the build under review.

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertManifestIdentity, readFrozenIdentity } from '../bench/manifest.mjs'
import { APPROVALS_PATH, canonicalOutcome, keyOf, lineOutcome, sha256, type Approval, type LineRecord } from '../bench/checked-corrections.mts'

const RESULTS = new URL('../bench-results/', import.meta.url).pathname
const TARGET_IDS = ['expression/function_edge_cases_error.sql#8']
const REASON =
  'Correction 2: TRIM with a comma-separated argument list or no arguments is not TRIM syntax. Frozen Peggy accepted it through the generic function call rule. MySQL 8.4 rejects it with ERROR 1064.'
const VERIFICATION =
  'MySQL 8.4.11 returns ERROR 1064 (42000) for SELECT TRIM("", ""), SELECT TRIM() and SELECT TRIM("a", "b", "c"); LENGTH("", "") and LTRIM("", "") give 1582 and stay accepted. Checked with the mysql CLI on the local server.'

// Offset range [open, close] of the first TRIM( call whose argument list is empty or has a
// top-level comma, or null. Quotes are skipped so commas inside strings do not count.
export function badTrimArgs(sql: string): { open: number; close: number } | null {
  const re = /\btrim\(/gi
  for (let m = re.exec(sql); m !== null; m = re.exec(sql)) {
    const open = m.index + m[0].length - 1
    let depth = 0
    let comma = false
    let quote: string | null = null
    let close = -1
    for (let i = open; i < sql.length; i += 1) {
      const ch = sql[i]
      if (quote !== null) {
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') quote = ch
      else if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) {
          close = i
          break
        }
      } else if (ch === ',' && depth === 1) comma = true
    }
    const empty = close !== -1 && sql.slice(open + 1, close).trim() === ''
    if (close !== -1 && (comma || empty)) return { open, close }
  }
  return null
}

function errorOffset(value: unknown): number | null {
  // Encoded error: { $t: 'obj', e: [[key, value], ...] } with location.start.offset.
  const find = (node: unknown, key: string): unknown => {
    if (node === null || typeof node !== 'object' || !('e' in node)) return undefined
    const pair = (node as { e: [string, unknown][] }).e.find(([k]) => k === key)
    return pair?.[1]
  }
  const offset = find(find(find(value, 'location'), 'start'), 'offset')
  return typeof offset === 'number' ? offset : null
}

export function matchesRule(sql: string, baselineOk: boolean, candidateOk: boolean, candidateValue: unknown): boolean {
  if (!baselineOk || candidateOk) return false
  const span = badTrimArgs(sql)
  if (span === null) return false
  const at = errorOffset(candidateValue)
  return at !== null && at > span.open && at <= span.close
}

// Self-test: the rule must reject a SQL without a bad TRIM call, an error outside the argument
// list, and an accepted candidate.
const ok = (offset: number) => ({ $t: 'obj', e: [['location', { $t: 'obj', e: [['start', { $t: 'obj', e: [['offset', offset]] }]] }]] })
assert.equal(matchesRule('SELECT TRIM("", "") AS r', true, false, ok(14)), true)
assert.equal(matchesRule('SELECT TRIM() AS r', true, false, ok(12)), true)
assert.equal(matchesRule('SELECT TRIM("a") AS r', true, false, ok(14)), false)
assert.equal(matchesRule('SELECT TRIM("a,b") AS r', true, false, ok(14)), false)
assert.equal(matchesRule('SELECT TRIM("", "") AS r', true, false, ok(3)), false)
assert.equal(matchesRule('SELECT TRIM("", "") AS r', true, true, ok(14)), false)
assert.equal(matchesRule('SELECT TRIM("", "") AS r', false, false, ok(14)), false)

const manifest = assertManifestIdentity(readFrozenIdentity().identitySha256) as { inputs: { id: string; sql: string }[] }
const sqlById = new Map(manifest.inputs.map((i) => [i.id, i.sql]))
const order = new Map(manifest.inputs.map((i, n) => [i.id, n]))
const readOracle = (file: string) => {
  const map = new Map<string, LineRecord>()
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    const rec = JSON.parse(line) as LineRecord
    if (rec.id !== undefined) map.set(rec.id, rec)
  }
  return map
}
const baseline = readOracle(RESULTS + 'oracle-baseline.jsonl')
const runDir = readdirSync(RESULTS)
  .filter((d) => d.startsWith('run-') && existsSync(join(RESULTS, d, 'oracle-candidate.jsonl')))
  .sort()
  .at(-1)
assert.ok(runDir, 'no checked-gate run with oracle-candidate.jsonl')
console.log(`candidate oracle: ${runDir}`)
const candidate = readOracle(join(RESULTS, runDir, 'oracle-candidate.jsonl'))

const pins: Approval[] = []
for (const id of TARGET_IDS) {
  const sql = sqlById.get(id)
  const a = baseline.get(id)
  const b = candidate.get(id)
  assert.ok(sql !== undefined && a !== undefined && b !== undefined, `missing manifest or oracle line for ${id}`)
  const original = lineOutcome(a)
  const corrected = lineOutcome(b)
  if (!matchesRule(sql, original.ok, corrected.ok, corrected.value)) {
    console.error(`rule does not match ${id}: ${JSON.stringify(sql)}`)
    process.exit(1)
  }
  pins.push({
    scope: 'corpus',
    id,
    sqlSha256: sha256(sql),
    options: { database: 'MySQL' },
    reason: REASON,
    original,
    corrected: { ...corrected, verification: VERIFICATION },
  })
}

const doc = JSON.parse(readFileSync(APPROVALS_PATH, 'utf8')) as { schema: string; approvals: Approval[] }
const targetKeys = new Set(pins.map((p) => keyOf(p)))
const others = doc.approvals.filter((p) => !targetKeys.has(keyOf(p)))
const corpus = [...others.filter((p) => p.scope === 'corpus'), ...pins].sort(
  (x, y) => (order.get(x.id ?? '') ?? 0) - (order.get(y.id ?? '') ?? 0),
)
const merged = { schema: doc.schema, approvals: [...corpus, ...others.filter((p) => p.scope !== 'corpus')] }
const text = JSON.stringify(merged, null, 2) + '\n'
const same = pins.every((p) => {
  const prior = doc.approvals.find((q) => keyOf(q) === keyOf(p))
  return prior !== undefined && canonicalOutcome(prior.original) === canonicalOutcome(p.original) && canonicalOutcome(prior.corrected) === canonicalOutcome(p.corrected)
})
console.log(`trim corpus pins: ${pins.length} (${pins.map((p) => p.id).join(', ')})`)
if (process.argv.includes('--write')) {
  writeFileSync(APPROVALS_PATH, text)
  console.log('wrote', APPROVALS_PATH)
} else if (!same || readFileSync(APPROVALS_PATH, 'utf8') !== text) {
  console.error('approvals file is out of date: rerun with --write after review')
  process.exit(1)
}
