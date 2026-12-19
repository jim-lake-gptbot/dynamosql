import { referenceParser } from './nested-projection.mts'
// Two derived tables in one FROM list: a leading derived table followed by a derived JOIN operand.
// Peggy's second derived operand has a tableList that starts with the leading table's names, then
// its own inner names, each once. Its columnList is the shared outer list at the close of the
// operand.
//
// Inputs come from an enumerated matrix, with seeded choices for table names, column names,
// projection and tail. Matrix dimensions:
//   - second operand join: JOIN, INNER JOIN, LEFT JOIN, RIGHT JOIN, CROSS JOIN
//   - intermediate plain-table join between the two derived tables: none, or one of the same five
//   - ON present or absent where legal (LEFT and RIGHT always carry ON)
//   - extra AND predicates in ON: 0, 1 or 2
//   - AS or no AS on the leading alias and on the second alias
//   - distinct or shared column names between the two derived tables
// Each combination is built twice with different seeded names, and the generated set is
// deduplicated. Coverage of every dimension must be above zero, or the run fails before any check.
//
// Near misses include a third derived table, a comma before a derived operand, USING, LEFT or RIGHT
// without ON, a derived operand with a column alias list, and a join group. Each input is compared
// with frozen Peggy, using parse and astify, with default and trimQuery:false options.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, for default
//     and trimQuery: false options, with the error name, message, location, found and expected fields;
//   - tryFast must return UNSUPPORTED whenever the baseline throws;
//   - a handled tryFast result must equal the baseline parse, and its `ast` must equal the baseline
//     astify, with key order and undefined-vs-missing preserved;
//   - a success, a failure and the same success again on one candidate instance must give equal results;
//   - mutating a returned candidate object, or a tryFast result, must not change the next parse;
//   - a handled `ast` must pass the shape guard for SELECT when the baseline also does.
// Controls: the plain two-derived shape must stay handled, so a decline that is too broad fails.
//
// Mismatches are written to bench-results/mismatches/b77-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch, control miss or coverage gap.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b77.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { eachAst, holdsForAll } from './guard-util.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b77')
const SEED = 20260477
const VARIANTS = 2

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
const DEFAULT_OPTS = OPTION_SETS[0].opts
const NOTRIM = OPTION_SETS[1].opts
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

// Seeded PRNG (mulberry32). The seed is fixed so the generated set is reproducible.
let rngState = SEED >>> 0
function rng(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0
  let t = rngState
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function pick<T>(items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]
}
function shuffle<T>(items: readonly T[]): T[] {
  const out = items.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

// ---- Matrix generation.
const TABLES = ['ta', 'tb', 'tc', 'td', 'tu', 'tv']
const COLS = ['id', 'x', 'y', 'z']
const JOINS = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'CROSS JOIN'] as const
type JoinType = (typeof JOINS)[number]
const MIDS = ['none', ...JOINS] as const
type MidType = (typeof MIDS)[number]

interface Shape {
  join: JoinType
  mid: MidType
  onPresent: boolean
  extras: number
  asA: boolean
  asB: boolean
  distinct: boolean
}

function buildSql(s: Shape): string {
  const [t1, t2, t3] = shuffle(TABLES)
  const c1 = pick(COLS)
  const c2 = s.distinct ? pick(COLS.filter((c) => c !== c1)) : c1
  const c3 = pick(COLS.filter((c) => c !== c2))
  const forms = [`b.${c3} > 0`, `b.${c2} IS NOT NULL`, `a.${c1} <> b.${c3} + 1`]
  const extra = shuffle(forms).slice(0, s.extras).map((f) => ` AND ${f}`).join('')
  const lead = `(SELECT ${c1} FROM ${t1}) ${s.asA ? 'AS ' : ''}a`
  const mid = s.mid === 'none' ? '' : ` ${s.mid} ${t3} ON ${t3}.${c3} = a.${c1}`
  const on = s.onPresent ? ` ON a.${c1} = b.${c2}${extra}` : ''
  const second = `${s.join} (SELECT ${c2}, ${c3} FROM ${t2}) ${s.asB ? 'AS ' : ''}b${on}`
  const proj = pick([`a.${c1}`, `b.${c2}`, `a.${c1}, b.${c2}`, '*'])
  const tail = pick(['', '', ` WHERE a.${c1} > 1`, ` ORDER BY a.${c1}`, ` ORDER BY b.${c2} LIMIT 3`, ` GROUP BY a.${c1}`])
  return `SELECT ${proj} FROM ${lead}${mid} ${second}${tail}`
}

const generated = new Map<string, Shape>()
let builds = 0
for (const join of JOINS) {
  for (const mid of MIDS) {
    for (const onPresent of [true, false]) {
      for (const extras of [0, 1, 2]) {
        for (const asA of [true, false]) {
          for (const asB of [true, false]) {
            for (const distinct of [true, false]) {
              // LEFT and RIGHT need ON. Without ON there are no extra predicates.
              if (!onPresent && (extras > 0 || join === 'LEFT JOIN' || join === 'RIGHT JOIN')) continue
              const shape: Shape = { join, mid, onPresent, extras, asA, asB, distinct }
              for (let v = 0; v < VARIANTS; v++) {
                builds += 1
                const sql = buildSql(shape)
                if (!generated.has(sql)) generated.set(sql, shape)
              }
            }
          }
        }
      }
    }
  }
}
console.log(`[generated] builds: ${builds}, unique inputs: ${generated.size}`)

// ---- Coverage over the unique generated set. Every row must be above zero.
const shapes = [...generated.values()]
const count = (pred: (s: Shape) => boolean): number => shapes.filter(pred).length
const coverage: [string, number][] = [
  ['extra AND predicates in ON: 0 (ON present)', count((s) => s.onPresent && s.extras === 0)],
  ['extra AND predicates in ON: 1', count((s) => s.extras === 1)],
  ['extra AND predicates in ON: 2', count((s) => s.extras === 2)],
  ['derived tables with distinct column names', count((s) => s.distinct)],
  ['derived tables with the same column name', count((s) => !s.distinct)],
  ['leading alias with AS', count((s) => s.asA)],
  ['leading alias without AS', count((s) => !s.asA)],
  ['second alias with AS', count((s) => s.asB)],
  ['second alias without AS', count((s) => !s.asB)],
  ['with an intermediate plain join', count((s) => s.mid !== 'none')],
  ['without an intermediate plain join', count((s) => s.mid === 'none')],
  ...MIDS.filter((m) => m !== 'none').map((m): [string, number] => [`intermediate join: ${m}`, count((s) => s.mid === m)]),
  ['second operand with ON', count((s) => s.onPresent)],
  ['second operand without ON', count((s) => !s.onPresent)],
  ...JOINS.map((j): [string, number] => [`second operand: ${j}`, count((s) => s.join === j)]),
]
const missing: string[] = []
console.log('[coverage] shape of the generated set')
for (const [label, n] of coverage) {
  console.log(`  ${label.padEnd(46)} ${String(n).padStart(5)}  ${n > 0 ? 'ok' : 'MISSING'}`)
  if (n === 0) missing.push(label)
}
if (missing.length > 0) {
  console.log(`coverage gap: ${missing.join('; ')}`)
  process.exit(1)
}

// ---- Checks.
interface Tally { inputs: number, handled: number, declined: number, rejected: number, mismatches: number, typeIssues: number }
type TallyField = keyof Tally
const tallies: Record<string, Tally> = {}
function tallyFor(key: string): Tally {
  if (!tallies[key]) tallies[key] = { inputs: 0, handled: 0, declined: 0, rejected: 0, mismatches: 0, typeIssues: 0 }
  return tallies[key]
}
interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []

// Shape keys for the per-shape tables. Near misses and controls carry no shape.
function bump(shape: Shape | undefined, field: TallyField): void {
  if (!shape) return
  tallyFor(`join: ${shape.join}`)[field] += 1
  tallyFor(`mid: ${shape.mid}`)[field] += 1
}

// Runs every check for one input. Returns 'handled', 'declined' or 'rejected' (baseline throws).
function check(sql: string, kind: string, shape?: Shape): 'handled' | 'declined' | 'rejected' {
  bump(shape, 'inputs')
  const note = (k: string, detail: string): void => {
    problems.push({ sql, kind: k, detail })
    bump(shape, 'mismatches')
  }

  // Public API: parse and astify on both option sets, candidate against baseline.
  let baselineThrew = false
  for (const { opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const base = run(() => baseline[api](sql, opts))
      const cand = run(() => candidate[api](sql, opts))
      if (!base.ok) baselineThrew = true
      if (encode(cand) !== encode(base)) {
        note(`${api}-${opts === NOTRIM ? 'notrim' : 'default'}`, 'candidate public result differs from baseline')
      }
    }
  }

  // Success, failure, then the same success again on one candidate instance: state must not leak.
  const first = encode(run(() => candidate.parse(sql, DEFAULT_OPTS)))
  run(() => candidate.parse('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id =', DEFAULT_OPTS))
  const again = encode(run(() => candidate.parse(sql, DEFAULT_OPTS)))
  if (first !== again) note('reused-instance', 'second parse after a failure differs')

  // Mutating a returned candidate object must not change the next parse.
  const mutated = run(() => candidate.parse(sql, NOTRIM))
  if (mutated.ok) mutate(mutated.value)
  const afterMutation = encode(run(() => candidate.parse(sql, NOTRIM)))
  if (afterMutation !== encode(run(() => baseline.parse(sql, NOTRIM)))) {
    note('mutation-leak', 'parse after mutating a returned object differs from baseline')
  }

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    note('tryFast-threw', String((fast.error as { message?: unknown }).message))
    return 'declined'
  }
  if (fast.value === UNSUPPORTED) {
    if (baselineThrew) {
      bump(shape, 'rejected')
      return 'rejected'
    }
    bump(shape, 'declined')
    return 'declined'
  }
  bump(shape, 'handled')
  if (baselineThrew) {
    note('fast-handled-peggy-rejects', 'tryFast returned a result for input Peggy rejects')
    return 'handled'
  }

  const basParse = run(() => baseline.parse(sql, NOTRIM))
  const basAstify = run(() => baseline.astify(sql, NOTRIM))
  const fastEncoded = encode(fast.value)
  if (fastEncoded !== encode(basParse.ok ? basParse.value : undefined)) {
    note('fast-parse-value', 'tryFast result differs from baseline parse')
  }
  const ast = (fast.value as { ast?: unknown }).ast
  if (encode(ast) !== encode(basAstify.ok ? basAstify.value : undefined)) {
    note('fast-astify-value', 'tryFast ast differs from baseline astify')
  }

  // Shape guard. A failure on the fast ast counts as a bug only when the baseline ast passes.
  // Runs before the mutation step below, which edits the same object.
  if (basParse.ok) {
    const fastOk = holdsForAll(eachAst(ast), isSelect)
    const baseOk = holdsForAll(eachAst((basParse.value as { ast?: unknown }).ast), isSelect)
    if (fastOk === false && baseOk !== false) {
      note('guard-violation', 'fast ast fails the shape guard')
    } else if (fastOk === false) {
      bump(shape, 'typeIssues')
    }
  }

  // Mutating a tryFast result must not leak into the next tryFast call.
  mutate(fast.value)
  const next = run(() => tryFast(sql, FAST_OPTS))
  if (!next.ok || encode(next.value) !== fastEncoded) {
    note('fast-mutation-leak', 'tryFast result changed after mutating an earlier result')
  }
  return 'handled'
}

// Near misses: each must decline, and Peggy's rejections must decline too.
const nearMissInputs: { sql: string, kind: string }[] = []
const nearMissAdd = (sql: string, kind: string): void => {
  nearMissInputs.push({ sql, kind })
}
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id JOIN (SELECT id FROM tc) c ON c.id = b.id', 'third-derived')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id JOIN (SELECT id FROM tb) c ON c.id = b.id JOIN td ON td.id = c.id', 'third-derived-plain-tail')
nearMissAdd('SELECT a.id FROM tc JOIN (SELECT id FROM ta) a ON a.id = tc.id JOIN (SELECT id FROM tb) b ON b.id = a.id', 'derived-after-plain')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a, (SELECT id FROM tb) b', 'comma-derived')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a, tc JOIN (SELECT id FROM tb) b ON b.id = tc.id', 'comma-then-derived')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN LATERAL (SELECT id FROM tb) b ON b.id = a.id', 'lateral-second')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b USING (id)', 'using')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a LEFT JOIN (SELECT id FROM tb) b', 'left-no-on')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a RIGHT JOIN (SELECT id FROM tb) b', 'right-no-on')
nearMissAdd('SELECT d.id, s.y FROM (SELECT id, x FROM ta) AS d (id, x) JOIN (SELECT id, y FROM tb) AS s (id, y) ON d.id = s.id', 'column-alias-list')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b (id) ON a.id = b.id', 'column-alias-list-second')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN ((SELECT id FROM tb) b JOIN tc ON b.id = tc.id) ON a.id = b.id', 'group-with-derived')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) a ON a.id = a.id', 'alias-collision')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) ON a.id = b.id', 'missing-alias')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON', 'dangling-on')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb b ON a.id = b.id', 'unclosed-paren')
nearMissAdd('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb WHERE id IN (SELECT id FROM tc)) b ON a.id = b.id', 'nested-subquery')
const NEAR_MISS_CONTROL = 'SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id'
const VALID_CONTROLS = [
  'SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id',
  'SELECT a.id FROM (SELECT id FROM tc) a RIGHT JOIN (SELECT id FROM tb) b ON a.id = b.id',
  'SELECT a.id FROM (SELECT id FROM ta) a INNER JOIN (SELECT id FROM tb) b ON a.id = b.id WHERE a.id > 1 ORDER BY b.id',
]

// Saved regressions replay first.
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b77-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}
if (saved.length > 0) console.log(`[regressions] replayed ${saved.length}`)

// Generated matrix.
let validHandled = 0
let validDeclined = 0
let validRejected = 0
for (const [sql, shape] of generated) {
  const result = check(sql, 'generated', shape)
  if (result === 'handled') validHandled += 1
  else if (result === 'declined') validDeclined += 1
  else validRejected += 1
}
let controlMisses = 0
for (const control of VALID_CONTROLS) {
  if (check(control, 'control') !== 'handled') {
    controlMisses += 1
    console.log(`[derived-multiple-valid] control declined: ${JSON.stringify(control)}`)
  }
}
console.log(`[derived-multiple-valid] inputs: ${generated.size}, handled: ${validHandled}, declined: ${validDeclined}, rejected by Peggy: ${validRejected}`)

// Near misses.
let nearHandled = 0
for (const { sql, kind } of nearMissInputs) {
  if (check(sql, kind) === 'handled') nearHandled += 1
}
if (check(NEAR_MISS_CONTROL, 'control') !== 'handled') {
  controlMisses += 1
  console.log(`[derived-multiple-near-miss] control declined: ${JSON.stringify(NEAR_MISS_CONTROL)}`)
}
console.log(`[derived-multiple-near-miss] inputs: ${nearMissInputs.length}, handled: ${nearHandled}`)

// Per-shape tables for the generated matrix.
const SHAPE_COLUMNS: TallyField[] = ['inputs', 'handled', 'declined', 'rejected', 'mismatches', 'typeIssues']
function printShapeTable(title: string, keys: readonly string[]): void {
  console.log(`\n[shape table] ${title}`)
  console.log(`  ${'shape'.padEnd(26)}${SHAPE_COLUMNS.map((c) => c.padStart(11)).join('')}`)
  for (const key of keys) {
    const t = tallyFor(key)
    console.log(`  ${key.padEnd(26)}${SHAPE_COLUMNS.map((c) => String(t[c]).padStart(11)).join('')}`)
  }
}
printShapeTable('second operand join', JOINS.map((j) => `join: ${j}`))
printShapeTable('intermediate join', MIDS.map((m) => `mid: ${m}`))

// Mismatch files.
if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b77-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`generated unique inputs: ${generated.size}, near misses: ${nearMissInputs.length}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
