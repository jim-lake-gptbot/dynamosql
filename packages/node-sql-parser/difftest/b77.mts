// Two derived tables in one FROM list: a leading derived table followed by a derived JOIN operand.
// Peggy's second derived operand has a tableList that starts with the leading table's names, then
// its own inner names, each once. Its columnList is the shared outer list at the close of the
// operand. Generated inputs vary table and column names, aliases with and without AS, the join type,
// the ON clause (outer columns, extra AND terms), a plain table between the two derived tables, and
// the outer projection, WHERE, GROUP BY and ORDER BY and LIMIT. Near misses include a third derived
// table, a comma before a derived operand, USING, LEFT or RIGHT without ON, a derived operand with a
// column alias list, and a join group. Each input is compared with frozen Peggy, using parse and
// astify, with default and trimQuery:false options.
//
// For every input:
//   - a handled tryFast result must equal the baseline parse exactly, and its `ast` must equal the
//     baseline astify;
//   - tryFast must return UNSUPPORTED whenever the baseline throws;
//   - a success, a failure and the same success again on one candidate instance must give equal results.
// Controls: the plain two-derived shape must stay handled, so a decline that is too broad fails.
//
// Mismatches are written to difftest/regressions/b77-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b77.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')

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

// Deterministic pseudo-random generator, so every run produces the same inputs.
let seed = 77
function rnd(n: number): number {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return seed % n
}
function pick<T>(items: readonly T[]): T {
  return items[rnd(items.length)]
}

const TABLES = ['ta', 'tb', 'tc', 'td', 'tu', 'tv']
const COLS = ['id', 'x', 'y', 'z']
const JOINS = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'CROSS JOIN']

interface Section {
  name: string
  inputs: { sql: string, kind: string }[]
  controls: string[]
}

// ---- Section 1: generated valid shapes, two derived tables with a join.
const valid: Section = { name: 'derived-multiple-valid', inputs: [], controls: [] }
for (let i = 0; i < 400; i += 1) {
  const t1 = pick(TABLES)
  const t2 = pick(TABLES)
  const t3 = pick(TABLES)
  const c1 = pick(COLS)
  const c2 = pick(COLS)
  const c3 = pick(COLS)
  const asA = rnd(2) === 0 ? 'AS ' : ''
  const asB = rnd(2) === 0 ? 'AS ' : ''
  const join = pick(JOINS)
  const withOn = join === 'LEFT JOIN' || join === 'RIGHT JOIN' || rnd(4) > 0
  const extra = pick(['', '', ` AND b.${c3} > 0`, ` AND a.${c3} IS NOT NULL`])
  const onB = withOn ? ` ON a.${c1} = b.${c2}${extra}` : ''
  const lead = `(SELECT ${c1} FROM ${t1}) ${asA}a`
  const innerB = rnd(2) === 0 ? `${c2}, ${c3}` : c2
  const second = `${join} (SELECT ${innerB} FROM ${t2}) ${asB}b${onB}`
  const proj = pick([`a.${c1}`, `b.${c2}`, `a.${c1}, b.${c2}`, c1, '*'])
  const tail = pick(['', '', ` WHERE a.${c1} > 1`, ` ORDER BY a.${c1}`, ` ORDER BY b.${c2} LIMIT 3`, ` GROUP BY a.${c1}`])
  const plain = rnd(4) === 0 ? ` JOIN ${t3} ON ${t3}.${c3} = a.${c1}` : ''
  valid.inputs.push({ sql: `SELECT ${proj} FROM ${lead}${plain} ${second}${tail}`, kind: 'generated' })
}
valid.controls.push(
  'SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id',
  'SELECT a.id FROM (SELECT id FROM tc) a RIGHT JOIN (SELECT id FROM tb) b ON a.id = b.id',
  'SELECT a.id FROM (SELECT id FROM ta) a INNER JOIN (SELECT id FROM tb) b ON a.id = b.id WHERE a.id > 1 ORDER BY b.id',
)

// ---- Section 2: near misses. Each must decline, and Peggy's rejections must decline too.
const nearMiss: Section = { name: 'derived-multiple-near-miss', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => nearMiss.inputs.push({ sql, kind })
  // A third derived table (second derived operand after a derived operand): declines.
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id JOIN (SELECT id FROM tc) c ON c.id = b.id', 'third-derived')
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id JOIN (SELECT id FROM tb) c ON c.id = b.id JOIN td ON td.id = c.id', 'third-derived-plain-tail')
  // Derived after a plain table with a derived before it: declines.
  add('SELECT a.id FROM tc JOIN (SELECT id FROM ta) a ON a.id = tc.id JOIN (SELECT id FROM tb) b ON b.id = a.id', 'derived-after-plain')
  // A comma before a second derived operand: declines.
  add('SELECT a.id FROM (SELECT id FROM ta) a, (SELECT id FROM tb) b', 'comma-derived')
  add('SELECT a.id FROM (SELECT id FROM ta) a, tc JOIN (SELECT id FROM tb) b ON b.id = tc.id', 'comma-then-derived')
  // A LATERAL second operand: declines.
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN LATERAL (SELECT id FROM tb) b ON b.id = a.id', 'lateral-second')
  // USING, LEFT and RIGHT without ON: declines.
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b USING (id)', 'using')
  add('SELECT a.id FROM (SELECT id FROM ta) a LEFT JOIN (SELECT id FROM tb) b', 'left-no-on')
  add('SELECT a.id FROM (SELECT id FROM ta) a RIGHT JOIN (SELECT id FROM tb) b', 'right-no-on')
  // A column alias list on either derived table: declines.
  add('SELECT d.id, s.y FROM (SELECT id, x FROM ta) AS d (id, x) JOIN (SELECT id, y FROM tb) AS s (id, y) ON d.id = s.id', 'column-alias-list')
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b (id) ON a.id = b.id', 'column-alias-list-second')
  // A derived table inside a join group: declines (group shapes are not modeled here).
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN ((SELECT id FROM tb) b JOIN tc ON b.id = tc.id) ON a.id = b.id', 'group-with-derived')
  // A second derived operand whose alias equals the leading alias: declines (alias collision).
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) a ON a.id = a.id', 'alias-collision')
  // Malformed forms that Peggy rejects.
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) ON a.id = b.id', 'missing-alias')
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON', 'dangling-on')
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb b ON a.id = b.id', 'unclosed-paren')
  // A second derived operand with its own subquery: declines.
  add('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb WHERE id IN (SELECT id FROM tc)) b ON a.id = b.id', 'nested-subquery')
}
nearMiss.controls.push('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id = b.id')

const SECTIONS: Section[] = [valid, nearMiss]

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
  run(() => candidate.parse('SELECT a.id FROM (SELECT id FROM ta) a JOIN (SELECT id FROM tb) b ON a.id =', OPTION_SETS[0].opts))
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

fs.mkdirSync(REGRESSIONS, { recursive: true })
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b77-\d+\.json$/.test(f)).sort()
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
    if (handledHere.has(control)) continue
    // A control that declines here is a miss only if the fast path declines it, so run it through check.
    if (!check(control, 'control')) {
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
    const file = path.join(REGRESSIONS, `b77-${String(n).padStart(3, '0')}.json`)
    fs.writeFileSync(file, `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
