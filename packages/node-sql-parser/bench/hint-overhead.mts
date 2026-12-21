// Hint overhead check (FAST_PARSER.md "Hint overhead check").
//
//   node --import tsx bench/hint-overhead.mts routes   # step 1 and 2: routing per fixture ID, restarts
//   node --import tsx bench/hint-overhead.mts timing   # step 3 and 4: paired timing, five runs
//
// Builds: BASE (default bench-results/baseline-build/mysql.js, the production build saved before the
// hint change) and CAND (default build/mysql.js). Override with HINT_BASE / HINT_CAND.
//
// Inputs are the generated pairs (plain fixture statement, and the same statement with
// ` /*+ QB_NAME(q_test) */` after its leading verb), plus fixed extras: short SELECTs, writes, adjacent
// openers, repeated comments, nested hints and the hinted JOIN_PREFIX join.
//
// Routing runs each input in this process with MYSQL_FAST_ONLY_TRAP=1, plain first and then hinted, per
// API. Only FastOnlyTrap counts as a fallback. A fast control is a plain input that is fast on BOTH
// builds, so an input that declines on both cannot pass. For every fast control the hinted form must be
// fast with the intended hint on the intended owner.
//
// Restarts (the AST-only SELECT route giving up and rerunning the full fast parser) are traced by calling
// parseSelectAstOnly from the candidate source and from the 7a11e0a source directly, outside any timing.
//
// Timing runs in fresh child processes with the trap off: per run, per API, per build, both builds warmed.
// Build order alternates between runs. Inputs are in memory. Results go to bench-results/hint-overhead-*.json.

import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { FIXTURE_DIR, splitFixture } from './fixture-manifest.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, '..')
const OUT = path.join(PKG, 'bench-results')
const BASE = path.resolve(process.env.HINT_BASE ?? path.join(OUT, 'baseline-build', 'mysql.js'))
const CAND = path.resolve(process.env.HINT_CAND ?? path.join(PKG, 'build', 'mysql.js'))
const BASE_SRC = process.env.HINT_BASE_SRC ?? '/tmp/nsp-base-src/src'
const TRAP = 'MYSQL_FAST_ONLY_TRAP'
const OPTS = { database: 'MySQL' }
const HINT = ' /*+ QB_NAME(q_test) */'
const WANT = [{ name: 'QB_NAME', args: 'q_test' }]
const LEADING = /^(\s*(?:select|update|insert|replace|delete))\b/i

type Api = 'astify' | 'parse'
const APIS: Api[] = ['astify', 'parse']
interface Parser { astify(sql: string, o: object): unknown, parse(sql: string, o: object): { ast: unknown } }
interface Case { id: string, plain: string, hinted: string, owner: string, want: unknown, kind: string }

// The owner path of the hint in the hinted form, relative to the statement node.
const EXTRAS: Case[] = [
  { id: 'x:short-select', plain: 'SELECT 1', hinted: 'SELECT /*+ QB_NAME(q_test) */ 1', owner: '', want: WANT, kind: 'select' },
  { id: 'x:point-select', plain: 'SELECT id, name FROM t WHERE id = ?', hinted: 'SELECT /*+ QB_NAME(q_test) */ id, name FROM t WHERE id = ?', owner: '', want: WANT, kind: 'select' },
  { id: 'x:join-prefix', plain: 'SELECT a.id, b.value FROM a JOIN b ON b.id = a.id WHERE a.id = ?', hinted: 'SELECT /*+ JOIN_PREFIX(a,b) */ a.id, b.value FROM a JOIN b ON b.id = a.id WHERE a.id = ?', owner: '', want: [{ name: 'JOIN_PREFIX', args: 'a,b' }], kind: 'select' },
  { id: 'x:adjacent-select', plain: 'SELECT id FROM t', hinted: 'SELECT/*+ QB_NAME(q_test) */id FROM t', owner: '', want: WANT, kind: 'select' },
  { id: 'x:repeated-comments', plain: 'SELECT id FROM t', hinted: 'SELECT /*+ QB_NAME(q_test) */ /*+ QB_NAME(other) */ /* c */ id FROM t', owner: '', want: WANT, kind: 'select' },
  { id: 'x:nested', plain: 'SELECT * FROM (SELECT id FROM t) AS d', hinted: 'SELECT * FROM (SELECT /*+ QB_NAME(q_test) */ id FROM t) AS d', owner: 'from.0.expr.ast', want: WANT, kind: 'select' },
  { id: 'x:update', plain: 'UPDATE t SET a = ? WHERE id = ?', hinted: 'UPDATE /*+ QB_NAME(q_test) */ t SET a = ? WHERE id = ?', owner: '', want: WANT, kind: 'write' },
  { id: 'x:update-adjacent', plain: 'UPDATE t SET a = ? WHERE id = ?', hinted: 'UPDATE/*+ QB_NAME(q_test) */t SET a = ? WHERE id = ?', owner: '', want: WANT, kind: 'write' },
  { id: 'x:delete', plain: 'DELETE FROM t WHERE id = ?', hinted: 'DELETE /*+ QB_NAME(q_test) */ FROM t WHERE id = ?', owner: '', want: WANT, kind: 'write' },
  { id: 'x:insert', plain: 'INSERT INTO t (a, b) VALUES (?, ?)', hinted: 'INSERT /*+ QB_NAME(q_test) */ INTO t (a, b) VALUES (?, ?)', owner: '', want: WANT, kind: 'write' },
  { id: 'x:replace', plain: 'REPLACE INTO t VALUES (?)', hinted: 'REPLACE /*+ QB_NAME(q_test) */ INTO t VALUES (?)', owner: '', want: WANT, kind: 'write' },
  { id: 'x:insert-select', plain: 'INSERT INTO t (id) SELECT id FROM u', hinted: 'INSERT INTO t (id) SELECT /*+ QB_NAME(q_test) */ id FROM u', owner: 'values', want: WANT, kind: 'write' },
]

function generated(): Case[] {
  const out: Case[] = []
  for (const file of readdirSync(FIXTURE_DIR).filter(f => f.endsWith('.sql')).sort()) {
    // optimizer-hints.sql already holds hinted SQL; its statements are not plain controls.
    if (file === 'optimizer-hints.sql') continue
    for (const [i, sql] of splitFixture(readFileSync(path.join(FIXTURE_DIR, file), 'utf8')).entries()) {
      if (!LEADING.test(sql)) continue
      out.push({ id: `${file}#${i + 1}`, plain: sql, hinted: sql.replace(LEADING, `$1${HINT}`), owner: '', want: WANT, kind: /^\s*select/i.test(sql) ? 'select' : 'write' })
    }
  }
  return out
}

function at(node: unknown, p: string): unknown {
  let cur = node
  for (const k of p ? p.split('.') : []) cur = (cur as Record<string, unknown> | undefined)?.[k]
  return cur
}

function statementOf(ast: unknown): unknown {
  const s = Array.isArray(ast) ? ast[0] : ast
  return (s as { type?: string })?.type === 'explain' ? (s as { expr: unknown }).expr : s
}

function load(file: string): Parser {
  const req = createRequire(import.meta.url)
  return new (req(file).Parser)()
}

function route(p: Parser, api: Api, sql: string): 'fast' | 'peggy' | 'error' {
  process.env[TRAP] = '1'
  try { p[api](sql, OPTS); return 'fast' } catch (e) { return e instanceof Error && e.name === 'FastOnlyTrap' ? 'peggy' : 'error' } finally { delete process.env[TRAP] }
}

// The text the AST-only route sees: the release wrapper strips leading ordinary comments and one
// trailing `;`. The fixtures used here have no leading comment, so trimming is enough.
function astOnlyText(sql: string): string | null {
  const t = sql.trim().replace(/;$/, '')
  return /^select(\s|\(|\/\*\+)/i.test(t) ? t : null
}

async function routes(): Promise<void> {
  const base = load(BASE), cand = load(CAND)
  const cases = [...generated(), ...EXTRAS]
  const cSel = await import(pathToFileURL(path.join(PKG, 'src/mysql-fast/select.ts')).href)
  const bSel = await import(pathToFileURL(path.join(BASE_SRC, 'mysql-fast/select.ts')).href)
  const cRestart = (await import(pathToFileURL(path.join(PKG, 'src/mysql-fast/ast.ts')).href)).RESTART
  const bRestart = (await import(pathToFileURL(path.join(BASE_SRC, 'mysql-fast/ast.ts')).href)).RESTART
  const report: Record<string, unknown> = { base: BASE, cand: CAND, cases: cases.length }
  const failures: unknown[] = []
  const fastIds: Record<Api, string[]> = { astify: [], parse: [] }
  for (const api of APIS) {
    const c = { fastControls: 0, hintedFast: 0, hintedFallback: 0, wrongHint: 0, plainFallbackCand: 0, plainFallbackBase: 0, declineBoth: 0, newlyDeclined: 0, errors: 0 }
    for (const k of cases) {
      const pb = route(base, api, k.plain)
      const pc = route(cand, api, k.plain)
      const hc = route(cand, api, k.hinted)
      if (pb === 'error' || pc === 'error' || hc === 'error') { c.errors++; failures.push({ id: k.id, api, pb, pc, hc }); continue }
      if (pb !== 'fast') c.plainFallbackBase++
      if (pc !== 'fast') c.plainFallbackCand++
      if (pb !== 'fast' && pc !== 'fast') c.declineBoth++
      if (pb === 'fast' && pc !== 'fast') { c.newlyDeclined++; failures.push({ id: k.id, api, kind: 'plain newly declined' }) }
      if (pb !== 'fast' || pc !== 'fast') continue
      c.fastControls++
      if (hc !== 'fast') { c.hintedFallback++; failures.push({ id: k.id, api, kind: 'hint-induced fallback', sql: k.hinted }); continue }
      c.hintedFast++
      const res = api === 'astify' ? cand.astify(k.hinted, OPTS) : cand.parse(k.hinted, OPTS).ast
      const owner = at(statementOf(res), k.owner) as { optimizer_hints?: unknown } | undefined
      if (!isDeepStrictEqual(owner?.optimizer_hints, k.want)) { c.wrongHint++; failures.push({ id: k.id, api, kind: 'wrong hint/owner', got: owner?.optimizer_hints }) }
      fastIds[api].push(k.id)
    }
    report[api] = c
  }
  // Restart tracing, outside timing. A restart is the AST-only SELECT route returning RESTART.
  const r = { selects: 0, restartBasePlain: 0, restartCandPlain: 0, restartCandHinted: 0, hintInducedRestart: 0, restartLostHint: 0 }
  for (const k of cases) {
    const tp = astOnlyText(k.plain), th = astOnlyText(k.hinted)
    if (tp === null || th === null) continue
    r.selects++
    const b = bSel.parseSelectAstOnly(tp) === bRestart
    const cp = cSel.parseSelectAstOnly(tp) === cRestart
    const ch = cSel.parseSelectAstOnly(th) === cRestart
    if (b) r.restartBasePlain++
    if (cp) r.restartCandPlain++
    if (ch) r.restartCandHinted++
    if (!cp && ch) { r.hintInducedRestart++; failures.push({ id: k.id, kind: 'hint-induced restart' }) }
    // A restarted hinted SELECT still goes through the full fast parser; it must keep its hint.
    if (ch && route(cand, 'astify', k.hinted) === 'fast') {
      const owner = at(statementOf(cand.astify(k.hinted, OPTS)), k.owner) as { optimizer_hints?: unknown }
      if (!isDeepStrictEqual(owner?.optimizer_hints, k.want)) { r.restartLostHint++; failures.push({ id: k.id, kind: 'restart lost hint' }) }
    }
  }
  report.restarts = r
  report.failures = failures
  mkdirSync(OUT, { recursive: true })
  writeFileSync(path.join(OUT, 'hint-overhead-routes.json'), JSON.stringify({ ...report, fastIds }, null, 1))
  console.log(JSON.stringify({ ...report, failures: failures.slice(0, 20), failureCount: failures.length }, null, 1))
  process.exitCode = failures.length ? 1 : 0
}

// ---- timing ----

interface Sets { fastPlain: string[], fastHinted: string[], fallbackPlain: string[], extrasPlain: string[], extrasHinted: string[] }

function timingSets(api: Api): Sets {
  const r = JSON.parse(readFileSync(path.join(OUT, 'hint-overhead-routes.json'), 'utf8')) as { fastIds: Record<Api, string[]> }
  const fast = new Set(r.fastIds[api])
  const all = generated()
  const base = load(BASE), cand = load(CAND)
  return {
    fastPlain: all.filter(k => fast.has(k.id)).map(k => k.plain),
    fastHinted: all.filter(k => fast.has(k.id)).map(k => k.hinted),
    fallbackPlain: all.filter(k => route(cand, api, k.plain) !== 'fast' && route(base, api, k.plain) !== 'fast').map(k => k.plain),
    extrasPlain: EXTRAS.map(k => k.plain),
    extrasHinted: EXTRAS.map(k => k.hinted),
  }
}

// Child: time one build on every set for one API. Prints JSON of ns per statement per set.
function child(build: string, api: Api, setsFile: string): void {
  const p = load(build)
  const sets = JSON.parse(readFileSync(setsFile, 'utf8')) as Record<string, string[]>
  const run = (list: string[]) => { for (const s of list) { try { p[api](s, OPTS) } catch { /* rejected input */ } } }
  // Warm every set first, so no set is timed on a colder JIT than another. Then time the sets in
  // interleaved rounds (rotating start) and keep the median per set.
  const names = Object.keys(sets).filter(n => sets[n].length > 0)
  for (let i = 0; i < 5; i++) for (const n of names) run(sets[n])
  const passes: Record<string, number> = {}
  for (const n of names) {
    const t0 = process.hrtime.bigint(); run(sets[n]); const once = Number(process.hrtime.bigint() - t0)
    passes[n] = Math.max(2, Math.ceil(8e7 / Math.max(once, 1)))
  }
  const samples: Record<string, number[]> = Object.fromEntries(names.map(n => [n, []]))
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

function median(xs: number[]): number { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

function timing(): void {
  const RUNS = 5
  const self = fileURLToPath(import.meta.url)
  const env = { ...process.env }; delete env[TRAP]
  const result: Record<string, unknown> = { base: BASE, cand: CAND, node: process.version, runs: RUNS }
  for (const api of APIS) {
    const sets = timingSets(api)
    const setsFile = path.join(OUT, `hint-overhead-sets-${api}.json`)
    writeFileSync(setsFile, JSON.stringify(sets))
    const per: Record<'base' | 'cand' | 'noise', Record<string, number>[]> = { base: [], cand: [], noise: [] }
    for (let r = 0; r < RUNS; r++) {
      const order: Array<['base' | 'cand' | 'noise', string]> = r % 2 === 0 ? [['base', BASE], ['cand', CAND], ['noise', BASE]] : [['cand', CAND], ['base', BASE], ['noise', BASE]]
      for (const [name, build] of order) {
        const c = spawnSync(process.execPath, ['--import', 'tsx', self, 'child', build, api, setsFile], { encoding: 'utf8', env, timeout: 240000, cwd: PKG })
        if (c.status !== 0) throw new Error(`child failed: ${c.stderr}`)
        per[name].push(JSON.parse(c.stdout))
      }
    }
    const summary: Record<string, unknown> = { counts: Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, v.length])) }
    for (const set of Object.keys(per.cand[0])) {
      const b = per.base.map(x => x[set]), c = per.cand.map(x => x[set])
      const ratios = c.map((v, i) => v / b[i])
      const noise = per.noise.map((x, i) => x[set] / b[i])
      summary[set] = { noiseBaseOverBaseMedian: +median(noise).toFixed(3), noiseMin: +Math.min(...noise).toFixed(3), noiseMax: +Math.max(...noise).toFixed(3), baseMedianNs: Math.round(median(b)), candMedianNs: Math.round(median(c)), candOverBaseMedian: +median(ratios).toFixed(3), ratioMin: +Math.min(...ratios).toFixed(3), ratioMax: +Math.max(...ratios).toFixed(3) }
    }
    // Incremental cost of reading hints on the candidate, same plain SQL, paired by run.
    for (const [h, pl] of [['fastHinted', 'fastPlain'], ['extrasHinted', 'extrasPlain']] as const) {
      const ratios = per.cand.map(x => x[h] / x[pl])
      const deltas = per.cand.map(x => x[h] - x[pl])
      summary[`${h}VsPlainOnCand`] = { medianRatio: +median(ratios).toFixed(3), ratioMin: +Math.min(...ratios).toFixed(3), ratioMax: +Math.max(...ratios).toFixed(3), medianDeltaNs: Math.round(median(deltas)) }
    }
    result[api] = summary
  }
  writeFileSync(path.join(OUT, 'hint-overhead-timing.json'), JSON.stringify(result, null, 1))
  console.log(JSON.stringify(result, null, 1))
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'routes') await routes()
else if (mode === 'timing') { if (!existsSync(path.join(OUT, 'hint-overhead-routes.json'))) throw new Error('run routes first'); timing() }
else if (mode === 'child') child(rest[0], rest[1] as Api, rest[2])
else throw new Error('usage: routes | timing')
