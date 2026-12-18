import { referenceParser } from './nested-projection.mts'
// Statistical aggregates, session functions and window frames, production 4 of the MySQL fast path.
//
// The fast path adds these shapes:
//   - VAR_POP, VAR_SAMP, VARIANCE, STDDEV, STDDEV_POP, STDDEV_SAMP and STD with one expression, with
//     an optional DISTINCT and an optional OVER;
//   - SCHEMA() and DATABASE() with empty parentheses (USER() and CURRENT_USER() decline, because
//     Peggy upper-cases their names and the fast path keeps the input spelling);
//   - OVER ( [PARTITION BY ...] [ORDER BY ...] ROWS|RANGE frame ), where the frame is one bound or
//     BETWEEN bound AND bound, and a bound is a plain integer with PRECEDING or FOLLOWING,
//     UNBOUNDED PRECEDING or FOLLOWING, or CURRENT ROW.
// Still declined: named windows (OVER w, WINDOW clauses), GROUPS frames, integers with leading
// zeros, USER() and CURRENT_USER(), bare CURRENT_USER and USER, and UTC_* functions.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order and
//     undefined-vs-missing preserved.
// On every 4th input, it also runs success -> failure -> success on one candidate Parser instance and
// checks that a mutated returned object does not change a later parse.
//
// Mismatches are minimized and written to difftest/regressions/b55-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when each form is not hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b55.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260424
if (!Number.isInteger(SEED)) {
  console.error(`invalid --seed: ${seedArg}`)
  process.exit(2)
}
console.log(`seed: ${SEED}`)

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
type ParserLike = { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const baseline = referenceParser(new Parser())
// One candidate instance is shared by every input, so state carried between calls is tested too.
const candParser = new CandParser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const candOpts = { includeLocations: false }

function encode(value: any): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  return JSON.stringify(value)
}

function firstDiff(a: any, b: any, where = '$'): string | null {
  if (Object.is(a, b)) return null
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${where}: ${encode(a)} vs ${encode(b)}`
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${where}: array mismatch`
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.join('\u0000') !== keysB.join('\u0000')) {
    return `${where}: keys [${keysA.join(',')}] vs [${keysB.join(',')}]`
  }
  for (const key of keysA) {
    const diff = firstDiff(a[key], b[key], `${where}.${key}`)
    if (diff) return diff
  }
  return null
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    const err = error as Record<string, unknown> & { message?: string, name?: string, location?: unknown, found?: unknown, expected?: unknown }
    return {
      ok: false,
      error: { name: err.name, message: err.message, location: err.location, found: err.found, expected: err.expected },
    }
  }
}

interface Problem { kind: string, detail: string }
function compare(label: string, base: Outcome, cand: Outcome): Problem | null {
  if (base.ok !== cand.ok) return { kind: `${label}-outcome`, detail: `baseline ok=${base.ok} candidate ok=${cand.ok}` }
  if (base.ok && cand.ok) {
    const diff = firstDiff(base.value, cand.value)
    return diff ? { kind: `${label}-value`, detail: diff } : null
  }
  if (!base.ok && !cand.ok) {
    const diff = firstDiff(base.error, cand.error)
    return diff ? { kind: `${label}-error`, detail: diff } : null
  }
  return null
}

// Mutates a returned object so that a later parse which shares state would show the change.
function mutateParseResult(value: unknown): void {
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    obj.__mutated = true
    if (Array.isArray(obj.columnList)) obj.columnList.push('mutated')
    if (Array.isArray(obj.tableList)) obj.tableList.push('mutated')
  }
}

function check(sql: string, deep: boolean): { problems: Problem[], fastHit: boolean } {
  const problems: Problem[] = []
  const add = (problem: Problem | null) => {
    if (problem) problems.push(problem)
  }

  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  add(compare('parse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
  add(compare('astify', basAstify, run(() => candParser.astify(sql, PARSE_OPTS))))

  const fastOut = run(() => tryFast(sql, candOpts))
  if (!fastOut.ok) {
    add({ kind: 'tryFast-threw', detail: String(fastOut.error.message) })
    return { problems, fastHit: false }
  }
  const fastHit = fastOut.value !== UNSUPPORTED
  const baselineOk = basParse.ok && basAstify.ok
  if (!baselineOk && fastHit) {
    add({ kind: 'fast-handled-baseline-throws', detail: 'tryFast returned a result' })
  }
  if (baselineOk && fastHit) {
    const parseDiff = firstDiff(fastOut.value, basParse.ok ? basParse.value : undefined)
    if (parseDiff) add({ kind: 'fast-parse-value', detail: parseDiff })
    const astDiff = firstDiff((fastOut.value as { ast: unknown }).ast, basAstify.ok ? basAstify.value : undefined)
    if (astDiff) add({ kind: 'fast-astify-value', detail: `ast${astDiff.slice(1)}` })
  }

  if (deep && basParse.ok) {
    const first = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-first', basParse, first))
    const suffixBase = run(() => baseline.parse(`${sql} FROM (`, PARSE_OPTS))
    const suffixCand = run(() => candParser.parse(`${sql} FROM (`, PARSE_OPTS))
    add(compare('suffix-parse', suffixBase, suffixCand))
    add(compare('sequence-second', first, run(() => candParser.parse(sql, PARSE_OPTS))))

    const victim = run(() => candParser.parse(sql, PARSE_OPTS))
    if (victim.ok) mutateParseResult(victim.value)
    add(compare('mutation-reparse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
    if (fastHit) {
      const fastVictim = run(() => tryFast(sql, candOpts))
      if (fastVictim.ok) mutateParseResult(fastVictim.value)
      add(compare('fast-mutation-reparse', basParse, run(() => tryFast(sql, candOpts))))
    }
  }
  return { problems, fastHit }
}

// Deterministic PRNG (mulberry32). The seed is logged above.
let rngState = SEED >>> 0
function rng(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0
  let t = rngState
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function pick<T>(list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)]
}
function casify(text: string): string {
  if (text === '') return text
  const style = pick(['upper', 'lower', 'title', 'mixed'])
  if (style === 'upper') return text.toUpperCase()
  if (style === 'lower') return text.toLowerCase()
  if (style === 'title') return text[0].toUpperCase() + text.slice(1).toLowerCase()
  return [...text].map((ch) => (rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

// Controls must hit the fast path. Each one has a MySQL 8.4 check in the production 4 notes.
const REQUIRED_CONTROLS = [
  'SELECT STDDEV(x) FROM t',
  'SELECT VAR_SAMP(DISTINCT x) FROM t',
  'SELECT SCHEMA(), DATABASE()',
  'SELECT SUM(x) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS 2 PRECEDING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM t',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT VARIANCE(x), VAR_POP(x), STDDEV_POP(x), STDDEV_SAMP(x), STD(x) FROM t',
  'SELECT STDDEV(x) OVER (PARTITION BY a) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS CURRENT ROW) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS BETWEEN CURRENT ROW AND 2 FOLLOWING) FROM t',
]

// Boundary inputs must match the baseline, or decline.
const FIXED_BOUNDARY = [
  'SELECT USER(), CURRENT_USER()',
  'SELECT user(), current_user()',
  'SELECT user FROM t',
  'SELECT current_user FROM t',
  'SELECT SUM(x) OVER w FROM t WINDOW w AS (ORDER BY id)',
  'SELECT SUM(x) OVER (ORDER BY id ROWS 02 PRECEDING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id GROUPS 1 PRECEDING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS 1 FOLLOWING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 2) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS 1.5 PRECEDING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS UNBOUNDED) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWSX 2 PRECEDING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS) FROM t',
  'SELECT SUM(DISTINCT x, y) FROM t',
  'SELECT VAR_POP() FROM t',
  'SELECT STDDEV(*) FROM t',
  'SELECT STDDEV(x) OVER w FROM t',
  'SELECT UTC_TIMESTAMP(), UTC_DATE(), UTC_TIME()',
  'SELECT utc_timestamp()',
  'SELECT SCHEMA() AS s FROM t',
  'SELECT DATABASE(1)',
  'SELECT SUM(x) OVER (ORDER BY id RANGE CURRENT ROW) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS BETWEEN CURRENT ROW AND CURRENT ROW) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED FOLLOWING AND CURRENT ROW) FROM t',
]

// Keyword-suffix probes. Peggy has no identifier boundary after a keyword, so the fast path must
// decline a word that starts with one of the new names, or match Peggy's split exactly.
const SUFFIX_TEMPLATES = [
  'SELECT STDDEV{s}(x) FROM t',
  'SELECT VAR_POP{s}(x) FROM t',
  'SELECT SCHEMA{s}() FROM t',
  'SELECT DATABASE{s}() FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS{s} 2 PRECEDING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS BETWEEN{s} 1 PRECEDING AND CURRENT ROW) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id RANGE{s} UNBOUNDED PRECEDING) FROM t',
  'SELECT SUM(x) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW{s}) FROM t',
]
const SUFFIXES = ['X', '_x', '1', 'S', ' X', 'x']
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

const AGGREGATE_NAMES = ['VAR_POP', 'VAR_SAMP', 'VARIANCE', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'STD']
const AGG_ARGS = ['x', 'a.x', '`x`', 'x + 1', 'CASE WHEN x > 0 THEN x END', 'IFNULL(x, 0)', '1']
const OVER_CLAUSES = ['', ' OVER ()', ' OVER (PARTITION BY a)', ' OVER (ORDER BY id)', ' OVER (PARTITION BY a ORDER BY id DESC)']
const FRAME_UNITS = ['ROWS', 'RANGE']
const FRAME_BOUNDS = [
  'UNBOUNDED PRECEDING', 'UNBOUNDED FOLLOWING', 'CURRENT ROW', '1 PRECEDING', '0 PRECEDING',
  '2 FOLLOWING', '10 PRECEDING', '1000 FOLLOWING',
]
const FRAME_DECLINE_BOUNDS = ['02 PRECEDING', '1.5 PRECEDING', '1 ROW', 'UNBOUNDED', '-1 PRECEDING']
const SESSION_FUNCTIONS = ['SCHEMA', 'DATABASE']
const SESSION_SPELLINGS = ['{f}()', '{f}( )', '{f}(1)']

function makeStatAggregate(): string {
  const name = pick(AGGREGATE_NAMES)
  const distinct = rng() < 0.2 ? 'DISTINCT ' : ''
  const over = pick(OVER_CLAUSES)
  return casify(`SELECT ${name}(${distinct}${pick(AGG_ARGS)})${over} FROM t`)
}

function makeSessionFunction(): string {
  const name = pick(SESSION_FUNCTIONS)
  const spelling = pick(SESSION_SPELLINGS).replace('{f}', name)
  return `SELECT ${casify(spelling)}${rng() < 0.3 ? ` AS ${pick(['s', 'db', 'x'])}` : ''}`
}

function makeWindowFrame(): string {
  const partition = rng() < 0.4 ? 'PARTITION BY a ' : ''
  const order = rng() < 0.8 ? `ORDER BY ${pick(['id', 'id DESC', 'a, id'])} ` : ''
  const unit = pick(FRAME_UNITS)
  const frame = rng() < 0.5
    ? `${unit} ${pick(FRAME_BOUNDS)}`
    : `${unit} BETWEEN ${pick(FRAME_BOUNDS)} AND ${pick(FRAME_BOUNDS)}`
  const fn = pick(['SUM(x)', 'AVG(x)', 'COUNT(*)', 'STDDEV(x)', 'MIN(x)'])
  return casify(`SELECT ${fn} OVER (${partition}${order}${frame}) FROM t`)
}

function makeFrameDecline(): string {
  const unit = pick(FRAME_UNITS)
  const bound = pick(FRAME_DECLINE_BOUNDS)
  const frame = rng() < 0.5 ? `${unit} ${bound}` : `${unit} BETWEEN ${bound} AND CURRENT ROW`
  return `SELECT SUM(x) OVER (ORDER BY id ${frame}) FROM t`
}

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'stat-aggregate', target: 900, make: makeStatAggregate },
  { name: 'session-function', target: 300, make: makeSessionFunction },
  { name: 'window-frame', target: 900, make: makeWindowFrame },
  { name: 'frame-decline', target: 300, make: makeFrameDecline },
]
const STAT_RE = /\b(?:VAR_POP|VAR_SAMP|VARIANCE|STDDEV|STDDEV_POP|STDDEV_SAMP|STD)\s*\(/i
const SESSION_RE = /\b(?:SCHEMA|DATABASE)\s*\(/i
const FRAME_RE = /\b(?:ROWS|RANGE)\s+(?:BETWEEN\b|UNBOUNDED\b|CURRENT\s+ROW\b|\d+\s+(?:PRECEDING|FOLLOWING)\b)/i

const TOTAL_LIMIT = 3000
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b55-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b55-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const gen of GENERATORS) {
  let produced = 0
  let attempts = 0
  while (produced < gen.target && attempts < gen.target * 20) {
    attempts += 1
    const sql = gen.make()
    if (inputs.has(sql)) continue
    inputs.set(sql, gen.name)
    produced += 1
    if (inputs.size >= TOTAL_LIMIT) break
  }
  generatedPerContext.set(gen.name, produced)
  if (inputs.size >= TOTAL_LIMIT) break
}
const generatedCount = [...generatedPerContext.values()].reduce((sum, n) => sum + n, 0)

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
let totalHits = 0
const formHits = { stat: 0, session: 0, frame: 0 }
let deepChecked = 0
let index = 0
for (const [sql, context] of inputs) {
  const deep = index % 4 === 0
  index += 1
  if (deep) deepChecked += 1
  const { problems, fastHit } = check(sql, deep)
  const stat = stats.get(context) ?? { total: 0, hits: 0 }
  stat.total += 1
  if (fastHit) {
    stat.hits += 1
    totalHits += 1
    if (STAT_RE.test(sql)) formHits.stat += 1
    if (SESSION_RE.test(sql)) formHits.session += 1
    if (FRAME_RE.test(sql)) formHits.frame += 1
  }
  stats.set(context, stat)
  if (context === 'control') controlHit.set(sql, fastHit)
  if (problems.length > 0) failures.push({ sql, context, problems })
}

// Greedy character-deletion minimizer. It keeps a deletion only when the same problem kind still appears.
function minimize(sql: string, kind: string): string {
  let cur = sql
  let budget = 4000
  let progressed = true
  while (progressed && budget > 0) {
    progressed = false
    for (let idx = 0; idx < cur.length && budget > 0; idx += 1) {
      const candidate = cur.slice(0, idx) + cur.slice(idx + 1)
      budget -= 1
      if (check(candidate, true).problems.some((problem) => problem.kind === kind)) {
        cur = candidate
        progressed = true
        idx -= 1
      }
    }
  }
  return cur
}

const minimizedSeen = new Map<string, number>()
const writtenFiles: string[] = []
if (failures.length > 0) fs.mkdirSync(REGRESSIONS, { recursive: true })
for (const failure of failures.slice(0, 50)) {
  const minimal = minimize(failure.sql, failure.problems[0].kind)
  if (minimizedSeen.has(minimal) || SAVED.includes(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  let number = minimizedSeen.size + 1
  for (; fs.existsSync(path.join(REGRESSIONS, `b55-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b55-${String(number).padStart(3, '0')}.json`)
  fs.writeFileSync(file, `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...GENERATORS.map((gen) => gen.name), 'control', 'fixed', 'saved', 'suffix']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
console.log(`  statistical aggr:  ${formHits.stat}`)
console.log(`  session function:  ${formHits.session}`)
console.log(`  window frame:      ${formHits.frame}`)
console.log('controls:')
for (const sql of CONTROLS) console.log(`  ${controlHit.get(sql) ? 'hit ' : 'miss'} ${sql}`)
console.log(`mismatching inputs:  ${failures.length}`)
console.log(`distinct minimized:  ${minimizedSeen.size}`)
for (const failure of failures.slice(0, 20)) {
  const first = failure.problems[0]
  console.log(`FAIL seed=${SEED} context=${failure.context} ${first.kind} at ${first.detail}`)
  console.log(`  sql: ${JSON.stringify(failure.sql)}`)
}
for (const file of writtenFiles) console.log(`wrote ${file}`)

const missingControls = REQUIRED_CONTROLS.filter((sql) => controlHit.get(sql) !== true)
if (missingControls.length > 0) console.log(`required controls not on fast path: ${JSON.stringify(missingControls)}`)
if (totalHits === 0) console.log('no input hit the fast path')
if (formHits.stat === 0) console.log('no fast hits for a statistical aggregate')
if (formHits.session === 0) console.log('no fast hits for a session function')
if (formHits.frame === 0) console.log('no fast hits for a window frame')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  formHits.stat > 0 && formHits.session > 0 && formHits.frame > 0
process.exit(ok ? 0 : 1)
