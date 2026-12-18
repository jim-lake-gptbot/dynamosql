import { referenceParser } from './nested-projection.mts'
// INTERVAL(n, a, ...), INSERT(str, pos, len, newstr) and TIMESTAMPADD(unit, n, dt) for increment
// B47 of the MySQL fast path.
//
// The baseline accepts INTERVAL and INSERT with any argument count, as generic function calls with
// column entries for column refs. TIMESTAMPADD takes a bare unit first, and that unit is recorded
// in the column list the same way TIMESTAMPDIFF records it. The fast path takes one or more
// arguments for INTERVAL and INSERT, and declines an empty list, OVER, and the INTERVAL( form after
// + (which keeps the INTERVAL expression parse). TIMESTAMPADD reuses the TIMESTAMPDIFF parser, which
// declines quoted, compound or plural units and any other unit position.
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
// Mismatches are minimized and written to difftest/regressions/b47-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, when no input hits it, or when INTERVAL,
// INSERT and TIMESTAMPADD are not each hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b47.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260422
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
  if (value === undefined) return '"<undefined>"'
  if (value === null) return 'null'
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '{"$num":"-0"}'
    return `{"$num":${JSON.stringify(String(value))}}`
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  if (typeof value === 'object') {
    const parts = Object.keys(value).map((key) => `${JSON.stringify(key)}:${encode(value[key])}`)
    return `{${parts.join(',')}}`
  }
  return `"<${typeof value}>"`
}

function firstDiff(a: any, b: any, where = '$'): string | null {
  if (encode(a) === encode(b)) return null
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return where
  if (Array.isArray(a) !== Array.isArray(b)) return where
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length || keysA.some((key, idx) => key !== keysB[idx])) return `${where}(keys)`
  for (const key of keysA) {
    const diff = firstDiff(a[key], b[key], `${where}.${key}`)
    if (diff) return diff
  }
  return where
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }

function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as Record<string, unknown>
    return {
      ok: false,
      error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected },
    }
  }
}

interface Problem { kind: string, detail: string }

function compare(label: string, base: Outcome, cand: Outcome): Problem | null {
  if (base.ok !== cand.ok) {
    return {
      kind: `${label}-outcome`,
      detail: `baseline ${base.ok ? 'returns' : 'throws'}, candidate ${cand.ok ? 'returns' : 'throws'}`,
    }
  }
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

function mutateParseResult(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const obj = value as { tableList?: unknown, columnList?: unknown, ast?: unknown }
  if (Array.isArray(obj.tableList)) obj.tableList.push('mutated')
  if (Array.isArray(obj.columnList)) obj.columnList.push('mutated')
  if (obj.ast && typeof obj.ast === 'object' && !Array.isArray(obj.ast)) {
    (obj.ast as { type?: unknown }).type = 'mutated'
  }
}

// Runs every check for one input. `deep` adds the sequence and mutation checks.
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
  const style = pick(['upper', 'lower', 'title', 'mixed'])
  if (style === 'upper') return text.toUpperCase()
  if (style === 'lower') return text.toLowerCase()
  if (style === 'title') return text[0].toUpperCase() + text.slice(1).toLowerCase()
  return [...text].map((ch) => (rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

// Argument expressions for the three functions. Most are column refs or literals.
const ARG_COLUMN = ['a', 'id', 'j', 'doc', 't.a', 'd.t.a', '`a`', 'name', 'ai', 'val', 'k', 'v', 'g', 's', 'd', 'n']
const ARG_OTHER = [
  '1', "'x'", '"x"', 'NULL', '-1', '1.5', '(a)', 'a + 1', 'a * 2', 'a IS NULL', 'NOT a', 'CAST(a AS CHAR)',
  'JSON_ARRAY(1)', "a -> '$.x'", 'a COLLATE utf8mb4_bin', "'x' 'y'", 'a || b', 'ABS(a)', 'a DIV 2',
  'b = 1', 'CASE WHEN a THEN 1 END', 'INTERVAL(1, 2)', 'INSERT(s, 1, 1, \'z\')', 'INTERVAL 1 DAY',
  'a BETWEEN 1 AND 2', '(SELECT 1)', "DATE_ADD(d, INTERVAL 1 DAY)",
]
function makeArg(): string {
  return rng() < 0.85 ? casify(pick(ARG_COLUMN)) : pick(ARG_OTHER)
}

const TS_UNITS = [
  'MICROSECOND', 'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR',
  'HOUR_SECOND', 'DAY_HOUR', 'WEEKS', 'DAYS', 'W', "'DAY'", '`DAY`', '1', 'FOO',
]

// INTERVAL(...) argument count from one to four, with a few longer lists.
function makeIntervalCall(): string {
  const count = rng() < 0.9 ? 1 + Math.floor(rng() * 4) : 5 + Math.floor(rng() * 3)
  const args: string[] = []
  for (let idx = 0; idx < count; idx += 1) args.push(makeArg())
  if (rng() < 0.03) return `${casify('INTERVAL')}()`
  return `${casify('INTERVAL')}${rng() < 0.85 ? '' : ' '}(${args.join(', ')})`
}

// INSERT(str, pos, len, newstr), with a few argument counts the baseline also accepts.
function makeInsertCall(): string {
  const count = rng() < 0.9 ? 4 : pick([1, 2, 3, 5])
  const args: string[] = []
  for (let idx = 0; idx < count; idx += 1) args.push(makeArg())
  return `${casify('INSERT')}(${args.join(', ')})`
}

// TIMESTAMPADD(unit, n, dt). Most units are bare keywords, and a few are quoted, compound or unknown.
function makeTimestampAdd(): string {
  const unit = rng() < 0.9 ? casify(pick(TS_UNITS.slice(0, 9))) : pick(TS_UNITS)
  const count = rng() < 0.92 ? 3 : pick([2, 4])
  const args = [unit]
  for (let idx = 1; idx < count; idx += 1) args.push(makeArg())
  return `${casify('TIMESTAMPADD')}(${args.join(', ')})`
}

function makeFunction(): string {
  const r = rng()
  let text: string
  if (r < 0.4) text = makeIntervalCall()
  else if (r < 0.7) text = makeInsertCall()
  else text = makeTimestampAdd()
  if (rng() < 0.08) text = `${text}${pick([' OVER ()', ' OVER w'])}`
  return text
}

// The operand is one of these functions, or one inside a larger expression, so the differential
// covers the precedence against neighbouring operators.
function makeOperand(): string {
  const fn = makeFunction()
  const r = rng()
  if (r < 0.6) return fn
  if (r < 0.7) return `${fn} + 1`
  if (r < 0.75) return `1 - ${fn}`
  if (r < 0.8) return `${fn} = 1`
  if (r < 0.85) return `${fn} IS NULL`
  if (r < 0.9) return `d + ${fn}`
  return `${fn} COLLATE utf8mb4_bin`
}

const TAILS = [
  '', '', '', '', '', '', '',
  ' = 1', " = 'x'", ' AND b = 1', ' OR b = 1', ' + 1', ' * 2', ' IS NULL', ' AS x', ' x', ' DESC',
  ' /* c */', ' -- c', ' ;', ' )', ', a', ' FROM t', ' OVER ()', ' COLLATE utf8mb4_bin',
]

// Contexts. OPERAND is the function text and TAIL is added after it.
const OPERAND = '\u0001O'
const TAIL = '\u0001T'
const CONTEXTS: { name: string, template: string }[] = [
  { name: 'select-list', template: `SELECT ${OPERAND}${TAIL} FROM t` },
  { name: 'select-list-alias', template: `SELECT a, ${OPERAND}${TAIL} AS r FROM t` },
  { name: 'select-where', template: `SELECT a FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'select-where-not', template: `SELECT a FROM t WHERE NOT ${OPERAND}${TAIL}` },
  { name: 'select-where-and', template: `SELECT a FROM t WHERE b = 1 AND ${OPERAND}${TAIL}` },
  { name: 'group-by', template: `SELECT a FROM t GROUP BY ${OPERAND}${TAIL}` },
  { name: 'order-by', template: `SELECT a FROM t ORDER BY ${OPERAND}${TAIL}` },
  { name: 'update-set', template: `UPDATE t SET a = ${OPERAND}${TAIL} WHERE b = 1` },
  { name: 'update-where', template: `UPDATE t SET a = 1 WHERE ${OPERAND}${TAIL}` },
  { name: 'delete-where', template: `DELETE FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'function-arg', template: `SELECT ABS(${OPERAND}${TAIL}) FROM t` },
  { name: 'join-on', template: `SELECT a.id FROM ga a JOIN gb b ON ${OPERAND}${TAIL}` },
]

// Controls must hit the fast path, so the run cannot pass with these forms disabled. Boundary
// inputs are forms both sides must agree on, or where the fast path must decline.
const REQUIRED_CONTROLS = [
  'SELECT INTERVAL(5, 1, 3, 7) FROM t',
  'SELECT interval(a, b) FROM t',
  "SELECT INSERT('Quadratic', 3, 4, 'What') FROM t",
  "SELECT insert(s, 1, 2, 'x') FROM t",
  "SELECT TIMESTAMPADD(MINUTE, 5, '2020-01-01') FROM t",
  'SELECT timestampadd(day, n, d) FROM t',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT INTERVAL(1) FROM t',
  'SELECT INTERVAL(1, 2, 3) FROM t WHERE x',
  'SELECT INTERVAL (1, 2) FROM t',
  'SELECT INTERVAL(a, b) + 1 FROM t',
  'SELECT INTERVAL(a, b), c FROM t',
  'SELECT a FROM t WHERE INTERVAL(a, b) = 1',
  'SELECT INSERT(s, a, b, c) FROM t',
  'SELECT INSERT(s, 1, 2) FROM t',
  'SELECT INSERT(s, -1, 2, NULL) FROM t',
  'SELECT TIMESTAMPADD(DAY, 1, d) FROM t',
  'SELECT TIMESTAMPADD(DAY, 1) FROM t',
  'SELECT TIMESTAMPADD(DAY, 1, d, e) FROM t',
  'SELECT TIMESTAMPADD(DAY, 1, d) OVER () FROM t',
  'SELECT TIMESTAMPADD(WEEK, n, d) FROM t',
]
const FIXED_BOUNDARY = [
  'SELECT d + INTERVAL(1, 2) FROM t',
  'SELECT d + INTERVAL (1) DAY FROM t',
  'SELECT INTERVAL(a, b, INTERVAL 1 DAY) FROM t',
  'SELECT INTERVAL() FROM t',
  'SELECT INTERVAL(1, 2) OVER () FROM t',
  'SELECT INSERT(s, 1, 2, INTERVAL 1 DAY) FROM t',
  'SELECT INSERT() FROM t',
  'SELECT INSERT(s, 1, 2, 3, 4) FROM t',
  'SELECT INSERT(s, 1, 2, \'x\') OVER () FROM t',
  'SELECT TIMESTAMPADD(HOUR_SECOND, 1, d) FROM t',
  "SELECT TIMESTAMPADD('DAY', 1, d) FROM t",
  'SELECT TIMESTAMPADD(WEEKS, 1, d) FROM t',
  'SELECT TIMESTAMPADD(DAY, 1) FROM t',
  'SELECT TIMESTAMPADD(DAY, 1, d, e) FROM t',
  'SELECT TIMESTAMPADD(DAY) FROM t',
  'SELECT TIMESTAMPADD() FROM t',
  'SELECT TIMESTAMPADD(1, 2, d) FROM t',
  'SELECT TIMESTAMPADD(FOO, 1, d) FROM t',
  'SELECT TIMESTAMPADD(day, 1, d) AS x FROM t',
  'SELECT INTERVAL(1, 2) AS x FROM t',
  'SELECT INTERVAL(1, 2)\n FROM t',
  'SELECT INTERVAL(1, 2);',
]

const PER_CONTEXT = 200
const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')

// Saved regressions (difftest/regressions/b47-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b47-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
// Keyword-plus-letters suffixes after each new operator. A longer word such as `binaryd` is one token
// to the scanner but BINARY then an operand to Peggy, so these must match the baseline or decline.
const SUFFIXES = ['d', 'x', '_x', '1', 'binaryd', 'BINARYx', 'ofd', 'OFx', 'regexpx', 'rlikex', 'OVERd', ' d']
const SUFFIX_INPUTS = ["INTERVAL(a, b)","INSERT(s, 1, 2, x)","TIMESTAMPADD(DAY, 1, d)"].flatMap((op) => SUFFIXES.map((s) => tplSuffix(op, s)))
function tplSuffix(op: string, s: string): string {
  return ((op, s) => `SELECT ${op}${s} FROM t`)(op, s)
}
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const ctx of CONTEXTS) {
  let added = 0
  for (let attempt = 0; added < PER_CONTEXT && attempt < PER_CONTEXT * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const operand = makeOperand()
    const sql = ctx.template.replace(OPERAND, operand).replace(TAIL, pick(TAILS))
    if (inputs.has(sql)) continue
    inputs.set(sql, ctx.name)
    added += 1
  }
  generatedPerContext.set(ctx.name, added)
}
const generatedCount = [...generatedPerContext.values()].reduce((sum, n) => sum + n, 0)

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
let totalHits = 0
const familyHits = { interval: 0, insert: 0, timestampadd: 0, over: 0 }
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
    if (/\bINTERVAL\s*\(/i.test(sql)) familyHits.interval += 1
    if (/\bINSERT\s*\(/i.test(sql)) familyHits.insert += 1
    if (/\bTIMESTAMPADD\s*\(/i.test(sql)) familyHits.timestampadd += 1
    if (/\bOVER\b/i.test(sql)) familyHits.over += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b47-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b47-${String(number).padStart(3, '0')}.json`)
  fs.writeFileSync(file, `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...CONTEXTS.map((ctx) => ctx.name), 'control', 'fixed', 'saved', 'suffix']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
console.log(`  INTERVAL(:         ${familyHits.interval}`)
console.log(`  INSERT(:           ${familyHits.insert}`)
console.log(`  TIMESTAMPADD(:     ${familyHits.timestampadd}`)
console.log(`  OVER:              ${familyHits.over}`)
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
if (familyHits.interval === 0) console.log('no fast hits with INTERVAL(')
if (familyHits.insert === 0) console.log('no fast hits with INSERT(')
if (familyHits.timestampadd === 0) console.log('no fast hits with TIMESTAMPADD(')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  familyHits.interval > 0 && familyHits.insert > 0 && familyHits.timestampadd > 0
process.exit(ok ? 0 : 1)
