import { referenceParser } from './nested-projection.mts'
// Combination suite for the MySQL fast path (BENCH_TODO section 2): a bounded, seeded cross product
// of grammar operands with the contexts that consume them.
//
// Operands are a, (a), (a, b), ((a)), -a, +a, NOT a, ABS(a)+1, SUM(a), COUNT(*), CASE, strings,
// integers, decimals, NULL, a variable, scalar and EXISTS subqueries and INTERVAL. Contexts are the
// CONVERT and CAST forms, ordinary and aggregate calls, OVER windows, projections, WHERE, IN and
// scalar subqueries, TRIM, POSITION, EXTRACT and JSON_VALUE, ORDER BY, GROUP BY, HAVING, INSERT,
// UPDATE and DELETE. Each combination runs plain, with casing, spacing, comment and tab variants,
// and with malformed neighbors (dropped close paren, extra comma, empty parens, trailing token,
// double operator). Integer bounds at and around 9007199254740991 run in frames, LIMIT, OFFSET and
// literals. Pairs of operands run in two templates.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, with
//     error name, message, location, found and expected. Default options and trimQuery: false run.
//   - tryFast must decline whenever the baseline throws.
//   - A handled tryFast result must equal the baseline parse and astify, with key order and
//     undefined-vs-missing preserved.
// On a deterministic sample, parser reuse runs success -> target -> success on one candidate
// instance, and a mutated result must not change the next parse.
// Each family must have at least one handled input, and every listed control must be handled.
//
// Mismatches are minimized by hand, written to bench-results/mismatches/b65-NNN.json and replayed on the
// next run before the generated inputs. The script exits 1 on any mismatch or missed control.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b65.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { encodeValue } from '../bench/oracle.mjs'
import { mismatchWriter } from './mismatch-output.mts'
import { classifyTrimExtended, type TrimRuleExtended } from './trim-classifier.mts'
import type { ErrorSide, Side } from './ctas-empty-tail-classifier.mts'
import assert from 'node:assert/strict'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b65')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260465
if (!Number.isInteger(SEED)) {
  console.error(`invalid --seed: ${seedArg}`)
  process.exit(2)
}
const BUDGET = 6000
console.log(`seed: ${SEED}`)

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, pos?: number | null, token?: string | null }) => unknown
  UNSUPPORTED: symbol
}
type ParserLike = { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const baseline = referenceParser(new Parser())
// One candidate instance is shared by every input, so state carried between calls is tested too.
const candParser = new CandParser()

const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const DEFAULT_OPTS = { database: 'mysql' }
const FAST_OPTS = { includeLocations: false }
const OK_SQL = 'SELECT a FROM t'

// Mulberry32 PRNG. The seed is printed above.
let rngState = SEED >>> 0
function rng(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0
  let t = rngState
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as Record<string, unknown> | null
    return {
      ok: false,
      error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected },
    }
  }
}

// Canonical text of a value, with the oracle encoder. Keeps key order, undefined and arrays.
function enc(value: unknown): string {
  return JSON.stringify(encodeValue(value))
}

// First differing path between two values, for the report.
function firstPath(a: any, b: any, where = '$'): string | null {
  if (enc(a) === enc(b)) return null
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return where
  if (Array.isArray(a) !== Array.isArray(b)) return where
  if (Array.isArray(a)) {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      if (i >= a.length || i >= b.length) return `${where}[${i}]`
      const diff = firstPath(a[i], b[i], `${where}[${i}]`)
      if (diff) return diff
    }
    return where
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.join('\u0000') !== keysB.join('\u0000')) return `${where}(keys: ${keysA.join(',')} vs ${keysB.join(',')})`
  for (const key of keysA) {
    const diff = firstPath(a[key], b[key], `${where}.${key}`)
    if (diff) return diff
  }
  return where
}

interface Problem { kind: string, detail: string }

function compare(label: string, base: Outcome, cand: Outcome): Problem | null {
  if (base.ok !== cand.ok) {
    return { kind: `${label}-outcome`, detail: `baseline ${base.ok ? 'returns' : 'throws'}, candidate ${cand.ok ? 'returns' : 'throws'}` }
  }
  if (base.ok && cand.ok) {
    const diff = firstPath(base.value, cand.value)
    return diff ? { kind: `${label}-value`, detail: diff } : null
  }
  if (!base.ok && !cand.ok) {
    const diff = firstPath(base.error, cand.error)
    return diff ? { kind: `${label}-error`, detail: diff } : null
  }
  return { kind: `${label}-outcome`, detail: 'unreachable' }
}

// TRIM corrections accepted by the shared classifier, keyed by SQL. Counted once per input.
const correctedSeen = new Map<string, TrimRuleExtended>()

function toSide(outcome: Outcome): Side {
  return outcome.ok ? { ok: true } : { ok: false, err: outcome.error as unknown as ErrorSide }
}

// compare, except that a difference the TRIM classifier accepts (T1, T2 or T3) is not a problem.
function judge(sql: string, label: string, base: Outcome, cand: Outcome): Problem | null {
  const problem = compare(label, base, cand)
  if (problem === null) return null
  const rule = classifyTrimExtended(sql, toSide(base), toSide(cand))
  if (rule === null) return problem
  correctedSeen.set(sql, rule)
  return null
}

// Checks the classifier against inputs that must not be accepted, and one that must be.
function selfCheckTrimClassifier(): void {
  const errSide = (offset: number): Side => ({
    ok: false,
    err: {
      name: 'SyntaxError',
      message: 'Expected something else',
      location: { start: { offset, line: 1, column: offset + 1 }, end: { offset, line: 1, column: offset + 1 } },
      found: null,
      expected: [{ type: 'literal', text: '(' }],
    },
  })
  const OK: Side = { ok: true }
  // Positive control: the candidate stops on the ')' of TRIM() and the baseline reads past it.
  assert.equal(classifyTrimExtended('SELECT TRIM() (1) FROM t', errSide(14), errSide(12)), 'T3')
  // Not a TRIM call.
  assert.equal(classifyTrimExtended('SELECT ABS(, a) (1) FROM t', errSide(14), errSide(8)), null)
  // Candidate error before the TRIM( call.
  assert.equal(classifyTrimExtended('SELECT a, TRIM() (1) FROM t', errSide(20), errSide(3)), null)
  // Baseline offset smaller than the candidate offset.
  assert.equal(classifyTrimExtended('SELECT TRIM() (1) FROM t', errSide(12), errSide(14)), null)
  // Accepted to rejected on a valid TRIM call. Only T1 covers that, and only for bad argument lists.
  assert.equal(classifyTrimExtended('SELECT TRIM(a) FROM t', OK, errSide(12)), null)
}
selfCheckTrimClassifier()

function mutateResult(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const obj = value as { tableList?: unknown, columnList?: unknown, ast?: unknown }
  if (Array.isArray(obj.tableList)) obj.tableList.push('mutated')
  if (Array.isArray(obj.columnList)) obj.columnList.push('mutated')
  if (obj.ast && typeof obj.ast === 'object' && !Array.isArray(obj.ast)) {
    (obj.ast as { type?: unknown }).type = 'mutated'
  }
}

interface Item { family: string, sql: string, mandatory: boolean }
interface Result { problems: Problem[], decision: string }

function check(caseId: string, family: string, sql: string, deep: boolean, defaults: boolean): Result {
  const problems: Problem[] = []
  const add = (problem: Problem | null): void => {
    if (problem) problems.push(problem)
  }

  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  const candParse = run(() => candParser.parse(sql, PARSE_OPTS))
  const candAstify = run(() => candParser.astify(sql, PARSE_OPTS))
  add(judge(sql, 'parse', basParse, candParse))
  add(judge(sql, 'astify', basAstify, candAstify))

  if (defaults) {
    add(judge(sql, 'parse-default', run(() => baseline.parse(sql, DEFAULT_OPTS)), run(() => candParser.parse(sql, DEFAULT_OPTS))))
    add(judge(sql, 'astify-default', run(() => baseline.astify(sql, DEFAULT_OPTS)), run(() => candParser.astify(sql, DEFAULT_OPTS))))
  }

  const diag: { reason?: string, pos?: number | null, token?: string | null } = {}
  const fast = run(() => tryFast(sql, FAST_OPTS, diag))
  if (!fast.ok) {
    add({ kind: 'tryFast-threw', detail: String(fast.error.message) })
    return { problems, decision: 'tryFast-threw' }
  }
  const handled = fast.value !== UNSUPPORTED
  const decision = handled ? 'handled' : `declined:${diag.reason ?? 'unknown'}`
  const baselineOk = basParse.ok && basAstify.ok
  if (!baselineOk && handled) {
    add({ kind: 'fast-handled-baseline-throws', detail: 'tryFast returned a result for input the baseline rejects' })
  }
  if (baselineOk && handled) {
    add(compare('fast-parse', basParse, { ok: true, value: fast.value }))
    add(compare('fast-astify', basAstify, { ok: true, value: (fast.value as { ast: unknown }).ast }))
  }

  if (deep) {
    // Success -> target -> success on the shared candidate instance.
    const okBase = run(() => baseline.parse(OK_SQL, PARSE_OPTS))
    add(compare('seq-ok-1', okBase, run(() => candParser.parse(OK_SQL, PARSE_OPTS))))
    const target = run(() => candParser.parse(sql, PARSE_OPTS))
    add(judge(sql, 'seq-target', basParse, target))
    if (target.ok) mutateResult(target.value)
    add(compare('seq-ok-2', okBase, run(() => candParser.parse(OK_SQL, PARSE_OPTS))))
    add(judge(sql, 'mutation-reparse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
    if (handled) {
      const victim = run(() => tryFast(sql, FAST_OPTS))
      if (victim.ok) mutateResult(victim.value)
      if (baselineOk) add(compare('fast-mutation-reparse', basParse, { ok: true, value: tryFast(sql, FAST_OPTS) }))
    }
  }

  // Keep the id readable in the report.
  void caseId
  void family
  return { problems, decision }
}

// Operands from the brief. Each one is used as a complete expression.
const OPERANDS = [
  'a', '(a)', '(a, b)', '((a))', '-a', '+a', 'NOT a', 'ABS(a)+1', 'SUM(a)', 'COUNT(*)',
  'CASE WHEN a THEN b END', "'str'", '1', '1.5', 'NULL', '@v', '(SELECT a FROM t)',
  'a IN (SELECT b FROM u)', 'EXISTS (SELECT 1 FROM t)', 'INTERVAL 1 DAY',
]

// Contexts: each builds one statement around the operand x.
const FAMILIES: Record<string, Array<(x: string) => string>> = {
  'convert-type': [(x) => `SELECT CONVERT(${x}, CHAR) FROM t`, (x) => `SELECT CONVERT(${x}, SIGNED) FROM t`],
  'convert-charset': [(x) => `SELECT CONVERT(${x} USING utf8mb4) FROM t`],
  cast: [(x) => `SELECT CAST(${x} AS CHAR) FROM t`, (x) => `SELECT CAST(${x} AS SIGNED) FROM t`, (x) => `SELECT CAST(${x} AS DECIMAL(10,2)) FROM t`],
  call: [(x) => `SELECT CONCAT(${x}, 'z') FROM t`, (x) => `SELECT ABS(${x}) FROM t`, (x) => `SELECT IFNULL(${x}, 0) FROM t`, (x) => `SELECT COALESCE(${x}, 0) FROM t`],
  aggregate: [(x) => `SELECT SUM(${x}) FROM t`, (x) => `SELECT COUNT(${x}) FROM t`, (x) => `SELECT GROUP_CONCAT(${x}) FROM t`],
  window: [
    (x) => `SELECT ABS(${x}) OVER (PARTITION BY ${x} ORDER BY b ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM t`,
    (x) => `SELECT SUM(${x}) OVER (PARTITION BY c ORDER BY ${x} ROWS UNBOUNDED PRECEDING) FROM t`,
  ],
  projection: [(x) => `SELECT ${x} FROM t`],
  alias: [(x) => `SELECT ${x} AS al FROM t`],
  where: [(x) => `SELECT a FROM t WHERE ${x}`],
  'in-subquery': [(x) => `SELECT a FROM t WHERE a IN (SELECT ${x} FROM u)`],
  'scalar-1': [(x) => `SELECT (SELECT ${x} FROM u) FROM t`, (x) => `SELECT (SELECT (${x}) FROM u) FROM t`],
  'scalar-2': [(x) => `SELECT (SELECT ${x}, b FROM u) FROM t`, (x) => `SELECT (SELECT (${x}), (b) FROM u) FROM t`],
  'trim-position-extract-json': [
    (x) => `SELECT TRIM(${x}) FROM t`,
    (x) => `SELECT POSITION('a' IN ${x}) FROM t`,
    (x) => `SELECT EXTRACT(DAY FROM ${x}) FROM t`,
    (x) => `SELECT JSON_VALUE(${x}, '$.k') FROM t`,
  ],
  clause: [(x) => `SELECT a FROM t ORDER BY ${x}`, (x) => `SELECT a FROM t GROUP BY ${x}`, (x) => `SELECT a FROM t GROUP BY a HAVING ${x}`],
  insert: [(x) => `INSERT INTO t (c) VALUES (${x})`],
  update: [(x) => `UPDATE t SET c = ${x}`],
  delete: [(x) => `DELETE FROM t WHERE ${x}`],
}

// Integer bounds. 9007199254740991 is Number.MAX_SAFE_INTEGER.
const BOUNDS = [
  '9007199254740990', '9007199254740991', '9007199254740992', '9007199254740993',
  '18446744073709551615', '18446744073709551616', '0', '-1', '1.5', '9007199254740991.0',
]
const BOUND_TEMPLATES: Array<(n: string) => string> = [
  (n) => `SELECT a FROM t LIMIT ${n}`,
  (n) => `SELECT a FROM t LIMIT 1 OFFSET ${n}`,
  (n) => `SELECT ABS(a) OVER (ORDER BY b ROWS BETWEEN ${n} PRECEDING AND CURRENT ROW) FROM t`,
  (n) => `SELECT ABS(a) OVER (ORDER BY b ROWS ${n} PRECEDING) FROM t`,
  (n) => `SELECT ${n} FROM t`,
  (n) => `SELECT a FROM t WHERE a = ${n}`,
  (n) => `SELECT CONVERT(${n}, CHAR) FROM t`,
]

// Casing, whitespace, comment and tab variants of one statement.
const VARIANTS: Array<(s: string) => string> = [
  (s) => s.toLowerCase(),
  (s) => s.replace(/ /g, '  '),
  (s) => s.replace(/^(\w+)/, '$1 /* c */'),
  (s) => s.replace(/ /g, '\t'),
]

// Malformed neighbors. Each one must end in Peggy's rejection, or be declined when Peggy accepts it.
const MALFORMED: Array<(s: string) => string> = [
  (s) => s.replace(/\)(?=[^)]*$)/, ''),
  (s) => s.replace(/\(/, '(, '),
  (s) => s.replace(/\(/, '() ('),
  (s) => `${s} junk`,
  (s) => s.replace(/ (?=\S)/, ' + + '),
]

// Pairs of operands in two templates.
const PAIR_TEMPLATES: Array<(x: string, y: string) => string> = [
  (x, y) => `SELECT ${x}, ${y} FROM t`,
  (x, y) => `SELECT a FROM t WHERE ${x} AND ${y}`,
]

function buildItems(): Item[] {
  const items: Item[] = []
  for (const [family, templates] of Object.entries(FAMILIES)) {
    for (const make of templates) {
      for (const op of OPERANDS) {
        const plain = make(op)
        items.push({ family, sql: plain, mandatory: true })
        for (const variant of VARIANTS) items.push({ family, sql: variant(plain), mandatory: false })
        for (const malform of MALFORMED) items.push({ family, sql: malform(plain), mandatory: false })
      }
    }
  }
  for (const make of BOUND_TEMPLATES) {
    for (const n of BOUNDS) {
      items.push({ family: 'bounds', sql: make(n), mandatory: true })
      items.push({ family: 'bounds', sql: VARIANTS[0](make(n)), mandatory: false })
    }
  }
  for (const make of PAIR_TEMPLATES) {
    for (const x of OPERANDS) {
      for (const y of OPERANDS) items.push({ family: 'pairs', sql: make(x, y), mandatory: false })
    }
  }
  return items
}

// Fixed controls. Each must reach the fast path, and each family needs one handled input.
const CONTROLS: Array<{ family: string, sql: string }> = [
  { family: 'convert-type', sql: 'SELECT CONVERT(a, CHAR) FROM t' },
  { family: 'convert-charset', sql: 'SELECT CONVERT(a USING utf8mb4) FROM t' },
  { family: 'cast', sql: 'SELECT CAST(a AS SIGNED) FROM t' },
  { family: 'call', sql: 'SELECT ABS(a) FROM t' },
  { family: 'aggregate', sql: 'SELECT SUM(a) FROM t' },
  { family: 'window', sql: 'SELECT ABS(a) OVER (PARTITION BY b ORDER BY c ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM t' },
  { family: 'projection', sql: 'SELECT a FROM t' },
  { family: 'alias', sql: 'SELECT a AS al FROM t' },
  { family: 'where', sql: 'SELECT a FROM t WHERE a' },
  { family: 'in-subquery', sql: 'SELECT a FROM t WHERE a IN (SELECT b FROM u)' },
  { family: 'insert-column-ref', sql: 'INSERT INTO t (c) VALUES (a)' },
  { family: 'scalar-1', sql: 'SELECT (SELECT a FROM u) FROM t' },
  { family: 'trim-position-extract-json', sql: 'SELECT TRIM(a) FROM t' },
  { family: 'clause', sql: 'SELECT a FROM t ORDER BY a' },
  { family: 'insert', sql: 'INSERT INTO t (c) VALUES (1)' },
  { family: 'update', sql: 'UPDATE t SET c = a' },
  { family: 'delete', sql: 'DELETE FROM t WHERE a' },
  { family: 'bounds', sql: 'SELECT a FROM t LIMIT 9007199254740991' },
  { family: 'pairs', sql: 'SELECT a, b FROM t' },
]

interface Mismatch { caseId: string, family: string, sql: string, kind: string, detail: string, decision: string }
const mismatches: Mismatch[] = []
const hits: Record<string, { handled: number, declined: number }> = {}
const tally = (family: string, handled: boolean): void => {
  hits[family] ??= { handled: 0, declined: 0 }
  if (handled) hits[family].handled += 1
  else hits[family].declined += 1
}

function record(caseId: string, family: string, sql: string, result: Result): void {
  if (result.decision === 'handled') tally(family, true)
  else if (result.decision.startsWith('declined')) tally(family, false)
  for (const p of result.problems) {
    mismatches.push({ caseId, family, sql, kind: p.kind, detail: p.detail, decision: result.decision })
  }
}

// Replay saved regressions first, so earlier failures stay visible.
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b65-\d+\.json$/.test(f)).sort()
const seenSql = new Set<string>()
for (const file of saved) {
  const { sql, family } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string, family?: string }
  seenSql.add(sql)
  record(`replay:${file}`, family ?? 'replay', sql, check(file, family ?? 'replay', sql, true, true))
}

// Generated inputs: every plain form, bound and control is kept. The others are sampled to the budget.
const all = buildItems()
const mandatory = all.filter((item) => item.mandatory)
const optional = all.filter((item) => !item.mandatory)
for (let i = optional.length - 1; i > 0; i -= 1) {
  const j = Math.floor(rng() * (i + 1))
  ;[optional[i], optional[j]] = [optional[j], optional[i]]
}
const keep = new Set<Item>([...mandatory, ...optional.slice(0, Math.max(0, BUDGET - mandatory.length))])
const selected = all.filter((item) => keep.has(item))

console.log(`inputs: ${selected.length} (generated ${all.length}, plain ${mandatory.length}), saved regressions: ${saved.length}`)
selected.forEach((item, idx) => {
  const caseId = `seed${SEED}-${String(idx).padStart(4, '0')}`
  if (seenSql.has(item.sql)) return
  record(caseId, item.family, item.sql, check(caseId, item.family, item.sql, idx % 4 === 0, idx % 3 === 0))
})

// Controls: each must hit the fast path. Controls that are also compared against Peggy go through
// check and record, the same path as generated inputs, so the handled result must match the baseline.
let controlMisses = 0
for (const control of CONTROLS) {
  const diag: { reason?: string } = {}
  const out = run(() => tryFast(control.sql, FAST_OPTS, diag))
  const handled = out.ok && out.value !== UNSUPPORTED
  if (!handled) {
    controlMisses += 1
    console.log(`control declined [${control.family}]: ${control.sql} (${out.ok ? diag.reason ?? 'unknown' : 'threw'})`)
  } else if (control.family === 'insert-column-ref') {
    record(`control-${control.family}`, control.family, control.sql, check(`control-${control.family}`, control.family, control.sql, true, false))
  }
}

// Forms the fast path must decline on purpose, with the decline reason documented in
// FAST_PARSER.md and the source. Each must also match the baseline (it throws or it is accepted).
const EXPECTED_DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT (SELECT a, b FROM u) FROM t', reason: 'scalar-subquery-columns' },
  { sql: 'SELECT (SELECT (a) FROM u) FROM t', reason: 'subquery-paren-first' },
  { sql: 'INSERT INTO t (c) VALUES (t.a)', reason: 'value-column-ref' },
]
let declineMisses = 0
for (const item of EXPECTED_DECLINES) {
  const diag: { reason?: string } = {}
  const out = run(() => tryFast(item.sql, FAST_OPTS, diag))
  if (!out.ok || out.value !== UNSUPPORTED || diag.reason !== item.reason) {
    declineMisses += 1
    console.log(`expected decline ${item.reason} not seen: ${item.sql} (got ${out.ok ? (out.value === UNSUPPORTED ? diag.reason ?? 'unknown' : 'handled') : 'threw'})`)
  }
}

// Each family without a deliberate decline needs at least one handled input from the generated set,
// or the decline is too broad. scalar-2 is covered by EXPECTED_DECLINES instead.
const familyMisses: string[] = []
for (const family of [...Object.keys(FAMILIES).filter((f) => f !== 'scalar-2'), 'bounds', 'pairs']) {
  if (!hits[family] || hits[family].handled === 0) familyMisses.push(family)
}

for (const m of mismatches) {
  console.log(`MISMATCH case=${m.caseId} family=${m.family} kind=${m.kind} fast=${m.decision}`)
  console.log(`  sql: ${m.sql}`)
  console.log(`  first differing path: ${m.detail}`)
}

// Save one regression file per distinct SQL, numbered after the existing files.
const savedSql = new Set<string>()
let nextNum = saved.length + 1
for (const m of mismatches) {
  if (savedSql.has(m.sql) || seenSql.has(m.sql)) continue
  savedSql.add(m.sql)
  const file = path.join(OUT.dir(), `b65-${String(nextNum).padStart(3, '0')}.json`)
  nextNum += 1
  OUT.write(path.basename(file), `${JSON.stringify({ seed: SEED, caseId: m.caseId, family: m.family, sql: m.sql, kind: m.kind, detail: m.detail, decision: m.decision }, null, 2)}\n`)
  console.log(`saved ${file}`)
}

console.log('hits by family (handled / declined):')
for (const family of Object.keys(hits).sort()) {
  console.log(`  ${family}: ${hits[family].handled} / ${hits[family].declined}`)
}
const totalHandled = Object.values(hits).reduce((sum, h) => sum + h.handled, 0)
const totalDeclined = Object.values(hits).reduce((sum, h) => sum + h.declined, 0)
const correctedByRule: Record<TrimRuleExtended, number> = { T1: 0, T2: 0, T3: 0 }
for (const rule of correctedSeen.values()) correctedByRule[rule] += 1
console.log(`corrected: ${correctedSeen.size} (T1 ${correctedByRule.T1}, T2 ${correctedByRule.T2}, T3 ${correctedByRule.T3})`)
console.log(`fast hits: ${totalHandled}, declines: ${totalDeclined}, mismatches: ${mismatches.length}, control misses: ${controlMisses}, family misses: ${familyMisses.length}${familyMisses.length ? ` (${familyMisses.join(', ')})` : ''}`)
console.log(`elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
if (mismatches.length > 0 || controlMisses > 0 || familyMisses.length > 0 || declineMisses > 0) process.exit(1)
console.log('ok')
