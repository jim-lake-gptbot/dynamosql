// Histogram of first-decline reasons over the corpus, weighted by baseline Peggy time.
// Usage: node_modules/.bin/tsx difftest/reasons.mts  (from the candidate package directory)
//
// For each corpus call that the fast path declines, the reason is the first decline
// recorded by tryFast's diag argument. Baseline time is one timed astify pass per call,
// summed per reason. Each call is timed in an interleaved sweep, and the per-call
// median over REPEATS rounds is used, so one slow call does not set the weight.

import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildFastBundle } from './build-candidate.mts'

const BASE_DIR = '/home/jlake/sandbox/dynamosql/packages/node-sql-parser'
const BASE_BUILD = path.join(BASE_DIR, 'build/mysql.mjs')
const REPEATS = 7
const PARSE_OPTIONS = { includeLocations: false }

const { buildCorpusManifest } = (await import(pathToFileURL(path.join(BASE_DIR, 'bench/manifest.mjs')).href)) as {
  buildCorpusManifest: () => { inputs: { sql: string }[] }
}
type ParserCtor = new () => { astify(sql: string, opts: unknown): unknown }
const { Parser } = (await import(pathToFileURL(BASE_BUILD).href)) as { Parser: ParserCtor }
const FAST_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, token?: string | null }) => unknown
  UNSUPPORTED: symbol
}

const parser = new Parser()
const calls = buildCorpusManifest().inputs.map((input) => input.sql)

interface Bucket { reason: string, token: string, count: number, msPerRound: number[] }
const buckets = new Map<string, Bucket>()
const declined: { sql: string, reason: string, token: string }[] = []

for (const sql of calls) {
  const diag: { reason?: string, token?: string | null } = {}
  const result = tryFast(sql.trim(), PARSE_OPTIONS, diag)
  if (result !== UNSUPPORTED) continue
  const reason = diag.reason ?? 'unknown'
  const token = diag.token ?? '(none)'
  declined.push({ sql, reason, token })
}

// Per-call baseline time: REPEATS interleaved rounds over the declined calls.
const perCall: number[][] = declined.map(() => [])
for (let round = 0; round < REPEATS; round += 1) {
  for (let index = 0; index < declined.length; index += 1) {
    const start = process.hrtime.bigint()
    try {
      parser.astify(declined[index].sql, { database: 'MySQL' })
    } catch {
      // Peggy rejects the input. Time still counts toward the baseline cost.
    }
    perCall[index].push(Number(process.hrtime.bigint() - start) / 1e6)
  }
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((x, y) => x - y)
  return sorted[Math.floor(sorted.length / 2)]
}

declined.forEach((entry, index) => {
  const key = `${entry.reason}\u0000${entry.token}`
  const bucket = buckets.get(key) ?? { reason: entry.reason, token: entry.token, count: 0, msPerRound: new Array(REPEATS).fill(0) }
  bucket.count += 1
  perCall[index].forEach((ms, round) => { bucket.msPerRound[round] += ms })
  buckets.set(key, bucket)
})

const totalRound = Array.from({ length: REPEATS }, (_, round) => [...buckets.values()].reduce((sum, b) => sum + b.msPerRound[round], 0))
const totalMs = median(totalRound)
const rows = [...buckets.values()]
  .map((b) => ({ reason: b.reason, token: b.token, count: b.count, ms: median(b.msPerRound) }))
  .sort((x, y) => y.ms - x.ms)

console.log(`declined calls: ${declined.length}, baseline time over declined calls (median of ${REPEATS} rounds): ${totalMs.toFixed(1)} ms`)
for (const row of rows.slice(0, 40)) {
  const share = (100 * row.ms) / totalMs
  console.log(`${share.toFixed(2).padStart(6)}%  ${row.ms.toFixed(1).padStart(9)} ms  n=${String(row.count).padStart(5)}  ${row.reason}  token=${JSON.stringify(row.token)}`)
}
