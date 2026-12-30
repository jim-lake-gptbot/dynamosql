// CONVERT combinations, production 7 of the MySQL fast path (T15 CONVERT family).
//
// The cross product covers operands (column, parenthesized column, unary minus, scalar calls, an
// aggregate, CASE, strings, NULL, integers and decimals) with the two CONVERT forms: the type form
// `CONVERT(op, type)` and the charset form `CONVERT(op USING cs)`. Each is run bare, with OVER, and
// inside a comparison, plus malformed neighbors.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must equal the baseline parse and astify exactly, with key order and
//     undefined-vs-missing preserved.
// Required controls must be handled by the fast path, so a decline that is too broad also fails.
//
// Mismatches are written to bench-results/mismatches/b61-NNN.json and replayed on the next run. The
// script exits 1 on any mismatch or missed control.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b61.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b61')

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
type ParserLike = { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const baseline = new Parser()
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
  'a', '(a)', '-a', 'ABS(a)+1', 'a+1', 'ABS(a)', 'SUM(a)', 'CASE WHEN a THEN b END', "'x'", 'NULL', '1', '1.5', 'a->>\'$.k\'',
]
const TYPES = ['CHAR', 'SIGNED', 'UNSIGNED', 'DATE', 'DECIMAL(10,2)', 'CHAR(10)', 'TIME(3)', 'JSON', 'DOUBLE']
const CHARSETS = ['utf8mb4', 'binary']

const inputs: string[] = []
for (const op of OPERANDS) {
  for (const t of TYPES) {
    inputs.push(`SELECT CONVERT(${op}, ${t}) FROM t`)
    inputs.push(`SELECT CONVERT(${op}, ${t}) OVER () FROM t`)
    inputs.push(`SELECT CONVERT(${op}, ${t}) = 1 FROM t`)
    inputs.push(`SELECT x FROM t WHERE CONVERT(${op}, ${t}) > 0`)
  }
  for (const cs of CHARSETS) {
    inputs.push(`SELECT CONVERT(${op} USING ${cs}) FROM t`)
    inputs.push(`SELECT CONVERT(${op} USING ${cs}) OVER () FROM t`)
  }
}
// Malformed neighbors and extra tokens. Each one must reach Peggy's rejection.
inputs.push(
  'SELECT CONVERT(a CHAR) FROM t',
  'SELECT CONVERT(a, ) FROM t',
  'SELECT CONVERT(a, CHAR FROM t',
  'SELECT CONVERT(a, CHAR) extra FROM t',
  'SELECT CONVERT(a USING) FROM t',
  'SELECT CONVERT(a USING utf8mb4, CHAR) FROM t',
  'SELECT CONVERT(a, CHAR(256)) FROM t',
  'SELECT CONVERT(a, DECIMAL(66,2)) FROM t',
  'SELECT CONVERT(a, TIME(7)) FROM t',
  'SELECT CONVERT(a, INT) FROM t',
  'SELECT CONVERT(a, CHAR(10)) OVER () FROM t',
  'SELECT CONVERT(a, DATE(10)) FROM t',
)

// COLLATE suffix regression cases for the probeConvertProcEntries fix: `CONVERT(<fn>(x COLLATE
// <name>) <tail> USING cs)` must not register the function name as a phantom column entry, because
// column_ref consumes the `COLLATE <name>` suffix after the column name. The matrix covers nine
// built-ins with both tails; the rest adds a qualified name, a backticked column, nested calls,
// multiple arguments, a nonreserved function name, string arguments and malformed suffixes. Every
// one runs through check() below, so parse and astify (including the full column list and error
// shape) must equal the baseline. COLLATE_FAST additionally requires a fast-path hit and stable
// results on a reused Parser instance, so a silent fallback to Peggy cannot hide a regression.
const COLLATE_FNS = ['COUNT', 'SUM', 'COALESCE', 'ABS', 'CONCAT', 'MAX', 'LOWER', 'ROUND', 'LENGTH']
const COLLATE_FAST = [
  ...COLLATE_FNS.flatMap((fn) => [
    `SELECT CONVERT(${fn}(x COLLATE utf8mb4_bin) USING utf8mb4) FROM t`,
    `SELECT CONVERT(${fn}(x COLLATE utf8mb4_bin) + z USING utf8mb4) FROM t`,
  ]),
  'SELECT CONVERT(t.x COLLATE utf8mb4_bin USING utf8mb4) FROM t',
  'SELECT CONVERT(COUNT(t.x COLLATE utf8mb4_bin) USING utf8mb4) FROM t',
  'SELECT CONVERT(`x` COLLATE utf8mb4_bin USING utf8mb4) FROM t',
  'SELECT CONVERT(ABS(`x` COLLATE utf8mb4_bin) USING utf8mb4) FROM t',
  'SELECT CONVERT(ABS(SUM(x COLLATE utf8mb4_bin)) USING utf8mb4) FROM t',
  "SELECT CONVERT(CONCAT(x COLLATE utf8mb4_bin, 'a') USING utf8mb4) FROM t",
  "SELECT CONVERT(CONCAT('a', x COLLATE utf8mb4_bin) USING utf8mb4) FROM t",
  'SELECT CONVERT(ROUND(x COLLATE utf8mb4_bin, 2) USING utf8mb4) FROM t',
  "SELECT CONVERT(GREATEST(x COLLATE utf8mb4_bin, 'a') USING utf8mb4) FROM t",
  'SELECT CONVERT(FOO(x COLLATE utf8mb4_bin) USING utf8mb4) FROM t',
  'SELECT CONVERT(COUNT(x COLLATE utf8mb4) USING utf8mb4) FROM t',
]
// Malformed COLLATE suffixes. MySQL rejects every one of them (syntax error or unknown collation).
// The candidate must behave exactly like the baseline, whichever way that goes.
const COLLATE_MALFORMED = [
  'SELECT CONVERT(x COLLATE) USING utf8mb4 FROM t',
  'SELECT CONVERT(COUNT(x COLLATE) USING utf8mb4) FROM t',
  'SELECT CONVERT(COUNT(x COLLATE BINARY) USING utf8mb4) FROM t',
  'SELECT CONVERT(COUNT(x COLLATE 5) USING utf8mb4) FROM t',
]
for (const sql of [...COLLATE_FAST, ...COLLATE_MALFORMED]) inputs.push(sql)

// Controls: these must reach the fast path. Declining them would be a regression.
const CONTROLS = [
  'SELECT CONVERT(a, CHAR) FROM t',
  'SELECT CONVERT(a, SIGNED) FROM t',
  "SELECT CONVERT('x' USING utf8mb4) FROM t",
  'SELECT CONVERT(NULL, SIGNED) FROM t',
  'SELECT CONVERT(1, DECIMAL(10,2)) FROM t',
  'SELECT CONVERT(a USING utf8mb4) FROM t',
  'SELECT CONVERT(COUNT(x COLLATE utf8mb4_bin) USING utf8mb4) FROM t',
  'SELECT CONVERT(ABS(SUM(x COLLATE utf8mb4_bin)) USING utf8mb4) FROM t',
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
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b61-\d+\.json$/.test(f)).sort()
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

// Native-path and reuse checks for the COLLATE cases. Each COLLATE_FAST statement must be handled
// by the fast path (a decline would let Peggy answer it and hide a metadata regression), and
// parsing the same statement twice on the shared candidate instance must give identical results,
// so speculative probe state cannot leak between calls.
let collateMisses = 0
for (const sql of COLLATE_FAST) {
  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok || fast.value === UNSUPPORTED) {
    collateMisses += 1
    problems.push({ sql, kind: 'collate-fast-miss', detail: 'not handled by the fast path' })
    continue
  }
  const first = run(() => candParser.parse(sql, PARSE_OPTS))
  const second = run(() => candParser.parse(sql, PARSE_OPTS))
  if (encode(first) !== encode(second)) {
    collateMisses += 1
    problems.push({ sql, kind: 'collate-reuse', detail: 'result differs between two parses on one instance' })
  }
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b61-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${p.sql}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}, collate misses: ${collateMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
