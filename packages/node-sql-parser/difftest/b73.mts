import { referenceParser } from './nested-projection.mts'
// LIKE and NOT LIKE with a literal-looking or operator-adjacent right operand. Generated inputs cover
// numbers, signed numbers, hex and bit literals, typed literals, strings, columns, functions and
// adjacent operators (+ - * / DIV MOD || & | ^), COLLATE, ESCAPE and AND, OR, in SELECT, WHERE,
// UPDATE and DELETE. Each input is compared with frozen Peggy, using parse and astify, with default
// and trimQuery:false options.
//
// For every input:
//   - a handled tryFast result must equal the baseline parse exactly, and its `ast` must equal the
//     baseline astify;
//   - tryFast must return UNSUPPORTED whenever the baseline throws;
//   - a success, a failure and the same success again on one candidate instance must give equal results.
// Controls: ordinary identifier, string, function and column patterns must stay handled, so a decline
// that is too broad fails.
//
// Mismatches are written to bench-results/mismatches/b73-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b73.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b73')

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
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const baseline = referenceParser(orCorrected(new BaseParser()))
assertOrAdapter(new BaseParser(), { database: 'mysql' })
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

// Right operands. The first group is literal-looking, the second is identifiers, functions and NULL.
const OPERANDS = [
  '1', '1.5', '-1', '+1', '0b01', '0b1010', '0x41', "X'41'", "b'01'", 'TRUE', 'NULL',
  "DATE '2020-03-01'", "'abc'", '"abc"', 'b', 'CONCAT(b, \'%\')', '(a)',
]
const OPERATORS = ['LIKE', 'NOT LIKE']
// Tails that follow the operand. They are adjacent operators, COLLATE, ESCAPE and boolean joins.
const TAILS = [
  '', ' + 1', ' - b', ' * 2', ' / 2', ' DIV 2', ' MOD 2', ' || b', ' & b', ' | b', ' ^ b',
  ' COLLATE utf8_bin', " ESCAPE '!'", ' AND b', ' OR b', ' = 1', ' IS NULL',
]
const CONTEXTS: ((op: string, operand: string, tail: string) => string)[] = [
  (op, operand, tail) => `SELECT a ${op} ${operand}${tail}`,
  (op, operand, tail) => `SELECT id FROM t WHERE a ${op} ${operand}${tail}`,
  (op, operand, tail) => `UPDATE t SET v = 1 WHERE a ${op} ${operand}${tail}`,
  (op, operand, tail) => `DELETE FROM t WHERE a ${op} ${operand}${tail}`,
]

interface Section {
  name: string
  inputs: { sql: string, kind: string }[]
  controls: string[]
}

// ---- Section 1: generated LIKE and NOT LIKE inputs across operands, tails and statement forms.
const generated: Section = { name: 'like-generated', inputs: [], controls: [] }
for (const operand of OPERANDS) {
  for (const op of OPERATORS) {
    for (const tail of TAILS) {
      for (const context of CONTEXTS) generated.inputs.push({ sql: context(op, operand, tail), kind: 'generated' })
    }
  }
}

// ---- Section 2: ordinary patterns that must keep their fast-path hits, and near misses.
const patterns: Section = { name: 'like-ordinary', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => patterns.inputs.push({ sql, kind })
  const CORE = [
    "SELECT a LIKE 'x%' AS r FROM t",
    'SELECT a LIKE b AS r FROM t',
    'SELECT a LIKE CONCAT(b, \'%\') AS r FROM t',
    "SELECT id FROM t WHERE val NOT LIKE 'x_%'",
    'SELECT a LIKE b + 1 AS r FROM t',
    'SELECT a LIKE -b AS r FROM t',
    'SELECT a LIKE 1 AS r FROM t',
    'SELECT a LIKE -1 AS r FROM t',
  ]
  for (const sql of CORE) {
    patterns.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(`${sql};`, 'semicolon')
  }
  const NEAR = [
    'SELECT a LIKE 1 + 1',
    'SELECT a LIKE 1 + b',
    'SELECT a LIKE 1 * b',
    'SELECT a LIKE 1 AND b',
    'SELECT a LIKE 0b01 AS r FROM t',
    "SELECT a LIKE DATE '2020-03-01' COLLATE utf8_bin AS r FROM t",
    'SELECT a LIKE 1 ESCAPE \'x\'',
    'SELECT a LIKE 1 COLLATE utf8_bin',
    "SELECT a LIKE 'x' 'y'",
    'SELECT a LIKE 0b01 + 1',
    'SELECT a LIKE 0x1 + 1',
    'SELECT a LIKE DATE \'2020-03-01\' + 1',
    'SELECT a LIKE',
    'SELECT a SOUNDS LIKE 1 + 1',
    'SELECT a NOT SOUNDS LIKE b',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}

const SECTIONS: Section[] = [generated, patterns]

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

const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b73-\d+\.json$/.test(f)).sort()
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
    const file = path.join(OUT.dir(), `b73-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
