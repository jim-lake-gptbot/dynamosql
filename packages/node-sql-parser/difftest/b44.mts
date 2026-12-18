import { referenceParser } from './nested-projection.mts'
// JSON path operators `->` and `->>` for increment B44 of the MySQL fast path.
//
// Peggy's jsonb_expr is `primary (arrow primary)* [COLLATE]` at the unary level, so a unary operator
// wraps the whole chain and every binary operator sits above it. The fast path handles only a plain
// column reference (bare, qualified or backtick-quoted, no COLLATE, no parentheses) on the left and a
// single-quoted string on the right, folded left. Everything else declines.
//
// Heads cover column refs, literals, numbers, NULL, parentheses, function calls, CAST, unary operators,
// NOT and COLLATE. Paths cover plain, indexed, empty, adjacent, double-quoted, numeric, column,
// backtick and COLLATE forms. Operators cover `->`, `->>`, spacing variants and near misses such as
// `- >`, `-->` and `->>>`. Tails cover comparisons, AND/OR, NOT, arithmetic and bit operators, IS,
// LIKE, IN, BETWEEN, DIV, `^`, COLLATE, ESCAPE, MEMBER OF, a second arrow, aliases, DESC and comments.
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the frozen
//     baseline (bench/baseline/mysql.mjs), including error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order and
//     undefined-vs-missing preserved.
// On every 4th input (a deterministic sample), it also runs success -> failure -> success on one
// candidate Parser instance and checks that mutating a returned object does not change a later parse.
//
// Mismatches are minimized and written to difftest/regressions/b44-NNN.json. The script exits 1 on any
// mismatch, when a required control does not hit the fast path, when no input hits it, or when the
// `->` and `->>` operators and a db-qualified column head are not each hit at least once.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b44.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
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

// Heads. Most are plain column references. The rest are operands that Peggy accepts with a
// different shape, or that the fast path declines, so the differential also covers them.
const HEADS_COLUMN = ['a', 'id', 'doc', 'j', 't.a', 'd.t.a', 'a.doc', '`a`', 'order_id', 'ai']
const HEADS_OTHER = [
  "'x'", '"x"', '1', '-1', '1.5', 'NULL', '(a)', '((a))', '-a', 'NOT a', '!a', '~a', 'BINARY a',
  'CAST(a AS CHAR)', 'LOWER(a)', 'a COLLATE utf8mb4_bin', 'a.b.c.d', 'b.', '`a', 'TRUE', '@v',
  "'x' 'y'", 'a + 1', 'a DIV 2',
]

// Paths. Most are single-quoted strings with a JSON path. The rest are near misses or forms
// Peggy parses as other nodes.
const PATHS_STRING = [
  "'$.a'", "'$.a'", "'$.a'", "'$'", "'$.x[1]'", "'$[last]'", "'$.a.b[0].c'", "''", "'a'", "'$.a'",
  "'$.s'", "'$[last-1]'", "'$.a''b'", "'\\\\n'", "'$.a\\\\'",
]
const PATHS_OTHER = [
  "'$.a' 'b'", '"$.a"', '1', 'b', 'NULL', '`$.a`', "'$.a' COLLATE utf8mb4_bin", "'$.a' ESCAPE 'x'",
  "'$.a' ''", '(\'$\')', 'b.c', 'j ->> \'$.b\'', "‘$’",
]
const OPERATORS = ['->', '->>', '->', '->>', '->', '->>', ' -> ', ' ->> ', '->', '- >', '-->', '->>>', '-']

function makePath(): string {
  if (rng() < 0.9) return pick(PATHS_STRING)
  return pick(PATHS_OTHER)
}

function makeHead(): string {
  const roll = rng()
  if (roll < 0.85) return casify(pick(HEADS_COLUMN))
  return pick(HEADS_OTHER)
}

// The chain text after the head: an arrow, a path, and sometimes another arrow with a path.
function makeChain(): string {
  let text = ''
  const extra = rng() < 0.8 ? 0 : 1 + Math.floor(rng() * 2)
  for (let idx = 0; idx <= extra; idx += 1) {
    const op = pick(OPERATORS)
    text += op.startsWith(' ') ? `${op}${makePath()}` : `${rng() < 0.85 ? ' ' : ''}${op}${rng() < 0.85 ? ' ' : ''}${makePath()}`
  }
  return text
}

const TAILS = [
  '', '', '', '', '', '', '', '',
  ' = 1', " = 'x'", ' AND b = 1', ' OR b = 1', ' XOR b = 1', " || 'z'", ' + 1', ' - 1', ' * 2', ' / 2',
  ' ^ 2', ' DIV 2', ' MOD 2', ' << 1', ' & 3', ' | 3', ' IS NULL', ' IS NOT NULL', " LIKE 'x'",
  ' NOT LIKE 1', ' IN (1)', ' NOT IN (1, 2)', ' BETWEEN 1 AND 2', ' AS x', ' x', ' DESC', ' COLLATE utf8mb4_bin',
  ' COLLATE = utf8mb4_bin', ' /* c */', ' -- c', " ESCAPE '!'", ' MEMBER OF (b)', " ->> '$'", ' -> b',
  ' xor b', ' && b', ' <=> 2', " REGEXP 'x'", ', a', ' )', ' ;', ' = ai', ' = (1)', ' <> 1', ' >= 1',
]

// Contexts. OPERAND is the arrow expression (head plus chain) and TAIL is added after it.
const OPERAND = '\u0001O'
const TAIL = '\u0001T'
const CONTEXTS: { name: string, template: string }[] = [
  { name: 'select-list', template: `SELECT ${OPERAND}${TAIL} FROM t` },
  { name: 'select-list-alias', template: `SELECT a, ${OPERAND}${TAIL} AS r FROM t` },
  { name: 'select-where', template: `SELECT a FROM t WHERE ${OPERAND}${TAIL}` },
  { name: 'select-where-eq', template: `SELECT a FROM t WHERE ${OPERAND} = 'x'${TAIL}` },
  { name: 'select-where-not', template: `SELECT a FROM t WHERE NOT ${OPERAND}${TAIL}` },
  { name: 'select-where-like', template: `SELECT a FROM t WHERE ${OPERAND} LIKE 'x'${TAIL}` },
  { name: 'group-by', template: `SELECT a FROM t GROUP BY ${OPERAND}${TAIL}` },
  { name: 'order-by', template: `SELECT a FROM t ORDER BY ${OPERAND}${TAIL}` },
  { name: 'update-set', template: `UPDATE t SET a = ${OPERAND}${TAIL} WHERE b = 1` },
  { name: 'update-where', template: `UPDATE t SET a = 1 WHERE ${OPERAND} = 'x'${TAIL}` },
  { name: 'delete-where', template: `DELETE FROM t WHERE ${OPERAND} = 'x'${TAIL}` },
  { name: 'function-arg', template: `SELECT ABS(${OPERAND}${TAIL}) FROM t` },
  { name: 'cast-arg', template: `SELECT CAST(${OPERAND}${TAIL} AS CHAR) FROM t` },
  { name: 'in-list', template: `SELECT a FROM t WHERE ${OPERAND} IN (1)${TAIL}` },
]

// Fixed inputs. CONTROLS must hit the fast path, so the generated run cannot pass with the arrow path
// disabled. FIXED_BOUNDARY covers the forms the baseline also accepts and the fast path must match or
// decline.
const REQUIRED_CONTROLS = [
  "SELECT doc -> '$.a' AS json_value FROM arrow_doc ORDER BY id",
  "SELECT doc ->> '$.a' AS text_value FROM arrow_doc ORDER BY id",
  "SELECT d.t.a -> '$.x' FROM d.t",
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  "SELECT a ->> '$.x' FROM t",
  "SELECT a -> '$.x' = 1 AND b FROM t",
  "SELECT a -> '$.x' -> '$.y' FROM t",
  "SELECT a -> '$.x' || 'z' FROM t",
  "SELECT a -> '$.x' + 1 FROM t",
  "SELECT -a -> '$.x' FROM t",
  "SELECT NOT a -> '$.x' FROM t",
  "SELECT a -> '$' DIV 2 FROM t",
  "SELECT a -> '$' ^ 2 FROM t",
  "SELECT a -> '$' * 2 FROM t",
  "SELECT a ->> '$.x' FROM t WHERE a -> '$.y' = 1",
  "SELECT id, j ->> '$.s' = 'abc' AS a FROM jpad WHERE id <= 2 ORDER BY id",
  "SELECT id FROM jc WHERE doc -> '$.a' = 'x' ORDER BY id",
  "SELECT j ->> '$.s' AS s, COUNT(*) AS c FROM jpad WHERE id <= 2 GROUP BY j ->> '$.s' ORDER BY c",
  "SELECT a.id, b.label FROM ga a JOIN gb b ON a.doc ->> '$.y' = b.label WHERE a.id >= 10 ORDER BY a.id, b.id",
  "SELECT id, ABS(doc -> '$') AS v FROM jn ORDER BY id",
  "SELECT id, CAST(doc -> '$' AS SIGNED) AS v FROM jn WHERE id NOT IN (2) ORDER BY id",
]
const FIXED_BOUNDARY = [
  "SELECT a -> '$.x' -> b.c FROM t",
  "SELECT a -> '$.x' COLLATE utf8mb4_bin FROM t",
  "SELECT a COLLATE utf8mb4_bin -> '$.x' FROM t",
  "SELECT (a -> '$.x') COLLATE utf8mb4_bin FROM t",
  "SELECT a -> 1 COLLATE utf8mb4_bin FROM t",
  "SELECT a -> b COLLATE utf8mb4_bin FROM t",
  "SELECT a -> 'x' 'y' FROM t",
  "SELECT a -> \"x\" COLLATE u FROM t",
  "SELECT a -> '$' ESCAPE 'x' FROM t",
  "SELECT a -> '$' x FROM t",
  "SELECT a -> '$' r FROM t",
  "SELECT a -> ('$') FROM t",
  "SELECT (a) -> '$' FROM t",
  "SELECT a ->'$' FROM t",
  "SELECT a -->'$' FROM t",
  "SELECT a -> -1 FROM t",
  "SELECT a -> '$'; FROM t",
  "SELECT a - > '$' FROM t",
  "SELECT a -> FROM t",
  "SELECT a -> '$' FROM t WHERE a ->> '$' = 'x'",
  "SELECT a FROM t ORDER BY a -> '$' DESC",
  "SELECT a FROM t GROUP BY a ->> '$'",
  "SELECT a FROM t WHERE NOT a -> '$'",
  "SELECT a FROM t WHERE a -> '$' AND b -> '$'",
  "SELECT a -> '$' xor b FROM t",
  "SELECT a -> '$' && b FROM t",
  "SELECT a -> '$' BETWEEN 1 AND 2 FROM t",
  "SELECT a -> '$' IN (1) FROM t",
  "SELECT a -> '$' LIKE 'x' FROM t",
  "SELECT a -> '$' REGEXP 'x' FROM t",
  "SELECT a -> '$' MEMBER OF (b) FROM t",
  "SELECT a ^ b -> '$' FROM t",
  "SELECT a * b -> '$' FROM t",
  "SELECT a -> '$' <=> 2 FROM t",
  "SELECT BINARY a -> '$' FROM t",
  "SELECT ~a -> '$' FROM t",
  "SELECT !a -> '$' FROM t",
  "SELECT -1 -> '$' FROM t",
  "SELECT 'x' -> '$' FROM t",
  "SELECT \"x\" -> '$' FROM t",
  "SELECT NULL -> '$' FROM t",
  "SELECT a -> '$' FROM t;",
  "select a ->> '$.x' from t",
  "SELECT a->>'$.x' FROM t",
  "SELECT a -> '$.x'\n FROM t",
  "SELECT a /* c */ -> '$.x' FROM t",
  "SELECT a -> /* c */ '$.x' FROM t",
  "SELECT a -> '$.x' FROM t WHERE a->'$.x' = 1",
  "SELECT a -> '$.x' FROM t WHERE 1 MEMBER OF (a -> '$')",
]

const PER_CONTEXT = 150
const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')

// Saved regressions (difftest/regressions/b44-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b44-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
// Keyword-plus-letters suffixes after each new operator. A longer word such as `binaryd` is one token
// to the scanner but BINARY then an operand to Peggy, so these must match the baseline or decline.
const SUFFIXES = ['d', 'x', '_x', '1', 'binaryd', 'BINARYx', 'ofd', 'OFx', 'regexpx', 'rlikex', 'OVERd', ' d']
const SUFFIX_INPUTS = ["a -> '$.x'","a ->> '$.x'"].flatMap((op) => SUFFIXES.map((s) => tplSuffix(op, s)))
function tplSuffix(op: string, s: string): string {
  return ((op, s) => `SELECT ${op}${s} = 1 FROM t`)(op, s)
}
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const ctx of CONTEXTS) {
  let added = 0
  for (let attempt = 0; added < PER_CONTEXT && attempt < PER_CONTEXT * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const operand = `${makeHead()}${makeChain()}`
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
let arrowHits = 0
let singleArrowHits = 0
let doubleArrowHits = 0
let qualifiedHeadHits = 0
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
    if (/->/.test(sql)) arrowHits += 1
    if (/->>/.test(sql)) doubleArrowHits += 1
    if (/(?<!-)->(?!>)/.test(sql)) singleArrowHits += 1
    if (/\bd\.t\.a\s*->/.test(sql)) qualifiedHeadHits += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b44-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b44-${String(number).padStart(3, '0')}.json`)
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
console.log(`  with an arrow:     ${arrowHits}`)
console.log(`  with ->:           ${singleArrowHits}`)
console.log(`  with ->>:          ${doubleArrowHits}`)
console.log(`  with d.t.a head:   ${qualifiedHeadHits}`)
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
if (singleArrowHits === 0) console.log('no fast hits with ->')
if (doubleArrowHits === 0) console.log('no fast hits with ->>')
if (qualifiedHeadHits === 0) console.log('no fast hits on a db-qualified head')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  singleArrowHits > 0 && doubleArrowHits > 0 && qualifiedHeadHits > 0
process.exit(ok ? 0 : 1)
