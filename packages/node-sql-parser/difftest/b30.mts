import { referenceParser } from './nested-projection.mts'
// JSON_VALUE differential check for increment B30 of the MySQL fast path.
//
// Generated calls cover the two-argument form with optional RETURNING and ON EMPTY / ON ERROR
// clauses, in SELECT list, WHERE, binary and ORDER BY contexts. Near misses cover one and three
// arguments, OVER, reversed or repeated ON clauses, bad RETURNING types, charsets, DATETIME(7),
// NULL and expression defaults, and sign and bigint literal edges.
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the
//     frozen baseline (bench/baseline/mysql.mjs), including error name, message, location,
//     found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order
//     and undefined-vs-missing preserved.
// On every 4th input (a deterministic sample), it also runs success -> failure -> success on
// one candidate Parser instance, and checks that mutating a returned object does not change
// a later parse.
//
// Fast hits are counted per context. Each mismatch is minimized and written to
// difftest/regressions/b30-NNN.json. The script exits 1 on any mismatch, when a required
// control does not hit the fast path, or when no input hits it at all.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b30.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b30')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260417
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
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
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
      error: {
        name: e?.name,
        message: e?.message,
        location: e?.location,
        found: e?.found,
        expected: e?.expected,
      },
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
  const candParse = run(() => candParser.parse(sql, PARSE_OPTS))
  const candAstify = run(() => candParser.astify(sql, PARSE_OPTS))
  add(compare('parse', basParse, candParse))
  add(compare('astify', basAstify, candAstify))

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
    // Success -> failure -> success on the shared candidate instance.
    const first = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-first', basParse, first))
    const suffixBase = run(() => baseline.parse(`${sql} FROM (`, PARSE_OPTS))
    const suffixCand = run(() => candParser.parse(`${sql} FROM (`, PARSE_OPTS))
    add(compare('suffix-parse', suffixBase, suffixCand))
    const second = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-second', first, second))

    // Mutate a returned object, then parse again.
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

const SEPARATORS = [' ', ' ', ' ', '  ', ' /* c */ ', '/* c */', ' -- x\n', '\n', '\t']
const DOCS = ['doc', 'j.doc', 'd.t.doc', '`doc`', "'{\"a\":1}'", '1', 'NULL', '(doc)', 'doc + 1', 'js']
const PATHS = ["'$.a'", '"$.a"', "'$'", "'a'", '`x`', "'$[0]'", '1', "'$.\"k\"'"]
// RETURNING types. Some are invalid, and the baseline decides whether each parses.
const RETURNING = [
  'RETURNING SIGNED', 'RETURNING SIGNED INTEGER', 'RETURNING UNSIGNED', 'RETURNING UNSIGNED INTEGER',
  'RETURNING DATE', 'RETURNING DATETIME', 'RETURNING DATETIME(0)', 'RETURNING DATETIME(3)',
  'RETURNING DATETIME(6)', 'RETURNING DATETIME(7)', 'RETURNING JSON', 'RETURNING YEAR',
  'RETURNING TIME', 'RETURNING TIME(2)', 'RETURNING TIME(6)', 'RETURNING TIME(7)',
  'RETURNING DOUBLE', 'RETURNING DOUBLE PRECISION', 'RETURNING DECIMAL', 'RETURNING DECIMAL(10)',
  'RETURNING DECIMAL(10,2)', 'RETURNING DECIMAL(10, 2)', 'RETURNING DECIMAL(2,5)', 'RETURNING DECIMAL(0)',
  'RETURNING DECIMAL(65,31)', 'RETURNING DECIMAL(66)', 'RETURNING CHAR', 'RETURNING CHAR(20)',
  'RETURNING CHAR(0)', 'RETURNING CHAR(20) CHARACTER SET utf8mb4', 'RETURNING CHAR(20) ASCII',
  'RETURNING CHAR ARRAY', 'RETURNING CHARSET utf8mb4', 'RETURNING SIGNED UNSIGNED', 'RETURNING FLOAT',
  'RETURNING BINARY', 'RETURNING DECIMAL(10,)', 'RETURNING DATETIME(-1)', 'RETURNING CHAR(1e2)',
]
// ON clauses. ON EMPTY and ON ERROR may come in either order, and the baseline decides.
const ON_CLAUSES = [
  'NULL ON EMPTY', 'ERROR ON EMPTY', "DEFAULT 'x' ON EMPTY", 'DEFAULT 1 ON EMPTY', 'DEFAULT -1 ON EMPTY',
  'DEFAULT 1.5 ON EMPTY', 'DEFAULT 0.5 ON EMPTY', 'DEFAULT 1e2 ON EMPTY', 'DEFAULT TRUE ON EMPTY',
  'DEFAULT FALSE ON EMPTY', 'DEFAULT "q" ON EMPTY', "DEFAULT 'a' 'b' ON EMPTY", 'DEFAULT - 1 ON EMPTY',
  'DEFAULT 12345678901234567890 ON EMPTY', "DEFAULT '' ON EMPTY", 'DEFAULT NULL ON EMPTY',
  'DEFAULT (1+2) ON EMPTY', 'DEFAULT -0 ON EMPTY', 'DEFAULT 0 ON EMPTY',
  'NULL ON ERROR', 'ERROR ON ERROR', "DEFAULT 'x' ON ERROR", 'DEFAULT 1 ON ERROR', 'DEFAULT -1 ON ERROR',
  'DEFAULT 1.5 ON ERROR', 'DEFAULT 1e2 ON ERROR', 'DEFAULT TRUE ON ERROR', 'DEFAULT "q" ON ERROR',
  "DEFAULT 'a' 'b' ON ERROR", 'DEFAULT - 1 ON ERROR', 'DEFAULT NULL ON ERROR', 'DEFAULT (1+2) ON ERROR',
  'DEFAULT 12345678901234567890 ON ERROR', "DEFAULT '' ON ERROR",
]
const TAILS = ['', '', '', '', '', ' OVER ()', ' COLLATE utf8mb4_bin', ' AS y', ' = 1', ' + 1', ' ;', '/*c*/', ' -- c']
const CONTEXTS: { name: string, build: (call: string) => string }[] = [
  { name: 'select-list', build: (call) => `SELECT ${call} AS x FROM t` },
  { name: 'select-where', build: (call) => `SELECT a FROM t WHERE ${call} = 1` },
  { name: 'select-where-not', build: (call) => `SELECT a FROM t WHERE NOT ${call} IS NULL` },
  { name: 'select-binary', build: (call) => `SELECT ${call} + 1 FROM t` },
  { name: 'select-nested', build: (call) => `SELECT a FROM t WHERE b = 1 AND ${call} = "x"` },
  { name: 'select-order', build: (call) => `SELECT a FROM t ORDER BY ${call}` },
]

// One JSON_VALUE call with random argument count, clauses, and separators.
function makeCall(): string {
  const doc = pick(DOCS)
  const path = pick(PATHS)
  let args = `${doc}${pick(SEPARATORS)},${pick(SEPARATORS)}${path}`
  const argRoll = rng()
  if (argRoll < 0.04) args = doc // one argument
  else if (argRoll < 0.08) args = `${args}, '$.b'` // three arguments
  const shape = rng()
  let clauses: string
  if (shape < 0.45) clauses = ` ${pick(RETURNING)}`
  else if (shape < 0.6) clauses = ` ${pick(ON_CLAUSES)}`
  else if (shape < 0.85) clauses = ` ${pick(RETURNING)} ${pick(ON_CLAUSES)}`
  else clauses = ` ${pick(ON_CLAUSES)} ${pick(ON_CLAUSES)}`
  if (rng() < 0.08) clauses = ` ${pick(ON_CLAUSES)}${clauses}` // a clause before RETURNING
  const sep = rng() < 0.05 ? '' : pick(SEPARATORS)
  return `${casify('JSON_VALUE')}(${args}${clauses}${sep})`
}

// Fixed cases. Controls are supported calls that must hit the fast path.
const CONTROLS = [
  "SELECT JSON_VALUE(doc, '$.a') FROM t",
  "SELECT JSON_VALUE(doc, '$.a') AS x FROM t WHERE a = 1",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING SIGNED) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING DECIMAL(10,2)) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING CHAR(20)) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' NULL ON EMPTY) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT -1 ON ERROR) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING SIGNED DEFAULT 'x' ON EMPTY NULL ON ERROR) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT 'a' 'b' ON ERROR) FROM t",
]
// Controls that must take the fast path.
const REQUIRED_CONTROLS = [
  "SELECT JSON_VALUE(doc, '$.a') FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING SIGNED) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING DECIMAL(10,2)) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' NULL ON EMPTY) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT -1 ON ERROR) FROM t",
]
// Near misses. The baseline handles or rejects each one, and the fast path must not claim it wrongly.
const FIXED_BOUNDARY = [
  "SELECT JSON_VALUE(doc, '$.a') OVER () FROM t",
  "SELECT JSON_VALUE(doc) FROM t",
  "SELECT JSON_VALUE(doc, '$.a', '$.b') FROM t",
  "SELECT JSON_VALUE() FROM t",
  "SELECT JSON_VALUE(doc, '$.a' NULL ON ERROR NULL ON EMPTY) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING SIGNED NULL ON EMPTY) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT NULL ON EMPTY) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT 'a' ON EMPTY) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING SIGNED ON EMPTY NULL) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' NULL ON) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING CHAR(20) CHARACTER SET utf8mb4) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING DATETIME(7)) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' RETURNING DECIMAL(10,2,3)) FROM t",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT -1 ON ERROR) AS x FROM t",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT '' ON ERROR) FROM t",
  "SELECT json_value(doc, '$.a' returning signed) FROM t",
  "SELECT JSON_VALUE(doc, '$.a');",
  "SELECT JSON_VALUE(doc, '$.a') FROM (",
  "SELECT JSON_VALUE(doc, '$.a' DEFAULT 1 ON ERROR",
  "SELECT JSON_VALUE(doc, '$.a' ERROR ON ERROR ERROR ON EMPTY) FROM t",
]

const PER_CONTEXT = 520
const TOTAL_LIMIT = 3100
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const ctx of CONTEXTS) {
  let added = 0
  for (let attempt = 0; added < PER_CONTEXT && attempt < PER_CONTEXT * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const sql = ctx.build(`${makeCall()}${pick(TAILS)}`)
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
let clauseFastHits = 0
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
    if (/RETURNING|ON (EMPTY|ERROR)/i.test(sql)) clauseFastHits += 1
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
for (const failure of failures.slice(0, 50)) {
  const minimal = minimize(failure.sql, failure.problems[0].kind)
  if (minimizedSeen.has(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  const number = minimizedSeen.size + 1
  minimizedSeen.set(minimal, number)
  const file = path.join(OUT.dir(), `b30-${String(number).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...CONTEXTS.map((ctx) => ctx.name), 'control', 'fixed']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
const controlSummary = CONTROLS.map((sql) => `${controlHit.get(sql) ? 'hit ' : 'miss'} ${sql}`)
console.log('controls:')
for (const line of controlSummary) console.log(`  ${line}`)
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
console.log(`RETURNING or ON-clause fast hits: ${clauseFastHits}`)
if (clauseFastHits === 0) console.log('no fast hits on a RETURNING or ON-clause JSON_VALUE')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 && clauseFastHits > 0
process.exit(ok ? 0 : 1)
