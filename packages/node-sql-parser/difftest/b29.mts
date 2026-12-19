import { referenceParser } from './nested-projection.mts'
// Generic function-call differential for increment B29 of the MySQL fast path.
//
// Names added to SIMPLE_FUNCTIONS (ADDED) and names left out on purpose (EXCLUDED, with the reason
// each one is out). Excluded names must still match the baseline, which means the fast path declines
// them. Every name runs through SELECT list, WHERE, ORDER BY, GROUP BY, HAVING, INSERT VALUES and
// UPDATE SET, with 0 to 4 arguments, nested calls, casing, whitespace and comments between the name
// and "(", and near misses (missing paren, trailing comma, bare name, NAME$, NAME1, NAME_, unclosed).
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the frozen
//     baseline (bench/baseline/mysql.mjs), including error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order and
//     undefined-vs-missing preserved.
// Every 4th input also runs success -> failure -> success on one candidate Parser instance, and checks
// that mutating a returned object does not change a later parse.
//
// Each mismatch is minimized and written to bench-results/mismatches/b29-NNN.json. The script exits 1 on
// any mismatch, when a required control misses the fast path, or when an added name never hits it.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b29.mts [--seed=N])

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'
import assert from 'node:assert/strict'
import { classifyTrimExtended, type TrimRuleExtended } from './trim-classifier.mts'
import type { ErrorSide, Side } from './ctas-empty-tail-classifier.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b29')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260418
if (!Number.isInteger(SEED)) {
  console.error(`invalid --seed: ${seedArg}`)
  process.exit(2)
}
console.log(`seed: ${SEED}`)

// Names added to SIMPLE_FUNCTIONS in this increment. Each one was probed against the baseline for the
// generic node shape: {type:'function', name:{name:[{type:'default', value:<spelling>}]}, args:{type:'expr_list'}, over:null}.
const ADDED = [
  'TIME', 'FORMAT_BYTES', 'STATEMENT_DIGEST_TEXT', 'TO_BASE64', 'QUOTE', 'SOUNDEX', 'YEARWEEK', 'MAKE_SET',
  'ADDTIME', 'FIND_IN_SET', 'FORMAT_PICO_TIME', 'MAKETIME', 'WEEKOFYEAR', 'INET_NTOA', 'WEEKDAY',
  'EXPORT_SET', 'JSON_SCHEMA_VALIDATION_REPORT', 'IS_UUID', 'MICROSECOND', 'NAME_CONST', 'TIMEDIFF',
  'GET_LOCK', 'RELEASE_LOCK', 'JSON_STORAGE_SIZE', 'FROM_BASE64', 'SUBTIME', 'JSON_STORAGE_FREE',
  'RANDOM_BYTES', 'BIN_TO_UUID', 'BIT_COUNT', 'UUID_TO_BIN', 'SUBSTR', 'TIMESTAMP', 'JSON_MERGE',
  'IS_FREE_LOCK', 'BENCHMARK', 'STATEMENT_DIGEST', 'PERIOD_ADD', 'CHARACTER_LENGTH', 'UNCOMPRESS',
  'AES_ENCRYPT', 'UUID_SHORT', 'BIT_LENGTH', 'AES_DECRYPT', 'OCTET_LENGTH', 'MID', 'SHA',
  'UNCOMPRESSED_LENGTH', 'PERIOD_DIFF', 'ANY_VALUE', 'IS_USED_LOCK', 'SYSDATE', 'COMPRESS', 'TO_SECONDS',
  'RELEASE_ALL_LOCKS',
]
// Already in SIMPLE_FUNCTIONS before this increment. They are tested as well, but are not counted as added.
const PRE_EXISTING = ['FIELD', 'ELT', 'INET_ATON', 'JSON_SCHEMA_VALID']

// Names left out, with the reason. Each one must still match the baseline (decline or equal).
const EXCLUDED: Record<string, string> = {
  TRIM: 'own Peggy rule', POSITION: 'own Peggy rule', CONVERT: 'own Peggy rule', EXTRACT: 'own Peggy rule',
  TIMESTAMPDIFF: 'own Peggy rule', TIMESTAMPADD: 'own Peggy rule (requires unit argument form)',
  JSON_VALUE: 'own Peggy rule (RETURNING and ON EMPTY forms)', GROUP_CONCAT: 'own Peggy rule',
  JSON_ARRAYAGG: 'aggregate form', JSON_OBJECTAGG: 'aggregate form', CAST: 'own Peggy rule', INTERVAL: 'keyword',
  DEFAULT: 'reserved word', EXISTS: 'reserved word', INSERT: 'reserved word', ROW: 'reserved word',
  SCHEMA: 'keyword form', USER: 'special form', VALUES: 'special form in ODKU and SET',
  SESSION_USER: 'special form, baseline uppercases the name', SYSTEM_USER: 'special form, baseline uppercases the name',
  ROW_NUMBER: 'window function', RANK: 'window function', DENSE_RANK: 'window function', LAG: 'window function',
  LEAD: 'window function', FIRST_VALUE: 'window function', LAST_VALUE: 'window function',
  NTH_VALUE: 'window function', NTILE: 'window function', PERCENT_RANK: 'window function',
  BIT_OR: 'aggregate', BIT_AND: 'aggregate', BIT_XOR: 'aggregate', VAR_POP: 'aggregate', VAR_SAMP: 'aggregate',
  STDDEV_POP: 'aggregate', STDDEV_SAMP: 'aggregate', STD: 'aggregate', STDDEV: 'aggregate', VARIANCE: 'aggregate',
  CURRENT_ROLE: 'CURRENT_* form', CURRENT_TIMESTAMP: 'CURRENT_* form', CURRENT_DATE: 'CURRENT_* form',
  CURRENT_USER: 'CURRENT_* form', CURRENT_TIME: 'CURRENT_* form', UTC_TIMESTAMP: 'UTC_* form',
  UTC_TIME: 'UTC_* form', UTC_DATE: 'UTC_* form', LOCALTIME: 'LOCALTIME* form', LOCALTIMESTAMP: 'LOCALTIME* form',
}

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

// TRIM correction (T1, T2, T3 from difftest/trim-classifier.mts). A baseline/candidate difference is
// accepted only when the classifier matches it. Every other difference is a problem.
const trimCorrectedSql = new Map<string, TrimRuleExtended>()
function toSide(outcome: Outcome): Side {
  return outcome.ok ? { ok: true } : { ok: false, err: outcome.error as unknown as ErrorSide }
}
function judge(sql: string, label: string, base: Outcome, cand: Outcome): Problem | null {
  const problem = compare(label, base, cand)
  if (problem === null) return null
  const rule = classifyTrimExtended(sql, toSide(base), toSide(cand))
  if (rule === null) return problem
  trimCorrectedSql.set(sql, rule)
  return null
}

// Self-check: differences the classifier must not accept. Each one is a single mutation of a real
// TRIM difference, or a non-TRIM statement with the same shape.
function selfCheckTrimJudge(): void {
  const okSide: Side = { ok: true }
  const errSide = (offset: number): Side => ({
    ok: false,
    err: {
      name: 'SyntaxError',
      message: 'x',
      location: { start: { offset, line: 1, column: offset + 1 }, end: { offset, line: 1, column: offset + 1 } },
      found: null,
      expected: [{ type: 'literal', text: ')' }],
    },
  })
  // Non-TRIM statement, accepted by the baseline and rejected by the candidate.
  assert.equal(classifyTrimExtended('SELECT ABS(, a) FROM t', okSide, errSide(8)), null, 'non-TRIM accept to reject')
  // Valid TRIM call, accepted by the baseline and rejected by the candidate.
  assert.equal(classifyTrimExtended('SELECT TRIM(a) FROM t', okSide, errSide(12)), null, 'valid TRIM accept to reject')
  // Candidate error before the TRIM( call.
  assert.equal(classifyTrimExtended('SELECT a, TRIM() (1) FROM t', errSide(20), errSide(3)), null, 'error before TRIM')
  // Baseline offset smaller than the candidate offset.
  assert.equal(classifyTrimExtended('SELECT TRIM() (1) FROM t', errSide(12), errSide(14)), null, 'baseline before candidate')
}
selfCheckTrimJudge()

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
  add(judge(sql, 'parse', basParse, candParse))
  add(judge(sql, 'astify', basAstify, candAstify))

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
    add(judge(sql, 'sequence-first', basParse, first))
    const suffixBase = run(() => baseline.parse(`${sql} FROM (`, PARSE_OPTS))
    const suffixCand = run(() => candParser.parse(`${sql} FROM (`, PARSE_OPTS))
    add(judge(sql, 'suffix-parse', suffixBase, suffixCand))
    const second = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-second', first, second))

    // Mutate a returned object, then parse again.
    const victim = run(() => candParser.parse(sql, PARSE_OPTS))
    if (victim.ok) mutateParseResult(victim.value)
    add(judge(sql, 'mutation-reparse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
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

const ALL_NAMES = [...ADDED, ...PRE_EXISTING, ...Object.keys(EXCLUDED)]
const ARGS = ['a', 'b.c', '1', "'x'", 'NULL', '-1', 'a + 1', 'CAST(a AS CHAR)', 'x IS NULL', '"y"', 'ABS(a)', 'CONCAT(a, b)']
const WS = ['', ' ', ' ', '  ', ' /* c */', '/*c*/', '\n', ' -- x\n', '\t']
const SEPARATORS = [' ', ' ', '  ', '\n', ' /* s */ ']

// A call: name, optional comment or spacing before "(", 0 to 4 arguments, optional trailing spacing.
function makeCall(name: string): string {
  const count = Math.floor(rng() * 5)
  const args: string[] = []
  for (let i = 0; i < count; i += 1) args.push(pick(ARGS))
  return `${casify(name)}${pick(WS)}(${args.join(pick([', ', ',', ' , ']))})`
}

// Near misses. Each one should decline or match the baseline, never be wrongly handled.
function makeNearMiss(name: string): string {
  const shape = pick(['no-close', 'trailing-comma', 'bare', 'dollar', 'digit', 'underscore', 'double-paren', 'missing-open', 'nested-open'])
  const n = casify(name)
  switch (shape) {
    case 'no-close': return `${n}(a`
    case 'trailing-comma': return `${n}(a,)`
    case 'bare': return n
    case 'dollar': return `${n}$(a)`
    case 'digit': return `${n}1(a)`
    case 'underscore': return `${n}_(a)`
    case 'double-paren': return `${n}()()`
    case 'missing-open': return `${n} a)`
    default: return `${n}((a)`
  }
}

// Contexts. CALL is the expression under test. Each template is a token list joined with random spacing.
const CONTEXTS: { name: string, build: (call: string) => string }[] = [
  { name: 'select-list', build: (c) => `SELECT ${c} FROM t` },
  { name: 'select-where', build: (c) => `SELECT a FROM t WHERE ${c} = 1` },
  { name: 'select-order', build: (c) => `SELECT a FROM t ORDER BY ${c}` },
  { name: 'select-group', build: (c) => `SELECT a FROM t GROUP BY ${c}` },
  { name: 'select-having', build: (c) => `SELECT a FROM t GROUP BY a HAVING ${c} = 1` },
  { name: 'insert-values', build: (c) => `INSERT INTO t (a) VALUES (${c})` },
  { name: 'update-set', build: (c) => `UPDATE t SET c = ${c} WHERE a = 1` },
]

// Fixed controls. Added names must hit the fast path on each of these forms.
const FIXED_FORMS = (n: string): string[] => [
  `SELECT ${n}()`, `SELECT ${n}(a)`, `SELECT ${n}(a, b)`, `SELECT ${n}(1, 'x', NULL)`,
  `select ${n.toLowerCase()}(a)`, `SELECT ${n} (a)`, `SELECT x FROM t WHERE ${n}(a) = 1`,
  `SELECT ${n}(a) OVER () FROM t`,
]

const TOTAL_LIMIT = 6000
const PER_NAME_GENERATED = 40
const inputs = new Map<string, string>() // sql -> context label
for (const name of [...ADDED, ...PRE_EXISTING]) {
  for (const sql of FIXED_FORMS(name)) inputs.set(sql, `fixed:${name}`)
}
for (const name of Object.keys(EXCLUDED)) {
  for (const sql of FIXED_FORMS(name)) if (!inputs.has(sql)) inputs.set(sql, `fixed:${name}`)
}
const fixedCount = inputs.size

for (const name of ALL_NAMES) {
  let added = 0
  for (let attempt = 0; added < PER_NAME_GENERATED && attempt < PER_NAME_GENERATED * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const ctx = pick(CONTEXTS)
    const call = rng() < 0.2 ? makeNearMiss(name) : makeCall(name)
    // Some inputs nest a generic call from the added list inside another call.
    const nested = rng() < 0.15 ? `${casify(pick(ALL_NAMES))}(${makeCall(name)})` : call
    const sql = ctx.build(nested)
    if (inputs.has(sql)) continue
    inputs.set(sql, `${ctx.name}:${name}`)
    added += 1
  }
}

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const hitsByName = new Map<string, number>()
let totalHits = 0
let deepChecked = 0
let index = 0
for (const [sql, label] of inputs) {
  const deep = index % 4 === 0
  index += 1
  if (deep) deepChecked += 1
  const { problems, fastHit } = check(sql, deep)
  if (fastHit) {
    totalHits += 1
    const name = ALL_NAMES.find((n) => new RegExp(`\\b${n}\\b`, 'i').test(sql))
    if (name) hitsByName.set(name, (hitsByName.get(name) ?? 0) + 1)
  }
  if (problems.length > 0) failures.push({ sql, context: label, problems })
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
  const file = path.join(OUT.dir(), `b29-${String(number).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

// Every added name must reach the fast path on a plain call, or the addition does nothing.
const unhitAdded = [...ADDED, ...PRE_EXISTING].filter((name) => !FIXED_FORMS(name).slice(0, 2).every((sql) => check(sql, false).fastHit))
const excludedHit = Object.keys(EXCLUDED).filter((name) => {
  return FIXED_FORMS(name).some((sql) => check(sql, false).fastHit)
})

console.log(`inputs:              ${inputs.size} (fixed ${fixedCount}, generated ${inputs.size - fixedCount})`)
console.log(`names:               ${ADDED.length} added, ${Object.keys(EXCLUDED).length} excluded`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log(`total fast hits:     ${totalHits}`)
const trimCounts = { T1: 0, T2: 0, T3: 0 }
for (const rule of trimCorrectedSql.values()) trimCounts[rule] += 1
console.log(`corrected: ${trimCorrectedSql.size} (T1 ${trimCounts.T1}, T2 ${trimCounts.T2}, T3 ${trimCounts.T3})`)
console.log(`mismatching inputs:  ${failures.length}`)
console.log(`distinct minimized:  ${minimizedSeen.size}`)
for (const failure of failures.slice(0, 20)) {
  const first = failure.problems[0]
  console.log(`FAIL seed=${SEED} context=${failure.context} ${first.kind} at ${first.detail}`)
  console.log(`  sql: ${JSON.stringify(failure.sql)}`)
}
for (const file of writtenFiles) console.log(`wrote ${file}`)
if (unhitAdded.length > 0) console.log(`added names with no fast hit on a plain call: ${JSON.stringify(unhitAdded)}`)
console.log(`excluded names that hit the fast path on a fixed form: ${JSON.stringify(excludedHit)}`)
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && unhitAdded.length === 0 && totalHits > 0
process.exit(ok ? 0 : 1)
