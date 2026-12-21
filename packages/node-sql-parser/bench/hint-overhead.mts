// Hint overhead check on the shared pairs in bench/hint-fixtures.mts.
//
//   node --import tsx bench/hint-overhead.mts routes   # routing, restarts, recovered fallbacks (trap off)
//   node --import tsx bench/hint-overhead.mts timing   # paired timing, five runs (do not run during a check round)
//
// Builds: candidate build/mysql.js (HINT_CAND), baseline bench-results/baseline-build/mysql.js (HINT_BASE),
// baseline source bench-results/baseline-build/src (HINT_BASE_SRC, used for restart tracing), Peggy
// reference bench-results/peggy-build/mysql.mjs (PEGGY_BUILD).
//
// routes, for every pair and each API:
//   - plain and hinted on the candidate, plain on the baseline, each with MYSQL_FAST_ONLY_TRAP=1. Only
//     FastOnlyTrap is a fallback. A fast control is a plain pair that is fast on BOTH builds. Its hinted
//     twin must be fast with the expected owners. Previously fast plain pairs that now decline fail.
//   - restart tracing: parseSelectAstOnly on the candidate and the baseline source, outside timing, for the
//     plain and hinted SELECT text. A hinted restart that the plain text does not have fails.
//   - recovered fallbacks: pairs whose hinted form falls back to Peggy are run with the trap OFF, and the owners
//     must match the Peggy reference. This is a separate result from the routing counts.
// Writes bench-results/hint-overhead-routes.json with the input identity. `timing` refuses to run when that
// file's identity differs from the current builds and fixtures.
//
// timing, in fresh child processes with the trap off. Both builds are warmed, build order alternates by run,
// and the child timed code contains no try/catch, trap, or tracing. Results: hint-overhead-timing.json.

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { allPairs, pairIdentity, type HintPair } from './hint-fixtures.mts'
import {
  APIS,
  OPTS,
  PKG,
  TRAP,
  type Api,
  type ApiParser,
  loadBuild,
  msg,
  ownerProblems,
  referenceOwners,
  requireFile,
  routeOf,
  sha256File,
} from './hint-checks.mts'

const OUT = path.join(PKG, 'bench-results')
const ROUTES_PATH = path.join(OUT, 'hint-overhead-routes.json')
const CAND_PATH = requireFile(process.env.HINT_CAND ?? path.join(PKG, 'build', 'mysql.js'), 'candidate build')
const BASE_PATH = requireFile(process.env.HINT_BASE ?? path.join(OUT, 'baseline-build', 'mysql.js'), 'baseline build (set HINT_BASE to override)')
const BASE_SRC = requireFile(process.env.HINT_BASE_SRC ?? path.join(OUT, 'baseline-build', 'src'), 'baseline source (set HINT_BASE_SRC to override)')
const PEGGY_PATH = requireFile(process.env.PEGGY_BUILD ?? path.join(OUT, 'peggy-build', 'mysql.mjs'), 'Peggy reference build')
const BASE_SELECT = requireFile(path.join(BASE_SRC, 'mysql-fast', 'select.ts'), 'baseline select.ts under HINT_BASE_SRC')
const BASE_AST = requireFile(path.join(BASE_SRC, 'mysql-fast', 'ast.ts'), 'baseline ast.ts under HINT_BASE_SRC')
const CAND_SELECT = path.join(PKG, 'src', 'mysql-fast', 'select.ts')
const CAND_AST = path.join(PKG, 'src', 'mysql-fast', 'ast.ts')

// Identity of every input. A report built from different inputs is refused by timing.
function inputIdentity() {
  const srcHash = createHash('sha256')
    .update(readFileSync(BASE_SELECT))
    .update(readFileSync(BASE_AST))
    .digest('hex')
  const pairs = pairIdentity(allPairs())
  return {
    candidate: { path: CAND_PATH, sha256: sha256File(CAND_PATH) },
    baseline: { path: BASE_PATH, sha256: sha256File(BASE_PATH) },
    baselineSrcRestartFiles: srcHash,
    reference: { path: PEGGY_PATH, sha256: sha256File(PEGGY_PATH) },
    pairs,
  }
}

interface Counts {
  pairs: number
  generated: number
  prehinted: number
  extra: number
  plainFastCandidate: number
  plainFallbackCandidate: number
  hintedFastCandidate: number
  hintedFallbackCandidate: number
  fastControls: number
  recoveredFallbacks: number
  recoveredFallbacksFailed: number
  failures: { id: string; kind: string; detail: string }[]
}

interface RoutesReport {
  identity: ReturnType<typeof inputIdentity>
  fastIds: Record<Api, string[]>
  counts: Record<Api, Counts>
  restarts: {
    selects: number
    baselinePlainRestart: number
    candidatePlainRestart: number
    candidateHintedRestart: number
    hintInducedRestart: number
    restartedHintedOwnersFailed: number
  }
  exit: number
}

async function routes(): Promise<void> {
  const cand = await loadBuild(CAND_PATH)
  const base = await loadBuild(BASE_PATH)
  const ref = await loadBuild(PEGGY_PATH)
  const pairs = allPairs()
  const identity = inputIdentity()

  const fastIds: Record<Api, string[]> = { astify: [], parse: [] }
  const counts = {} as Record<Api, Counts>

  for (const api of APIS) {
    const c: Counts = {
      pairs: 0,
      generated: 0,
      prehinted: 0,
      extra: 0,
      plainFastCandidate: 0,
      plainFallbackCandidate: 0,
      hintedFastCandidate: 0,
      hintedFallbackCandidate: 0,
      fastControls: 0,
      recoveredFallbacks: 0,
      recoveredFallbacksFailed: 0,
      failures: [],
    }
    counts[api] = c
    const fail = (pair: HintPair, kind: string, detail: string): void => {
      c.failures.push({ id: pair.id, kind, detail })
    }
    for (const pair of pairs) {
      c.pairs++
      c[pair.kind]++
      const pc = routeOf(cand, api, pair.plain)
      const hc = routeOf(cand, api, pair.hinted)
      const pb = routeOf(base, api, pair.plain)
      for (const [label, r] of [['plain candidate', pc], ['hinted candidate', hc], ['plain baseline', pb]] as const) {
        if (r.route === 'error') fail(pair, 'unexpected-exception', `${label}: ${r.message ?? ''}`)
      }
      if (pc.route === 'error' || hc.route === 'error' || pb.route === 'error') continue

      if (pc.route === 'fast') c.plainFastCandidate++
      else c.plainFallbackCandidate++
      if (hc.route === 'fast') c.hintedFastCandidate++
      else c.hintedFallbackCandidate++

      if (pb.route === 'fast' && pc.route !== 'fast') fail(pair, 'newly-declined', 'plain fast on baseline, declined on candidate')
      if (pb.route === 'fast' && pc.route === 'fast') {
        c.fastControls++
        fastIds[api].push(pair.id)
        if (hc.route !== 'fast') fail(pair, 'hint-induced-fallback', `hinted twin declines: ${pair.hinted}`)
      }

      // Recovered fallbacks, trap off: the hinted form still returns the correct owners.
      if (hc.route === 'peggy') {
        c.recoveredFallbacks++
        const problems = trapOffProblems(cand, ref, api, pair)
        if (problems.length) {
          c.recoveredFallbacksFailed++
          for (const p of problems) fail(pair, 'recovered-fallback', p)
        }
      }

      // Owners on the native route, trap off, for every fast hinted pair.
      if (hc.route === 'fast') {
        for (const p of trapOffProblems(cand, ref, api, pair, true)) fail(pair, 'native-owners', p)
      }
    }
  }

  const restarts = await restartTrace(pairs)

  const report: RoutesReport = {
    identity,
    fastIds,
    counts,
    restarts: restarts.counts,
    exit: 0,
  }
  const failureTotal = APIS.reduce((n, api) => n + counts[api].failures.length, 0) + restarts.failures.length
  report.exit = failureTotal ? 1 : 0
  mkdirSync(OUT, { recursive: true })
  writeFileSync(ROUTES_PATH, JSON.stringify({ ...report, restartFailures: restarts.failures }, null, 1) + '\n')

  for (const api of APIS) printCounts(api, counts[api])
  console.log(`restarts: selects ${restarts.counts.selects}, baseline plain restart ${restarts.counts.baselinePlainRestart}, candidate plain restart ${restarts.counts.candidatePlainRestart}, candidate hinted restart ${restarts.counts.candidateHintedRestart}, hint-induced ${restarts.counts.hintInducedRestart}`)
  for (const f of restarts.failures.slice(0, 50)) console.log(`  restart ${f.id} ${f.kind}: ${f.detail}`)
  console.log(`report ${ROUTES_PATH}`)
  console.log(`exit: ${report.exit}`)
  process.exitCode = report.exit
}

// Runs the hinted SQL with the trap off and checks owners. `native` marks native-route pairs.
function trapOffProblems(cand: ApiParser, ref: ApiParser, api: Api, pair: HintPair, native = false): string[] {
  let ast: unknown
  try {
    ast = api === 'astify' ? cand.astify(pair.hinted, OPTS) : cand.parse(pair.hinted, OPTS).ast
  } catch (e) {
    return [`${native ? 'native' : 'recovered'} call threw: ${msg(e)}`]
  }
  const expected = referenceOwners(ref, pair.hinted)
  return ownerProblems(ast, expected, pair)
}

interface Trace {
  counts: RoutesReport['restarts']
  failures: { id: string; kind: string; detail: string }[]
}

// A restart is the AST-only SELECT route returning RESTART. Candidate and baseline sources are imported
// directly, so this runs outside timing and outside the trap.
async function restartTrace(pairs: HintPair[]): Promise<Trace> {
  const cSel = await import(pathToFileURL(path.join(PKG, 'src', 'mysql-fast', 'select.ts')).href)
  const bSel = await import(pathToFileURL(BASE_SELECT).href)
  const cRestart = (await import(pathToFileURL(CAND_AST).href)).RESTART
  const bRestart = (await import(pathToFileURL(BASE_AST).href)).RESTART
  const cand = await loadBuild(CAND_PATH)
  const ref = await loadBuild(PEGGY_PATH)
  const counts: RoutesReport['restarts'] = {
    selects: 0,
    baselinePlainRestart: 0,
    candidatePlainRestart: 0,
    candidateHintedRestart: 0,
    hintInducedRestart: 0,
    restartedHintedOwnersFailed: 0,
  }
  const failures: Trace['failures'] = []
  for (const pair of pairs) {
    const tp = astOnlyText(pair.plain)
    const th = astOnlyText(pair.hinted)
    if (tp === null || th === null) continue
    counts.selects++
    const bp = bSel.parseSelectAstOnly(tp) === bRestart
    const cp = cSel.parseSelectAstOnly(tp) === cRestart
    const ch = cSel.parseSelectAstOnly(th) === cRestart
    if (bp) counts.baselinePlainRestart++
    if (cp) counts.candidatePlainRestart++
    if (ch) counts.candidateHintedRestart++
    if (!cp && ch) {
      counts.hintInducedRestart++
      failures.push({ id: pair.id, kind: 'hint-induced-restart', detail: pair.hinted })
    }
    // A restarted hinted SELECT still goes through the full fast parser. Its owners must be right.
    if (ch) {
      const problems = trapOffProblems(cand, ref, 'astify', pair)
      if (problems.length) {
        counts.restartedHintedOwnersFailed++
        for (const p of problems) failures.push({ id: pair.id, kind: 'restart-owners', detail: p })
      }
    }
  }
  return { counts, failures }
}

// The text the AST-only route sees: the release wrapper strips leading ordinary comments and one
// trailing `;`. Generated pairs have no leading comment, so trimming is enough.
function astOnlyText(sql: string): string | null {
  const t = sql.trim().replace(/;$/, '')
  return /^select(\s|\(|\/\*\+)/i.test(t) ? t : null
}

function printCounts(api: Api, c: Counts): void {
  console.log(`[${api}]`)
  console.log(`  pairs ${c.pairs} (generated ${c.generated}, prehinted ${c.prehinted}, extra ${c.extra})`)
  console.log(`  plain candidate fast ${c.plainFastCandidate}, fallback ${c.plainFallbackCandidate}`)
  console.log(`  hinted candidate fast ${c.hintedFastCandidate}, fallback ${c.hintedFallbackCandidate}`)
  console.log(`  fast controls (fast on both builds, hinted fast) ${c.fastControls}`)
  console.log(`  recovered fallbacks, trap off: ${c.recoveredFallbacks} checked, ${c.recoveredFallbacksFailed} failed`)
  console.log(`  failures ${c.failures.length}`)
  for (const f of c.failures.slice(0, 50)) console.log(`    ${f.id} ${f.kind}: ${f.detail}`)
}

// ---- timing ----

type Sets = Record<string, string[]>

function readRoutes(): RoutesReport & { restartFailures: unknown[] } {
  if (!existsSync(ROUTES_PATH)) throw new Error('run `routes` first: no hint-overhead-routes.json')
  return JSON.parse(readFileSync(ROUTES_PATH, 'utf8'))
}

function checkRoutesFresh(report: RoutesReport): void {
  const now = inputIdentity()
  if (!isDeepStrictEqual(report.identity, now)) {
    throw new Error('stale routes report: builds, fixtures or reference differ from hint-overhead-routes.json; rerun `routes`')
  }
  if (report.exit !== 0) throw new Error('routes report has failures; fix them before timing')
}

function setsFor(api: Api, report: RoutesReport): Sets {
  const pairs = allPairs()
  const fast = new Set(report.fastIds[api])
  const byId = new Map(pairs.map((p) => [p.id, p]))
  const fastPairs = [...fast].map((id) => byId.get(id)!)
  const cand = fastPairs
  const extras = pairs.filter((p) => p.kind === 'extra' && fast.has(p.id))
  return {
    fastPlain: cand.map((p) => p.plain),
    fastHinted: cand.map((p) => p.hinted),
    extrasPlain: extras.map((p) => p.plain),
    extrasHinted: extras.map((p) => p.hinted),
  }
}

// Child: time one build on every set for one API. Prints JSON of ns per statement per set.
// No trap, no tracing, and no exception handling: a throw here means the input is not a valid statement.
function child(build: string, api: Api, setsFile: string): void {
  const p = requireSync(build)
  const sets = JSON.parse(readFileSync(setsFile, 'utf8')) as Sets
  const run = (list: string[]): void => {
    for (const s of list) call(p, api, s)
  }
  const names = Object.keys(sets).filter((n) => sets[n].length > 0)
  for (let i = 0; i < 5; i++) for (const n of names) run(sets[n])
  const passes: Record<string, number> = {}
  for (const n of names) {
    const t0 = process.hrtime.bigint()
    run(sets[n])
    const once = Number(process.hrtime.bigint() - t0)
    passes[n] = Math.max(2, Math.ceil(8e7 / Math.max(once, 1)))
  }
  const samples: Record<string, number[]> = Object.fromEntries(names.map((n) => [n, []]))
  for (let round = 0; round < 7; round++) {
    for (let j = 0; j < names.length; j++) {
      const n = names[(j + round) % names.length]
      const t = process.hrtime.bigint()
      for (let i = 0; i < passes[n]; i++) run(sets[n])
      samples[n].push(Number(process.hrtime.bigint() - t) / passes[n] / sets[n].length)
    }
  }
  const out: Record<string, number> = {}
  for (const n of names) out[n] = median(samples[n])
  process.stdout.write(JSON.stringify(out))
}

// The child is synchronous and loads the build with require, so only .js bundles are timed.
function requireSync(file: string): ApiParser {
  const req = createRequire(import.meta.url)
  return new (req(file).Parser)() as ApiParser
}

function call(p: ApiParser, api: Api, sql: string): unknown {
  return api === 'astify' ? p.astify(sql, OPTS) : p.parse(sql, OPTS).ast
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

async function timing(): Promise<void> {
  const RUNS = 5
  const report = readRoutes()
  checkRoutesFresh(report)
  const self = fileURLToPath(import.meta.url)
  const env = { ...process.env }
  delete env[TRAP]
  const result: Record<string, unknown> = { base: BASE_PATH, cand: CAND_PATH, node: process.version, runs: RUNS }
  for (const api of APIS) {
    const sets = setsFor(api, report)
    const setsFile = path.join(OUT, `hint-overhead-sets-${api}.json`)
    writeFileSync(setsFile, JSON.stringify(sets))
    const per: Record<'base' | 'cand' | 'noise', Record<string, number>[]> = { base: [], cand: [], noise: [] }
    for (let r = 0; r < RUNS; r++) {
      const order: Array<['base' | 'cand' | 'noise', string]> = r % 2 === 0
        ? [['base', BASE_PATH], ['cand', CAND_PATH], ['noise', BASE_PATH]]
        : [['cand', CAND_PATH], ['base', BASE_PATH], ['noise', BASE_PATH]]
      for (const [name, build] of order) {
        const c = spawnSync(process.execPath, ['--import', 'tsx', self, 'child', build, api, setsFile], { encoding: 'utf8', env, timeout: 240000, cwd: PKG })
        if (c.status !== 0) throw new Error(`child failed (${name}, ${api}): ${c.stderr}`)
        per[name].push(JSON.parse(c.stdout))
      }
    }
    const summary: Record<string, unknown> = { counts: Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, v.length])) }
    for (const set of Object.keys(per.cand[0])) {
      const b = per.base.map((x) => x[set])
      const c = per.cand.map((x) => x[set])
      const ratios = c.map((v, i) => v / b[i])
      const noise = per.noise.map((x, i) => x[set] / b[i])
      summary[set] = {
        noiseBaseOverBaseMedian: +median(noise).toFixed(3),
        noiseMin: +Math.min(...noise).toFixed(3),
        noiseMax: +Math.max(...noise).toFixed(3),
        baseMedianNs: Math.round(median(b)),
        candMedianNs: Math.round(median(c)),
        candOverBaseMedian: +median(ratios).toFixed(3),
        ratioMin: +Math.min(...ratios).toFixed(3),
        ratioMax: +Math.max(...ratios).toFixed(3),
      }
    }
    // Incremental cost of reading hints on the candidate, same plain SQL, paired by run.
    for (const [h, pl] of [['fastHinted', 'fastPlain'], ['extrasHinted', 'extrasPlain']] as const) {
      const ratios = per.cand.map((x) => x[h] / x[pl])
      const deltas = per.cand.map((x) => x[h] - x[pl])
      summary[`${h}VsPlainOnCand`] = {
        medianRatio: +median(ratios).toFixed(3),
        ratioMin: +Math.min(...ratios).toFixed(3),
        ratioMax: +Math.max(...ratios).toFixed(3),
        medianDeltaNs: Math.round(median(deltas)),
      }
    }
    result[api] = summary
  }
  writeFileSync(path.join(OUT, 'hint-overhead-timing.json'), JSON.stringify(result, null, 1))
  console.log(JSON.stringify(result, null, 1))
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'routes') await routes()
else if (mode === 'timing') await timing()
else if (mode === 'child') child(rest[0], rest[1] as Api, rest[2])
else throw new Error('usage: routes | timing')
