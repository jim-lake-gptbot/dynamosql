import { referenceParser } from './nested-projection.mts'
// Regression and divergence test for INSERT ... SELECT ... ON DUPLICATE KEY UPDATE with table aliases
// in the SELECT, including aliases named `null`, `NULL`, and the backtick forms.
//
// Frozen Peggy adds the ODKU column references to columnList with the qualifier as written. An alias
// named exactly `null` collides with the unqualified-column marker 'null' in the fast path's
// columnList entries (`select::null::a`). Peggy drops that entry as a duplicate, and the fast path
// keeps it, so columnList differs (replay group "aliases", 9 inputs). The fast path now declines
// when a select table alias is exactly `null` (case-sensitive, as the marker is). Peggy answers those
// inputs. Other aliases, including `NULL`, match Peggy and stay on the fast path.
//
// MySQL 8.4 evidence (scratch database zz_parser_chk, one table per statement):
//   - INSERT INTO t (a) SELECT `null`.a FROM u `null` ON DUPLICATE KEY UPDATE a = a: error 1052
//     (column a ambiguous). With a = VALUES(a) the statement is accepted.
//   - Unqualified ODKU references (a = a, b = a) are ambiguous (1052) when the target and the select
//     both have column a. The matrix therefore uses VALUES(col) and qualified references only.
//   - Unquoted null and NULL are reserved words: `FROM u null` and `NULL.a` are syntax errors (1064).
//     They are not inputs here. The quoted `null` and `NULL` are.
//   - Qualified ODKU references are accepted when the qualifier is a source alias (`x.a`, `null`.a,
//     `NULL`.a) and rejected (1054) when it is not.
//   - VALUES(a) forms, duplicate entries and `a = VALUES(a), a = VALUES(a)` are accepted for every
//     alias in the matrix.
//
// Checks per input, the same as difftest/b81.mts: parse and astify on default and trimQuery false,
// tryFast handled or UNSUPPORTED, key order and undefined preservation, success/failure/success reuse,
// mutation isolation, and the INSERT shape guard. Must-hit controls must be handled by tryFast. Inputs
// with a select alias named `null` are collision inputs: tryFast must decline them, and Peggy's
// result must match the public API. Each must-decline control must be declined by tryFast.
//
// Mismatches are written to bench-results/mismatches/b82-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch, explicit-expectation failure or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b82.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { eachAst, holdsForAll } from './guard-util.mts'
import { isInsert_Replace } from '../test/types/mysql/types.guard.ts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b82')
const SEED = 20260482
const PREFIX = 'b82'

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

// Seeded PRNG (mulberry32) used to shuffle the order of checks.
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
// Inputs. A select alias is the text as written, so `null` and `` `null` `` are different spellings
// of the same name. The qualifier is the same text as the alias.
interface Input { sql: string, collision: boolean }

// Alias spellings. null means no alias on the table `u`.
const ALIASES: (string | null)[] = [null, 'x', 'a', '`null`', '`NULL`']

// Only the quoted `null` is the collision. The unquoted words null and NULL are reserved in MySQL 8.4.
function isCollision(alias: string | null): boolean {
  return alias === '`null`'
}

// True when the select's table alias is exactly `null` (case-sensitive, as the marker is).
function hasNullAlias(sql: string): boolean {
  return /\bFROM u (?:AS )?(?:null|`null`) /.test(sql)
}

function buildInputs(): Input[] {
  const out = new Map<string, Input>()
  const add = (sql: string, collision: boolean): void => {
    out.set(sql, { sql, collision })
  }
  for (const alias of ALIASES) {
    const collision = isCollision(alias)
    const qual = alias ?? 'u'
    const projections = alias === null
      ? ['SELECT a, b FROM u', 'SELECT u.a, u.b FROM u']
      : [`SELECT a, b FROM u ${alias}`, `SELECT ${qual}.a, ${qual}.b FROM u ${alias}`, `SELECT ${qual}.a, ${qual}.b FROM u AS ${alias}`]
    const assigns: string[] = [
      'a = VALUES(a)',
      'b = VALUES(b)',
      'a = VALUES(a), a = VALUES(a)',
      'b = VALUES(b), a = VALUES(a)',
      `a = ${qual}.a`,
      `a = ${qual}.a, b = VALUES(b)`,
    ]
    // Unqualified ODKU references such as `a = a` are ambiguous (MySQL 1052) when the target and the
    // select both have column a, so the matrix uses VALUES(col) and qualified references only.
    for (const select of projections) {
      for (const assign of assigns) {
        add(`INSERT INTO t (a, b) ${select} ON DUPLICATE KEY UPDATE ${assign}`, collision)
        add(`INSERT INTO t (a, b) ${select} ON DUPLICATE KEY UPDATE ${assign};`, collision)
      }
    }
  }
  return [...out.values()]
}

// Must-hit controls: ordinary aliases, unqualified references, duplicates and VALUES(a). The fast
// path must handle each of these.
const MUST_HIT = [
  'INSERT INTO t (a) SELECT a FROM u ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'INSERT INTO t (a, b) SELECT a, b FROM u ON DUPLICATE KEY UPDATE b = VALUES(b), a = VALUES(a)',
  'INSERT INTO t (a) SELECT a FROM u ON DUPLICATE KEY UPDATE a = VALUES(a), a = VALUES(a)',
  'INSERT INTO t (a) SELECT x.a FROM u x ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'INSERT INTO t (a, b) SELECT a.a, a.b FROM u a ON DUPLICATE KEY UPDATE b = VALUES(b)',
  'INSERT INTO t (a) SELECT `NULL`.a FROM u `NULL` ON DUPLICATE KEY UPDATE a = VALUES(a)',
]

// Must-decline controls: a select alias named `null`. The fast path must return UNSUPPORTED, and
// Peggy's result is the one callers get.
const MUST_DECLINE = [
  'INSERT INTO t (a) SELECT `null`.a FROM u `null` ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'INSERT INTO t (a) SELECT `null`.a FROM u AS `null` ON DUPLICATE KEY UPDATE a = `null`.a',
]

const inputs = buildInputs()
const rawCount = inputs.length

interface Tally { inputs: number, handled: number, declined: number, rejected: number, collisions: number, problems: number, typeIssues: number }
const tallies: Record<string, Tally> = {}
function tallyFor(group: string): Tally {
  if (!tallies[group]) tallies[group] = { inputs: 0, handled: 0, declined: 0, rejected: 0, collisions: 0, problems: 0, typeIssues: 0 }
  return tallies[group]
}

interface Problem { sql: string, group: string, kind: string, detail: string }
const problems: Problem[] = []
function problem(sql: string, group: string, kind: string, detail: string): void {
  problems.push({ sql, group, kind, detail })
  tallyFor(group).problems += 1
}

// Field-by-field expectations for an input that the fast path handled. The tableList is the same
// for every input in this file, and the last columnList entry is the insert's own column.
function explicitProblem(parsed: unknown, sql: string): string | null {
  const tree = parsed as { tableList: unknown, columnList: unknown[] }
  const failed: string[] = []
  if (JSON.stringify(tree.tableList) !== '["select::null::u","insert::null::t"]') failed.push('tableList')
  const last = tree.columnList[tree.columnList.length - 1]
  if (/\(a, b\)/.test(sql)) {
    if (last !== 'insert::t::b') failed.push(`last columnList entry is ${String(last)}`)
  } else if (last !== 'insert::t::a') {
    failed.push(`last columnList entry is ${String(last)}`)
  }
  return failed.length > 0 ? `explicit expectations failed: ${failed.join(', ')}` : null
}

// Runs every check for one input. Returns 'handled', 'declined' or 'rejected' (Peggy throws).
function check(input: Input, group: string): 'handled' | 'declined' | 'rejected' {
  const { sql, collision } = input
  const t = tallyFor(group)
  t.inputs += 1
  if (collision) t.collisions += 1

  // Public API: parse and astify on both option sets, candidate against the baseline.
  let referenceThrew = false
  for (const { name, opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const ref = run(() => baseline[api](sql, opts))
      if (!ref.ok) referenceThrew = true
      const cand = run(() => candidate[api](sql, opts))
      if (encode(cand) !== encode(ref)) {
        problem(sql, group, `${api}-${name}`, 'candidate public result differs from baseline')
      }
      if (api === 'parse' && name === 'default' && cand.ok) {
        const failure = explicitProblem(cand.value, sql)
        if (failure !== null) problem(sql, group, 'explicit-expectation', failure)
      }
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
    problem(sql, group, 'mutation-leak', 'parse after mutating a returned object differs from the reference')
  }

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problem(sql, group, 'tryFast-threw', String((fast.error as { message?: unknown }).message))
    return 'declined'
  }
  if (collision) {
    if (fast.value !== UNSUPPORTED) {
      problem(sql, group, 'collision-handled', 'tryFast handled an input whose select alias is `null`')
      return 'handled'
    }
    t.declined += 1
    return 'declined'
  }
  if (fast.value === UNSUPPORTED) {
    if (referenceThrew) {
      t.rejected += 1
      return 'rejected'
    }
    t.declined += 1
    return 'declined'
  }
  t.handled += 1
  if (referenceThrew) {
    problem(sql, group, 'fast-handled-peggy-rejects', 'tryFast returned a result for input Peggy rejects')
    return 'handled'
  }

  const refParse = run(() => baseline.parse(sql, NOTRIM))
  const refAstify = run(() => baseline.astify(sql, NOTRIM))
  const fastEncoded = encode(fast.value)
  if (fastEncoded !== encode(refParse.ok ? refParse.value : undefined)) {
    problem(sql, group, 'fast-parse-value', 'tryFast result differs from the reference parse')
  }
  const ast = (fast.value as { ast?: unknown }).ast
  if (encode(ast) !== encode(refAstify.ok ? refAstify.value : undefined)) {
    problem(sql, group, 'fast-astify-value', 'tryFast ast differs from the reference astify')
  }

  // Shape guard. A failure on the fast ast counts as a bug only when the reference ast passes.
  if (refParse.ok) {
    const fastOk = holdsForAll(eachAst(ast), isInsert_Replace)
    const refOk = holdsForAll(eachAst((refParse.value as { ast?: unknown }).ast), isInsert_Replace)
    if (fastOk === false && refOk !== false) {
      problem(sql, group, 'guard-violation', 'fast ast fails the shape guard')
    } else if (fastOk === false) {
      t.typeIssues += 1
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
  check({ sql, collision: hasNullAlias(sql) }, 'regression')
}
if (saved.length > 0) console.log(`[regressions] replayed ${saved.length}`)

let controlMisses = 0
for (const sql of MUST_HIT) {
  if (check({ sql, collision: false }, 'must-hit') !== 'handled') {
    controlMisses += 1
    console.log(`[must-hit] control declined or rejected: ${JSON.stringify(sql)}`)
  }
}
for (const sql of MUST_DECLINE) {
  if (check({ sql, collision: true }, 'must-decline') !== 'declined') {
    controlMisses += 1
    console.log(`[must-decline] control not declined by tryFast: ${JSON.stringify(sql)}`)
  }
}
console.log(`[controls] must-hit: ${MUST_HIT.length}, must-decline: ${MUST_DECLINE.length}, misses: ${controlMisses}`)

for (const input of shuffle(inputs)) check(input, 'matrix')
{
  const t = tallyFor('matrix')
  console.log(`[matrix] inputs: ${t.inputs}, collision inputs: ${t.collisions}, handled: ${t.handled}, declined: ${t.declined}, rejected by Peggy: ${t.rejected}, mismatches: ${t.problems}, guard type-issues: ${t.typeIssues}`)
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

const totalProblems = problems.length
console.log(`generated inputs: ${rawCount}, controls: ${MUST_HIT.length + MUST_DECLINE.length}, mismatches: ${totalProblems}, control misses: ${controlMisses}`)
if (totalProblems > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
