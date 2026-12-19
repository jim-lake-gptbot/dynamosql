import { referenceParser } from './nested-projection.mts'
// Escaped column defaults and window partition or order keys. Generated inputs cover the control
// escapes (\b \f \n \r \t), other escapes, doubled quotes, raw backslashes and real control characters
// inside single- and double-quoted strings. Defaults run in CREATE TABLE and ALTER TABLE, bare,
// NOT NULL, COMMENT, and parenthesized forms. Window keys cover single-quoted, double-quoted,
// backtick and column keys in PARTITION BY and ORDER BY, with and without a SELECT-list column.
// Each input is compared with frozen Peggy, using parse and astify, with default and trimQuery:false
// options.
//
// For every input:
//   - a handled tryFast result must equal the baseline parse exactly, and its `ast` must equal the
//     baseline astify;
//   - tryFast must return UNSUPPORTED whenever the baseline throws;
//   - a success, a failure and the same success again on one candidate instance must give equal results.
// Controls: plain strings and plain column keys must stay handled, so a decline that is too broad fails.
//
// Mismatches are written to bench-results/mismatches/b74-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b74.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b74')

const FAST_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
interface ParserLike {
  parse(sql: string, opts?: unknown): unknown
  astify(sql: string, opts?: unknown): unknown
}
const { Parser: BaseParser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const baseline = referenceParser(new BaseParser())
const candidate = new CandParser()

const OPTION_SETS: { name: string, opts: Record<string, unknown> }[] = [
  { name: 'default', opts: { database: 'mysql' } },
  { name: 'notrim', opts: { database: 'mysql', trimQuery: false } },
]
const FAST_OPTS = { includeLocations: false }

// Key-order and undefined preserving encoder. JSON.stringify would drop undefined properties.
function encode(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).map((k) => `${JSON.stringify(k)}:${encode(obj[k])}`).join(',')}}`
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as { name?: unknown, message?: unknown, location?: unknown, found?: unknown, expected?: unknown }
    return { ok: false, error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected } }
  }
}

// String bodies between the quotes. Each one is wrapped in single quotes and in double quotes.
const ESCAPES = [
  '\\b', '\\f', '\\n', '\\r', '\\t', '\\0', '\\Z', '\\%', '\\_', '\\\\', "\\'", '\\"', '\\x', '\\q', '\\ ',
  '\\\n',
]
const BODIES: string[] = [
  ...ESCAPES.map((e) => `a${e}b`),
  "a''b", 'a""b', "a\\'b", 'a\\"b', 'a\\\\', '\\\\', "a'", 'a"', 'a\\', 'a\nb', 'a\tb', 'aéb',
]
const QUOTED: string[] = []
for (const body of BODIES) {
  QUOTED.push(`'${body}'`, `"${body}"`)
}

// Column default forms, each with a quoted value `v`.
const DEFAULT_FORMS: ((v: string) => string)[] = [
  (v) => `CREATE TABLE t (a TEXT DEFAULT ${v})`,
  (v) => `CREATE TABLE t (a TEXT DEFAULT ${v} NOT NULL)`,
  (v) => `CREATE TABLE t (a TEXT NOT NULL DEFAULT ${v})`,
  (v) => `CREATE TABLE t (a VARCHAR(8) DEFAULT ${v} COMMENT 'c')`,
  (v) => `CREATE TABLE t (a TEXT DEFAULT (${v}))`,
  (v) => `CREATE TABLE t (a TEXT DEFAULT ${v} COMMENT ${v})`,
  (v) => `ALTER TABLE t ADD a TEXT DEFAULT ${v}`,
  (v) => `ALTER TABLE t ADD COLUMN a TEXT DEFAULT ${v} AFTER b`,
  (v) => `ALTER TABLE t ADD a TEXT DEFAULT (${v}), ADD b INT`,
]

// Window keys and clauses.
const KEYS = ['"abc"', "'abc'", '`abc`', 'a', 't.a', '"a\\nb"', "'a\\nb'", '"x""y"', "'x''y'", '1', 'a + 1']
const CLAUSES = (k: string): string[] => [
  `PARTITION BY ${k}`,
  `PARTITION BY a, ${k}`,
  `PARTITION BY ${k} ORDER BY b`,
  `ORDER BY ${k}`,
  `ORDER BY ${k} DESC, c`,
  `PARTITION BY ${k} ORDER BY ${k} ROWS BETWEEN 1 PRECEDING AND CURRENT ROW`,
]
const WINDOW_SELECTS: ((c: string, k: string) => string)[] = [
  (c) => `SELECT SUM(x) OVER (${c}) FROM t`,
  (c, k) => `SELECT ${k}, SUM(x) OVER (${c}) FROM t`,
  (c) => `SELECT RANK() OVER (${c}) AS r FROM t WHERE b = 1`,
]

interface Section {
  name: string
  inputs: { sql: string, kind: string }[]
  controls: string[]
}

// ---- Section 1: escaped and quoted column defaults in CREATE TABLE and ALTER TABLE.
const defaults: Section = { name: 'defaults-generated', inputs: [], controls: [] }
for (const value of QUOTED) {
  for (const form of DEFAULT_FORMS) defaults.inputs.push({ sql: form(value), kind: 'default' })
}
// Near misses: unterminated strings, a lone backslash, a SELECT or row default, and COLLATE after a default.
for (const sql of [
  "CREATE TABLE t (a TEXT DEFAULT 'a\\'",
  "CREATE TABLE t (a TEXT DEFAULT 'a\\",
  'CREATE TABLE t (a TEXT DEFAULT "a\\"',
  "CREATE TABLE t (a TEXT DEFAULT 'a' 'b')",
  "CREATE TABLE t (a TEXT DEFAULT 'a\\nb' COLLATE utf8_bin)",
  "CREATE TABLE t (a TEXT DEFAULT ('a\\nb' COLLATE utf8_bin))",
  "CREATE TABLE t (a TEXT DEFAULT (SELECT 'a\\nb'))",
  "CREATE TABLE t (a TEXT DEFAULT ('a\\nb', 'c'))",
  "CREATE TABLE t (a TEXT DEFAULT 'a\\nb';)",
  "ALTER TABLE t ADD a TEXT DEFAULT 'a\\nb' FIRST, ADD b TEXT DEFAULT 'x\\ty'",
]) {
  defaults.inputs.push({ sql, kind: 'default-near-miss' })
}
// Controls: plain single- and double-quoted defaults must stay on the fast path.
for (const sql of [
  "CREATE TABLE t (a TEXT DEFAULT 'abc')",
  'CREATE TABLE t (a TEXT DEFAULT "abc")',
  "ALTER TABLE t ADD a TEXT DEFAULT 'abc'",
]) {
  defaults.controls.push(sql)
  defaults.inputs.push({ sql, kind: 'default-control' })
}

// ---- Section 2: OVER keys in PARTITION BY and ORDER BY.
const windows: Section = { name: 'windows-generated', inputs: [], controls: [] }
for (const key of KEYS) {
  for (const clause of CLAUSES(key)) {
    for (const select of WINDOW_SELECTS) windows.inputs.push({ sql: select(clause, key), kind: 'window' })
  }
}
for (const sql of [
  'SELECT SUM(x) OVER (PARTITION BY a ORDER BY b) FROM t',
  'SELECT SUM(x) OVER () FROM t',
  'SELECT SUM(x) OVER (PARTITION BY `a`) FROM t',
  'SELECT SUM(x) OVER (ORDER BY a DESC) FROM t',
]) {
  windows.controls.push(sql)
  windows.inputs.push({ sql, kind: 'window-control' })
}

const SECTIONS: Section[] = [defaults, windows]

interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []
let handled = 0
let declined = 0
let controlMisses = 0

function check(sql: string, kind: string): boolean {
  let baselineThrew = false
  for (const { opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const basRes = run(() => baseline[api](sql, opts))
      const candRes = run(() => candidate[api](sql, opts))
      if (!basRes.ok) baselineThrew = true
      if (encode(candRes) !== encode(basRes)) {
        problems.push({ sql, kind: `${api}-${opts.trimQuery === false ? 'notrim' : 'default'}`, detail: 'candidate public result differs from baseline' })
      }
    }
  }
  // Success, failure, then the same success again on one candidate instance: state must not leak.
  const first = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  run(() => candidate.parse('SELECT x FROM t WHERE a LIKE b =', OPTION_SETS[0].opts))
  const again = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  if (first !== again) problems.push({ sql, kind: 'reused-instance', detail: 'second parse after a failure differs' })

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problems.push({ sql, kind: 'tryFast-threw', detail: String((fast.error as { message?: unknown }).message) })
    return false
  }
  if (fast.value === UNSUPPORTED) {
    declined += 1
    return false
  }
  handled += 1
  if (baselineThrew) {
    problems.push({ sql, kind: 'fast-handled-peggy-rejects', detail: 'tryFast returned a result for input Peggy rejects' })
    return true
  }
  const basParse = run(() => baseline.parse(sql, OPTION_SETS[1].opts))
  const basAstify = run(() => baseline.astify(sql, OPTION_SETS[1].opts))
  if (encode(fast.value) !== encode(basParse.ok ? basParse.value : undefined)) {
    problems.push({ sql, kind: 'fast-parse-value', detail: 'tryFast result differs from baseline parse' })
  }
  const ast = (fast.value as { ast?: unknown }).ast
  if (encode(ast) !== encode(basAstify.ok ? basAstify.value : undefined)) {
    problems.push({ sql, kind: 'fast-astify-value', detail: 'tryFast ast differs from baseline astify' })
  }
  return true
}

const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b74-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}

for (const section of SECTIONS) {
  const handledHere = new Set<string>()
  let sectionHandled = 0
  for (const { sql, kind } of section.inputs) {
    if (check(sql, kind)) {
      sectionHandled += 1
      handledHere.add(sql)
    }
  }
  for (const control of section.controls) {
    if (!handledHere.has(control)) {
      controlMisses += 1
      console.log(`[${section.name}] control declined: ${JSON.stringify(control)}`)
    }
  }
  console.log(`[${section.name}] inputs: ${section.inputs.length}, handled: ${sectionHandled}`)
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b74-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
