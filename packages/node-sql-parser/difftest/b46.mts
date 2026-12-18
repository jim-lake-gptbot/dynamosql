import { referenceParser } from './nested-projection.mts'
// JSON_ARRAYAGG, JSON_OBJECTAGG, BIT_OR, BIT_AND and BIT_XOR, with an optional OVER clause, for
// increment B46 of the MySQL fast path.
//
// Peggy's aggr_fun_json takes one or_and_expr for JSON_ARRAYAGG and two for JSON_OBJECTAGG, with no
// DISTINCT. Its aggr_fun_stat takes an optional DISTINCT and one or_and_expr for BIT_OR, BIT_AND and
// BIT_XOR. Both forms end with an optional over_partition. The fast path takes one argument for
// JSON_ARRAYAGG and BIT_*, two for JSON_OBJECTAGG, and DISTINCT only for BIT_*. It declines star
// arguments, comma lists in the BIT forms, empty argument lists, and other argument counts.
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
// Mismatches are minimized and written to difftest/regressions/b46-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, when no input hits it, or when each
// aggregate family and OVER are not hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b46.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260421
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

// Argument expressions. Most are column refs. The rest are expressions that the fast path must
// either handle with Peggy's exact tree or decline.
const ARG_COLUMN = ['a', 'id', 'j', 'doc', 't.a', 'd.t.a', '`a`', 'name', 'ai', 'val', 'k', 'v', 'g']
const ARG_OTHER = [
  '1', "'x'", '"x"', 'NULL', '-1', '1.5', '(a)', 'a + 1', 'a * 2', 'a IS NULL', 'NOT a', 'CAST(a AS CHAR)',
  'JSON_ARRAY(1)', "a -> '$.x'", 'a COLLATE utf8mb4_bin', "'x' 'y'", 'a || b', 'ABS(a)', 'a DIV 2',
  'b = 1', 'CASE WHEN a THEN 1 END', "JSON_OBJECT('k', a)", 'a BETWEEN 1 AND 2', '(SELECT 1)',
]
function makeArg(): string {
  return rng() < 0.85 ? casify(pick(ARG_COLUMN)) : pick(ARG_OTHER)
}

// Argument lists that the fast path must decline or that Peggy rejects.
const BAD_ARGS = ['', '*', 'a, b', 'a, b, c', 'DISTINCT a', 'a ORDER BY a', 'a SEPARATOR 1', 'DISTINCT a, b']
const BIT_NAMES = ['BIT_OR', 'BIT_AND', 'BIT_XOR']
const OVER_CLAUSES = [
  '', '', '', '', '', '', '', '',
  ' OVER ()', ' OVER (PARTITION BY g)', ' OVER w', ' OVER (ORDER BY a)', ' OVER (PARTITION BY g ORDER BY a)',
  ' OVER (ROWS UNBOUNDED PRECEDING)', ' FILTER (WHERE a)',
]

// One aggregate call: a name in any casing, an optional space before the paren, the argument
// list, and an optional OVER clause.
function makeAggregate(): string {
  const name = pick([...BIT_NAMES, 'JSON_ARRAYAGG', 'JSON_OBJECTAGG'])
  let args: string
  if (rng() < 0.05) {
    args = pick(BAD_ARGS)
  } else if (name === 'JSON_OBJECTAGG') {
    args = `${makeArg()}, ${makeArg()}`
  } else if (name === 'JSON_ARRAYAGG') {
    args = makeArg()
  } else {
    args = `${rng() < 0.3 ? `${casify('DISTINCT')} ` : ''}${makeArg()}`
  }
  const space = rng() < 0.85 ? '' : ' '
  let over = pick(OVER_CLAUSES)
  if (over.includes('PARTITION BY g') && rng() < 0.5) over = over.replace('PARTITION BY g', `PARTITION BY ${makeArg()}`)
  if (over.length > 0) over = over.replace(/OVER|PARTITION|BY|ORDER|ROWS|UNBOUNDED|PRECEDING|FILTER|WHERE/g, (word) => casify(word))
  return `${casify(name)}${space}(${args})${over}`
}

// The operand is an aggregate, or an aggregate inside a larger expression, so the differential covers
// the precedence of the call against neighbouring operators.
function makeOperand(): string {
  const agg = makeAggregate()
  const r = rng()
  if (r < 0.6) return agg
  if (r < 0.7) return `${agg} + 1`
  if (r < 0.75) return `1 - ${agg}`
  if (r < 0.8) return `${agg} = 1`
  if (r < 0.85) return `${agg} IS NULL`
  if (r < 0.9) return `${agg} ${pick(['AND', 'OR'])} b = 1`
  return `${agg} COLLATE utf8mb4_bin`
}

const TAILS = [
  '', '', '', '', '', '', '',
  ' = 1', " = 'x'", ' AND b = 1', ' OR b = 1', ' + 1', ' * 2', ' IS NULL', ' AS x', ' x', ' DESC',
  ' /* c */', ' -- c', ' ;', ' )', ', a', ' FROM t', ' OVER ()', ' OVER w', ' COLLATE utf8mb4_bin',
]

// Contexts. OPERAND is the aggregate text and TAIL is added after it.
const OPERAND = '\u0001O'
const TAIL = '\u0001T'
const CONTEXTS: { name: string, template: string }[] = [
  { name: 'select-list', template: `SELECT ${OPERAND}${TAIL} FROM t` },
  { name: 'select-list-alias', template: `SELECT a, ${OPERAND}${TAIL} AS r FROM t` },
  { name: 'select-where', template: `SELECT a FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'select-where-not', template: `SELECT a FROM t WHERE NOT ${OPERAND}${TAIL}` },
  { name: 'select-where-and', template: `SELECT a FROM t WHERE b = 1 AND ${OPERAND}${TAIL}` },
  { name: 'having', template: `SELECT a FROM t GROUP BY a HAVING ${OPERAND}${TAIL}` },
  { name: 'group-by', template: `SELECT a FROM t GROUP BY ${OPERAND}${TAIL}` },
  { name: 'order-by', template: `SELECT a FROM t ORDER BY ${OPERAND}${TAIL}` },
  { name: 'update-set', template: `UPDATE t SET a = ${OPERAND}${TAIL} WHERE b = 1` },
  { name: 'update-where', template: `UPDATE t SET a = 1 WHERE ${OPERAND}${TAIL}` },
  { name: 'delete-where', template: `DELETE FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'function-arg', template: `SELECT ABS(${OPERAND}${TAIL}) FROM t` },
]

// Controls must hit the fast path, so the run cannot pass with these forms disabled. Boundary
// inputs are forms both sides must agree on, or where the fast path must decline.
const REQUIRED_CONTROLS = [
  'SELECT JSON_ARRAYAGG(v) FROM t',
  'SELECT json_objectagg(k, v) FROM t',
  'SELECT BIT_OR(val) FROM t',
  'SELECT bit_and(val) FROM t',
  'SELECT BIT_XOR(val) OVER (PARTITION BY g) FROM t',
  'SELECT BIT_OR(DISTINCT a) FROM t',
  'SELECT JSON_OBJECTAGG(k, v) OVER () FROM t',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT JSON_ARRAYAGG(a + 1) FROM t',
  'SELECT JSON_ARRAYAGG(k IS NULL) FROM t',
  'SELECT BIT_OR(-1) FROM t',
  'SELECT JSON_ARRAYAGG (v) FROM t',
  'SELECT BIT_OR(a) + 1 FROM t',
  'SELECT JSON_ARRAYAGG(v) OVER w FROM t',
  'SELECT JSON_ARRAYAGG(v) FROM t GROUP BY g',
  'SELECT a FROM t GROUP BY g HAVING BIT_XOR(a) > 1',
]
const FIXED_BOUNDARY = [
  'SELECT JSON_ARRAYAGG(v, w) FROM t',
  'SELECT JSON_OBJECTAGG(k) FROM t',
  'SELECT JSON_ARRAYAGG(DISTINCT v) FROM t',
  'SELECT JSON_ARRAYAGG(*) FROM t',
  'SELECT JSON_ARRAYAGG() FROM t',
  'SELECT JSON_OBJECTAGG(DISTINCT k, v) FROM t',
  'SELECT JSON_OBJECTAGG(k, v, w) FROM t',
  'SELECT BIT_OR(a, b) FROM t',
  'SELECT BIT_OR(*) FROM t',
  'SELECT BIT_OR() FROM t',
  'SELECT BIT_OR(DISTINCT a, b) FROM t',
  'SELECT BIT_OR (a) FROM t',
  'SELECT BIT_OR(a) AS r FROM t',
  'SELECT BIT_OR(a) OVER () OVER () FROM t',
  'SELECT JSON_ARRAYAGG(/* c */ v) FROM t',
  'SELECT JSON_ARRAYAGG(v) OVER(PARTITION BY g ORDER BY v) FROM t',
  'SELECT JSON_ARRAYAGG(v) OVER (ORDER BY v ROWS UNBOUNDED PRECEDING) FROM t',
  'SELECT JSON_ARRAYAGG(v) FILTER (WHERE a) FROM t',
  'SELECT JSON_ARRAYAGG(v) OVER w FROM t WINDOW w AS (PARTITION BY g)',
  'SELECT JSON_OBJECTAGG(k, v) FROM t;',
  'SELECT BIT_OR(a)\n FROM t',
  'SELECT BIT_OR(a) FROM t GROUP BY BIT_OR(b)',
  'SELECT JSON_ARRAYAGG(v) FROM t WHERE x BIT_OR(a)',
  'SELECT JSON_ARRAYAGG JSON_ARRAYAGG(v) FROM t',
  'SELECT JSON_ARRAYAGG(v) + BIT_OR(a) FROM t',
  'SELECT JSON_ARRAYAGG(v) OVER FROM t',
]

const PER_CONTEXT = 200
const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')

// Saved regressions (difftest/regressions/b46-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b46-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
// Keyword-plus-letters suffixes after each new operator. A longer word such as `binaryd` is one token
// to the scanner but BINARY then an operand to Peggy, so these must match the baseline or decline.
const SUFFIXES = ['d', 'x', '_x', '1', 'binaryd', 'BINARYx', 'ofd', 'OFx', 'regexpx', 'rlikex', 'OVERd', ' d']
const SUFFIX_INPUTS = ["JSON_ARRAYAGG(v)","JSON_OBJECTAGG(k, v)","BIT_OR(v)","BIT_XOR(v) OVER ()"].flatMap((op) => SUFFIXES.map((s) => tplSuffix(op, s)))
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
const familyHits = { jsonArray: 0, jsonObject: 0, bitOr: 0, bitAnd: 0, bitXor: 0, over: 0 }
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
    if (/\bJSON_ARRAYAGG\s*\(/i.test(sql)) familyHits.jsonArray += 1
    if (/\bJSON_OBJECTAGG\s*\(/i.test(sql)) familyHits.jsonObject += 1
    if (/\bBIT_OR\s*\(/i.test(sql)) familyHits.bitOr += 1
    if (/\bBIT_AND\s*\(/i.test(sql)) familyHits.bitAnd += 1
    if (/\bBIT_XOR\s*\(/i.test(sql)) familyHits.bitXor += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b46-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b46-${String(number).padStart(3, '0')}.json`)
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
console.log(`  JSON_ARRAYAGG:     ${familyHits.jsonArray}`)
console.log(`  JSON_OBJECTAGG:    ${familyHits.jsonObject}`)
console.log(`  BIT_OR:            ${familyHits.bitOr}`)
console.log(`  BIT_AND:           ${familyHits.bitAnd}`)
console.log(`  BIT_XOR:           ${familyHits.bitXor}`)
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
if (familyHits.jsonArray === 0) console.log('no fast hits with JSON_ARRAYAGG')
if (familyHits.jsonObject === 0) console.log('no fast hits with JSON_OBJECTAGG')
if (familyHits.bitOr === 0) console.log('no fast hits with BIT_OR')
if (familyHits.bitAnd === 0) console.log('no fast hits with BIT_AND')
if (familyHits.bitXor === 0) console.log('no fast hits with BIT_XOR')
if (familyHits.over === 0) console.log('no fast hits with OVER')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  familyHits.jsonArray > 0 && familyHits.jsonObject > 0 && familyHits.bitOr > 0 &&
  familyHits.bitAnd > 0 && familyHits.bitXor > 0 && familyHits.over > 0
process.exit(ok ? 0 : 1)
