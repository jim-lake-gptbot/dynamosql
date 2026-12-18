import { referenceParser } from './nested-projection.mts'
// MEMBER OF (json), REGEXP, RLIKE and NOT REGEXP for increment B45 of the MySQL fast path.
//
// Peggy's comparison_expr is `bit_or_expr [comparison_op_right] (comparison_op_right)*` and folds
// left, so MEMBER OF, REGEXP and RLIKE share one level with =, IS, BETWEEN, IN and LIKE. A
// MEMBER OF operand is `( expr )` with one expression inside. A REGEXP or RLIKE operand is a
// function call, a string, NULL or a column ref, with an optional BINARY keyword before it. The fast
// path takes a string, NULL or a plain column ref after REGEXP or RLIKE, and declines a function
// call, a number, a parenthesized operand, a COLLATE after the operand, or a second operator
// adjacent to it. MEMBER OF takes a parenthesized expression that is not a nested parenthesis or a
// subquery.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order and
//     undefined-vs-missing preserved.
// On every 4th input, it also runs success -> failure -> success on one candidate Parser instance and
// checks that a mutated returned object does not change a later parse.
//
// Mismatches are minimized and written to difftest/regressions/b45-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, when no input hits it, or when MEMBER OF,
// REGEXP, RLIKE, NOT REGEXP and REGEXP BINARY are not each hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b45.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260420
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
type ParserLike = { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const baseline = referenceParser(orCorrected(new Parser()))
assertOrAdapter(new Parser(), { database: 'mysql' })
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
  add(compare('parse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
  add(compare('astify', basAstify, run(() => candParser.astify(sql, PARSE_OPTS))))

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
    const first = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-first', basParse, first))
    const suffixBase = run(() => baseline.parse(`${sql} FROM (`, PARSE_OPTS))
    const suffixCand = run(() => candParser.parse(`${sql} FROM (`, PARSE_OPTS))
    add(compare('suffix-parse', suffixBase, suffixCand))
    add(compare('sequence-second', first, run(() => candParser.parse(sql, PARSE_OPTS))))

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

// Left operands. Most are column refs or literals. The rest are expressions that bind tighter or
// looser than the comparison level, so the differential checks the precedence and the decline paths.
const LEFT_COLUMN = ['a', 'id', 'j', 'doc', 't.a', 'd.t.a', '`a`', 'name', 'ai']
const LEFT_OTHER = [
  '1', "'x'", '"x"', 'NULL', '-1', '(a)', 'a + 1', 'a || b', 'a -> \'$.x\'', 'a ->> \'$\'',
  'JSON_ARRAY(1)', 'CAST(a AS CHAR)', 'a COLLATE utf8mb4_bin', 'NOT a', '!a', 'a DIV 2', "'x' 'y'",
]
function makeLeft(): string {
  return rng() < 0.85 ? casify(pick(LEFT_COLUMN)) : pick(LEFT_OTHER)
}

// MEMBER OF operands. The grammar takes one expression inside the parentheses.
const MEMBER_OPERANDS = [
  "'[1]'", "'[1, 2]'", "'{\"a\": 1}'", '1', '2', 'NULL', 'b', 'doc', 'b.c', 'j -> \'$.a\'',
  'JSON_ARRAY(1, 2)', "JSON_EXTRACT(j, '$.a')", "CAST('[1]' AS JSON)", 'b + 1', "'x'", '"x"',
  '(1)', '((1))', '(SELECT 1)', '1, 2', '', 'b, 2', "'[1]' COLLATE utf8mb4_bin",
]
// REGEXP and RLIKE operands. The subset takes a string, NULL or a column ref.
const REGEXP_OPERANDS = [
  "'^a'", "'^a'", "'x'", "'[0-9]+'", "'.*'", "''", "'a|b'", 'NULL', 'b', 'b.c', 'd.t.a', '`b`',
  '"x"', '1', '-1', '(b)', 'f(b)', "'x' 'y'", "'x' COLLATE utf8mb4_bin", 'b COLLATE utf8mb4_bin',
  "'x' ESCAPE '!'", "'^a' || 'b'", 'b + 1', "'x' 'y' 'z'",
]
const CMP_OPERATORS = ['MEMBER OF', 'REGEXP', 'RLIKE', 'NOT REGEXP', 'NOT RLIKE', 'REGEXP BINARY', 'NOT REGEXP BINARY']
const TAILS = [
  '', '', '', '', '', '', '',
  ' = 1', " = 'x'", ' AND b = 1', ' OR b = 1', ' XOR b', " || 'z'", ' + 1', ' * 2', ' ^ 2', ' DIV 2',
  ' IS NULL', ' IS TRUE', " LIKE 'x'", ' IN (1)', ' BETWEEN 1 AND 2', ' AS x', ' x', ' DESC',
  ' COLLATE utf8mb4_bin', ' /* c */', ' -- c', ' MEMBER OF (b)', " REGEXP 'x'", " RLIKE 'y'", ' = 0',
  ' ;', ' )', ', a', ' = (1)', " NOT REGEXP 'q'",
]

function makeMemberOf(): string {
  return `${makeLeft()} ${casify('MEMBER')} ${casify('OF')} (${pick(MEMBER_OPERANDS)})`
}
function makeRegexp(): string {
  const op = pick(CMP_OPERATORS)
  const spaced = rng() < 0.8 ? op : op.replace(' ', rng() < 0.5 ? '  ' : '\t')
  const cased = rng() < 0.7 ? spaced : casify(spaced)
  return `${makeLeft()} ${cased} ${pick(REGEXP_OPERANDS)}`
}
// A single comparison, or a left-folded chain with another comparison, AND/OR, or a second MEMBER OF.
function makeComparison(): string {
  let text = rng() < 0.5 ? makeMemberOf() : makeRegexp()
  const extra = rng() < 0.7 ? 0 : 1 + Math.floor(rng() * 2)
  for (let idx = 0; idx < extra; idx += 1) {
    const piece = rng() < 0.5 ? makeMemberOf() : makeRegexp()
    text = `${text}${pick([' ', ' ', ' AND ', ' OR ', ' = ', ' || '])}${piece}`
  }
  return text
}

// Contexts. OPERAND is the comparison text and TAIL is added after it.
const OPERAND = '\u0001O'
const TAIL = '\u0001T'
const CONTEXTS: { name: string, template: string }[] = [
  { name: 'select-list', template: `SELECT ${OPERAND}${TAIL} FROM t` },
  { name: 'select-list-alias', template: `SELECT a, ${OPERAND}${TAIL} AS r FROM t` },
  { name: 'select-where', template: `SELECT a FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'select-where-not', template: `SELECT a FROM t WHERE NOT ${OPERAND}${TAIL}` },
  { name: 'select-where-and', template: `SELECT a FROM t WHERE b = 1 AND ${OPERAND}${TAIL}` },
  { name: 'group-by', template: `SELECT a FROM t GROUP BY ${OPERAND}${TAIL}` },
  { name: 'order-by', template: `SELECT a FROM t ORDER BY ${OPERAND}${TAIL}` },
  { name: 'update-set', template: `UPDATE t SET a = ${OPERAND}${TAIL} WHERE b = 1` },
  { name: 'update-where', template: `UPDATE t SET a = 1 WHERE ${OPERAND}${TAIL}` },
  { name: 'delete-where', template: `DELETE FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'function-arg', template: `SELECT ABS(${OPERAND}${TAIL}) FROM t` },
  { name: 'join-on', template: `SELECT a.id FROM ga a JOIN gb b ON ${OPERAND}${TAIL}` },
]

// Controls must hit the fast path, so the run cannot pass with these forms disabled. Boundary
// inputs are forms both sides must agree on, or where the fast path must decline.
const REQUIRED_CONTROLS = [
  "SELECT a FROM t WHERE 1 MEMBER OF ('[1]')",
  "SELECT id FROM jc WHERE doc MEMBER OF ('[1, 2]') ORDER BY id",
  "SELECT a FROM t WHERE x REGEXP 'y'",
  "SELECT a FROM t WHERE x NOT REGEXP 'y'",
  "SELECT a FROM t WHERE x RLIKE 'y'",
  "SELECT a FROM t WHERE x REGEXP BINARY 'y'",
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  "SELECT a FROM t WHERE 1 MEMBER OF ('[1]') = 1",
  "SELECT a FROM t WHERE 1 = 1 MEMBER OF ('[1]')",
  "SELECT a FROM t WHERE a MEMBER OF (1) AND b",
  "SELECT a FROM t WHERE NOT a MEMBER OF (1)",
  "SELECT a FROM t WHERE a MEMBER OF (1) IS TRUE",
  "SELECT a FROM t WHERE a MEMBER OF (b -> '$')",
  "SELECT a FROM t WHERE a MEMBER OF (NULL)",
  "SELECT a MEMBER OF (j) FROM t",
  "SELECT a FROM t WHERE a MEMBER OF (1) = b MEMBER OF (2)",
  "SELECT a REGEXP 'x' FROM t",
  "SELECT a = 1 REGEXP 'x' FROM t",
  "SELECT a REGEXP 'x' = 1 FROM t",
  "SELECT a REGEXP 'x' AND b FROM t",
  "SELECT a || b REGEXP 'x' FROM t",
  "SELECT a REGEXP 'x' IS TRUE FROM t",
  "SELECT a REGEXP 'x' LIKE 'y' FROM t",
  "SELECT a REGEXP 'x' 'y' FROM t",
  "SELECT a REGEXP \"x\" FROM t",
  "SELECT a REGEXP b.c FROM t",
  "SELECT a REGEXP NULL FROM t",
  "SELECT a REGEXP b FROM t",
  "SELECT a FROM t WHERE x + 1 REGEXP 'y'",
  "SELECT a FROM t WHERE x Not   Rlike 'y'",
  "SELECT a FROM t WHERE x NOT REGEXP 'y' = 0",
  "SELECT a FROM t WHERE x REGEXP 'y' || 'z'",
  "SELECT a regexp BINARY 'x' FROM t",
  "SELECT id FROM jc WHERE 1 MEMBER OF (doc -> '$') ORDER BY id",
]
const FIXED_BOUNDARY = [
  "SELECT a FROM t WHERE 1 MEMBER OF ('[1]') + 1",
  "SELECT a FROM t WHERE x REGEXP 'y' + 1",
  "SELECT a FROM t WHERE a MEMBER OF b",
  "SELECT a FROM t WHERE a NOT MEMBER OF (1)",
  "SELECT a FROM t WHERE a MEMBER OF ()",
  "SELECT a FROM t WHERE a MEMBER OF (1, 2)",
  "SELECT a FROM t WHERE a MEMBER OF ((SELECT 1))",
  "SELECT a FROM t WHERE member of (1)",
  "SELECT a member FROM t",
  "SELECT a REGEXP 1 FROM t",
  "SELECT a REGEXP (b) FROM t",
  "SELECT a REGEXP f(b) FROM t",
  "SELECT a REGEXP 'x' COLLATE utf8mb4_bin FROM t",
  "SELECT a REGEXP b COLLATE utf8mb4_bin FROM t",
  "SELECT a REGEXP 'x' ESCAPE '!' FROM t",
  "SELECT a REGEXP 'x' = 1 FROM t WHERE a REGEXP 'y'",
  "SELECT a REGEXP 'x'\n FROM t",
  "SELECT a REGEXP /* c */ 'x' FROM t",
  "SELECT a REGEXP 'x';",
  "SELECT a FROM t WHERE x REGEXP",
  "SELECT a FROM t WHERE x REGEXP BINARY",
  "SELECT a FROM t WHERE x REGEXP ''",
  "SELECT a FROM t WHERE x REGEXP b.c.d.e",
]

const PER_CONTEXT = 150
const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')

// Saved regressions (difftest/regressions/b45-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b45-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
// Keyword-plus-letters suffixes after each new operator. A longer word such as `binaryd` is one token
// to the scanner but BINARY then an operand to Peggy, so these must match the baseline or decline.
const SUFFIXES = ['d', 'x', '_x', '1', 'binaryd', 'BINARYx', 'ofd', 'OFx', 'regexpx', 'rlikex', 'OVERd', ' d']
const SUFFIX_INPUTS = ["a REGEXP","a RLIKE","a NOT REGEXP","a REGEXP BINARY","a MEMBER OF (b)"].flatMap((op) => SUFFIXES.map((s) => tplSuffix(op, s)))
function tplSuffix(op: string, s: string): string {
  return ((op, s) => `SELECT x FROM t WHERE ${op}${s} b`)(op, s)
}
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const ctx of CONTEXTS) {
  let added = 0
  for (let attempt = 0; added < PER_CONTEXT && attempt < PER_CONTEXT * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const operand = makeComparison()
    const sql = ctx.template.replace(OPERAND, operand).replace(TAIL, pick(TAILS))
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
let memberHits = 0
let regexpHits = 0
let rlikeHits = 0
let notRegexpHits = 0
let binaryHits = 0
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
    if (/\bMEMBER\s+OF\b/i.test(sql)) memberHits += 1
    if (/(?<!NOT\s)\bREGEXP\b(?!\s+BINARY)/i.test(sql)) regexpHits += 1
    if (/\bRLIKE\b/i.test(sql)) rlikeHits += 1
    if (/\bNOT\s+REGEXP\b/i.test(sql)) notRegexpHits += 1
    if (/\bREGEXP\s+BINARY\b/i.test(sql)) binaryHits += 1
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
if (failures.length > 0) fs.mkdirSync(REGRESSIONS, { recursive: true })
for (const failure of failures.slice(0, 50)) {
  const minimal = minimize(failure.sql, failure.problems[0].kind)
  if (minimizedSeen.has(minimal) || SAVED.includes(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  let number = minimizedSeen.size + 1
  for (; fs.existsSync(path.join(REGRESSIONS, `b45-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b45-${String(number).padStart(3, '0')}.json`)
  fs.writeFileSync(file, `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...CONTEXTS.map((ctx) => ctx.name), 'control', 'fixed', 'saved', 'suffix']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
console.log(`  MEMBER OF:         ${memberHits}`)
console.log(`  REGEXP:            ${regexpHits}`)
console.log(`  RLIKE:             ${rlikeHits}`)
console.log(`  NOT REGEXP:        ${notRegexpHits}`)
console.log(`  REGEXP BINARY:     ${binaryHits}`)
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
if (memberHits === 0) console.log('no fast hits with MEMBER OF')
if (regexpHits === 0) console.log('no fast hits with REGEXP')
if (rlikeHits === 0) console.log('no fast hits with RLIKE')
if (notRegexpHits === 0) console.log('no fast hits with NOT REGEXP')
if (binaryHits === 0) console.log('no fast hits with REGEXP BINARY')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  memberHits > 0 && regexpHits > 0 && rlikeHits > 0 && notRegexpHits > 0 && binaryHits > 0
process.exit(ok ? 0 : 1)
