// Untimed route report over every manifest occurrence (BENCH_TODO "Do first" 2).
//
// Usage: node_modules/.bin/tsx bench/route-report.mts   (npm run bench:routes)
//
// The report runs the MySQL wrapper's astOnly entry on a COPY of src/mysql-fast.ts. The copy
// is rebuilt on every run under bench-results/route/. Five small text patches add a `trace`
// object that records the final route, the restart flag and the first decline of the full fast
// attempt. Production src/ is not read or changed. Peggy calls go to the committed baseline
// build, so Peggy outcomes (ok or rejected) are real.
//
// Route per occurrence:
//   ast-only   AST-only SELECT parse finished without restart
//   full       full fast parse (AST-only SELECT restarted, or a non-SELECT statement)
//   peggy      Peggy parse (fast path returned UNSUPPORTED)
//   exception  the fast path threw before a route was set (a bug; counted, never hidden)
// Restart tag: the call started on the AST-only route and restarted into full or peggy.
//
// Output: bench-results/route/route-report.json (one entry per occurrence in manifest order),
// bench-results/route/subsets.json (fixed ID lists per route, for subset-timing --ids) and a
// summary table on stdout.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCorpusManifest, readFrozenIdentity } from './manifest.mjs'
import { familyOf } from './corpus.mjs'

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(BENCH_DIR, '..')
const ROUTE_DIR = path.join(PKG_DIR, 'bench-results', 'route')
const COPY_SRC = path.join(ROUTE_DIR, 'src')
const BUNDLE = path.join(ROUTE_DIR, 'fast-instrumented.mjs')
const BASELINE_BUILD = path.join(BENCH_DIR, 'baseline', 'mysql.mjs')
const BASELINE_IDENTITY = path.join(BENCH_DIR, 'baseline', 'identity.json')
const OPTIONS = { includeLocations: false }
const TOP_REASONS = 12
const EXPECTED_CALLS = 25610

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

// Builds the instrumented copy. Each patch must match exactly once, or the build stops.
function buildInstrumentedCopy(): void {
  rmSync(ROUTE_DIR, { recursive: true, force: true })
  mkdirSync(COPY_SRC, { recursive: true })
  cpSync(path.join(PKG_DIR, 'src', 'mysql-fast'), path.join(COPY_SRC, 'mysql-fast'), { recursive: true })
  copyFileSync(path.join(PKG_DIR, 'src', 'mysql-fast.ts'), path.join(COPY_SRC, 'mysql-fast.ts'))
  const file = path.join(COPY_SRC, 'mysql-fast.ts')
  let text = readFileSync(file, 'utf8')
  const patches: [string, string][] = [
    [
      "export const UNSUPPORTED: unique symbol = Symbol('mysql-fast:unsupported')",
      "export const UNSUPPORTED: unique symbol = Symbol('mysql-fast:unsupported')\n"
        + '// Route trace (bench copy only).\n'
        + 'export const trace: { final: string | null, restart: boolean, diag: { reason?: string, pos?: number | null, token?: string | null } | null } = { final: null, restart: false, diag: null }',
    ],
    [
      '      if (body !== RESTART) {\n        const ast = selectAst(body)',
      "      if (body !== RESTART) {\n        trace.final = 'ast-only'\n        const ast = selectAst(body)",
    ],
    [
      '      }\n    }\n  }\n  const result = parse(input as string, parseOptions)',
      '      }\n      trace.restart = true\n    }\n  }\n  const result = parse(input as string, parseOptions)',
    ],
    [
      '    const result = tryFast(input, parseOptions)\n    if (result === UNSUPPORTED) return peggyParse(input, parseOptions)\n    return result',
      "    const diag: Diag = {}\n    const result = tryFast(input, parseOptions, diag)\n    trace.diag = diag\n    if (result === UNSUPPORTED) { trace.final = 'peggy'; return peggyParse(input, parseOptions) }\n    trace.final = 'full'\n    return result",
    ],
  ]
  for (const [from, to] of patches) {
    const count = text.split(from).length - 1
    if (count !== 1) throw new Error(`instrumentation patch matched ${count} times: ${from.slice(0, 60)}`)
    text = text.replace(from, () => to)
  }
  writeFileSync(file, text)
  const esbuild = path.join(PKG_DIR, 'node_modules', '.bin', 'esbuild')
  execFileSync(esbuild, [file, '--bundle', '--format=esm', '--platform=node', '--log-level=warning', `--outfile=${BUNDLE}`], {
    cwd: PKG_DIR,
    encoding: 'utf8',
    timeout: 120000,
  })
}

interface Trace { final: string | null, restart: boolean, diag: { reason?: string, pos?: number | null, token?: string | null } | null }
interface MysqlWrap {
  (input: string, parseOptions?: unknown): unknown
  astOnly(input: string, parseOptions?: unknown): unknown
}
interface BaselineParser { parse(sql: string, opts: unknown): unknown }

interface Occurrence {
  id: string
  family: string
  bytes: number
  route: 'ast-only' | 'full' | 'peggy' | 'exception'
  restart: boolean
  outcome: 'ok' | 'rejected' | 'exception'
  reason: string | null
  pos: number | null
  token: string | null
}

async function main(): Promise<void> {
  const identity = JSON.parse(readFileSync(BASELINE_IDENTITY, 'utf8')) as { baseline: { sha256: string } }
  const baselineSha = sha256(readFileSync(BASELINE_BUILD))
  if (baselineSha !== identity.baseline.sha256) throw new Error(`baseline sha256 ${baselineSha} != identity.json`)

  const frozen = readFrozenIdentity()
  const manifest = buildCorpusManifest()
  if (manifest.identitySha256 !== frozen.identitySha256) throw new Error('manifest drift')
  if (manifest.inputs.length !== EXPECTED_CALLS) throw new Error(`expected ${EXPECTED_CALLS} calls, got ${manifest.inputs.length}`)

  buildInstrumentedCopy()
  const fast = (await import(pathToFileURL(BUNDLE).href)) as {
    default: (peggyParse: (input: string, opts?: unknown) => unknown) => MysqlWrap
    trace: Trace
  }
  const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => BaselineParser }
  const peggy = new Parser()
  const mysql = fast.default((sql) => peggy.parse(sql, { database: 'MySQL', includeLocations: false }))
  const trace = fast.trace

  const occurrences: Occurrence[] = []
  manifest.inputs.forEach((input, index) => {
    const record = manifest.records[index]
    if (record.id !== input.id) throw new Error(`record/input order mismatch at ${index}`)
    trace.final = null
    trace.restart = false
    trace.diag = null
    let outcome: Occurrence['outcome'] = 'ok'
    try {
      mysql.astOnly(input.sql.trim(), OPTIONS)
    } catch {
      outcome = trace.final === 'peggy' ? 'rejected' : 'exception'
    }
    const route: Occurrence['route'] = outcome === 'exception' || trace.final === null
      ? 'exception'
      : (trace.final as Occurrence['route'])
    const reason = route === 'peggy' ? (trace.diag?.reason ?? null) : null
    occurrences.push({
      id: input.id,
      family: familyOf(record.file),
      bytes: record.utf8Bytes,
      route,
      restart: trace.restart,
      outcome,
      reason,
      pos: route === 'peggy' ? (trace.diag?.pos ?? null) : null,
      token: route === 'peggy' ? (trace.diag?.token ?? null) : null,
    })
  })

  // Totals and checks. Each occurrence is counted once, duplicates included.
  const total = occurrences.length
  const routeTotal = occurrences.reduce((sum, o) => sum + 1, 0)
  if (total !== EXPECTED_CALLS || routeTotal !== EXPECTED_CALLS) throw new Error(`route total ${routeTotal}, expected ${EXPECTED_CALLS}`)
  const distinct = manifest.totals.distinctSql
  const exceptions = occurrences.filter((o) => o.route === 'exception')
  if (exceptions.length > 0) process.stderr.write(`WARNING: ${exceptions.length} fast-path exception(s), first ${exceptions[0].id}\n`)

  interface Bucket { calls: number, bytes: number, restarts: number, restartBytes: number }
  const emptyBucket = (): Bucket => ({ calls: 0, bytes: 0, restarts: 0, restartBytes: 0 })
  const byRoute = new Map<string, Bucket>()
  const byFamily = new Map<string, Map<string, Bucket>>()
  const byReason = new Map<string, { calls: number, bytes: number, firstPos: number | null, firstId: string, tokens: Map<string, number> }>()
  const addTo = (bucket: Bucket, o: Occurrence): void => {
    bucket.calls += 1
    bucket.bytes += o.bytes
    if (o.restart) {
      bucket.restarts += 1
      bucket.restartBytes += o.bytes
    }
  }
  for (const o of occurrences) {
    addTo(byRoute.get(o.route) ?? byRoute.set(o.route, emptyBucket()).get(o.route)!, o)
    const fam = byFamily.get(o.family) ?? byFamily.set(o.family, new Map()).get(o.family)!
    addTo(fam.get(o.route) ?? fam.set(o.route, emptyBucket()).get(o.route)!, o)
    if (o.reason !== null) {
      const entry = byReason.get(o.reason) ?? byReason.set(o.reason, { calls: 0, bytes: 0, firstPos: o.pos, firstId: o.id, tokens: new Map() }).get(o.reason)!
      entry.calls += 1
      entry.bytes += o.bytes
      const token = o.token ?? '(none)'
      entry.tokens.set(token, (entry.tokens.get(token) ?? 0) + 1)
    }
  }
  const sumRoute = [...byRoute.values()].reduce((s, b) => s + b.calls, 0)
  if (sumRoute !== EXPECTED_CALLS) throw new Error(`route buckets sum to ${sumRoute}`)

  // Partition for timing: the four lists below are disjoint and cover every occurrence.
  // `restarts` holds every call that restarted, whatever its final route. `hits` and `declines`
  // are the fast-hit and Peggy lists used by subset-timing.mts.
  const idsWhere = (pick: (o: Occurrence) => boolean): string[] => occurrences.filter(pick).map((o) => o.id)
  const subsets = {
    schema: 'node-sql-parser-route-subsets/v1',
    manifestIdentitySha256: manifest.identitySha256,
    'ast-only': idsWhere((o) => o.route === 'ast-only' && !o.restart),
    full: idsWhere((o) => o.route === 'full' && !o.restart),
    peggy: idsWhere((o) => o.route === 'peggy' && !o.restart),
    restarts: idsWhere((o) => o.restart),
    hits: idsWhere((o) => o.route === 'ast-only' || o.route === 'full'),
    declines: idsWhere((o) => o.route === 'peggy'),
  }
  const partitionSize = subsets['ast-only'].length + subsets.full.length + subsets.peggy.length + subsets.restarts.length
  if (partitionSize !== EXPECTED_CALLS) throw new Error(`timing partition covers ${partitionSize}, expected ${EXPECTED_CALLS}`)
  const subsetsOut = subsets

  const report = {
    schema: 'node-sql-parser-route-report/v1',
    manifestIdentitySha256: manifest.identitySha256,
    calls: total,
    distinctSql: distinct,
    totalUtf8Bytes: manifest.totals.totalUtf8Bytes,
    baselineSha256: baselineSha,
    instrumentation: 'bench-results/route/src copy of src/mysql-fast.ts with trace patches; production src not changed',
    assumption: 'trim() then astOnly(sql, { includeLocations: false }), matching difftest/subset-timing.mts classification',
    routes: Object.fromEntries([...byRoute.entries()]),
    families: Object.fromEntries([...byFamily.entries()].map(([f, m]) => [f, Object.fromEntries(m)])),
    reasons: Object.fromEntries([...byReason.entries()].map(([r, e]) => [r, { calls: e.calls, bytes: e.bytes, firstPos: e.firstPos, firstId: e.firstId, tokens: Object.fromEntries(e.tokens) }])),
    occurrences,
  }
  writeFileSync(path.join(ROUTE_DIR, 'route-report.json'), `${JSON.stringify(report)}\n`)
  writeFileSync(path.join(ROUTE_DIR, 'subsets.json'), `${JSON.stringify(subsetsOut, null, 2)}\n`)

  const pct = (n: number): string => `${((100 * n) / total).toFixed(2)}%`
  const lines: string[] = []
  lines.push(`calls ${total} (distinct SQL ${distinct}), bytes ${manifest.totals.totalUtf8Bytes}, manifest ${manifest.identitySha256.slice(0, 12)}`)
  lines.push('route        calls      share   bytes        restarts  restart bytes')
  for (const route of ['ast-only', 'full', 'peggy', 'exception']) {
    const b = byRoute.get(route) ?? emptyBucket()
    lines.push(`${route.padEnd(12)} ${String(b.calls).padStart(6)}  ${pct(b.calls).padStart(7)}  ${String(b.bytes).padStart(10)}  ${String(b.restarts).padStart(8)}  ${String(b.restartBytes).padStart(10)}`)
  }
  lines.push('')
  lines.push('family                 route        calls  bytes')
  for (const [fam, m] of [...byFamily.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    for (const route of ['ast-only', 'full', 'peggy', 'exception']) {
      const b = m.get(route)
      if (!b) continue
      lines.push(`${fam.padEnd(22)} ${route.padEnd(12)} ${String(b.calls).padStart(6)} ${String(b.bytes).padStart(9)}`)
    }
  }
  lines.push('')
  lines.push('top decline reasons (Peggy calls, by count)')
  const reasons = [...byReason.entries()].sort((a, b) => b[1].calls - a[1].calls).slice(0, TOP_REASONS)
  for (const [reason, e] of reasons) {
    const topToken = [...e.tokens.entries()].sort((a, b) => b[1] - a[1])[0]
    lines.push(`  ${reason.padEnd(28)} calls ${String(e.calls).padStart(6)}  bytes ${String(e.bytes).padStart(9)}  first pos ${e.firstPos ?? '-'}  top token ${topToken ? JSON.stringify(topToken[0]) : '-'}`)
  }
  console.log(lines.join('\n'))
  console.log(`wrote ${path.relative(PKG_DIR, path.join(ROUTE_DIR, 'route-report.json'))} and subsets.json`)
}

await main()
