// Untimed route report over every fixture statement in test/types/mysql/*.sql.
//
// Usage: node --import tsx bench/fixture-routes.mts [--build build/mysql.mjs] [--out <dir>]
//        (default --out is bench-results/fixture-route)
//
// Population: bench/fixture-manifest.json (tracked). The run regenerates the manifest in memory and
// fails if it differs from the tracked file, so the order and content of the input are checked.
//
// Instrumentation is the same as bench/route-report.mts: text patches on a copy of the build, with the
// same candidate and control anchor sets. The route-report file is not imported here, only by
// bench/route-probe-selftest.mts, which exercises both copies. Anchors are copied here, so a change
// to one copy must be made in the other.
//
// Checks, per entry:
//   route write count is 1, and only Peggy may reject (same as the workload report)
//   the outcome matches `expected` in the manifest (the reference bench/reference/mysql.mjs)
//   the outcome matches the uninstrumented copy of the same build
//   every ok result passes the generated isAST guard (arrays are checked element by element)
//
// Exit status: 1 when the manifest drifted, the report fails checkFixtureRouteReport, or any check
// above fails. The report is written before the final check, so a failing run can be inspected.
//
// Output (in --out):
//   route-report.json  schema node-sql-parser-fixture-route-report/v1, one entry per statement in order
//   instrumented.mjs   the patched copy that was run

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { captureOutcome } from './investigation/task15-semantics.mjs'
import { encodeValue } from './oracle.mjs'
import { buildFixtureManifest, diffManifest, FIXTURE_MANIFEST_PATH, FIXTURE_SCHEMA } from './fixture-manifest.mjs'
import { isAST } from '../test/types/mysql/types.guard.ts'

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(BENCH_DIR, '..')
export const REPORT_SCHEMA = 'node-sql-parser-fixture-route-report/v1'
const ROUTES = ['ast-only', 'full', 'peggy', 'exception'] as const
type Route = (typeof ROUTES)[number]
type Outcome = 'ok' | 'rejected'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

type Patch = [string, string]

const TRACE_INIT = 'var __routeTrace = { final: null, writes: 0, restart: false };\n'
const TRACE_EXPORT = '\nexport { __routeTrace };\n'

// Control shape: astOnlyBody holds an intermediate body and converts it with selectAst(body).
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
// the same place, and the selectAst(body) conversion line is gone. Kept in sync with route-report.mts.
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

const CANDIDATE_ANCHOR = '      const fast = finishPrepared(prepared, void 0, false);\n      if (fast !== UNSUPPORTED) return fast.ast;'
const CANDIDATE: Patch[] = [
  [
    CANDIDATE_ANCHOR,
    '      const fast = finishPrepared(prepared, void 0, false);\n      __routeTrace.writes += 1;\n      __routeTrace.final = fast !== UNSUPPORTED ? "full" : "peggy";\n      if (fast !== UNSUPPORTED) return fast.ast;',
  ],
]

const CONTROL: Patch[] = [
  [
    '    const result = tryFast(input, parseOptions);\n    if (result === UNSUPPORTED) return peggyParse(input, parseOptions);',
    '    const result = tryFast(input, parseOptions);\n    __routeTrace.writes += 1;\n    __routeTrace.final = result === UNSUPPORTED ? "peggy" : "full";\n    if (result === UNSUPPORTED) return peggyParse(input, parseOptions);',
  ],
]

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

interface Trace { final: string | null, writes: number, restart: boolean }
interface ControlParser { astify(sql: string, opts: unknown): unknown }

export interface FixtureOccurrence {
  id: string
  file: string
  bytes: number
  route: Route
  restart: boolean
  outcome: Outcome
  expected: Outcome
  isAst: boolean | null
  digest: string
}

export interface FixtureRouteReport {
  schema: string
  manifestIdentitySha256: string
  buildSha256: string
  calls: number
  routeCounts: Record<Route, number>
  peggyByFile: Record<string, number>
  outcomeMismatches: string[]
  occurrences: FixtureOccurrence[]
}

export interface ManifestEntryRef { id: string, expected: Outcome }

// Checks a route report against the manifest entries (in manifest order) and the build hash.
// Returns problems. An empty list means the report matches the input.
export function checkFixtureRouteReport(
  report: FixtureRouteReport,
  { entries, buildSha256, identitySha256 }: { entries: ManifestEntryRef[], buildSha256: string, identitySha256: string },
): string[] {
  const problems: string[] = []
  if (report.schema !== REPORT_SCHEMA) problems.push(`schema ${report.schema} is not ${REPORT_SCHEMA}`)
  if (report.buildSha256 !== buildSha256) {
    problems.push(`stale build: report ${report.buildSha256}, input ${buildSha256}`)
  }
  if (report.manifestIdentitySha256 !== identitySha256) {
    problems.push(`manifest identity: report ${report.manifestIdentitySha256}, manifest ${identitySha256}`)
  }
  const occurrences = report.occurrences ?? []
  if (report.calls !== entries.length || occurrences.length !== entries.length) {
    problems.push(`call count: report ${occurrences.length} (calls field ${report.calls}), manifest ${entries.length}`)
  }

  const wantIds = new Set(entries.map((e) => e.id))
  const gotIds = new Set(occurrences.map((o) => o.id))
  let setsMatch = true
  for (const e of entries) {
    if (!gotIds.has(e.id)) {
      problems.push(`missing ${e.id}`)
      setsMatch = false
    }
  }
  for (const o of occurrences) {
    if (!wantIds.has(o.id)) {
      problems.push(`extra ${o.id}`)
      setsMatch = false
    }
  }
  if (setsMatch && occurrences.length === entries.length) {
    const at = entries.findIndex((e, i) => e.id !== occurrences[i].id)
    if (at >= 0) problems.push(`reordered at index ${at}: report ${occurrences[at].id}, manifest ${entries[at].id}`)
  }

  const expectedById = new Map(entries.map((e) => [e.id, e.expected]))
  for (const o of occurrences) {
    const expected = expectedById.get(o.id)
    if (expected === undefined) continue
    if (!(ROUTES as readonly string[]).includes(o.route)) problems.push(`unknown route ${o.route} for ${o.id}`)
    if (o.outcome !== expected) problems.push(`outcome ${o.id}: report ${o.outcome}, expected ${expected}`)
    if (o.outcome === 'ok' && o.isAst !== true) problems.push(`ok result fails isAST: ${o.id}`)
    if (o.outcome === 'rejected' && o.route !== 'peggy') problems.push(`rejected by ${o.route}: ${o.id}`)
  }
  return problems
}

function argValue(args: string[], name: string): string | null {
  const i = args.indexOf(name)
  if (i < 0) return null
  const v = args[i + 1]
  if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`)
  return v
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const BUILD = path.resolve(argValue(args, '--build') ?? path.join(PKG_DIR, 'build', 'mysql.mjs'))
  const OUT = path.resolve(argValue(args, '--out') ?? path.join(PKG_DIR, 'bench-results', 'fixture-route'))

  const buildText = readFileSync(BUILD, 'utf8')
  const buildSha = sha256(buildText)

  const fresh = await buildFixtureManifest()
  const tracked = JSON.parse(readFileSync(FIXTURE_MANIFEST_PATH, 'utf8'))
  const drift = diffManifest(tracked, fresh)
  if (drift.length > 0) {
    for (const p of drift.slice(0, 20)) console.error(p)
    throw new Error(`fixture manifest drift (${drift.length} problem(s)); run node bench/fixture-manifest.mjs verify`)
  }

  const { entries, inputs } = fresh
  const instrumentedPath = path.join(OUT, 'instrumented.mjs')
  if (instrumentedPath === BUILD) throw new Error('Instrumented output would overwrite the input build')
  mkdirSync(OUT, { recursive: true })
  writeFileSync(instrumentedPath, instrumentBundle(BUILD, buildText))

  const mod = (await import(pathToFileURL(instrumentedPath).href)) as {
    __routeTrace: Trace
    Parser: new () => ControlParser
  }
  const trace = mod.__routeTrace
  const mysql = new mod.Parser()
  const { Parser: Control } = (await import(pathToFileURL(BUILD).href)) as { Parser: new () => ControlParser }
  const control = new Control()

  const occurrences: FixtureOccurrence[] = []
  const outcomeMismatches: string[] = []
  inputs.forEach((input, index) => {
    const entry = entries[index]
    if (entry.id !== input.id) throw new Error(`entry/input order mismatch at ${index}`)
    trace.final = null
    trace.writes = 0
    trace.restart = false

    const actual = captureOutcome(mysql, input.sql)
    if (trace.writes !== 1 || !trace.final || (!actual.ok && trace.final !== 'peggy')) {
      throw new Error(`Invalid route for ${input.id}: ${JSON.stringify(trace)}, success=${actual.ok}`)
    }
    const route = trace.final as Route
    const outcome: Outcome = actual.ok ? 'ok' : 'rejected'
    const encoded = JSON.stringify(encodeValue(actual))
    const expectedFromBuild = captureOutcome(control, input.sql)
    if (encoded !== JSON.stringify(encodeValue(expectedFromBuild))) outcomeMismatches.push(`${input.id} (build)`)
    if (outcome !== entry.expected) outcomeMismatches.push(`${input.id} (manifest expected ${entry.expected})`)

    let isAst: boolean | null = null
    if (actual.ok) {
      const value = actual.value
      isAst = Array.isArray(value) ? value.every((stmt) => isAST(stmt)) : isAST(value)
    }

    occurrences.push({
      id: input.id,
      file: entry.file,
      bytes: entry.utf8Bytes,
      route,
      restart: trace.restart,
      outcome,
      expected: entry.expected,
      isAst,
      digest: sha256(encoded).slice(0, 16),
    })
  })

  const routeCounts = Object.fromEntries(ROUTES.map((r) => [r, occurrences.filter((o) => o.route === r).length])) as Record<Route, number>
  const peggyByFile: Record<string, number> = {}
  for (const o of occurrences) if (o.route === 'peggy') peggyByFile[o.file] = (peggyByFile[o.file] ?? 0) + 1

  const report: FixtureRouteReport = {
    schema: REPORT_SCHEMA,
    manifestIdentitySha256: fresh.identitySha256,
    buildSha256: buildSha,
    calls: occurrences.length,
    routeCounts,
    peggyByFile: Object.fromEntries(Object.entries(peggyByFile).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    outcomeMismatches,
    occurrences,
  }
  const reportPath = path.join(OUT, 'route-report.json')
  writeFileSync(reportPath, `${JSON.stringify(report)}\n`)

  const problems = checkFixtureRouteReport(report, {
    entries,
    buildSha256: buildSha,
    identitySha256: fresh.identitySha256,
  })
  const notAst = occurrences.filter((o) => o.outcome === 'ok' && o.isAst !== true).length
  const okCount = occurrences.filter((o) => o.outcome === 'ok').length
  console.log(`build ${buildSha.slice(0, 12)} ${path.basename(BUILD)}, calls ${occurrences.length}, manifest ${fresh.identitySha256.slice(0, 12)}`)
  console.log(`routes: ast-only ${routeCounts['ast-only']}, full ${routeCounts.full}, peggy ${routeCounts.peggy}, exception ${routeCounts.exception}`)
  console.log(`outcomes: ok ${okCount}, rejected ${occurrences.length - okCount}; ok results failing isAST: ${notAst}`)
  console.log(`outcome mismatches (build or manifest expectation): ${outcomeMismatches.length}`)
  for (const m of outcomeMismatches.slice(0, 20)) console.log(`  ${m}`)
  console.log(`wrote ${reportPath} and instrumented.mjs`)
  if (problems.length > 0) {
    for (const p of problems.slice(0, 20)) console.error(p)
    console.error(`${problems.length} problem(s) in the route report`)
    return 1
  }
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main()
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`)
    process.exitCode = 1
  }
}
