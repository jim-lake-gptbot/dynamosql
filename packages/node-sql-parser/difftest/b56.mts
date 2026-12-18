import { referenceParser } from './nested-projection.mts'
// Qualified star with other select items, production 1 of the MySQL fast path.
//
// The fast path adds `tbl.*` and `db.tbl.*` next to other select items, where the star is not
// bare. Peggy keeps a qualified star at its source position in columnList, so the entry order
// matches the parse order. A bare `*` next to other items still declines, because Peggy moves
// its entry after the other entries (`SELECT *, a` gives [a, (.*)]).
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
// Mismatches are minimized and written to difftest/regressions/b56-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when a form is not hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b56.mts [--seed=N]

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

// Controls must hit the fast path.
const REQUIRED_CONTROLS = [
  'SELECT ta.*, tb.rid AS b_rid FROM ta JOIN tb ON ta.id = tb.id',
  'SELECT t.*, a FROM t',
  'SELECT t.*, u.b FROM t JOIN u ON t.id = u.id',
  'SELECT x.*, y.b FROM t x, u y',
  'SELECT db1.t.*, a FROM db1.t',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT ta.*, tb.rid FROM ta, tb',
  'SELECT foo.*, bar.* FROM _dynamodb.foo LEFT JOIN _dynamodb.bar USING (id) ORDER BY foo.id ASC',
  'SELECT u.b, t.* FROM t JOIN u ON t.id = u.id',
  'SELECT t.*, COUNT(*) FROM t GROUP BY t.a',
]

// Boundary inputs must match the baseline, or decline.
const FIXED_BOUNDARY = [
  'SELECT *, a FROM t',
  'SELECT a, *, b FROM t',
  'SELECT *, a, b FROM t',
  'SELECT t.*, t.* FROM t',
  'SELECT t.*, u.*, a FROM t JOIN u ON t.id = u.id',
  'SELECT x.*, a FROM t',
  'SELECT x.*, a FROM t AS x',
  'SELECT t.*, a FROM t AS u JOIN u ON t.id = u.id',
  'SELECT t.*, a FROM t t2 JOIN t t3 ON t2.id = t3.id',
  'SELECT t.*, a FROM (SELECT id FROM u) d',
  'SELECT d.*, a FROM (SELECT id FROM u) d',
  'SELECT t.*, a FROM t WHERE id IN (SELECT id FROM u)',
  'SELECT t.*, a FROM t LEFT JOIN (u JOIN v ON u.id = v.id) ON t.id = u.id',
  'SELECT `t`.*, `a` FROM `t`',
  'SELECT t.*, t.a + 1 AS c FROM t',
  'SELECT t.*, COUNT(*) FROM t',
  'SELECT t. *, a FROM t',
  'SELECT t.*a FROM t',
  'SELECT t.*, a FROM t UNION SELECT b FROM u',
  'SELECT t.*, a FROM t ORDER BY a',
  'SELECT t.*, a FROM t LIMIT 1',
  'SELECT t.*, a FROM t;',
  'SELECT t.*, FROM t',
  'SELECT t.*, , a FROM t',
  'SELECT t.*, a FROM',
]

// Keyword-suffix and identifier-boundary probes around the star.
const SUFFIX_TEMPLATES = [
  'SELECT t.*{s}, a FROM t',
  'SELECT t{s}.*, a FROM t',
  'SELECT t.*, a{s} FROM t',
  'SELECT t.*, a FROM t{s}',
]
const SUFFIXES = ['X', '_x', '1', ' X', ' AS', '.b']
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

const STAR_QUALIFIERS = ['t', 'u', 'x', 'd', 'ta', 'tb', 'db1.t', 'db1.u', '`t`', '`ta`']
const OTHER_ITEMS = ['a', 'b', 't.a', 'u.b', 'x.a', 'a + 1 AS c', 'COUNT(*)', 'a AS z', '`b`', 'NULL', '1', "'lit'"]
const FROM_CLAUSES = [
  't',
  't AS x',
  't x',
  'db1.t',
  'db1.t AS x',
  't JOIN u ON t.id = u.id',
  't LEFT JOIN u ON t.id = u.id',
  't INNER JOIN u USING (id)',
  't, u',
  't x, u y',
  't NATURAL JOIN u',
  't STRAIGHT_JOIN u ON t.id = u.id',
  't LEFT JOIN (u JOIN v ON u.id = v.id) ON t.id = u.id',
  'ta JOIN tb ON ta.id = tb.id',
  't AS u JOIN u ON t.id = u.id',
  't t2 JOIN t t3 ON t2.id = t3.id',
]
const TAILS = ['', ' WHERE a = 1', ' WHERE t.a = 1', ' GROUP BY a', ' ORDER BY a', ' ORDER BY t.a DESC', ' LIMIT 5']

function makeQualifiedStarList(): string {
  const star = `${pick(STAR_QUALIFIERS)}.*`
  const others: string[] = []
  const count = 1 + Math.floor(rng() * 3)
  for (let i = 0; i < count; i += 1) others.push(pick(OTHER_ITEMS))
  const items = rng() < 0.5 ? [star, ...others] : [...others, star]
  if (rng() < 0.2) items.splice(Math.floor(rng() * items.length), 0, `${pick(STAR_QUALIFIERS)}.*`)
  return casify(`SELECT ${items.join(', ')} FROM ${pick(FROM_CLAUSES)}${pick(TAILS)}`)
}

function makeBareStarList(): string {
  const others = [pick(OTHER_ITEMS), pick(OTHER_ITEMS)]
  const items = rng() < 0.5 ? ['*', ...others] : [others[0], '*', others[1]]
  return casify(`SELECT ${items.join(', ')} FROM ${pick(FROM_CLAUSES)}${pick(TAILS)}`)
}

function makeQualifiedStarAlone(): string {
  return casify(`SELECT ${pick(STAR_QUALIFIERS)}.* FROM ${pick(FROM_CLAUSES)}${pick(TAILS)}`)
}

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'qualified-star-items', target: 1600, make: makeQualifiedStarList },
  { name: 'bare-star-items', target: 300, make: makeBareStarList },
  { name: 'qualified-star-alone', target: 200, make: makeQualifiedStarAlone },
]
const STAR_RE = /\b(?:[A-Za-z_][A-Za-z0-9_]*|`[^`]+`)(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|`[^`]+`))?\.\*/

const TOTAL_LIMIT = 2500
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b56-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b56-\d+\.json$/.test(name))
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
let qualifiedHits = 0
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
    if (STAR_RE.test(sql)) qualifiedHits += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b56-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b56-${String(number).padStart(3, '0')}.json`)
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
console.log(`  qualified-star hits: ${qualifiedHits}`)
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
if (qualifiedHits === 0) console.log('no fast hits for a qualified star')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 && qualifiedHits > 0
process.exit(ok ? 0 : 1)
