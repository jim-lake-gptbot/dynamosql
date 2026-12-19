import { referenceParser } from './nested-projection.mts'
// Differential check for increment B42 of the MySQL fast path.
//
// Part 1 (words): DIV- and MOD-prefixed words in operand, operator, alias, table, column, SET
// target, SHOW, USE and CREATE positions. Suffixes mix letters, `_`, digits and `$`, with mixed
// casing. Peggy splits such a word only where an operator can follow an operand, so the fast
// path must agree with the baseline in every position.
//
// Part 2 (strings): single-quoted and double-quoted texts with random non-ASCII, emoji, control
// and backslash-escape content, in SELECT lists, WHERE comparisons, LIKE patterns, INSERT VALUES,
// UPDATE SET, function arguments and COLLATE, including adjacent runs and both quote kinds.
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the
//     frozen baseline (bench/baseline/mysql.mjs), including error name, message, location,
//     found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order
//     and undefined-vs-missing preserved.
// On every 4th input (a deterministic sample), it also runs success -> failure -> success on one
// candidate Parser instance, and checks that mutating a returned object does not change a later parse.
//
// Mismatches are minimized and written to bench-results/mismatches/b42-NNN.json. The script exits 1 on
// any mismatch, when a required control does not hit the fast path, or when either part has no fast hits.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b42.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b42')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260419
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

// ---------- Part 1: DIV- and MOD-prefixed words ----------

const PREFIXES = ['DIV', 'MOD']
const SUFFIX_CHARS = 'abcdefgxyzABCXYZ_0123456789$'
function makeWord(): string {
  const prefix = pick(PREFIXES)
  const len = 1 + Math.floor(rng() * 6)
  let suffix = ''
  for (let i = 0; i < len; i += 1) suffix += SUFFIX_CHARS[Math.floor(rng() * SUFFIX_CHARS.length)]
  if (rng() < 0.15) suffix = suffix.replace(/^[a-zA-Z_]/, pick(['1', '$']))
  return casify(prefix + suffix)
}
const OPERANDS_BEFORE = [
  'a', 'id', 'x.y', '1', '1.5', '`a`', '"x"', "'x'", 'TRUE', 'FALSE', 'NULL', 'CURRENT_DATE',
  'CURRENT_TIMESTAMP', 'CASE WHEN 1 THEN 2 END', '(a)', '@v', 'b', 'NOT a', '0x41', "X'41'",
]
const WORD_CONTEXTS: { name: string, make: () => string }[] = [
  { name: 'operand-op', make: () => `SELECT ${pick(OPERANDS_BEFORE)} ${makeWord()} ${pick(['b', '2', '`c`', "'y'", '"z"'])} FROM t` },
  { name: 'operand-op-where', make: () => `SELECT a FROM t WHERE ${pick(['x', '1', "'s'", 'b'])} = 1 AND ${pick(['x', '1', "'s'", 'b'])} ${makeWord()} ${pick(['2', 'y'])} = 3` },
  { name: 'alias-after-column', make: () => `SELECT ${pick(['a', 'b.c', '`a`'])} ${makeWord()} FROM t` },
  { name: 'alias-after-literal', make: () => `SELECT ${pick(["'x'", '1', 'NULL', 'TRUE'])} ${makeWord()} FROM t` },
  { name: 'table-name', make: () => `SELECT a FROM ${makeWord()}` },
  { name: 'table-alias', make: () => `SELECT a FROM t ${makeWord()}` },
  { name: 'column-name', make: () => `SELECT ${makeWord()} FROM t` },
  { name: 'set-target', make: () => `UPDATE t SET ${makeWord()} = 1 WHERE b = 2` },
  { name: 'show-columns', make: () => `SHOW COLUMNS FROM ${makeWord()}` },
  { name: 'use-db', make: () => `USE ${makeWord()}` },
  { name: 'create-table', make: () => `CREATE TEMPORARY TABLE ${makeWord()} (a int)` },
  { name: 'insert-column', make: () => `INSERT INTO t (${makeWord()}) VALUES (1)` },
  { name: 'order-by-after-column', make: () => `SELECT a FROM t ORDER BY a ${makeWord()}` },
]

// ---------- Part 2: strings with non-ASCII, emoji and escape content ----------

// Pieces of a string body. A piece holding the quote character gets it doubled by quoteBody.
const BODY_PIECES = [
  'a', 'b', 'x', ' ', 'dis%', '_', 'é', 'ß', '中', '😀', ' ', ' ', '\u0001', '\t', '\n', '\r',
  '\\n', '\\t', '\\r', '\\b', '\\f', '\\0', '\\Z', '\\%', '\\_', '\\\\', "\\'", '\\"', '\\q', '\\é', '\\😀', '\\',
  "'", '"',
]
function quoteBody(parts: string[], quote: string): string {
  return parts.map((piece) => piece.split(quote).join(quote + quote)).join('')
}
function makeLiteral(): string {
  const quote = pick(["'", '"'])
  const n = 1 + Math.floor(rng() * 4)
  const parts: string[] = []
  for (let i = 0; i < n; i += 1) parts.push(pick(BODY_PIECES))
  return quote + quoteBody(parts, quote) + quote
}
function makeStringOperand(): string {
  if (rng() < 0.15) return `${makeLiteral()} ${makeLiteral()}`
  return makeLiteral()
}
const STRING_CONTEXTS: { name: string, make: () => string }[] = [
  { name: 'str-select-list', make: () => `SELECT ${makeStringOperand()} FROM t` },
  { name: 'str-select-alias', make: () => `SELECT a, ${makeStringOperand()} AS r FROM t` },
  { name: 'str-where-eq', make: () => `SELECT a FROM t WHERE b = ${makeStringOperand()}` },
  { name: 'str-where-ne', make: () => `SELECT a FROM t WHERE ${makeStringOperand()} <> b` },
  { name: 'str-like', make: () => `SELECT a FROM t WHERE b LIKE ${makeStringOperand()}` },
  { name: 'str-not-like', make: () => `SELECT a FROM t WHERE b NOT LIKE ${makeStringOperand()}` },
  { name: 'str-insert-values', make: () => `INSERT INTO t (a, b) VALUES (${makeStringOperand()}, 1)` },
  { name: 'str-update-set', make: () => `UPDATE t SET a = ${makeStringOperand()} WHERE b = 1` },
  { name: 'str-func-args', make: () => `SELECT CONCAT(${makeStringOperand()}, 'x') FROM t` },
  { name: 'str-func-upper', make: () => `SELECT UPPER(${makeStringOperand()}) FROM t` },
  { name: 'str-collate', make: () => `SELECT ${makeStringOperand()} COLLATE utf8mb4_bin FROM t` },
  { name: 'str-where-collate', make: () => `SELECT a FROM t WHERE b LIKE ${makeStringOperand()} COLLATE utf8mb4_bin` },
]

// ---------- Inputs ----------

// Required controls. Each must hit the fast path, so the run cannot pass with the fix disabled.
const REQUIRED_CONTROLS = [
  'SELECT div_x FROM t',
  'SELECT modx FROM t',
  'SELECT 1 + DIVx FROM t',
  'SELECT 1 + mod_a FROM t',
  'SELECT div_dec_int FROM t',
  'SELECT a FROM div_t',
  'SHOW COLUMNS FROM div_dec_int',
  'USE div_fields',
  'CREATE TEMPORARY TABLE div_dec_int (a int)',
  "SELECT 'é' FROM t",
  "SELECT '😀' FROM t",
  "SELECT 'a\\\\b' FROM t",
  "SELECT 'a\\nb' FROM t",
  'SELECT "é" FROM t',
  'SELECT "a\\\\b" FROM t',
  "SELECT 'a\\'b' FROM t",
]
const PER_PART = 2400
const inputs = new Map<string, { part: string, context: string }>()
for (const sql of REQUIRED_CONTROLS) inputs.set(sql, { part: 'control', context: 'control' })

function fill(part: string, contexts: { name: string, make: () => string }[]): void {
  const perContext = Math.floor(PER_PART / contexts.length)
  for (const ctx of contexts) {
    let added = 0
    for (let attempt = 0; added < perContext && attempt < perContext * 20; attempt += 1) {
      const sql = ctx.make()
      if (inputs.has(sql)) continue
      inputs.set(sql, { part, context: ctx.name })
      added += 1
    }
  }
}
fill('words', WORD_CONTEXTS)
fill('strings', STRING_CONTEXTS)

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
const partHits = new Map<string, number>()
let deepChecked = 0
let index = 0
for (const [sql, meta] of inputs) {
  const deep = index % 4 === 0
  index += 1
  if (deep) deepChecked += 1
  const { problems, fastHit } = check(sql, deep)
  const key = meta.context
  const stat = stats.get(key) ?? { total: 0, hits: 0 }
  stat.total += 1
  if (fastHit) {
    stat.hits += 1
    partHits.set(meta.part, (partHits.get(meta.part) ?? 0) + 1)
  }
  stats.set(key, stat)
  if (meta.part === 'control') controlHit.set(sql, fastHit)
  if (problems.length > 0) failures.push({ sql, context: key, problems })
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
  const file = path.join(OUT.dir(), `b42-${String(number).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

console.log(`inputs:              ${inputs.size}`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const [name, stat] of stats) {
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
const wordHits = partHits.get('words') ?? 0
const stringHits = partHits.get('strings') ?? 0
console.log(`part 1 (words) fast hits:   ${wordHits}`)
console.log(`part 2 (strings) fast hits: ${stringHits}`)
console.log('controls:')
for (const sql of REQUIRED_CONTROLS) console.log(`  ${controlHit.get(sql) ? 'hit ' : 'miss'} ${sql}`)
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
if (wordHits === 0) console.log('no fast hits in part 1 (words)')
if (stringHits === 0) console.log('no fast hits in part 2 (strings)')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && wordHits > 0 && stringHits > 0
process.exit(ok ? 0 : 1)
