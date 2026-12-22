// Histogram of first-decline reasons over the corpus, weighted by baseline Peggy time.
// Usage: node_modules/.bin/tsx difftest/reasons.mts  (from the candidate package directory)
//
// For each corpus call that the fast path declines, the reason is the first decline
// recorded by tryFast's diag argument (`reason`, the decline's `pos`, and `token`).
// Baseline time is one timed astify pass per call. Each call is timed in an interleaved
// sweep, and the per-call median over REPEATS rounds is used, so one slow call does not
// set its weight. Duplicate SQL occurrences each count once.
//
// Output: reason groups sorted by ms, and within each group the top tokens by ms with one
// representative SQL (the costliest occurrence) and its failure offset.

import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BASELINE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'

const BASE_DIR = PKG_DIR
const BASE_BUILD = BASELINE_BUILD
const REPEATS = 7
const PARSE_OPTIONS = { includeLocations: false }
const TOP_GROUPS = 25
const TOP_TOKENS = 8
const SQL_WIDTH = 100

const { buildCorpusManifest } = (await import(pathToFileURL(path.join(BASE_DIR, 'bench/manifest.mjs')).href)) as {
  buildCorpusManifest: () => { inputs: { sql: string }[] }
}
type ParserCtor = new () => { astify(sql: string, opts: unknown): unknown }
const { Parser } = (await import(pathToFileURL(BASE_BUILD).href)) as { Parser: ParserCtor }
const FAST_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, pos?: number | null, token?: string | null }) => unknown
  UNSUPPORTED: symbol
}

const parser = new Parser()
const calls = buildCorpusManifest().inputs.map((input) => input.sql)

const declined: { sql: string, reason: string, token: string, pos: number | null }[] = []

for (const sql of calls) {
  const diag: { reason?: string, pos?: number | null, token?: string | null } = {}
  const result = tryFast(sql.trim(), PARSE_OPTIONS, diag)
  if (result !== UNSUPPORTED) continue
  declined.push({
    sql,
    reason: diag.reason ?? 'unknown',
    token: diag.token ?? '(none)',
    pos: diag.pos ?? null,
  })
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

interface Occurrence { sql: string, pos: number | null, ms: number }
interface TokenBucket { token: string, count: number, ms: number, costliest: Occurrence }
interface ReasonBucket { reason: string, count: number, ms: number, tokens: Map<string, TokenBucket> }

const reasons = new Map<string, ReasonBucket>()
let totalMs = 0

declined.forEach((entry, index) => {
  const ms = median(perCall[index])
  totalMs += ms
  const occurrence: Occurrence = { sql: entry.sql, pos: entry.pos, ms }

  let reason = reasons.get(entry.reason)
  if (!reason) {
    reason = { reason: entry.reason, count: 0, ms: 0, tokens: new Map() }
    reasons.set(entry.reason, reason)
  }
  reason.count += 1
  reason.ms += ms

  let token = reason.tokens.get(entry.token)
  if (!token) {
    token = { token: entry.token, count: 0, ms: 0, costliest: occurrence }
    reason.tokens.set(entry.token, token)
  }
  token.count += 1
  token.ms += ms
  if (ms > token.costliest.ms) token.costliest = occurrence
})

const share = (ms: number, total: number): string => `${(total > 0 ? (100 * ms) / total : 0).toFixed(2).padStart(6)}%`
const truncate = (sql: string): string => {
  const oneLine = sql.replace(/\s+/g, ' ').trim()
  return oneLine.length > SQL_WIDTH ? `${oneLine.slice(0, SQL_WIDTH - 3)}...` : oneLine
}

const groups = [...reasons.values()].sort((x, y) => y.ms - x.ms)

console.log(`declined calls: ${declined.length}, baseline time over declined calls (median of ${REPEATS} rounds): ${totalMs.toFixed(1)} ms`)
for (const group of groups.slice(0, TOP_GROUPS)) {
  console.log(`${share(group.ms, totalMs)}  ${group.ms.toFixed(1).padStart(9)} ms  n=${String(group.count).padStart(5)}  ${group.reason}`)
  const tokens = [...group.tokens.values()].sort((x, y) => y.ms - x.ms).slice(0, TOP_TOKENS)
  for (const token of tokens) {
    const pos = token.costliest.pos === null ? '' : `  pos=${token.costliest.pos}`
    console.log(`        ${share(token.ms, group.ms)} of group  ${token.ms.toFixed(1).padStart(9)} ms  n=${String(token.count).padStart(5)}  token=${JSON.stringify(token.token)}${pos}`)
    console.log(`                  e.g. ${JSON.stringify(truncate(token.costliest.sql))}`)
  }
}
console.log(`total declined calls: ${declined.length}, total ms: ${totalMs.toFixed(1)}`)
