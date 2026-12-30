// CONVERT differential check for increment B39 of the MySQL fast path.
//
// Generated calls cover CONVERT(operand USING charset) with a string, number, NULL, column or
// expression operand, and CONVERT(operand, type) with each datatype shape the reference accepts
// (bare, sized, DOUBLE PRECISION, SIGNED INTEGER, and so on), with casing, spacing, comments
// and several operand kinds. They sit in SELECT list, WHERE, binary, nested and ORDER BY
// contexts. Near misses cover out-of-range sizes, unsupported targets, CHARACTER SET, a
// predicate operand, a missing argument, OVER, and a trailing semicolon.
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the
//     reference (bench/reference/mysql.mjs), including error name, message, location,
//     found and expected.
//   - tryFast must return UNSUPPORTED whenever the reference throws.
//   - A handled tryFast result must deep-equal the reference parse and astify, with key order
//     and undefined-vs-missing preserved.
// On every 4th input (a deterministic sample), it also runs success -> failure -> success on
// one candidate Parser instance, and checks that mutating a returned object does not change
// a later parse.
//
// Fast hits are counted per context. Each mismatch is minimized and written to
// difftest/regressions/b39-NNN.json. The script exits 1 on any mismatch, when a required
// control does not hit the fast path, or when no input hits it at all.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b39.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { loadReference } from '../bench/select.mjs'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b39')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260418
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
const Parser = (await loadReference()) as new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
const baseline = new Parser()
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
const OPERANDS = [
  's', 't.c', 'db.t.c', '`s`', 'NULL', '1', '-1', '1.5', "'x'", "'  pad  '", "''", "'a' 'b'",
  '42.5', '1e3', 'x + 1', 'LOWER(s)', "CONCAT(a, 'x')", 'a.b', 'a = 1',
]
const CHARSETS = ['latin1', 'utf8mb4', 'utf8mb3', 'ascii', 'binary', 'utf8', 'foo']
const TARGETS = [
  'SIGNED', 'SIGNED INTEGER', 'UNSIGNED', 'UNSIGNED INTEGER', 'DATE', 'DATETIME', 'DATETIME(3)',
  'DATETIME(7)', 'TIME', 'TIME(3)', 'JSON', 'BINARY', 'BINARY(3)', 'CHAR', 'CHAR(5)', 'CHAR(0)',
  'CHAR(255)', 'CHAR(256)', 'DECIMAL', 'DECIMAL(5)', 'DECIMAL(5,1)', 'DECIMAL(65,30)',
  'DECIMAL(66)', 'DECIMAL(5,6)', 'DOUBLE', 'DOUBLE PRECISION', 'DOUBLE(3)', 'FLOAT',
  'CHAR CHARACTER SET utf8mb4', 'CHAR CHARSET utf8', 'SIGNED(3)',
]
const TAILS = ['', '', '', '', '', ' AS y', ' = 1', ' + 1', ' ;', ' /*c*/', ' -- c']
const CONTEXTS: { name: string, build: (call: string) => string }[] = [
  { name: 'select-list', build: (call) => `SELECT ${call} AS x FROM t` },
  { name: 'select-where', build: (call) => `SELECT a FROM t WHERE ${call} = 'x'` },
  { name: 'select-where-not', build: (call) => `SELECT a FROM t WHERE NOT ${call} IS NULL` },
  { name: 'select-binary', build: (call) => `SELECT ${call} + 1 FROM t` },
  { name: 'select-nested', build: (call) => `SELECT a FROM t WHERE b = 1 AND ${call} = "x"` },
  { name: 'select-order', build: (call) => `SELECT a FROM t ORDER BY ${call}` },
]

// One CONVERT call, either the USING form or the type form, with random operand, target,
// spacing and casing.
function makeCall(): string {
  const fn = casify('CONVERT')
  const sepA = pick(SEPARATORS)
  const sepB = pick(SEPARATORS)
  if (rng() < 0.45) {
    const using = casify('USING')
    return `${fn}(${pick(OPERANDS)}${sepA}${using}${sepB}${pick(CHARSETS)})`
  }
  return `${fn}(${pick(OPERANDS)}${sepA},${sepB}${casify(pick(TARGETS))})`
}

// Fixed cases. Controls are supported calls that must hit the fast path.
const CONTROLS = [
  'SELECT CONVERT(42.5, SIGNED) AS c FROM t',
  "SELECT CONVERT('abc' USING utf8mb4) AS c FROM t",
  'SELECT CONVERT(x, CHAR(5)) AS c FROM t',
  'SELECT CONVERT(x, DECIMAL(5,1)) AS c FROM t',
  'SELECT CONVERT(x + 1, SIGNED) AS c FROM t',
  'SELECT CONVERT(x USING latin1) c FROM t',
  // COLLATE inside the CONVERT operand: the proc probe must consume column_ref's `COLLATE <name>`
  // suffix so the function name is not registered as a phantom column (metadata compared in check()).
  'SELECT CONVERT(COUNT(x COLLATE utf8mb4_bin) USING utf8mb4) AS c FROM t',
  "SELECT CONVERT(CONCAT(x COLLATE utf8mb4_bin, 'a') + z USING utf8mb4) AS c FROM t",
]
// Controls that must take the fast path.
const REQUIRED_CONTROLS = [
  'SELECT CONVERT(42.5, SIGNED) AS c FROM t',
  'SELECT CONVERT(x, CHAR(5)) AS c FROM t',
  'SELECT CONVERT(x, DECIMAL(5,1)) AS c FROM t',
  'SELECT CONVERT(x + 1, SIGNED) AS c FROM t',
  'SELECT CONVERT(x USING latin1) c FROM t',
  'SELECT CONVERT(COUNT(x COLLATE utf8mb4_bin) USING utf8mb4) AS c FROM t',
  "SELECT CONVERT(CONCAT(x COLLATE utf8mb4_bin, 'a') + z USING utf8mb4) AS c FROM t",
]
// Near misses. The reference handles or rejects each one, and the fast path must not claim it wrongly.
const FIXED_BOUNDARY = [
  'SELECT CONVERT(x, CHAR(256)) FROM t',
  'SELECT CONVERT(x, DECIMAL(66)) FROM t',
  'SELECT CONVERT(x, DECIMAL(5,6)) FROM t',
  'SELECT CONVERT(x, DECIMAL(65,31)) FROM t',
  'SELECT CONVERT(x, DATETIME(7)) FROM t',
  'SELECT CONVERT(x, TIME(7)) FROM t',
  'SELECT CONVERT(x, FLOAT) FROM t',
  'SELECT CONVERT(x, DOUBLE(10)) FROM t',
  'SELECT CONVERT(x, BINARY(5)) FROM t',
  'SELECT CONVERT(x, SIGNED(3)) FROM t',
  'SELECT CONVERT(x, JSON(3)) FROM t',
  'SELECT CONVERT(x, CHAR CHARACTER SET utf8mb4) FROM t',
  'SELECT CONVERT(x, CHAR CHARSET utf8) FROM t',
  'SELECT CONVERT(x, UNSIGNED INTEGER) FROM t',
  'SELECT CONVERT(x, DOUBLE PRECISION) FROM t',
  'SELECT CONVERT(x, NULL) FROM t',
  'SELECT CONVERT(x AS CHAR) FROM t',
  'SELECT CONVERT(x) FROM t',
  'SELECT CONVERT() FROM t',
  'SELECT CONVERT(x, CHAR, 5) FROM t',
  'SELECT CONVERT(a = 1, SIGNED) FROM t',
  'SELECT CONVERT(a, b) FROM t',
  "SELECT CONVERT(x USING) FROM t",
  "SELECT CONVERT(a = 1 USING latin1) FROM t",
  "SELECT CONVERT(CAST(x AS CHAR) USING latin1) FROM t",
  "SELECT CONVERT(x USING binary) FROM t",
  "SELECT CONVERT(x USING foo) FROM t",
  "SELECT CONVERT('a' 'b' USING utf8mb4) FROM t",
  "SELECT CONVERT(x COLLATE utf8mb4_bin USING utf8mb4) FROM t",
  'SELECT CONVERT(ABS(SUM(x COLLATE utf8mb4_bin)) USING utf8mb4) FROM t',
  'SELECT CONVERT(COUNT(x COLLATE BINARY) USING utf8mb4) FROM t',
  'SELECT CONVERT(x, SIGNED) OVER () FROM t',
  'SELECT CONVERT(x, SIGNED);',
  'SELECT CONVERT (x, SIGNED) FROM t',
  'SELECT convert(x, signed) FROM t',
  'SELECT CONVERT(x, CHAR(5) CHARACTER SET utf8mb4) FROM t',
  'SELECT CONVERT(x, CHAR(0)) FROM t',
  'SELECT CONVERT(x, DECIMAL(5)) FROM t',
]

const PER_CONTEXT = 420
const TOTAL_LIMIT = 2600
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
  const file = path.join(OUT.dir(), `b39-${String(number).padStart(3, '0')}.json`)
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
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0
process.exit(ok ? 0 : 1)
