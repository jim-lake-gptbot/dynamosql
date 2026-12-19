import { referenceParser } from './nested-projection.mts'
// Function-argument combinations, production 9 of the MySQL fast path (T15 function-arguments family).
//
// The cross product covers function names (an ordinary scalar function, a second ordinary function,
// an aggregate, a window function that needs OVER, and a generic name with no special form) with
// argument shapes: a column, a parenthesized column, a two-element row, a doubly parenthesized
// column, unary minus, a scalar call with an operator, an aggregate, CASE, and a scalar subquery.
// Each combination runs bare, with OVER, and inside a comparison, plus malformed neighbors.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must equal the baseline parse and astify exactly, with key order and
//     undefined-vs-missing preserved.
// Required controls must be handled by the fast path, so a decline that is too broad also fails.
//
// Mismatches are written to bench-results/mismatches/b63-NNN.json and replayed on the next run. The
// script exits 1 on any mismatch or missed control.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b63.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b63')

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

const NAMES = ['CONCAT', 'ABS', 'ROW_NUMBER', 'SUM', 'LENGTH']
const SHAPES = [
  'a', '(a)', '(a,b)', '((a))', '-a', 'ABS(a)+1', 'SUM(a)', 'CASE WHEN a THEN b END', '(SELECT a FROM u)',
]

const inputs: string[] = []
for (const name of NAMES) {
  for (const shape of SHAPES) {
    inputs.push(`SELECT ${name}(${shape}) FROM t`)
    inputs.push(`SELECT ${name}(${shape}) OVER () FROM t`)
    inputs.push(`SELECT x FROM t WHERE ${name}(${shape}) > 0`)
    inputs.push(`SELECT ${name}(${shape}, b) FROM t`)
    inputs.push(`SELECT ${name}(b, ${shape}) FROM t`)
  }
}
// Malformed neighbors and extra tokens. Each one must reach Peggy's rejection.
inputs.push(
  'SELECT CONCAT((a,b) FROM t',
  'SELECT CONCAT(a,) FROM t',
  'SELECT CONCAT((a,b),) FROM t',
  'SELECT CONCAT(a b) FROM t',
  'SELECT CONCAT((a,b)) extra FROM t',
  'SELECT ABS((a,b)) OVER FROM t',
  'SELECT ROW_NUMBER((a,b)) OVER (partition by a) FROM t',
  'SELECT LENGTH((a,b)) > 1 FROM t',
  'SELECT CONCAT((a,b)), x FROM t',
)

// Controls: these must reach the fast path. Declining them would be a regression.
const CONTROLS = [
  'SELECT CONCAT(a, b) FROM t',
  'SELECT ABS(a) FROM t',
  'SELECT ABS(a)+1 FROM t',
  'SELECT SUM(a) FROM t',
  'SELECT LENGTH(a) FROM t',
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
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b63-\d+\.json$/.test(f)).sort()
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
    const file = path.join(OUT.dir(), `b63-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${p.sql}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
