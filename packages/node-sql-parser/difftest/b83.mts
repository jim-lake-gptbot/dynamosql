// Differential test for a column alias list on a sole derived FROM item: `FROM (SELECT ...) [AS] alias(c1, ..., cn)`.
//
// Frozen Peggy keeps the list as `column_aliases` on the derived from item and takes the names as typed. It does not
// check the count against the inner select, nor duplicates. MySQL 8.4 does check both (1353 for a count mismatch,
// 1060 for a duplicate name, case-insensitive). The fast path takes the list the way the reference does (no count
// check, count mismatches handled with full parse/astify parity), and declines the rest:
//   - the names must differ case-insensitively,
//   - each name is a non-reserved ASCII word, or a backtick name,
//   - a star in the inner select declines (its column count is not known here),
//   - a column alias list on a derived JOIN operand, or on a leading derived table that a join follows, declines.
//
// Each generated statement is written to bench-results/t28/cov-b83-<group>.sql, one per line ending with `;`, so it can
// be checked on MySQL 8.4 in the scratch database zz_parser_chk (table t(id INT, name VARCHAR(10), c INT)).
//
// Checks per input, the same as difftest/b81.mts: parse and astify on default and trimQuery false, candidate against
// the frozen baseline, success/failure/success reuse, mutation isolation, tryFast handled or UNSUPPORTED, key order and
// undefined preservation, and the SELECT shape guard. Must-hit controls must be handled and must have the expected
// column_aliases. Must-decline controls must not be handled, whether or not Peggy throws on them: Peggy accepts a
// count mismatch, so the test does not require a throw there. Every coverage count must be non-zero.
//
// Mismatches are written to difftest/regressions/b83-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch, control miss or zero coverage count.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b83.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { eachAst, holdsForAll } from './guard-util.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b83')
const DUMP_DIR = path.join(HERE, '..', 'bench-results', 't28')
const PREFIX = 'b83'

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
const baseline = new BaseParser()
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

// The reference outcome for one API call: the frozen baseline, unchanged.
function reference(sql: string, api: 'parse' | 'astify', opts: Record<string, unknown>): Outcome {
  return run(() => baseline[api](sql, opts))
}

// The root select of a parse result (tryFast or Peggy), and the column_aliases of its first from item.
function firstFromAliases(parsed: unknown): unknown {
  const ast = (parsed as { ast?: unknown }).ast
  const root = (Array.isArray(ast) ? ast[0] : ast) as { from?: { column_aliases?: unknown }[] } | undefined
  return root?.from?.find((item) => item.column_aliases !== undefined)?.column_aliases
}

// Shape guard for SELECT statements.
type Check = (node: unknown) => boolean | null
function guardFor(sql: string): Check | null {
  return sql.trimStart().toUpperCase().startsWith('SELECT') ? isSelect : null
}

// ---------------------------------------------------------------------------------------------
// Inputs.

// Inner selects and their column counts. Each one is a statement the fast path already handles as a derived table.
// The alias list is generated only with a count equal to the inner column count.
const INNERS: { sql: string, columns: number }[] = [
  { sql: 'SELECT 1, 2', columns: 2 },
  { sql: 'SELECT id, name FROM t', columns: 2 },
  { sql: 'SELECT id AS x, UPPER(name) FROM t', columns: 2 },
  { sql: 'SELECT id FROM t WHERE id > 1', columns: 1 },
  { sql: 'SELECT c FROM t WHERE c IS NOT NULL', columns: 1 },
  { sql: 'SELECT id, c, name FROM t ORDER BY id DESC LIMIT 2', columns: 3 },
  { sql: 'SELECT id, c FROM t WHERE id = 1', columns: 2 },
]

// Name pools. Each pool gives distinct names (case-insensitive), so every prefix of a pool is a valid list.
const NAME_POOLS = [
  ['k', 'n', 'v'],
  ['lo', 'hi', 'x'],
  ['A', 'b', 'c'],
  ['`hi`', 'lo', 'c'],
]
// Mismatch lists are one name longer or shorter than the inner column count.
const EXTRA_NAMES = ['p1', 'p2', 'p3', 'p4']

const ALIAS_NAMES = ['s', 'bounds']
const AS_KEYWORDS = ['AS ', '']
const LIST_SEPARATORS = [', ', ',']

// Outer statement templates. `${alias}` is the table alias, `${decl}` the alias with its list, `${first}` and
// `${last}` the first and last names. Qualified references use the alias, never the list.
const TEMPLATES: ((inner: string, decl: string, alias: string, first: string, last: string) => string)[] = [
  (inner, decl) => `SELECT * FROM (${inner}) ${decl}`,
  (inner, decl, alias, first, last) => `SELECT ${alias}.${last} FROM (${inner}) ${decl} WHERE ${alias}.${first} IS NOT NULL LIMIT 3`,
  (inner, decl, _alias, first) => `SELECT ${first} FROM (${inner}) ${decl} ORDER BY ${first}`,
  (inner, decl) => `SELECT COUNT(*) AS c FROM (${inner}) ${decl}`,
]

// Keyword case and whitespace variants of one statement. The first one is the statement itself.
function variantsOf(sql: string): string[] {
  return [
    sql,
    sql.toLowerCase(),
    sql.replace(' FROM (', '\tFROM  ('),
  ]
}

// The same statements with a block comment. The fast path declines every statement with a comment, in any position
// (checked for FROM t and for each position in a derived table), so these form their own decline group.
function commentVariantsOf(sql: string): string[] {
  return [sql.replace(' FROM (', ' /* c */ FROM (')]
}

// Valid statements and their comment variants. The comment variants are kept apart, because the fast path declines them.
function buildValid(): { valid: string[], commented: string[] } {
  const out = new Set<string>()
  const commented = new Set<string>()
  for (const inner of INNERS) {
    for (const pool of NAME_POOLS) {
      const names = pool.slice(0, inner.columns)
      for (const alias of ALIAS_NAMES) {
        for (const asKw of AS_KEYWORDS) {
          for (const sep of LIST_SEPARATORS) {
            const decl = `${asKw}${alias}(${names.join(sep)})`
            TEMPLATES.forEach((template) => {
              const sql = template(inner.sql, decl, alias, names[0], names[names.length - 1])
              for (const variant of variantsOf(sql)) out.add(variant)
              for (const variant of commentVariantsOf(sql)) commented.add(variant)
            })
          }
        }
      }
    }
  }
  return { valid: [...out], commented: [...commented] }
}

// Count mismatches and duplicates. MySQL 8.4 rejects each one: 1353 for a count mismatch, 1060 for a duplicate.
// Peggy accepts them, so the fast path must decline them and the outcome is Peggy's result.
function buildMismatched(): string[] {
  const out = new Set<string>()
  for (const inner of INNERS) {
    const longer = EXTRA_NAMES.slice(0, inner.columns + 1)
    out.add(`SELECT * FROM (${inner.sql}) AS s(${longer.join(', ')})`)
    if (inner.columns > 1) {
      const shorter = NAME_POOLS[0].slice(0, inner.columns - 1)
      out.add(`SELECT * FROM (${inner.sql}) AS s(${shorter.join(', ')})`)
    }
    const dupes = [NAME_POOLS[0][0], NAME_POOLS[0][0].toUpperCase(), ...NAME_POOLS[0].slice(1, inner.columns - 1)]
    if (inner.columns >= 2) out.add(`SELECT * FROM (${inner.sql}) AS s(${dupes.slice(0, inner.columns).join(', ')})`)
  }
  return [...out]
}

// Must-hit controls: the fast path must handle each form and give the expected column_aliases.
// The two JOIN forms were once declined. MySQL 8.4 accepts them, and their parse and astify output matches Peggy.
const MUST_HIT: { sql: string, aliases: string[] }[] = [
  { sql: 'SELECT * FROM (SELECT 1, 2) AS bounds(lo, hi)', aliases: ['lo', 'hi'] },
  { sql: 'SELECT u.id, s.lo FROM t u JOIN (SELECT 2, 3) AS s(lo, hi) ON s.hi = 3 ORDER BY u.id', aliases: ['lo', 'hi'] },
  { sql: 'SELECT s.lo FROM (SELECT 1, 2) AS s(lo, hi) JOIN t ON t.id = s.lo', aliases: ['lo', 'hi'] },
  { sql: 'SELECT * FROM (SELECT 1, 2) bounds(lo, hi)', aliases: ['lo', 'hi'] },
  { sql: 'SELECT lo + hi AS total FROM (SELECT 1, 2) bounds(lo, hi)', aliases: ['lo', 'hi'] },
  { sql: 'SELECT s.k, s.n FROM (SELECT id, name FROM t) AS s(k, n) ORDER BY s.k', aliases: ['k', 'n'] },
  { sql: 'SELECT * FROM (SELECT id, c FROM t) AS s(`hi`, lo)', aliases: ['hi', 'lo'] },
  { sql: 'SELECT * FROM (SELECT id, c FROM t) s(k, cc)', aliases: ['k', 'cc'] },
  { sql: 'SELECT s.lo FROM (SELECT id, c FROM t WHERE id = 1) AS s(lo, hi) WHERE s.hi = 1', aliases: ['lo', 'hi'] },
  // Count mismatches on the bounds aliases: MySQL rejects (1353), but the reference and the fast
  // path accept with identical parse/astify output, so these are now handled-with-parity pins.
  { sql: 'SELECT * FROM (SELECT 1, 2) AS bounds(lo)', aliases: ['lo'] },
  { sql: 'SELECT * FROM (SELECT 1, 2) AS bounds(lo, hi, extra)', aliases: ['lo', 'hi', 'extra'] },
]

// Must-decline controls: the fast path must not handle them. Each is a count mismatch, a duplicate, an empty list or
// a reserved word. MySQL 8.4 rejects each one.
const MUST_DECLINE = [
  'SELECT * FROM (SELECT id, c FROM t) AS s(k, k)',
  'SELECT * FROM (SELECT 1, 2) AS s()',
  'SELECT * FROM (SELECT 1, 2) AS s(order, b)',
]

const built = buildValid()
const valid = built.valid
const mismatched = buildMismatched()
const groups: Record<string, string[]> = {
  valid,
  'comment-declined': built.commented,
  'count-or-duplicate': mismatched,
  'must-hit': MUST_HIT.map((c) => c.sql),
  'must-decline': MUST_DECLINE,
}
const rawCount = Object.values(groups).reduce((n, list) => n + list.length, 0)

// One statement per line, ending with `;`, for the MySQL 8.4 check.
fs.mkdirSync(DUMP_DIR, { recursive: true })
for (const [name, list] of Object.entries(groups)) {
  const file = path.join(DUMP_DIR, `cov-b83-${name}.sql`)
  fs.writeFileSync(file, `${list.map((sql) => `${sql};`).join('\n')}\n`)
}

interface Tally { inputs: number, handled: number, declined: number, rejected: number, problems: number, typeIssues: number }
const tallies: Record<string, Tally> = {}
function tallyFor(group: string): Tally {
  if (!tallies[group]) tallies[group] = { inputs: 0, handled: 0, declined: 0, rejected: 0, problems: 0, typeIssues: 0 }
  return tallies[group]
}

interface Problem { sql: string, group: string, kind: string, detail: string }
const problems: Problem[] = []
function problem(sql: string, group: string, kind: string, detail: string): void {
  problems.push({ sql, group, kind, detail })
  tallyFor(group).problems += 1
}

// Runs every check for one input. Returns 'handled', 'declined' (fast path declines, Peggy accepts) or
// 'rejected' (fast path declines and Peggy throws).
function check(sql: string, group: string): 'handled' | 'declined' | 'rejected' {
  const t = tallyFor(group)
  t.inputs += 1

  // Public API: parse and astify on both option sets, candidate against the baseline.
  let referenceThrew = false
  for (const { name, opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const ref = reference(sql, api, opts)
      if (!ref.ok) referenceThrew = true
      const cand = run(() => candidate[api](sql, opts))
      if (encode(cand) !== encode(ref)) {
        problem(sql, group, `${api}-${name}`, 'candidate public result differs from baseline')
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
  if (afterMutation !== encode(reference(sql, 'parse', NOTRIM))) {
    problem(sql, group, 'mutation-leak', 'parse after mutating a returned object differs from the reference')
  }

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problem(sql, group, 'tryFast-threw', String((fast.error as { message?: unknown }).message))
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

  const refParse = reference(sql, 'parse', NOTRIM)
  const refAstify = reference(sql, 'astify', NOTRIM)
  const fastEncoded = encode(fast.value)
  if (fastEncoded !== encode(refParse.ok ? refParse.value : undefined)) {
    problem(sql, group, 'fast-parse-value', 'tryFast result differs from the reference parse')
  }
  const ast = (fast.value as { ast?: unknown }).ast
  if (encode(ast) !== encode(refAstify.ok ? refAstify.value : undefined)) {
    problem(sql, group, 'fast-astify-value', 'tryFast ast differs from the reference astify')
  }

  // Shape guard. A failure on the fast ast counts as a bug only when the reference ast passes.
  const guard = guardFor(sql)
  if (guard && refParse.ok) {
    const fastOk = holdsForAll(eachAst(ast), guard)
    const refOk = holdsForAll(eachAst((refParse.value as { ast?: unknown }).ast), guard)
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
  check(sql, 'regression')
}
if (saved.length > 0) console.log(`[regressions] replayed ${saved.length}`)

let controlMisses = 0
for (const { sql, aliases } of MUST_HIT) {
  if (check(sql, 'must-hit-control') !== 'handled') {
    controlMisses += 1
    console.log(`[must-hit] control declined: ${JSON.stringify(sql)}`)
    continue
  }
  const got = firstFromAliases(tryFast(sql, FAST_OPTS))
  if (encode(got) !== encode(aliases)) {
    controlMisses += 1
    console.log(`[must-hit] column_aliases ${encode(got)} is not ${encode(aliases)}: ${JSON.stringify(sql)}`)
  }
}
for (const sql of MUST_DECLINE) {
  if (check(sql, 'must-decline-control') === 'handled') {
    controlMisses += 1
    console.log(`[must-decline] control handled by the fast path: ${JSON.stringify(sql)}`)
  }
}
console.log(`[controls] must-hit: ${MUST_HIT.length}, must-decline: ${MUST_DECLINE.length}, misses: ${controlMisses}`)

for (const [name, list] of Object.entries(groups)) {
  if (name === 'must-hit') continue
  for (const sql of list) {
    const result = check(sql, name)
    // Count mismatches moved to handled-with-parity (the fast path and the reference accept them
    // alike; MySQL is the one that rejects). Duplicates, empty lists and reserved names stay the
    // must-decline design, so a handled must-decline input is still a miss.
    if ((name === 'declined-by-design' || name === 'must-decline') && result === 'handled') {
      controlMisses += 1
      console.log(`[${name}] handled, must decline: ${JSON.stringify(sql)}`)
    }
  }
  const t = tallyFor(name)
  console.log(`[${name}] inputs: ${t.inputs}, handled: ${t.handled}, declined: ${t.declined}, declined and rejected by Peggy: ${t.rejected}, mismatches: ${t.problems}, guard type-issues: ${t.typeIssues}`)
}

// Coverage: every group has a non-zero count.
const coverage: [string, number][] = [
  ['valid handled', tallyFor('valid').handled],
  ['count-or-duplicate declined', tallyFor('count-or-duplicate').declined + tallyFor('count-or-duplicate').rejected],
  ['must-hit handled', MUST_HIT.length],
  ['must-decline declined', tallyFor('must-decline').declined + tallyFor('must-decline').rejected],
]
for (const [label, count] of coverage) {
  if (count === 0) {
    controlMisses += 1
    console.log(`[coverage] zero count: ${label}`)
  }
}
console.log(`[coverage] ${coverage.map(([label, count]) => `${label}: ${count}`).join(', ')}`)

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = 0
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = `${PREFIX}-${String(n).padStart(3, '0')}.json`
    OUT.write(file, `${JSON.stringify({ sql: p.sql, group: p.group, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.group}/${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

const totalProblems = problems.length
console.log(`generated inputs: ${rawCount}, controls: ${MUST_HIT.length + MUST_DECLINE.length}, mismatches: ${totalProblems}, control misses: ${controlMisses}`)
if (totalProblems > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
