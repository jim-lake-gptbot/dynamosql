import { referenceParser } from './nested-projection.mts'
// Source-level guard against the three T22 bug classes recurring elsewhere in the MySQL fast path.
//   1. LIKE, NOT LIKE, SOUNDS LIKE and REGEXP operands (literals, signed and prefixed numbers, typed
//      literals, strings in both quote styles, columns, functions) followed by adjacent operators, in
//      SELECT, WHERE, HAVING, ON, UPDATE, DELETE, INSERT VALUES and ODKU, CASE WHEN and function args.
//   2. String escapes that the fast path reads raw or decodes: DEFAULT, COMMENT, ENUM and SET lists,
//      LIKE patterns, INSERT and UPDATE values, SHOW LIKE and ALTER ADD COLUMN DEFAULT, in both quote
//      styles, with the control escapes, doubled quotes, unknown escapes, non-ASCII and backticks.
//   3. Double-quoted tokens used as column list entries in PARTITION BY, ORDER BY, GROUP BY, select,
//      UPDATE, DELETE and function arguments.
//
// Inputs come from a seeded generator (seed 20260479), plus fast-hit controls that must stay handled
// and saved regressions. For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, for default
//     and trimQuery: false options, with the error name, message, location, found and expected fields.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must equal the baseline parse and its `ast` must equal the baseline
//     astify, with key order and undefined-vs-missing preserved.
//   - Success, failure, then the same success on one candidate instance must give equal results.
//   - Mutating a returned candidate object, or a tryFast result, must not change the next parse.
//   - A handled `ast` must pass the shape guard for its statement kind when the baseline also does.
//
// Mismatches are written to bench-results/mismatches/b79-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b79.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'
import { eachAst, holdsForAll } from './guard-util.mts'
import {
  isAlter,
  isCreateTable,
  isDelete,
  isInsert_Replace,
  isSelect,
  isUpdate,
} from '../test/types/mysql/types.guard.ts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b79')
const SEED = 20260479
const MIN_INPUTS = 6000
const PREFIX = 'b79'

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
const NOTRIM = OPTION_SETS[1].opts
const DEFAULT_OPTS = OPTION_SETS[0].opts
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

// Mutates a returned value in place: appends to arrays and retags the top-level type.
function mutate(value: unknown): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.push('mutated')
    return
  }
  const obj = value as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    const child = obj[key]
    if (Array.isArray(child)) child.push('mutated')
  }
  if (typeof obj.type === 'string') obj.type = 'mutated'
}

// Shape guard for the statement kind, or null when the statement has no guard here.
type Check = (node: unknown) => boolean | null
function guardFor(sql: string): Check | null {
  const word = sql.trimStart().split(/\s+/, 2).map((w) => w.toUpperCase())
  if (word[0] === 'SELECT') return isSelect
  if (word[0] === 'INSERT') return isInsert_Replace
  if (word[0] === 'UPDATE') return isUpdate
  if (word[0] === 'DELETE') return isDelete
  if (word[0] === 'ALTER') return isAlter
  if (word[0] === 'CREATE' && word[1] === 'TABLE') return isCreateTable
  return null
}

// ---------------------------------------------------------------------------------------------
// Seeded PRNG (mulberry32). The seed is fixed so the generated set is reproducible.
let rngState = SEED >>> 0
function rng(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0
  let t = rngState
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function shuffle<T>(items: T[]): T[] {
  const out = items.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Group 1: LIKE-family operands followed by adjacent operators, across statement contexts.
const LIKE_OPERANDS = [
  '1', '-1', '+1', '1.5', '1e2', '0x41', '0b01', '0b1010', "X'41'", "b'01'", 'TRUE', 'NULL',
  "DATE '2020-03-01'", "TIMESTAMP '2020-03-01 00:00:00'", "'abc'", '"abc"', "'a\\'b'",
  'b', 't.b', 'ABS(b)', "CONCAT(b, '%')", '(a)', 'CURRENT_DATE',
]
const LIKE_OPERATORS = ['LIKE', 'NOT LIKE', 'SOUNDS LIKE', 'REGEXP', 'RLIKE', 'NOT REGEXP']
const LIKE_TAILS = [
  '', ' + 1', ' + b', ' - 1', ' * 2', ' / 2', ' DIV 2', ' MOD 2', ' % 2', ' || b', ' && b',
  ' & 1', ' | b', ' ^ b', ' << 1', ' >> 1', ' AND b', ' OR b', ' = 1', ' <> 1', ' IS NULL',
  ' IS NOT NULL', ' COLLATE utf8_bin', " ESCAPE '!'", ' IN (1, 2)', ' BETWEEN 1 AND 2',
]
// Each context takes a predicate `a OP operand TAIL` and places it in a statement position.
const LIKE_CONTEXTS: ((p: string) => string)[] = [
  (p) => `SELECT ${p} AS r FROM t`,
  (p) => `SELECT id FROM t WHERE ${p}`,
  (p) => `SELECT id FROM t GROUP BY id HAVING ${p}`,
  (p) => `SELECT x FROM t1 JOIN t2 ON ${p}`,
  (p) => `UPDATE t SET v = 1 WHERE ${p}`,
  (p) => `UPDATE t SET v = ${p} WHERE id = 2`,
  (p) => `DELETE FROM t WHERE ${p}`,
  (p) => `INSERT INTO t (v) VALUES (${p})`,
  (p) => `INSERT INTO t (v) VALUES (1) ON DUPLICATE KEY UPDATE v = ${p}`,
  (p) => `SELECT CASE WHEN ${p} THEN 1 ELSE 0 END AS r FROM t`,
  (p) => `SELECT CONCAT(${p}, 'x') AS r FROM t`,
  (p) => `SELECT ABS(${p}) AS r FROM t`,
  (p) => `SELECT id FROM t WHERE (${p})`,
  (p) => `SELECT id FROM t WHERE x IN (${p})`,
]

// ---------------------------------------------------------------------------------------------
// Group 2: string escapes in the places where the fast path reads string tokens.
const BODIES = [
  'a\\bb', 'a\\fb', 'a\\nb', 'a\\rb', 'a\\tb', 'a\\0b', 'a\\Zb', 'a\\%b', 'a\\_b', 'a\\\\b',
  "a\\'b", 'a\\"b', 'a\\xb', 'a\\qb', 'a\\ b', "a''b", 'a""b', 'aéb', 'a`b', 'a\\\\', 'a\\',
  'a\nb', 'a\tb',
]
const STRING_VALUES: string[] = []
for (const body of BODIES) {
  STRING_VALUES.push(`'${body}'`, `"${body}"`)
}
const STRING_PLACES: ((v: string) => string)[] = [
  (v) => `CREATE TABLE t (a TEXT DEFAULT ${v})`,
  (v) => `CREATE TABLE t (a VARCHAR(8) DEFAULT ${v} COMMENT 'c')`,
  (v) => `CREATE TABLE t (a TEXT COMMENT ${v})`,
  (v) => `CREATE TABLE t (a ENUM(${v}, 'y'))`,
  (v) => `CREATE TABLE t (a SET(${v}))`,
  (v) => `SELECT a LIKE ${v} FROM t`,
  (v) => `SHOW TABLES LIKE ${v}`,
  (v) => `INSERT INTO t (a) VALUES (${v})`,
  (v) => `UPDATE t SET a = ${v} WHERE id = 1`,
  (v) => `ALTER TABLE t ADD COLUMN a TEXT DEFAULT ${v}`,
  (v) => `SELECT ${v} AS r FROM t`,
]
const STRING_VARIANTS: ((sql: string) => string)[] = [
  (sql) => sql,
  (sql) => `\t${sql}`,
  (sql) => `${sql} ;`,
  (sql) => `${sql}\n`,
]

// ---------------------------------------------------------------------------------------------
// Group 3: double-quoted tokens where the fast path must decide between a string and a column.
const DQ_KEYS = [
  '"abc"', '"a b"', '"x""y"', '"a\\nb"', '"a\\"b"', '"A"', '"1"', '"a`b"', '"a\\\\b"', '"abc_1"',
  '"ab\'c"', '"é"',
]
const DQ_CONTEXTS: ((k: string) => string)[] = [
  (k) => `SELECT SUM(x) OVER (PARTITION BY ${k}) FROM t`,
  (k) => `SELECT SUM(x) OVER (ORDER BY ${k}) FROM t`,
  (k) => `SELECT SUM(x) OVER (PARTITION BY a ORDER BY ${k} DESC) FROM t`,
  (k) => `SELECT RANK() OVER (PARTITION BY ${k}, b ORDER BY c) AS r FROM t`,
  (k) => `SELECT ${k}, COUNT(*) FROM t GROUP BY ${k}`,
  (k) => `SELECT a FROM t GROUP BY ${k} ORDER BY ${k}`,
  (k) => `SELECT a FROM t ORDER BY ${k}`,
  (k) => `SELECT a FROM t WHERE ${k} = 1`,
  (k) => `UPDATE t SET v = ${k} WHERE ${k} = 1`,
  (k) => `UPDATE t SET v = 1 ORDER BY ${k} LIMIT 1`,
  (k) => `DELETE FROM t WHERE ${k} = 1`,
  (k) => `DELETE FROM t ORDER BY ${k} LIMIT 1`,
  (k) => `SELECT CONCAT(${k}, 'x') AS r FROM t`,
  (k) => `SELECT ABS(${k}) FROM t`,
  (k) => `SELECT MAX(${k}) OVER (PARTITION BY ${k}) FROM t`,
  (k) => `SELECT ${k} + 1 AS r FROM t`,
]
const DQ_VARIANTS: ((sql: string) => string)[] = [
  (sql) => sql,
  (sql) => `\t${sql}`,
  (sql) => `${sql} ;`,
  (sql) => `${sql}\n`,
]

// ---------------------------------------------------------------------------------------------
// Fast-hit controls. Each one is handled by the fast path today, so a decline means the fast path
// silently stopped hitting. Forms that decline on purpose (for example `LIKE 0b01` in a SELECT list
// and a double-quoted PARTITION BY key) are not controls.
const CONTROLS = [
  "SELECT a LIKE 'x%' AS r FROM t",
  "SELECT a REGEXP 'x' FROM t",
  'SELECT a SOUNDS LIKE b FROM t',
  'SELECT a + 1 AS r FROM t',
  "SELECT id FROM t WHERE val NOT LIKE 'x_%'",
  "SELECT CASE WHEN a LIKE 'x%' THEN 1 ELSE 0 END FROM t",
  "UPDATE t SET v = 1 WHERE a LIKE 'x'",
  "DELETE FROM t WHERE a LIKE 'x%'",
  'INSERT INTO t (v) VALUES (1) ON DUPLICATE KEY UPDATE v = VALUES(v)',
  "INSERT INTO t (a) VALUES ('x')",
  "CREATE TABLE t (a TEXT DEFAULT 'abc')",
  "ALTER TABLE t ADD a TEXT DEFAULT 'abc'",
  "CREATE TABLE t (a ENUM('x','y') DEFAULT 'x')",
  'SELECT SUM(x) OVER (PARTITION BY a ORDER BY b) FROM t',
  'SELECT SUM(x) OVER (PARTITION BY `a`) FROM t',
  'SELECT SUM(x) OVER () FROM t',
  'SELECT a FROM t ORDER BY a',
  'SELECT a FROM t GROUP BY a',
  'UPDATE t SET v = 1 WHERE id = 1',
  'DELETE FROM t WHERE id = 1',
  "SHOW COLUMNS FROM t LIKE 'a%'",
  "SHOW TABLES LIKE 'a%'",
  "SELECT CONCAT(a, 'x') FROM t",
  'SELECT ABS(a) + 1 FROM t',
  "SELECT a FROM t WHERE a = 'x' AND b = 2",
  'SELECT a FROM t WHERE a LIKE b',
  'SELECT a LIKE b + 1 AS r FROM t',
  'SELECT a LIKE 1 AS r FROM t',
  'SELECT a FROM t WHERE "abc" = a',
  'SELECT a, "abc" FROM t',
  'SELECT CONCAT("abc", \'x\') FROM t',
  "SELECT a FROM t WHERE a = 'x\\ty'",
  "UPDATE t SET v = 'a\\nb' WHERE id = 1",
  "INSERT INTO t (a) VALUES ('a\\'b')",
  "SELECT a FROM t WHERE a LIKE 'a\\%b'",
  "SELECT a FROM t WHERE a LIKE 'a\\_b'",
  "SHOW TABLES LIKE 'a\\\\b'",
]

interface Input { sql: string, group: string }
interface Problem { sql: string, group: string, kind: string, detail: string }

// Generates the 6,000+ inputs. Each group is deduplicated before sampling.
function buildInputs(): { groups: Record<string, Input[]>, controls: Input[] } {
  const groups: Record<string, Input[]> = { 'like-operators': [], 'string-escapes': [], 'double-quoted-keys': [] }

  const likeAll = new Set<string>()
  for (const operand of LIKE_OPERANDS) {
    for (const op of LIKE_OPERATORS) {
      for (const tail of LIKE_TAILS) {
        for (const context of LIKE_CONTEXTS) likeAll.add(context(`a ${op} ${operand}${tail}`))
      }
    }
  }
  for (const sql of shuffle([...likeAll]).slice(0, 3600)) groups['like-operators'].push({ sql, group: 'like-operators' })

  const stringAll = new Set<string>()
  for (const v of STRING_VALUES) {
    for (const place of STRING_PLACES) {
      for (const variant of STRING_VARIANTS) stringAll.add(variant(place(v)))
    }
  }
  for (const sql of stringAll) groups['string-escapes'].push({ sql, group: 'string-escapes' })

  const dqAll = new Set<string>()
  for (const k of DQ_KEYS) {
    for (const context of DQ_CONTEXTS) {
      for (const variant of DQ_VARIANTS) dqAll.add(variant(context(k)))
    }
  }
  for (const sql of dqAll) groups['double-quoted-keys'].push({ sql, group: 'double-quoted-keys' })

  const total = Object.values(groups).reduce((n, list) => n + list.length, 0)
  if (total < MIN_INPUTS) throw new Error(`generated ${total} inputs, need at least ${MIN_INPUTS}`)
  return { groups, controls: CONTROLS.map((sql) => ({ sql, group: 'controls' })) }
}

const { groups, controls } = buildInputs()

interface Tally { inputs: number, handled: number, declined: number, rejected: number, problems: number, typeIssues: number }
const tallies: Record<string, Tally> = {}
function tallyFor(group: string): Tally {
  if (!tallies[group]) tallies[group] = { inputs: 0, handled: 0, declined: 0, rejected: 0, problems: 0, typeIssues: 0 }
  return tallies[group]
}

const problems: Problem[] = []
function problem(sql: string, group: string, kind: string, detail: string): void {
  problems.push({ sql, group, kind, detail })
  tallyFor(group).problems += 1
}

// Runs every check for one input. Returns 'handled', 'declined' or 'rejected' (baseline throws).
function check(sql: string, group: string): 'handled' | 'declined' | 'rejected' {
  tallyFor(group).inputs += 1

  // Public API: parse and astify on both option sets, candidate against baseline.
  let baselineThrew = false
  const baseNotrimParse = { value: undefined as unknown, ok: false }
  let baseNotrimAstify: Outcome = { ok: false, error: {} }
  for (const { opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const base = run(() => baseline[api](sql, opts))
      const cand = run(() => candidate[api](sql, opts))
      if (!base.ok) baselineThrew = true
      if (encode(cand) !== encode(base)) {
        problem(sql, group, `${api}-${opts === NOTRIM ? 'notrim' : 'default'}`, 'candidate public result differs from baseline')
      }
      if (opts === NOTRIM && api === 'parse') {
        baseNotrimParse.ok = base.ok
        baseNotrimParse.value = base.ok ? base.value : undefined
      }
      if (opts === NOTRIM && api === 'astify') baseNotrimAstify = base
    }
  }

  // Success, failure, then the same success on one candidate instance.
  const first = encode(run(() => candidate.parse(sql, DEFAULT_OPTS)))
  run(() => candidate.parse('SELECT x FROM t WHERE a LIKE b =', DEFAULT_OPTS))
  const again = encode(run(() => candidate.parse(sql, DEFAULT_OPTS)))
  if (first !== again) problem(sql, group, 'reused-instance', 'second parse after a failure differs')

  // Mutating a returned candidate object must not change the next parse.
  const mutated = run(() => candidate.parse(sql, NOTRIM))
  if (mutated.ok) mutate(mutated.value)
  const afterMutation = encode(run(() => candidate.parse(sql, NOTRIM)))
  if (afterMutation !== encode(run(() => baseline.parse(sql, NOTRIM)))) {
    problem(sql, group, 'mutation-leak', 'parse after mutating a returned object differs from baseline')
  }

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problem(sql, group, 'tryFast-threw', String((fast.error as { message?: unknown }).message))
    return 'declined'
  }
  if (fast.value === UNSUPPORTED) {
    if (baselineThrew) {
      tallyFor(group).rejected += 1
      return 'rejected'
    }
    tallyFor(group).declined += 1
    return 'declined'
  }
  tallyFor(group).handled += 1
  if (baselineThrew) {
    problem(sql, group, 'fast-handled-peggy-rejects', 'tryFast returned a result for input Peggy rejects')
    return 'handled'
  }

  const fastEncoded = encode(fast.value)
  if (fastEncoded !== encode(baseNotrimParse.value)) {
    problem(sql, group, 'fast-parse-value', 'tryFast result differs from baseline parse')
  }
  const ast = (fast.value as { ast?: unknown }).ast
  if (encode(ast) !== encode(baseNotrimAstify.ok ? baseNotrimAstify.value : undefined)) {
    problem(sql, group, 'fast-astify-value', 'tryFast ast differs from baseline astify')
  }

  // Shape guard. A failure on the fast ast counts as a bug only when the baseline ast passes.
  // Runs before the mutation step below, which edits the same object.
  const guard = guardFor(sql)
  if (guard && baseNotrimParse.ok) {
    const fastOk = holdsForAll(eachAst(ast), guard)
    const baseOk = holdsForAll(eachAst((baseNotrimParse.value as { ast?: unknown }).ast), guard)
    if (fastOk === false && baseOk !== false) {
      problem(sql, group, 'guard-violation', 'fast ast fails the shape guard')
    } else if (fastOk === false) {
      tallyFor(group).typeIssues += 1
    }
  }

  // Mutating a tryFast result must not leak into the next tryFast call.
  mutate(fast.value)
  const next = run(() => tryFast(sql, FAST_OPTS))
  if (!next.ok || encode(next.value) !== fastEncoded) {
    problem(sql, group, 'fast-mutation-leak', 'tryFast result changed after mutating an earlier result')
  }
  return 'handled'
}

// Saved regressions replay first.
const saved = fs.readdirSync(REGRESSIONS).filter((f) => new RegExp(`^${PREFIX}-\\d+\\.json$`).test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}
if (saved.length > 0) console.log(`[regressions] replayed ${saved.length}`)

// Controls: every one must be handled. Only the fast-hit control check decides the control result.
let controlMisses = 0
for (const { sql, group } of controls) {
  if (check(sql, group) !== 'handled') {
    controlMisses += 1
    console.log(`[controls] control declined or rejected: ${JSON.stringify(sql)}`)
  }
}
console.log(`[controls] inputs: ${controls.length}, handled: ${controls.length - controlMisses}`)

for (const [name, list] of Object.entries(groups)) {
  for (const { sql, group } of shuffle(list)) check(sql, group)
  const t = tallyFor(name)
  console.log(`[${name}] inputs: ${t.inputs}, handled: ${t.handled}, declined: ${t.declined}, rejected by Peggy: ${t.rejected}, mismatches: ${t.problems}, guard type-issues: ${t.typeIssues}`)
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `${PREFIX}-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, group: p.group, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.group}/${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

const totalInputs = Object.values(groups).reduce((n, list) => n + list.length, 0)
const totalProblems = problems.length
console.log(`generated inputs: ${totalInputs}, controls: ${controls.length}, mismatches: ${totalProblems}, control misses: ${controlMisses}`)
if (totalProblems > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
