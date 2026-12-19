import { referenceParser } from './nested-projection.mts'
// COLLATE differential check for increment B41 of the MySQL fast path.
//
// The COLLATE suffix is taken after a column reference, a single-quoted or double-quoted literal,
// and a LIKE pattern. Operands cover column refs (bare, qualified, quoted), single-quoted and
// double-quoted literals, adjacent literal runs, and a few forms the fast path declines (numbers,
// NULL, function calls, CAST, parentheses). Contexts cover SELECT list, WHERE, GROUP BY, ORDER BY,
// UPDATE SET and WHERE, DELETE WHERE, GROUP_CONCAT, COALESCE, comparisons and LIKE. Collation names
// cover bare names, uppercase names, names with digits or $, quoted or backticked names, `COLLATE =`,
// reserved words, numeric names, missing names, dotted names, chains, ESCAPE after COLLATE, and
// comments between tokens.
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
// difftest/regressions/b41-NNN.json. The script exits 1 on any mismatch, when a required
// control does not hit the fast path, when no input hits it at all, or when no input with a
// COLLATE suffix on a double-quoted literal or on a column ref hits it.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b41.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b41')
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

// Collation names. Most are bare words. The rest are near misses that Peggy rejects or treats
// differently, and the fast path must decline or match them.
const NAMES_BARE = ['utf8mb4_bin', 'utf8mb4_0900_ai_ci', 'ascii', 'latin1_swedish_ci', 'utf8mb4_bin$x', 'x_y']
const NAMES_ODD = [
  '`utf8mb4_bin`', "'utf8mb4_bin'", '"utf8mb4_bin"', 'binary', 'select', 'key', '1', 'utf8mb4_bin.x',
  'x.y', '=utf8mb4_bin', 'utf8mb4_bin COLLATE utf8mb4_bin', '', 'utf8mb4_bin ESCAPE "!"',
]
const TAIL_FORMS = [
  '', '', '', '', '', '', '', '',
  ' COLLATE {N}', ' COLLATE {N}', ' COLLATE {N}', ' COLLATE {N}',
  ' collate {N}', ' COLLATE = {N}', ' COLLATE {N} AS x', ' COLLATE {N} DESC', ' COLLATE {N} = 1',
  ' COLLATE {N} IS NULL', ' COLLATE {N} ESCAPE "!"', ' COLLATE {N} COLLATE {N}', ' COLLATE',
  ' /* c */ COLLATE {N}', ' COLLATE /* c */ {N}', ' -- c\n COLLATE {N}', ' COLLATE {N} -- c',
  ' AND b = 1', ' OR b = 1', ' = 1', ' IN (1)', ' LIKE "y"', ' BETWEEN 1 AND 2', ' x', ' AS y',
]
const TAIL_FORMS_ODD = ' COLLATE {O}'

function makeName(): string {
  if (rng() < 0.9) return casify(pick(NAMES_BARE))
  return pick(NAMES_ODD)
}

function makeTail(): string {
  if (rng() < 0.05) return TAIL_FORMS_ODD.replace('{O}', pick(NAMES_ODD))
  return pick(TAIL_FORMS).split('{N}').join(makeName())
}

// Operands with a COLLATE slot. Each text is the operand before any COLLATE suffix. The tail is
// added separately by the context.
const COLUMN_OPERANDS = ['a', 'id', 'a.id', 'd.t.a', 'order_id', '`a`', '"a"', 'b']
const LITERAL_OPERANDS = [
  "'x'", "''", "'a''b'", "'dis%'", "'a\\nb'", "'x' 'y'", "'x' \"y\"", '"x"', '""', '"x""y"', '"dis%"',
  '"a\\"b"', '"x" "y"', '"a\'b"',
]
const OTHER_OPERANDS = ['1', 'NULL', '(a)', 'a + 1', 'CAST(a AS CHAR)', 'LOWER(a)', '-a', 'NOT a']

function makeOperand(): string {
  const roll = rng()
  if (roll < 0.45) return casify(pick(COLUMN_OPERANDS))
  if (roll < 0.9) return pick(LITERAL_OPERANDS)
  return pick(OTHER_OPERANDS)
}

// Contexts. OPERAND is the operand and TAIL is added after it.
const OPERAND = '\u0001O'
const TAIL = '\u0001T'
const CONTEXTS: { name: string, template: string }[] = [
  { name: 'select-list', template: `SELECT ${OPERAND}${TAIL} FROM t` },
  { name: 'select-list-alias', template: `SELECT a, ${OPERAND}${TAIL} AS r FROM t` },
  { name: 'select-where', template: `SELECT a FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'select-where-eq', template: `SELECT a FROM t WHERE ${OPERAND}${TAIL} = 'x'` },
  { name: 'select-where-like', template: `SELECT a FROM t WHERE id LIKE ${OPERAND}${TAIL}` },
  { name: 'select-where-not-like', template: `SELECT a FROM t WHERE id NOT LIKE ${OPERAND}${TAIL}` },
  { name: 'group-by', template: `SELECT a FROM t GROUP BY ${OPERAND}${TAIL}` },
  { name: 'order-by', template: `SELECT a FROM t ORDER BY ${OPERAND}${TAIL}` },
  { name: 'update-set', template: `UPDATE t SET a = ${OPERAND}${TAIL} WHERE b = 1` },
  { name: 'update-where', template: `UPDATE t SET a = 1 WHERE ${OPERAND}${TAIL} = 'x'` },
  { name: 'delete-where', template: `DELETE FROM t WHERE ${OPERAND}${TAIL} = 'x'` },
  { name: 'group-concat', template: `SELECT GROUP_CONCAT(${OPERAND}${TAIL}) FROM t` },
  { name: 'coalesce', template: `SELECT COALESCE(${OPERAND}${TAIL}, 'x') FROM t` },
]

// Fixed inputs. CONTROLS are supported forms that must hit the fast path, so the rest of the run
// cannot pass with the COLLATE path disabled.
const REQUIRED_CONTROLS = [
  'SELECT a COLLATE utf8mb4_bin FROM t',
  "SELECT 'x' COLLATE utf8mb4_bin FROM t",
  'SELECT "x" COLLATE utf8mb4_bin FROM t',
  'SELECT a FROM t WHERE id LIKE "x%" COLLATE utf8mb4_bin',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin = "x"',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  "SELECT a FROM t WHERE id LIKE 'x%' COLLATE utf8mb4_bin",
  'SELECT a FROM t WHERE a COLLATE ascii = 1',
  'SELECT a COLLATE utf8mb4_bin AS r FROM t',
  'SELECT a FROM t ORDER BY a COLLATE utf8mb4_bin DESC',
  'SELECT a FROM t GROUP BY a COLLATE utf8mb4_bin',
  'UPDATE t SET a = "x" COLLATE utf8mb4_bin WHERE b = 1',
  'DELETE FROM t WHERE a COLLATE utf8mb4_bin = 1',
  'SELECT GROUP_CONCAT(a COLLATE utf8mb4_bin) FROM t',
  'SELECT t.a COLLATE utf8mb4_bin FROM t',
  'SELECT d.t.a COLLATE utf8mb4_bin FROM d.t',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin = "x" AND b = 1',
]
const FIXED_BOUNDARY = [
  'SELECT a COLLATE binary FROM t',
  'SELECT a COLLATE select FROM t',
  'SELECT a COLLATE key FROM t',
  'SELECT a COLLATE `utf8mb4_bin` FROM t',
  "SELECT a COLLATE 'utf8mb4_bin' FROM t",
  'SELECT a COLLATE "utf8mb4_bin" FROM t',
  'SELECT a COLLATE = utf8mb4_bin FROM t',
  'SELECT a COLLATE 1 FROM t',
  'SELECT a COLLATE FROM t',
  'SELECT a COLLATE utf8mb4_bin COLLATE utf8mb4_bin FROM t',
  'SELECT a COLLATE x.y FROM t',
  'SELECT a COLLATE utf8mb4_bin.x FROM t',
  'SELECT a COLLATE utf8mb4_bin$x FROM t',
  'SELECT a COLLATE UTF8MB4_BIN AS "r" FROM t',
  'SELECT a COLLATE utf8mb4_bin AS "r" FROM t',
  'SELECT "x" COLLATE utf8mb4_bin "y" FROM t',
  'SELECT "x" "y" COLLATE utf8mb4_bin FROM t',
  "SELECT 'x' 'y' COLLATE utf8mb4_bin FROM t",
  "SELECT 'x' \"y\" COLLATE utf8mb4_bin FROM t",
  'SELECT "x" COLLATE utf8mb4_bin ESCAPE "!" FROM t',
  "SELECT 'x' COLLATE utf8mb4_bin = 1 FROM t",
  'SELECT 1 COLLATE utf8mb4_bin FROM t',
  'SELECT NULL COLLATE utf8mb4_bin FROM t',
  'SELECT (a) COLLATE utf8mb4_bin FROM t',
  'SELECT CAST(a AS CHAR) COLLATE utf8mb4_bin FROM t',
  'SELECT LOWER(a) COLLATE utf8mb4_bin FROM t',
  'SELECT a FROM t WHERE id LIKE "x%" COLLATE utf8mb4_bin ESCAPE "!"',
  "SELECT a FROM t WHERE id LIKE 'x%' COLLATE utf8mb4_bin ESCAPE '!'",
  'SELECT a FROM t WHERE id LIKE "x%" COLLATE = utf8mb4_bin',
  'SELECT a FROM t WHERE id LIKE "x%" COLLATE utf8mb4_bin COLLATE utf8mb4_bin',
  'SELECT a FROM t WHERE id LIKE "x%" COLLATE',
  'SELECT a FROM t WHERE id LIKE "x%" "y" COLLATE utf8mb4_bin',
  'SELECT a FROM t WHERE id LIKE "x%" COLLATE utf8mb4_bin AS y',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin IS NULL',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin IN (1, 2)',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin BETWEEN 1 AND 2',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin || "x"',
  'SELECT a FROM t WHERE -a COLLATE utf8mb4_bin = 1',
  'SELECT a FROM t WHERE NOT a COLLATE utf8mb4_bin',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin;',
  'SELECT a FROM t WHERE a COLLATE utf8mb4_bin/*c*/',
  'SELECT a COLLATE utf8mb4_bin',
  'select a collate utf8mb4_bin from t',
]

const PER_CONTEXT = 340
const TOTAL_LIMIT = 4500
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const ctx of CONTEXTS) {
  let added = 0
  for (let attempt = 0; added < PER_CONTEXT && attempt < PER_CONTEXT * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const sql = ctx.template.replace(OPERAND, makeOperand()).replace(TAIL, makeTail())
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
let dqCollateHits = 0
let colCollateHits = 0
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
    if (/"[^"]*"\s+COLLATE\s+\S/i.test(sql) && !/COLLATE\s*=/i.test(sql)) dqCollateHits += 1
    if (/\b[a-z_.`]+\s+COLLATE\s+[A-Za-z_]/i.test(sql)) colCollateHits += 1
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
  const file = path.join(OUT.dir(), `b41-${String(number).padStart(3, '0')}.json`)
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
console.log(`double-quoted COLLATE fast hits: ${dqCollateHits}`)
console.log(`column-ref COLLATE fast hits:    ${colCollateHits}`)
if (dqCollateHits === 0) console.log('no fast hits on a double-quoted literal with COLLATE')
if (colCollateHits === 0) console.log('no fast hits on a column ref with COLLATE')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  dqCollateHits > 0 && colCollateHits > 0
process.exit(ok ? 0 : 1)
