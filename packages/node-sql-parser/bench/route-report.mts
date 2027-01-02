// Untimed route report over every manifest occurrence.
//
// Usage: npm run bench:routes -- [--build build/mysql.mjs] [--out <dir>] [--corpus <dir>]
//        (default --out is bench-results/route; copy the outputs before the next run)
//
// The expected call count is derived, not hardcoded: the regenerated manifest must match
// bench/manifest.identity.json on identitySha256 AND totals.inputCalls, or the run stops.
// --corpus <dir> selects the corpus tree (default: the working-tree corpus, ../../apps/dynamosql/test).
//
// The report does not read src/. It copies the built bundle, applies small text patches to the
// copy, and calls the public Parser.astify entry for every occurrence.
// Each patch anchor must match exactly once, or the run stops. Two patch sets exist (plus the
// SELECT-shape pair below, control `body`/selectAst vs direct-AST `ast`, chosen when the two SELECT
// entry anchors match exactly once in total):
//   candidate  bundles whose astOnly calls finishPrepared(..., false) for writes and restarted
//              SELECTs (the shared prepared input of the fast route)
//   control    the release bundle, whose astOnly sends those calls through parse (the tryFast wrapper)
// The hooks record:
//   final    route that produced the result: ast-only, full or peggy
//   writes   route writes in the call (must be 1)
//   restart  the AST-only SELECT returned RESTART
// Decline reasons are not recorded: the built bundles drop them (declineWith ignores diag and most
// call sites pass no arguments). The report therefore has no restart-cause or Peggy-reason tables.
//
// Compare with the exact same bundle before instrumentation. The separate gates compare
// against frozen Peggy. This report only checks the hooks and classifies calls.
//
// Output (in --out):
//   route-report.json  one entry per occurrence in manifest order, plus group and kind totals
//   subsets.json       disjoint ID lists (ast-only, full, peggy, exception, restarts), concatenated
//                      orders (grouped, grouped-reverse), and per-kind lists (kr:<kind>:<route>) for
//                      difftest/subset-timing.mts --ids
//   instrumented.mjs   the patched copy that was run

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { captureOutcome } from './investigation/task15-semantics.mjs'
import { encodeValue } from './oracle.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCorpusManifest, readFrozenIdentity } from './manifest.mjs'
import { familyOf } from './corpus.mjs'

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(BENCH_DIR, '..')
const MIN_KIND_ROUTE_CALLS = 100
const GROUP_ORDER = ['ast-only', 'full', 'peggy', 'exception', 'restarts'] as const

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

// First word of the statement after leading /* */ comments, upper-cased. Used only for grouping.
const statementKind = (sql: string): string => {
  const body = sql.trim().replace(/^(\/\*[\s\S]*?\*\/\s*)+/, '')
  const m = /^([A-Za-z]+)/.exec(body)
  return m ? m[1].toUpperCase() : '(none)'
}

type Patch = [string, string]

const TRACE_INIT = 'var __routeTrace = { final: null, writes: 0, restart: false };\n'
const TRACE_EXPORT = '\nexport { __routeTrace };\n'

// Both patch sets: the SELECT attempt and the ast-only success. Control shape: astOnlyBody holds an
// intermediate body and converts it with selectAst(body) inside the success branch.
const SHARED: Patch[] = [
  [
    '        const body = parseSelectAstOnly(stripped.text);',
    '        const body = parseSelectAstOnly(stripped.text);\n        if (body === RESTART) __routeTrace.restart = true;',
  ],
  [
    '        if (body !== RESTART) {\n          const ast = selectAst(body);',
    '        if (body !== RESTART) {\n          __routeTrace.final = "ast-only";\n          __routeTrace.writes += 1;\n          const ast = selectAst(body);',
  ],
]

// Direct-AST shape (experiment A): parseSelectAstOnly returns the final SelectAst, bound as `ast` at
// the same place, and the selectAst(body) conversion line is gone.
const SHARED_DIRECT: Patch[] = [
  [
    '        const ast = parseSelectAstOnly(stripped.text);',
    '        const ast = parseSelectAstOnly(stripped.text);\n        if (ast === RESTART) __routeTrace.restart = true;',
  ],
  [
    '        if (ast !== RESTART) {',
    '        if (ast !== RESTART) {\n          __routeTrace.final = "ast-only";\n          __routeTrace.writes += 1;',
  ],
]

// Candidate bundles: astOnly calls finishPrepared directly for writes and restarted SELECTs.
const CANDIDATE_ANCHOR = '      const fast = finishPrepared(prepared, void 0, false);\n      if (fast !== UNSUPPORTED) return fast.ast;'
const CANDIDATE: Patch[] = [[
  CANDIDATE_ANCHOR,
  '      const fast = finishPrepared(prepared, void 0, false);\n      __routeTrace.writes += 1;\n      __routeTrace.final = fast !== UNSUPPORTED ? "full" : "peggy";\n      if (fast !== UNSUPPORTED) return fast.ast;',
]]

// Release bundle: astOnly falls through to parse, which is the wrapMysql parse function.
const CONTROL: Patch[] = [[
  '    const result = tryFast(input, parseOptions);\n    if (result === UNSUPPORTED) return peggyParse(input, parseOptions);',
  '    const result = tryFast(input, parseOptions);\n    __routeTrace.writes += 1;\n    __routeTrace.final = result === UNSUPPORTED ? "peggy" : "full";\n    if (result === UNSUPPORTED) return peggyParse(input, parseOptions);',
]]

function applyPatches(label: string, input: string, patches: Patch[]): string {
  let text = input
  for (const [from, to] of patches) {
    const count = text.split(from).length - 1
    if (count !== 1) throw new Error(`${label} instrumentation patch matched ${count} times: ${from.slice(0, 60)}`)
    text = text.replace(from, () => to)
  }
  return text
}

export function instrumentBundle(build: string, text: string): string {
  const candidateCount = text.split(CANDIDATE_ANCHOR).length - 1
  if (candidateCount > 1) throw new Error(`candidate anchor matched ${candidateCount} times`)
  const set = candidateCount === 1 ? CANDIDATE : CONTROL
  const label = candidateCount === 1 ? 'candidate' : 'control'
  // SELECT-shape selection: exactly one match in total across both SELECT entry anchors. A bundle in
  // neither shape, in both shapes, or with a duplicated entry anchor stops here; the kept
  // applyPatches check still requires every anchor of the selected set to match exactly once.
  const bodyCount = text.split(SHARED[0][0]).length - 1
  const directCount = text.split(SHARED_DIRECT[0][0]).length - 1
  if (bodyCount + directCount !== 1) {
    throw new Error(`${label} (${path.basename(build)}) SELECT entry anchors matched body ${bodyCount}, direct ${directCount}; expected exactly one match in total`)
  }
  const shared = directCount === 1 ? SHARED_DIRECT : SHARED
  const patched = applyPatches(`${label} (${path.basename(build)})`, text, [...shared, ...set])
  return `${TRACE_INIT}${patched}${TRACE_EXPORT}`
}

type Route = 'ast-only' | 'full' | 'peggy' | 'exception'
interface Trace { final: string | null, writes: number, restart: boolean }
interface ControlParser { astify(sql: string, opts: unknown): unknown }

interface Occurrence {
  id: string
  family: string
  kind: string
  bytes: number
  route: Route
  restart: boolean
  outcome: 'ok' | 'rejected' | 'exception'
  digest: string
}

const idsOf = (list: Occurrence[]): string[] => list.map((o) => o.id)

function argValue(args: string[], name: string): string | null {
  const i = args.indexOf(name)
  if (i < 0) return null
  const v = args[i + 1]
  if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`)
  return v
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const BUILD = path.resolve(argValue(args, '--build') ?? path.join(PKG_DIR, 'build', 'mysql.mjs'))
  const OUT = path.resolve(argValue(args, '--out') ?? path.join(PKG_DIR, 'bench-results', 'route'))

  const buildText = readFileSync(BUILD, 'utf8')
  const buildSha = sha256(buildText)

  const corpusArg = argValue(args, '--corpus')
  const corpusDir = corpusArg ? path.resolve(corpusArg) : undefined
  const frozen = readFrozenIdentity()
  const manifest = buildCorpusManifest(corpusDir)
  if (manifest.identitySha256 !== frozen.identitySha256) {
    throw new Error(`manifest drift: regenerated ${manifest.identitySha256} from ${corpusDir ?? 'working-tree corpus'}, frozen ${frozen.identitySha256}; use --corpus <dir> matching the frozen manifest or rerun node bench/manifest.mjs freeze`)
  }
  // Expected call count is derived from the verified manifest, not hardcoded: the regenerated
  // input count must agree with bench/manifest.identity.json totals.inputCalls for the same
  // identitySha256 (checked above). Any disagreement stops the run.
  const pinnedCalls = (frozen.totals as { inputCalls?: unknown } | undefined)?.inputCalls
  if (typeof pinnedCalls !== 'number' || !Number.isInteger(pinnedCalls) || pinnedCalls <= 0) {
    throw new Error(`bench/manifest.identity.json has no usable totals.inputCalls (got ${JSON.stringify(pinnedCalls)}); rerun node bench/manifest.mjs freeze after verifying the corpus`)
  }
  if (manifest.inputs.length !== pinnedCalls) {
    throw new Error(`manifest regenerated ${manifest.inputs.length} calls but bench/manifest.identity.json pins ${pinnedCalls} for identity ${frozen.identitySha256}`)
  }
  const EXPECTED_CALLS = manifest.inputs.length

  mkdirSync(OUT, { recursive: true })
  const instrumentedPath = path.join(OUT, 'instrumented.mjs')
  if (instrumentedPath === BUILD) throw new Error('Instrumented output would overwrite the input build')
  writeFileSync(instrumentedPath, instrumentBundle(BUILD, buildText))

  const mod = (await import(pathToFileURL(instrumentedPath).href)) as {
    __routeTrace: Trace
    Parser: new () => ControlParser
  }
  const trace = mod.__routeTrace
  const mysql = new mod.Parser()
  const { Parser: Control } = (await import(pathToFileURL(BUILD).href)) as { Parser: new () => ControlParser }
  const control = new Control()

  const occurrences: Occurrence[] = []
  const mismatches: string[] = []
  manifest.inputs.forEach((input, index) => {
    const record = manifest.records[index]
    if (record.id !== input.id) throw new Error(`record/input order mismatch at ${index}`)
    trace.final = null
    trace.writes = 0
    trace.restart = false

    const actual = captureOutcome(mysql, input.sql)
    if (trace.writes !== 1 || !trace.final || (!actual.ok && trace.final !== 'peggy')) {
      throw new Error(`Invalid route for ${input.id}: ${JSON.stringify(trace)}, success=${actual.ok}`)
    }
    const route = trace.final as Route
    const outcome = actual.ok ? 'ok' : 'rejected'
    const encoded = JSON.stringify(encodeValue(actual))
    const expected = captureOutcome(control, input.sql)
    if (encoded !== JSON.stringify(encodeValue(expected))) mismatches.push(input.id)
    const digest = sha256(encoded).slice(0, 16)

    occurrences.push({
      id: input.id,
      family: familyOf(record.file),
      kind: statementKind(input.sql),
      bytes: record.utf8Bytes,
      route,
      restart: trace.restart,
      outcome,
      digest,
    })
  })

  if (mismatches.length > 0) {
    throw new Error(`${mismatches.length} outcome(s) differ from the uninstrumented release, first ${mismatches.slice(0, 5).join(', ')}`)
  }

  const routeCalls = (route: Route): number => occurrences.filter((o) => o.route === route).length
  const restartCount = (route: Route): number => occurrences.filter((o) => o.restart && o.route === route).length

  // Disjoint groups: every restart goes in `restarts`, every other call goes in its route group.
  const groupOf = (o: Occurrence): string => (o.restart ? 'restarts' : o.route)
  const groups = new Map<string, number[]>(GROUP_ORDER.map((g) => [g, []]))
  occurrences.forEach((o, i) => groups.get(groupOf(o))!.push(i))
  const covered = GROUP_ORDER.flatMap((g) => groups.get(g)!)
  if (covered.length !== EXPECTED_CALLS || new Set(covered).size !== EXPECTED_CALLS) {
    throw new Error(`disjoint groups cover ${covered.length} entries with ${new Set(covered).size} distinct, expected ${EXPECTED_CALLS}`)
  }
  for (const g of GROUP_ORDER) {
    const idx = groups.get(g)!
    if (idx.some((v, k) => k > 0 && v <= idx[k - 1])) throw new Error(`group ${g} is out of manifest order`)
  }
  const idsByGroup = (g: string): string[] => idsOf(groups.get(g)!.map((i) => occurrences[i]))
  const perKindIds: Record<string, string[]> = {}
  const kindRouteCounts = new Map<string, number>()
  for (const o of occurrences) kindRouteCounts.set(`${o.kind}|${o.route}`, (kindRouteCounts.get(`${o.kind}|${o.route}`) ?? 0) + 1)
  for (const [key, count] of kindRouteCounts) {
    if (count < MIN_KIND_ROUTE_CALLS) continue
    const [kind, route] = key.split('|')
    perKindIds[`kr:${kind}:${route}`] = idsOf(occurrences.filter((o) => o.kind === kind && o.route === route))
  }
  const grouped = GROUP_ORDER.flatMap((g) => idsByGroup(g))
  const groupedReverse = [...GROUP_ORDER].reverse().flatMap((g) => idsByGroup(g))
  const subsets = {
    schema: 'node-sql-parser-route-subsets/v3',
    manifestIdentitySha256: manifest.identitySha256,
    buildSha256: buildSha,
    all: idsOf(occurrences),
    'ast-only': idsByGroup('ast-only'),
    full: idsByGroup('full'),
    peggy: idsByGroup('peggy'),
    exception: idsByGroup('exception'),
    restarts: idsByGroup('restarts'),
    hits: idsOf(occurrences.filter((o) => o.route === 'ast-only' || o.route === 'full')),
    declines: idsOf(occurrences.filter((o) => o.route === 'peggy')),
    grouped,
    'grouped-reverse': groupedReverse,
    ...perKindIds,
  }

  interface Bucket { calls: number, bytes: number, restarts: number, restartBytes: number }
  const emptyBucket = (): Bucket => ({ calls: 0, bytes: 0, restarts: 0, restartBytes: 0 })
  const addTo = (bucket: Bucket, o: Occurrence): void => {
    bucket.calls += 1
    bucket.bytes += o.bytes
    if (o.restart) {
      bucket.restarts += 1
      bucket.restartBytes += o.bytes
    }
  }
  const bucketMap = <K>(keyOf: (o: Occurrence) => K): Map<K, Bucket> => {
    const out = new Map<K, Bucket>()
    for (const o of occurrences) {
      const key = keyOf(o)
      const bucket = out.get(key) ?? out.set(key, emptyBucket()).get(key)!
      addTo(bucket, o)
    }
    return out
  }
  const byRoute = bucketMap((o) => o.route)
  const byKindRoute = bucketMap((o) => `${o.kind}|${o.route}`)
  const byFamily = bucketMap((o) => `${o.family}|${o.route}`)
  const byRouteRestart = bucketMap((o) => `${o.route}|${o.restart ? 'restart' : 'direct'}`)
  const byKindRouteRestart = bucketMap((o) => `${o.kind}|${o.route}|${o.restart ? 'restart' : 'direct'}`)

  const sumRoute = [...byRoute.values()].reduce((s, b) => s + b.calls, 0)
  if (sumRoute !== EXPECTED_CALLS) throw new Error(`route buckets sum to ${sumRoute}`)

  const bucketJson = (map: Map<string, Bucket>): Record<string, Bucket> => Object.fromEntries(map)
  const report = {
    schema: 'node-sql-parser-route-report/v3',
    manifestIdentitySha256: manifest.identitySha256,
    calls: occurrences.length,
    distinctSql: manifest.totals.distinctSql,
    totalUtf8Bytes: manifest.totals.totalUtf8Bytes,
    buildSha256: buildSha,
    controlSha256: buildSha,
    instrumentation: 'text patches on a copy of the build (instrumented.mjs in the output directory); build sources not read',
    assumption: 'Parser.astify(raw sql, { database: MySQL }) on instrumented and original copies of the same build',
    outcomeCheck: { compared: occurrences.length, mismatches: 0 },
    hookCheck: 'one route write per call, only Peggy may reject',
    routeCounts: Object.fromEntries(['ast-only', 'full', 'peggy', 'exception'].map((r) => [r, routeCalls(r as Route)])),
    restartCounts: { full: restartCount('full'), peggy: restartCount('peggy') },
    groupCounts: Object.fromEntries(GROUP_ORDER.map((g) => [g, groups.get(g)!.length])),
    routes: bucketJson(byRoute),
    routeRestart: bucketJson(byRouteRestart),
    kindRoute: bucketJson(byKindRoute),
    kindRouteRestart: bucketJson(byKindRouteRestart),
    families: bucketJson(byFamily),
    occurrences,
  }
  writeFileSync(path.join(OUT, 'route-report.json'), `${JSON.stringify(report)}\n`)
  writeFileSync(path.join(OUT, 'subsets.json'), `${JSON.stringify(subsets, null, 2)}\n`)

  const pct = (n: number): string => `${((100 * n) / occurrences.length).toFixed(2)}%`
  const lines: string[] = []
  lines.push(`build ${buildSha.slice(0, 12)} ${path.basename(BUILD)}, calls ${occurrences.length} (distinct SQL ${manifest.totals.distinctSql}), bytes ${manifest.totals.totalUtf8Bytes}, manifest ${manifest.identitySha256.slice(0, 12)}`)
  lines.push('encoded outcomes match the uninstrumented release for every call; one route hook write per routed call')
  lines.push('route        calls      share   bytes        restarts  restart bytes')
  for (const route of ['ast-only', 'full', 'peggy', 'exception'] as Route[]) {
    const b = byRoute.get(route) ?? emptyBucket()
    lines.push(`${route.padEnd(12)} ${String(b.calls).padStart(6)}  ${pct(b.calls).padStart(7)}  ${String(b.bytes).padStart(10)}  ${String(b.restarts).padStart(8)}  ${String(b.restartBytes).padStart(10)}`)
  }
  lines.push('')
  lines.push('disjoint groups (restarts counted once, in their own group)')
  for (const g of GROUP_ORDER) lines.push(`  ${g.padEnd(12)} ${String(groups.get(g)!.length).padStart(6)}`)
  console.log(lines.join('\n'))
  console.log(`wrote ${path.join(OUT, 'route-report.json')}, subsets.json and instrumented.mjs`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
