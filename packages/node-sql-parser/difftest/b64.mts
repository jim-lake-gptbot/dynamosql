import { referenceParser } from './nested-projection.mts'
// Window frame bounds and PARTITION BY / ORDER BY key lists, the T15 window-frames and metadata family.
//
// The cross product covers ROWS and RANGE, PRECEDING and FOLLOWING, single bounds and BETWEEN, with
// integer bounds immediately below, at and above Number.MAX_SAFE_INTEGER (2^53 - 1), far above it,
// leading zeros and zero. Key lists cover a string literal, a column, a number, and mixed lists.
// Malformed neighbors are included. Each input also runs bare inside a comparison.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must equal the baseline parse and astify exactly, with key order and
//     undefined-vs-missing preserved.
// Controls must reach the fast path and must parse on the baseline.
//
// Mismatches are written to bench-results/mismatches/b64-NNN.json and replayed on the next run. The
// script exits 1 on any mismatch or missed control.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b64.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b64')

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

// Integer bounds around the safe limit. Peggy switches from number to bigint at 2^53 exactly.
const BOUNDS = [
  '0', '10', '9007199254740990', '9007199254740991', '9007199254740992', '9007199254740993',
  '18014398509481984', '99999999999999999999999', '0009007199254740992', '00000000000000000001',
]
const BETWEEN_BOUNDS = ['10', '9007199254740991', '9007199254740992', '0009007199254740992']
const UNITS = ['ROWS', 'RANGE']
const KEY_LISTS = [
  "'ab'", 'ab', '1', "b, 'ab'", "'ab', b", 'b',
]
const ORDER_KEYS = [
  'c', "'ab'", '1', "c, 'ab'", "'ab', c",
]

const inputs: string[] = []
for (const unit of UNITS) {
  for (const bound of BOUNDS) {
    inputs.push(`SELECT sum(x) over (order by y ${unit} ${bound} PRECEDING) FROM t`)
    inputs.push(`SELECT sum(x) over (order by y ${unit} ${bound} FOLLOWING) FROM t`)
    inputs.push(`SELECT x FROM t WHERE sum(x) over (order by y ${unit} ${bound} PRECEDING) > 0`)
  }
  for (const start of BETWEEN_BOUNDS) {
    for (const end of BETWEEN_BOUNDS) {
      inputs.push(`SELECT sum(x) over (order by y ${unit} BETWEEN ${start} PRECEDING AND ${end} FOLLOWING) FROM t`)
      inputs.push(`SELECT sum(x) over (order by y ${unit} BETWEEN ${start} PRECEDING AND ${end} PRECEDING) FROM t`)
    }
  }
  inputs.push(`SELECT sum(x) over (order by y ${unit} BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) FROM t`)
  inputs.push(`SELECT sum(x) over (order by y ${unit} BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) FROM t`)
  inputs.push(`SELECT sum(x) over (order by y ${unit} CURRENT ROW) FROM t`)
  inputs.push(`SELECT sum(x) over (order by y ${unit} UNBOUNDED PRECEDING) FROM t`)
}
for (const keys of KEY_LISTS) {
  inputs.push(`SELECT rank() over (partition by ${keys} order by c) FROM t`)
  inputs.push(`SELECT rank() over (partition by ${keys}) FROM t`)
  inputs.push(`SELECT x FROM t WHERE rank() over (partition by ${keys} order by c) > 0`)
}
for (const order of ORDER_KEYS) {
  inputs.push(`SELECT rank() over (partition by b order by ${order}) FROM t`)
  inputs.push(`SELECT sum(x) over (order by ${order} ROWS 10 PRECEDING) FROM t`)
}
for (const keys of KEY_LISTS) {
  for (const order of ORDER_KEYS) {
    inputs.push(`SELECT rank() over (partition by ${keys} order by ${order}) FROM t`)
  }
}
// Malformed neighbors and extra tokens. Each one must reach Peggy's rejection.
inputs.push(
  'SELECT sum(x) over (order by y ROWS 9007199254740992 PRECEDING FROM t',
  'SELECT sum(x) over (order by y ROWS 9007199254740992 PRECEDING AND 10 FOLLOWING) FROM t',
  'SELECT sum(x) over (order by y ROWS BETWEEN 10 PRECEDING) FROM t',
  'SELECT sum(x) over (order by y ROWS BETWEEN 9007199254740992 FOLLOWING AND 10 FOLLOWING) FROM t',
  'SELECT sum(x) over (order by y ROWS 9007199254740992 GROUPS) FROM t',
  'SELECT sum(x) over (order by y ROWS 1.5 PRECEDING) FROM t',
  'SELECT sum(x) over (order by y ROWS -1 PRECEDING) FROM t',
  "SELECT rank() over (partition by 'ab' order by) FROM t",
  "SELECT rank() over (partition by 'ab' b) FROM t",
  "SELECT rank() over (partition by 'ab' order by c FROM t",
  "SELECT rank() over (partition by ,'ab' order by c) FROM t",
)

// Controls: these must reach the fast path and must parse on the baseline.
const CONTROLS = [
  'SELECT sum(x) over (order by y ROWS 10 PRECEDING) FROM t',
  'SELECT sum(x) over (order by y RANGE BETWEEN 10 PRECEDING AND CURRENT ROW) FROM t',
  'SELECT rank() over (partition by b order by c) FROM t',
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
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b64-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql)
}

console.log(`inputs: ${inputs.length}, saved regressions: ${saved.length}`)
for (const sql of inputs) check(sql)

let controlMisses = 0
for (const sql of CONTROLS) {
  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  if (!basParse.ok) {
    controlMisses += 1
    console.log(`control rejected by baseline: ${sql}`)
    continue
  }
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
    const file = path.join(OUT.dir(), `b64-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${p.sql}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
