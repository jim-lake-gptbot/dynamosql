// Regression and divergence test for ALTER TABLE statements whose column name is `column` followed by
// a digit (`column1`, `column9x`, `COLUMN1`) in a plain CHANGE or ADD item (no COLUMN keyword).
//
// Frozen Peggy reads the optional `KW_COLUMN?` before the column name as the keyword even when
// `column` is only the start of the name:
//   - CHANGE column1 y INT: Peggy rejects the statement (it consumes `column` and fails on `1`).
//   - CHANGE column9x y INT and ADD column9x INT [FIRST]: Peggy reads the name as `9x`, and ADD also
//     adds select and create metadata for `9x`.
// MySQL 8.4 reads the whole identifier, and the fast path does too.
//
// Intentional divergence (pinned here): for these plain inputs the candidate must return the tree
// Peggy gives for the same statement with the name in backticks, which is what MySQL means. The
// backtick form has the same node shape as the plain form, with `keyword` null. The expectations
// below are written from MySQL and the statement, not from Peggy output: the old or new column is the
// whole name, the tableList is alter::null::t, and the columnList starts with the whole name.
//
// MySQL 8.4 evidence (scratch database zz_parser_chk, one table per statement):
//   - CHANGE [COLUMN] {column1, column2, column123, column01, column0, column10, COLUMN1, column9x,
//     ColumN7, columnx, column_1, column_9, `column1`, `column9x`} y {INT, INT DEFAULT 5,
//     VARCHAR(10) NOT NULL, INT AFTER c, INT FIRST}: accepted. The table then has column y (45 cases
//     for the CHANGE group, 0 errors).
//   - ADD column9x INT and ADD column9x INT FIRST: accepted, and the table gets column column9x.
//   - CHANGE column1 COLUMN y INT and CHANGE column9x COLUMN y INT: rejected (1064).
//   - ALTER column1 SET DEFAULT (2), ALTER column1 SET DEFAULT 2 and ALTER column9x SET DEFAULT (2):
//     accepted. The reference now accepts all three, and the fast path handles the column1 forms
//     with exact parse/astify parity (must-hit pins); the column9x form still declines, so the
//     candidate returns Peggy's tree for it. That is equal to frozen Peggy.
//   - DROP column1 and ADD column1 INT: accepted. Peggy and the fast path agree.
//   - CHANGE column1 y INT AFTER column1: MySQL gives 1054 (the old name no longer exists after the
//     rename), which is a semantic error, so the syntax is valid. Peggy once rejected it only because
//     it split `column1` into COLUMN and 1 (fixed with KW_COLUMN_WORD). Both now accept it, like
//     CHANGE x y INT AFTER x below. parseChangeItem still declines an AFTER target equal to the old
//     name (case-insensitive), so callers get Peggy's tree. It is no longer a must-decline control
//     (those require Peggy to reject) and is compared raw with the reference as a generated input.
//   - CHANGE x y INT AFTER x and AFTER X: MySQL gives 1054, and Peggy accepts both. The fast path
//     declines them too, so callers get Peggy's result. Shared bug in Peggy, not fixed here.
//
// Checks per input, the same as difftest/b79.mts: parse and astify on default and trimQuery false,
// the error object for rejected inputs, tryFast handled or UNSUPPORTED, key order and undefined
// preservation, success/failure/success reuse, mutation isolation and the ALTER shape guard. Must-hit
// controls must be handled by tryFast. Must-decline controls must be rejected by Peggy, and tryFast
// must return UNSUPPORTED for them.
//
// Mismatches are written to bench-results/mismatches/b81-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch, explicit-expectation failure or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b81.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { eachAst, holdsForAll } from './guard-util.mts'
import { isAlter } from '../test/types/mysql/types.guard.ts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b81')
const SEED = 20260481
const PREFIX = 'b81'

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

// ---------------------------------------------------------------------------------------------
// Pinned shape: a plain CHANGE or ADD item (no COLUMN keyword) whose name starts with `column` and a
// digit. The name is the first word after the keyword. `COLUMN1` matches case-insensitively.
const PINNED_SHAPE = /^ALTER TABLE t (CHANGE|ADD) (column\d[A-Za-z0-9_]*) (.*)$/is

// The backtick spelling of a pinned input, or null when the input is not in the pinned shape or
// Peggy gives the same result for both spellings (then there is no divergence to pin).
function pinSource(sql: string): string | null {
  const m = PINNED_SHAPE.exec(sql)
  if (!m) return null
  if (new RegExp(`\\bAFTER ${m[2]}$`, 'i').test(m[3])) return null
  const quoted = `ALTER TABLE t ${m[1]} \`${m[2]}\` ${m[3]}`
  const plain = run(() => baseline.parse(sql, DEFAULT_OPTS))
  const ref = run(() => baseline.parse(quoted, DEFAULT_OPTS))
  if (ref.ok === false) return null
  if (encode(plain) === encode(ref)) return null
  return quoted
}

// The reference outcome for one API call. Pinned inputs use the backtick spelling of the same name.
function reference(sql: string, api: 'parse' | 'astify', opts: Record<string, unknown>): Outcome {
  const src = pinSource(sql)
  return run(() => baseline[api](src ?? sql, opts))
}

// Field-by-field expectations for a pinned input, written from the statement and MySQL.
function explicitProblem(sql: string, parsed: unknown): string | null {
  const m = PINNED_SHAPE.exec(sql)
  if (!m) return 'not a pinned input'
  const kind = m[1].toUpperCase()
  const name = m[2]
  const tree = parsed as { tableList: unknown, columnList: unknown[], ast: unknown }
  const root = (Array.isArray(tree.ast) ? tree.ast[0] : tree.ast) as { expr: Record<string, unknown>[] }
  const node = root.expr[0]
  const failed: string[] = []
  if (JSON.stringify(tree.tableList) !== '["alter::null::t"]') failed.push('tableList')
  if (tree.columnList[0] !== `select::null::${name}`) failed.push('columnList[0] is not the whole name')
  if (kind === 'CHANGE') {
    const oldColumn = node.old_column as { column: unknown }
    const newColumn = node.column as { column: unknown }
    if (node.action !== 'change') failed.push('action')
    if (oldColumn.column !== name) failed.push(`old_column.column is not ${name}`)
    if (newColumn.column !== 'y') failed.push('column.column is not y')
    if (node.keyword !== null) failed.push('keyword is not null')
  } else {
    const column = node.column as { column: unknown }
    if (node.action !== 'add') failed.push('action')
    if (column.column !== name) failed.push(`column.column is not ${name}`)
    if (!tree.columnList.includes(`create::null::${name}`)) failed.push('columnList lacks create entry')
  }
  return failed.length > 0 ? `explicit expectations failed: ${failed.join(', ')}` : null
}

// Shape guard for ALTER statements.
type Check = (node: unknown) => boolean | null
function guardFor(sql: string): Check | null {
  return sql.trimStart().toUpperCase().startsWith('ALTER') ? isAlter : null
}

// ---------------------------------------------------------------------------------------------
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
// Inputs.
const NAMES = [
  'column1', 'column2', 'column123', 'column01', 'column0', 'column10', 'COLUMN1', 'column9x', 'ColumN7',
  'columnx', 'column_1', 'column_9', '`column1`', '`column9x`', 'x', 'c',
]
const TYPES = ['INT', 'INT DEFAULT 5', 'VARCHAR(10) NOT NULL', 'INT AFTER c', 'INT FIRST']

function buildInputs(): Record<string, string[]> {
  const changeMatrix = new Set<string>()
  for (const name of NAMES) {
    for (const type of TYPES) {
      for (const form of ['', 'COLUMN ']) {
        for (const suffix of ['', ';']) changeMatrix.add(`ALTER TABLE t CHANGE ${form}${name} y ${type}${suffix}`)
      }
    }
  }
  const adjacent = new Set<string>()
  for (const name of NAMES) {
    adjacent.add(`ALTER TABLE t DROP ${name}`)
    adjacent.add(`ALTER TABLE t DROP COLUMN ${name}`)
    adjacent.add(`ALTER TABLE t ADD ${name} INT`)
    adjacent.add(`ALTER TABLE t ADD COLUMN ${name} INT`)
    adjacent.add(`ALTER TABLE t ADD ${name} INT FIRST`)
    adjacent.add(`ALTER TABLE t ADD ${name} INT AFTER c`)
    adjacent.add(`ALTER TABLE t ALTER ${name} SET DEFAULT (2)`)
    adjacent.add(`ALTER TABLE t ALTER COLUMN ${name} SET DEFAULT (2)`)
    adjacent.add(`ALTER TABLE t ALTER ${name} SET DEFAULT 2`)
  }
  return {
    'change-matrix': [...changeMatrix],
    adjacent: [...adjacent],
  }
}

// Must-hit controls: the fast path must handle each of these.
const MUST_HIT = [
  'ALTER TABLE t CHANGE column1 y INT',
  'ALTER TABLE t CHANGE column9x y INT',
  'ALTER TABLE t CHANGE column1 y INT FIRST',
  'ALTER TABLE t CHANGE column1 y INT AFTER c',
  'ALTER TABLE t CHANGE COLUMN column1 y INT',
  'ALTER TABLE t CHANGE x y INT',
  'ALTER TABLE t CHANGE COLUMN x y INT',
  'ALTER TABLE t CHANGE `column1` y INT',
  'ALTER TABLE t ADD column9x INT',
  'ALTER TABLE t ADD column9x INT FIRST',
  'ALTER TABLE t ADD column1 INT',
  'ALTER TABLE t ADD column9 INT AFTER column1',
  // ALTER SET DEFAULT on the column1 names: MySQL accepts them and the reference accepts them too,
  // so they are must-hit parity pins, not must-decline controls (the must-decline group requires
  // Peggy to reject).
  'ALTER TABLE t ALTER column1 SET DEFAULT (2)',
  'ALTER TABLE t ALTER column1 SET DEFAULT 2',
]

// Must-decline controls: Peggy rejects each one, so the fast path must return UNSUPPORTED.
const MUST_DECLINE = [
  'ALTER TABLE t CHANGE column1 COLUMN y INT',
  'ALTER TABLE t CHANGE column9x COLUMN y INT',
]

const groups = buildInputs()
const rawCount = Object.values(groups).reduce((n, list) => n + list.length, 0)

interface Tally { inputs: number, handled: number, declined: number, rejected: number, pinned: number, problems: number, typeIssues: number }
const tallies: Record<string, Tally> = {}
function tallyFor(group: string): Tally {
  if (!tallies[group]) tallies[group] = { inputs: 0, handled: 0, declined: 0, rejected: 0, pinned: 0, problems: 0, typeIssues: 0 }
  return tallies[group]
}

interface Problem { sql: string, group: string, kind: string, detail: string }
const problems: Problem[] = []
function problem(sql: string, group: string, kind: string, detail: string): void {
  problems.push({ sql, group, kind, detail })
  tallyFor(group).problems += 1
}

// Runs every check for one input. Returns 'handled', 'declined' or 'rejected' (baseline throws).
function check(sql: string, group: string): 'handled' | 'declined' | 'rejected' {
  const t = tallyFor(group)
  t.inputs += 1
  const pinned = pinSource(sql) !== null
  if (pinned) t.pinned += 1

  // Public API: parse and astify on both option sets, candidate against the reference.
  let referenceThrew = false
  for (const { name, opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const ref = reference(sql, api, opts)
      if (!ref.ok) referenceThrew = true
      const cand = run(() => candidate[api](sql, opts))
      if (encode(cand) !== encode(ref)) {
        problem(sql, group, `${api}-${name}`, pinned ? 'candidate differs from the backtick-spelling baseline' : 'candidate public result differs from baseline')
      }
      if (pinned && api === 'parse' && name === 'default' && cand.ok) {
        const failure = explicitProblem(sql, cand.value)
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
  if (afterMutation !== encode(reference(sql, 'parse', NOTRIM))) {
    problem(sql, group, 'mutation-leak', 'parse after mutating a returned object differs from the reference')
  }

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problem(sql, group, 'tryFast-threw', String((fast.error as { message?: unknown }).message))
    return 'declined'
  }
  if (fast.value === UNSUPPORTED) {
    if (pinned) {
      problem(sql, group, 'pinned-declined', 'tryFast declined an input pinned as handled')
      return 'declined'
    }
    if (referenceThrew) {
      t.rejected += 1
      return 'rejected'
    }
    t.declined += 1
    return 'declined'
  }
  t.handled += 1
  if (referenceThrew && !pinned) {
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
for (const sql of MUST_HIT) {
  if (check(sql, 'must-hit') !== 'handled') {
    controlMisses += 1
    console.log(`[must-hit] control declined or rejected: ${JSON.stringify(sql)}`)
  }
}
for (const sql of MUST_DECLINE) {
  if (check(sql, 'must-decline') !== 'rejected') {
    controlMisses += 1
    console.log(`[must-decline] control not declined: ${JSON.stringify(sql)}`)
  }
}
console.log(`[controls] must-hit: ${MUST_HIT.length}, must-decline: ${MUST_DECLINE.length}, misses: ${controlMisses}`)

for (const [name, list] of Object.entries(groups)) {
  for (const sql of shuffle(list)) check(sql, name)
  const t = tallyFor(name)
  console.log(`[${name}] inputs: ${t.inputs}, pinned: ${t.pinned}, handled: ${t.handled}, declined: ${t.declined}, rejected by Peggy: ${t.rejected}, mismatches: ${t.problems}, guard type-issues: ${t.typeIssues}`)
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
