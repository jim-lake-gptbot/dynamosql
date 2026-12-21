// Hint overhead check on the pairs in bench/hint-fixtures.mts, plus two local parameterized JOIN_PREFIX pairs.
//
//   node --import tsx bench/hint-overhead.mts routes   # routes and AST-only restarts
//   node --import tsx bench/hint-overhead.mts timing   # five alternating runs, trap off, tracing off
//
// Env overrides: HINT_CAND (build/mysql.js), HINT_BASE (bench-results/baseline-build/mysql.js),
// HINT_BASE_SRC (bench-results/baseline-build/src, restart tracing), PEGGY_BUILD (bench-results/peggy-build/mysql.mjs).
//
// routes, per pair ID and API, for plain and hinted SQL on the candidate and the baseline:
//   - Route: MYSQL_FAST_ONLY_TRAP=1 is set around each route call only. Only FastOnlyTrap means `peggy`.
//     Any other exception means `error`.
//   - newly-declined-plain / newly-declined-hinted: fast on the baseline, not fast on the candidate.
//   - hint-induced-fallback: plain fast on the candidate, hinted twin not fast on the candidate.
//     This applies whether or not the baseline plain input was fast.
//   - owners (trap off): candidate plain and hinted results must match the Peggy reference, on native and
//     fallback routes alike. The reference build has no trap.
// restarts, per SELECT ID: parseSelectAstOnly on the baseline and candidate source, for plain and hinted text.
//   - new-plain-restart: candidate plain restarts, baseline plain does not.
//   - hint-induced-restart: candidate hinted restarts, candidate plain does not.
//   - restart-owners: a candidate hinted restart must still match the reference owners (trap off).
// Writes bench-results/hint-overhead-routes.json. Exits 1 on any failure.
//
// timing refuses a routes report with failures, or one whose input identity differs from the current files.
// Each build times only sets whose IDs are native on that build. Results: bench-results/hint-overhead-timing.json.

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { allPairs, pairIdentity, pairVariant, type HintPair } from './hint-fixtures.mts'
import {
  APIS,
  OPTS,
  PKG,
  TRAP,
  type Api,
  type ApiParser,
  type Route,
  hintOwners,
  loadBuild,
  msg,
  ownerProblems,
  referenceOwners,
  requireFile,
  rootOf,
  routeOf,
  sha256File,
} from './hint-checks.mts'

const OUT = path.join(PKG, 'bench-results')
const ROUTES_PATH = path.join(OUT, 'hint-overhead-routes.json')
const TIMING_PATH = path.join(OUT, 'hint-overhead-timing.json')
const CAND_PATH = requireFile(process.env.HINT_CAND ?? path.join(PKG, 'build', 'mysql.js'), 'candidate build')
const BASE_PATH = requireFile(process.env.HINT_BASE ?? path.join(OUT, 'baseline-build', 'mysql.js'), 'baseline build (set HINT_BASE to override)')
const BASE_SRC = requireFile(process.env.HINT_BASE_SRC ?? path.join(OUT, 'baseline-build', 'src'), 'baseline source (set HINT_BASE_SRC to override)')
const PEGGY_PATH = requireFile(process.env.PEGGY_BUILD ?? path.join(OUT, 'peggy-build', 'mysql.mjs'), 'Peggy reference build')
const BASE_SELECT = requireFile(path.join(BASE_SRC, 'mysql-fast', 'select.ts'), 'baseline select.ts under HINT_BASE_SRC')
const BASE_AST = requireFile(path.join(BASE_SRC, 'mysql-fast', 'ast.ts'), 'baseline ast.ts under HINT_BASE_SRC')
const CAND_SELECT = path.join(PKG, 'src', 'mysql-fast', 'select.ts')
const CAND_AST = path.join(PKG, 'src', 'mysql-fast', 'ast.ts')

// Parameterized JOIN_PREFIX joins. The fixtures have only literal JOIN_PREFIX hints, so these are local.
// Their owners come from the Peggy reference, as for other pairs without listed owners.
const localPair = (name: string, plain: string, hinted: string): HintPair => ({
  id: `local:${name}`,
  file: 'local',
  stmtIndex: 0,
  kind: 'extra',
  ownerPath: 'local',
  offset: 0,
  plain,
  hinted,
})
const LOCAL_PAIRS: HintPair[] = [
  localPair(
    'join-prefix-param',
    'SELECT a.id FROM a JOIN b ON a.id = b.id WHERE a.id = ?',
    'SELECT /*+ JOIN_PREFIX(a,b) */ a.id FROM a JOIN b ON a.id = b.id WHERE a.id = ?',
  ),
  localPair(
    'join-prefix-param-spaced',
    'SELECT a.id FROM a JOIN b ON a.id = b.id WHERE a.id = ?',
    'SELECT /*+ JOIN_PREFIX( a , b ) */ a.id FROM a JOIN b ON a.id = b.id WHERE a.id = ?',
  ),
]

const ALL_PAIRS = (): HintPair[] => [...allPairs(), ...LOCAL_PAIRS]

// Identity of every input. A report built from different inputs is refused by timing.
function inputIdentity() {
  const baseHash = createHash('sha256').update(readFileSync(BASE_SELECT)).update(readFileSync(BASE_AST)).digest('hex')
  const candHash = createHash('sha256').update(readFileSync(CAND_SELECT)).update(readFileSync(CAND_AST)).digest('hex')
  return {
    candidate: { path: CAND_PATH, sha256: sha256File(CAND_PATH) },
    baseline: { path: BASE_PATH, sha256: sha256File(BASE_PATH) },
    candidateSrcRestartFiles: candHash,
    baselineSrcRestartFiles: baseHash,
    reference: { path: PEGGY_PATH, sha256: sha256File(PEGGY_PATH) },
    pairs: pairIdentity(ALL_PAIRS()),
  }
}

export type Category = 'short-select' | 'join-prefix' | 'cte' | 'write' | 'other'
const CATS: Category[] = ['short-select', 'join-prefix', 'cte', 'write', 'other']

// Reporting class from the plain SQL. A JOIN_PREFIX hint on a join counts as join-prefix.
function categoryOf(p: HintPair): Category {
  const s = p.plain.trim()
  if (/^(insert|replace|update|delete|load)\b/i.test(s)) return 'write'
  if (/^with\b/i.test(s)) return 'cte'
  if (/JOIN_PREFIX/i.test(p.hinted) && /\bjoin\b/i.test(s)) return 'join-prefix'
  if (/^select\b/i.test(s) && s.length <= 40) return 'short-select'
  return 'other'
}

type Failure = { api: Api | 'restart'; id: string; kind: string; detail: string }

interface Rec {
  category: Category
  variant: string
  plain: { base: Route; cand: Route }
  hinted: { base: Route; cand: Route }
}

interface RestartRec {
  plain: { base: boolean; cand: boolean }
  hinted: { base: boolean; cand: boolean }
}

interface RoutesReport {
  identity: ReturnType<typeof inputIdentity>
  counts: Record<Api, Record<string, number>>
  records: Record<Api, Record<string, Rec>>
  restarts: Record<string, RestartRec>
  restartCounts: Record<string, number>
  failures: Failure[]
  exit: number
}

async function routes(): Promise<void> {
  delete process.env[TRAP]
  const cand = await loadBuild(CAND_PATH)
  const base = await loadBuild(BASE_PATH)
  const ref = await loadBuild(PEGGY_PATH)
  const pairs = ALL_PAIRS()
  const identity = inputIdentity()

  const failures: Failure[] = []
  const counts = { astify: {}, parse: {} } as Record<Api, Record<string, number>>
  const records = { astify: {}, parse: {} } as Record<Api, Record<string, Rec>>

  for (const api of APIS) {
    const c = counts[api]
    const inc = (k: string): void => {
      c[k] = (c[k] ?? 0) + 1
    }
    for (const pair of pairs) {
      inc('pairs')
      inc(pair.kind)
      const calls = {
        plainBase: routeOf(base, api, pair.plain),
        plainCand: routeOf(cand, api, pair.plain),
        hintedBase: routeOf(base, api, pair.hinted),
        hintedCand: routeOf(cand, api, pair.hinted),
      }
      const rec: Rec = {
        category: categoryOf(pair),
        variant: pairVariant(pair),
        plain: { base: calls.plainBase.route, cand: calls.plainCand.route },
        hinted: { base: calls.hintedBase.route, cand: calls.hintedCand.route },
      }
      records[api][pair.id] = rec
      const fail = (kind: string, detail: string): void => {
        failures.push({ api, id: pair.id, kind, detail })
      }

      let errored = false
      for (const [k, r] of Object.entries(calls)) {
        inc(`${k}.${r.route}`)
        if (r.route === 'error') {
          errored = true
          fail('unexpected-exception', `${k}: ${r.message ?? ''} SQL: ${k.startsWith('hinted') ? pair.hinted : pair.plain}`)
        }
      }
      if (errored) continue

      const pb = rec.plain.base
      const pc = rec.plain.cand
      const bh = rec.hinted.base
      const ch = rec.hinted.cand
      if (pb === 'fast' && pc === 'fast') inc('plainUnchanged')
      if (bh === 'fast' && ch === 'fast') inc('hintedUnchanged')
      if (pc === 'fast' && ch === 'fast') inc('candPlainAndHintedNative')

      if (pb === 'fast' && pc !== 'fast') fail('newly-declined-plain', `plain route ${pc} on candidate: ${pair.plain}`)
      if (bh === 'fast' && ch !== 'fast') fail('newly-declined-hinted', `hinted route ${ch} on candidate: ${pair.hinted}`)
      if (pc === 'fast' && ch !== 'fast') fail('hint-induced-fallback', `hinted twin route ${ch} on candidate: ${pair.hinted}`)

      // Owners with the trap off, for both forms and both routes on the candidate.
      const forms: Array<['plain' | 'hinted', string, Route]> = [
        ['plain', pair.plain, pc],
        ['hinted', pair.hinted, ch],
      ]
      for (const [form, sql, route] of forms) {
        inc(`ownersChecked.${form}.${route}`)
        const problems = trapOffOwners(cand, ref, api, sql, form === 'hinted' ? pair : undefined)
        const kind = `${route === 'fast' ? 'native' : 'fallback'}-owners-${form}`
        for (const p of problems) fail(kind, `${p} SQL: ${sql}`)
      }
    }
  }

  const traced = await restartTrace(pairs, cand, ref)
  failures.push(...traced.failures)

  const report: RoutesReport = {
    identity,
    counts,
    records,
    restarts: traced.restarts,
    restartCounts: traced.counts,
    failures,
    exit: failures.length ? 1 : 0,
  }
  mkdirSync(OUT, { recursive: true })
  writeFileSync(ROUTES_PATH, JSON.stringify(report, null, 1) + '\n')

  for (const api of APIS) printCounts(api, counts[api], failures.filter((f) => f.api === api))
  printRestarts(traced.counts, failures.filter((f) => f.api === 'restart'))
  console.log(`report ${ROUTES_PATH}`)
  console.log(`exit: ${report.exit}`)
  process.exitCode = report.exit
}

// Runs the SQL with the trap off. Returns problems against the Peggy reference. With `pair`, the hinted form
// is checked against the pair's explicit owners too.
function trapOffOwners(cand: ApiParser, ref: ApiParser, api: Api, sql: string, pair?: HintPair): string[] {
  let ast: unknown
  try {
    ast = call(cand, api, sql)
  } catch (e) {
    return [`threw with trap off: ${msg(e)}`]
  }
  const expected = referenceOwners(ref, sql)
  if (pair) return ownerProblems(ast, expected, pair)
  const got = hintOwners(rootOf(ast))
  return isDeepStrictEqual(got, expected) ? [] : [`owners ${JSON.stringify(got)} expected ${JSON.stringify(expected)}`]
}

// A restart is the AST-only SELECT route returning RESTART. Candidate and baseline sources are imported
// directly, so this runs outside timing and outside the trap.
async function restartTrace(pairs: HintPair[], cand: ApiParser, ref: ApiParser): Promise<{ restarts: Record<string, RestartRec>; counts: Record<string, number>; failures: Failure[] }> {
  const cSel = await import(pathToFileURL(CAND_SELECT).href)
  const bSel = await import(pathToFileURL(BASE_SELECT).href)
  const cRestart = (await import(pathToFileURL(CAND_AST).href)).RESTART
  const bRestart = (await import(pathToFileURL(BASE_AST).href)).RESTART
  const restarts: Record<string, RestartRec> = {}
  const counts: Record<string, number> = {
    selects: 0,
    baselinePlainRestart: 0,
    candidatePlainRestart: 0,
    baselineHintedRestart: 0,
    candidateHintedRestart: 0,
    newPlainRestart: 0,
    hintInducedRestart: 0,
  }
  const failures: Failure[] = []
  for (const pair of pairs) {
    const tp = astOnlyText(pair.plain)
    const th = astOnlyText(pair.hinted)
    if (tp === null || th === null) continue
    counts.selects++
    const rec: RestartRec = {
      plain: { base: bSel.parseSelectAstOnly(tp) === bRestart, cand: cSel.parseSelectAstOnly(tp) === cRestart },
      hinted: { base: bSel.parseSelectAstOnly(th) === bRestart, cand: cSel.parseSelectAstOnly(th) === cRestart },
    }
    restarts[pair.id] = rec
    if (rec.plain.base) counts.baselinePlainRestart++
    if (rec.plain.cand) counts.candidatePlainRestart++
    if (rec.hinted.base) counts.baselineHintedRestart++
    if (rec.hinted.cand) counts.candidateHintedRestart++
    if (rec.plain.cand && !rec.plain.base) {
      counts.newPlainRestart++
      failures.push({ api: 'restart', id: pair.id, kind: 'new-plain-restart', detail: `SQL: ${pair.plain}` })
    }
    if (rec.hinted.cand && !rec.plain.cand) {
      counts.hintInducedRestart++
      failures.push({ api: 'restart', id: pair.id, kind: 'hint-induced-restart', detail: `SQL: ${pair.hinted}` })
    }
    if (rec.hinted.cand) {
      for (const p of trapOffOwners(cand, ref, 'astify', pair.hinted, pair)) {
        failures.push({ api: 'restart', id: pair.id, kind: 'restart-owners', detail: `${p} SQL: ${pair.hinted}` })
      }
    }
  }
  return { restarts, counts, failures }
}

// The text the AST-only route sees: the release wrapper strips leading ordinary comments and one
// trailing `;`. Generated pairs have no leading comment, so trimming is enough.
function astOnlyText(sql: string): string | null {
  const t = sql.trim().replace(/;$/, '')
  return /^select(\s|\(|\/\*\+)/i.test(t) ? t : null
}

function printCounts(api: Api, c: Record<string, number>, fails: Failure[]): void {
  const g = (k: string): number => c[k] ?? 0
  const route = (side: string): string => `fast ${g(`${side}.fast`)}, peggy ${g(`${side}.peggy`)}, error ${g(`${side}.error`)}`
  console.log(`[${api}] pairs ${g('pairs')} (generated ${g('generated')}, prehinted ${g('prehinted')}, extra ${g('extra')})`)
  console.log(`  plain  baseline: ${route('plainBase')}`)
  console.log(`  plain  candidate: ${route('plainCand')}`)
  console.log(`  hinted baseline: ${route('hintedBase')}`)
  console.log(`  hinted candidate: ${route('hintedCand')}`)
  console.log(`  unchanged native: plain ${g('plainUnchanged')}, hinted ${g('hintedUnchanged')}, candidate plain and hinted ${g('candPlainAndHintedNative')}`)
  console.log(`  owners checked, trap off: plain fast ${g('ownersChecked.plain.fast')}, plain peggy ${g('ownersChecked.plain.peggy')}, hinted fast ${g('ownersChecked.hinted.fast')}, hinted peggy ${g('ownersChecked.hinted.peggy')}`)
  console.log(`  failures ${fails.length}`)
  for (const f of fails.slice(0, 200)) console.log(`    ${f.id} ${f.kind}: ${f.detail}`)
}

function printRestarts(c: Record<string, number>, fails: Failure[]): void {
  console.log(`[restart] selects ${c.selects}; plain restart baseline ${c.baselinePlainRestart}, candidate ${c.candidatePlainRestart}, new ${c.newPlainRestart}; hinted restart baseline ${c.baselineHintedRestart}, candidate ${c.candidateHintedRestart}, hint-induced ${c.hintInducedRestart}`)
  console.log(`  failures ${fails.length}`)
  for (const f of fails.slice(0, 200)) console.log(`    ${f.id} ${f.kind}: ${f.detail}`)
}

// ---- timing ----

type Sets = Record<string, string[]>
type Vals = Record<string, number>
interface Row {
  name: string
  category: Category
  ids: number
  numMedianNs?: number
  denMedianNs?: number
  ratioMedian?: number
  ratioMin?: number
  ratioMax?: number
  noiseMedian?: number
  noiseMin?: number
  noiseMax?: number
}

function readRoutes(): RoutesReport {
  if (!existsSync(ROUTES_PATH)) throw new Error('run `routes` first: no hint-overhead-routes.json')
  return JSON.parse(readFileSync(ROUTES_PATH, 'utf8')) as RoutesReport
}

function checkRoutesFresh(report: RoutesReport): void {
  const now = inputIdentity()
  if (!isDeepStrictEqual(report.identity, now)) {
    throw new Error('stale routes report: builds, fixtures, reference or source differ from hint-overhead-routes.json; rerun `routes`')
  }
  if (report.exit !== 0) throw new Error(`routes report has ${report.failures.length} failures; fix them before timing`)
}

// Matched sets by ID. Each key holds the SQL of one comparison. The base build times `plain/*` and `hinted/*`
// only. The candidate also times the candidate-only comparisons. Both builds get identical SQL for shared keys.
function setsFor(api: Api, report: RoutesReport): { base: Sets; cand: Sets } {
  const byId = new Map(ALL_PAIRS().map((p) => [p.id, p]))
  const recs = report.records[api]
  const base: Sets = {}
  const cand: Sets = {}
  const push = (s: Sets, k: string, sql: string): void => {
    ;(s[k] ??= []).push(sql)
  }
  for (const [id, rec] of Object.entries(recs)) {
    const pair = byId.get(id)
    if (!pair) throw new Error(`routes report has unknown ID ${id}`)
    const cat = rec.category
    // Plain SQL is identical for a compact and a padded pair, so plain is taken from non-padded pairs only.
    if (rec.variant !== 'padded' && rec.plain.base === 'fast' && rec.plain.cand === 'fast') {
      push(base, `plain/${cat}`, pair.plain)
      push(cand, `plain/${cat}`, pair.plain)
    }
    if (rec.variant !== 'padded' && rec.hinted.base === 'fast' && rec.hinted.cand === 'fast') {
      push(base, `hinted/${cat}`, pair.hinted)
      push(cand, `hinted/${cat}`, pair.hinted)
    }
    if (rec.variant !== 'padded' && rec.plain.cand === 'fast' && rec.hinted.cand === 'fast') {
      push(cand, `hvp-plain/${cat}`, pair.plain)
      push(cand, `hvp-hinted/${cat}`, pair.hinted)
    }
    if (rec.variant === 'padded') {
      const compactId = id.replace(/:padded$/, '')
      const compact = byId.get(compactId)
      const crec = recs[compactId]
      if (compact && crec && rec.hinted.cand === 'fast' && crec.hinted.cand === 'fast') {
        push(cand, `pad-compact/${cat}`, compact.hinted)
        push(cand, `pad-padded/${cat}`, pair.hinted)
      }
    }
  }
  return { base, cand }
}

// Child: time one build on every set for one API. Prints JSON of median ns per statement per set.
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
  const out: Vals = {}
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

const r0 = (x: number): number => Math.round(x)
const r3 = (x: number): number => +x.toFixed(3)

// One row. `num` and `den` hold per-run ns per statement for the two compared sets. `noise` holds the
// base-vs-base run values for the same set, divided by the same denominator.
function ratioRow(name: string, cat: Category, ids: number, num: number[], den: number[], noise?: number[]): Row {
  const ratios = num.map((v, i) => v / den[i])
  const row: Row = {
    name,
    category: cat,
    ids,
    numMedianNs: r0(median(num)),
    denMedianNs: r0(median(den)),
    ratioMedian: r3(median(ratios)),
    ratioMin: r3(Math.min(...ratios)),
    ratioMax: r3(Math.max(...ratios)),
  }
  if (noise) {
    const nr = noise.map((v, i) => v / den[i])
    row.noiseMedian = r3(median(nr))
    row.noiseMin = r3(Math.min(...nr))
    row.noiseMax = r3(Math.max(...nr))
  }
  return row
}

function summarize(per: Record<'base' | 'cand' | 'noise', Vals[]>, sets: { base: Sets; cand: Sets }): Row[] {
  const rows: Row[] = []
  const vals = (side: Vals[], k: string): number[] => side.map((x) => x[k])
  for (const c of CATS) {
    const plain = `plain/${c}`
    const hinted = `hinted/${c}`
    const hvpP = `hvp-plain/${c}`
    const hvpH = `hvp-hinted/${c}`
    const padC = `pad-compact/${c}`
    const padP = `pad-padded/${c}`
    if (sets.base[plain]) {
      rows.push(ratioRow('plain: candidate / baseline', c, sets.base[plain].length, vals(per.cand, plain), vals(per.base, plain), vals(per.noise, plain)))
    }
    if (sets.base[hinted]) {
      rows.push(ratioRow('compact hinted: candidate / baseline', c, sets.base[hinted].length, vals(per.cand, hinted), vals(per.base, hinted), vals(per.noise, hinted)))
    }
    if (sets.cand[hvpH]) {
      rows.push(ratioRow('compact hinted / plain, candidate only', c, sets.cand[hvpH].length, vals(per.cand, hvpH), vals(per.cand, hvpP)))
    }
    if (sets.cand[padP]) {
      rows.push(ratioRow('padded hinted / compact hinted, candidate only', c, sets.cand[padP].length, vals(per.cand, padP), vals(per.cand, padC)))
    }
  }
  return rows
}

async function timing(): Promise<void> {
  const RUNS = 5
  delete process.env[TRAP]
  const report = readRoutes()
  checkRoutesFresh(report)
  const self = fileURLToPath(import.meta.url)
  const env = { ...process.env }
  delete env[TRAP]
  const result: Record<string, unknown> = { node: process.version, runs: RUNS, base: BASE_PATH, cand: CAND_PATH }
  for (const api of APIS) {
    const sets = setsFor(api, report)
    const baseFile = path.join(OUT, `hint-overhead-sets-${api}-base.json`)
    const candFile = path.join(OUT, `hint-overhead-sets-${api}-cand.json`)
    writeFileSync(baseFile, JSON.stringify(sets.base))
    writeFileSync(candFile, JSON.stringify(sets.cand))
    const per: Record<'base' | 'cand' | 'noise', Vals[]> = { base: [], cand: [], noise: [] }
    for (let r = 0; r < RUNS; r++) {
      type Step = ['base' | 'cand' | 'noise', string, string]
      const order: Step[] = r % 2 === 0
        ? [['base', BASE_PATH, baseFile], ['cand', CAND_PATH, candFile], ['noise', BASE_PATH, baseFile]]
        : [['cand', CAND_PATH, candFile], ['base', BASE_PATH, baseFile], ['noise', BASE_PATH, baseFile]]
      for (const [name, build, file] of order) {
        const c = spawnSync(process.execPath, ['--import', 'tsx', self, 'child', build, api, file], { encoding: 'utf8', env, timeout: 240000, cwd: PKG })
        if (c.status !== 0) throw new Error(`child failed (${name}, ${api}): ${c.stderr}`)
        per[name].push(JSON.parse(c.stdout))
      }
    }
    const rows = summarize(per, sets)
    result[api] = {
      ids: Object.fromEntries(Object.entries(sets.cand).map(([k, v]) => [k, v.length])),
      rows,
      raw: per,
    }
    for (const row of rows) console.log(`[${api}] ${row.name} [${row.category}] ids ${row.ids}: ${JSON.stringify(row)}`)
  }
  writeFileSync(TIMING_PATH, JSON.stringify(result, null, 1) + '\n')
  console.log(`report ${TIMING_PATH}`)
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'routes') await routes()
else if (mode === 'timing') await timing()
else if (mode === 'child') child(rest[0], rest[1] as Api, rest[2])
else throw new Error('usage: routes | timing')
