import { referenceParser } from './nested-projection.mts'
// Subquery projection combinations, production 8 of the MySQL fast path (T15 subqueries family).
//
// The cross product covers projection operands (column, parenthesized column, a row of two
// columns, unary minus, a scalar call with an operator, an aggregate, CASE, and a plain operator
// expression) in four contexts: `expr IN (SELECT ...)`, `expr = (SELECT ...)`, a scalar
// `(SELECT ...)` in the select list, and `EXISTS (SELECT ...)`. Each context runs with one projected
// item and with two items, where the first or second item may be parenthesized. Malformed neighbors
// are included too.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must equal the baseline parse and astify exactly, with key order and
//     undefined-vs-missing preserved.
// Required controls must be handled by the fast path, so a decline that is too broad also fails.
//
// Mismatches are written to bench-results/mismatches/b62-NNN.json and replayed on the next run. The
// script exits 1 on any mismatch or missed control.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b62.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b62')

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
type ParserLike = { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const baseline = referenceParser(new Parser())
const candParser = new CandParser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const FAST_OPTS = { includeLocations: false }

// Key-order and undefined preserving encoder. JSON.stringify would drop undefined properties.
function encode(value: any): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  return `{${Object.keys(value).map((k) => `${JSON.stringify(k)}:${encode(value[k])}`).join(',')}}`
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (error: any) {
    return {
      ok: false,
      error: { name: error?.name, message: error?.message, location: error?.location, found: error?.found, expected: error?.expected },
    }
  }
}

const OPERANDS = [
  'a', '(a)', '(a,b)', '-a', 'ABS(a)+1', 'SUM(a)', 'CASE WHEN a THEN b END', 'a+(b)', '((a))',
]
const PAIRS = ['a, b', 'a, (b)', '(a), b', '(a), (b)', 'a, SUM(b)']

const CONTEXTS: Array<(items: string) => string> = [
  (items) => `SELECT x FROM u WHERE x IN (SELECT ${items} FROM t)`,
  (items) => `SELECT x FROM u WHERE x = (SELECT ${items} FROM t)`,
  (items) => `SELECT (SELECT ${items} FROM t)`,
  (items) => `SELECT x FROM u WHERE EXISTS (SELECT ${items} FROM t)`,
]

const inputs: string[] = []
for (const op of OPERANDS) {
  for (const ctx of CONTEXTS) inputs.push(ctx(op))
}
for (const pair of PAIRS) {
  for (const ctx of CONTEXTS) inputs.push(ctx(pair))
}
// Malformed neighbors and extra tokens. Each one must reach Peggy's rejection.
inputs.push(
  'SELECT x FROM u WHERE x IN (SELECT (a FROM t)',
  'SELECT x FROM u WHERE x IN (SELECT (a)) FROM t)',
  'SELECT x FROM u WHERE x IN (SELECT ((a) FROM t)',
  'SELECT x FROM u WHERE x IN (SELECT (a), FROM t)',
  'SELECT x FROM u WHERE x IN (SELECT (a,) FROM t)',
  'SELECT x FROM u WHERE x IN (SELECT (a) extra FROM t)',
  'SELECT (SELECT (a) FROM t',
  'SELECT (SELECT (a), FROM t)',
  'SELECT (SELECT (a) b FROM t)',
  'SELECT x FROM u WHERE EXISTS (SELECT (a) FROM t) extra',
  'SELECT x FROM u WHERE x IN (SELECT (a) FROM t) AND',
)

// Controls: these must reach the fast path. Declining them would be a regression.
const CONTROLS = [
  'SELECT x FROM u WHERE x IN (SELECT a FROM t)',
  'SELECT x FROM u WHERE x = (SELECT a FROM t)',
  'SELECT (SELECT a FROM t)',
  'SELECT x FROM u WHERE EXISTS (SELECT a FROM t)',
  'SELECT x FROM u WHERE x IN (SELECT -a FROM t)',
  'SELECT x FROM u WHERE x IN (SELECT ABS(a)+1 FROM t)',
  'SELECT x FROM u WHERE x = (SELECT ABS(a)+1 FROM t)',
]

type Problem = { sql: string, kind: string, detail: string }
const problems: Problem[] = []
let handled = 0
let declined = 0

function check(sql: string): void {
  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  const candParse = run(() => candParser.parse(sql, PARSE_OPTS))
  const candAstify = run(() => candParser.astify(sql, PARSE_OPTS))
  if (encode(candParse) !== encode(basParse)) problems.push({ sql, kind: 'parse', detail: 'candidate parse differs from baseline' })
  if (encode(candAstify) !== encode(basAstify)) problems.push({ sql, kind: 'astify', detail: 'candidate astify differs from baseline' })

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problems.push({ sql, kind: 'tryFast-threw', detail: String(fast.error.message) })
    return
  }
  const isHandled = fast.value !== UNSUPPORTED
  if (isHandled) handled += 1
  else declined += 1
  const baselineOk = basParse.ok && basAstify.ok
  if (!baselineOk && isHandled) {
    problems.push({ sql, kind: 'fast-handled-peggy-rejects', detail: 'tryFast returned a result for input Peggy rejects' })
  }
  if (baselineOk && isHandled) {
    if (encode(fast.value) !== encode(basParse.ok ? basParse.value : undefined)) {
      problems.push({ sql, kind: 'fast-parse-value', detail: 'tryFast result differs from baseline parse' })
    }
    const ast = (fast.value as { ast?: unknown }).ast
    const basAst = basAstify.ok ? basAstify.value : undefined
    if (encode(ast) !== encode(basAst)) {
      problems.push({ sql, kind: 'fast-astify-value', detail: 'tryFast ast differs from baseline astify' })
    }
  }
}

// Replay saved regressions first, so earlier failures stay visible.
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b62-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql)
}

console.log(`inputs: ${inputs.length}, saved regressions: ${saved.length}`)
for (const sql of inputs) check(sql)

let controlMisses = 0
for (const sql of CONTROLS) {
  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok || fast.value === UNSUPPORTED) {
    controlMisses += 1
    console.log(`control declined: ${sql}`)
  }
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b62-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${p.sql}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
