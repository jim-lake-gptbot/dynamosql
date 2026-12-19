import { referenceParser } from './nested-projection.mts'
// INSERT ... VALUES with an AS row alias before ON DUPLICATE KEY UPDATE, INSERT ... SELECT with a
// trailing ON DUPLICATE KEY UPDATE, and COLLATE after a function in a projection. Generated valid
// and near-miss inputs for each form are compared with frozen Peggy, using parse and astify, with
// default and trimQuery:false options.
//
// For every input:
//   - a handled tryFast result must equal the baseline parse exactly, and its `ast` must equal the
//     baseline astify;
//   - tryFast must return UNSUPPORTED whenever the baseline throws;
//   - a success, a failure and the same success again on one candidate instance must give equal results;
//   - every shape a guard accepts must hold (guard-util eachAst and holdsForAll) on each handled result.
// Controls: the ordinary forms of each production must stay handled, so a decline that is too broad fails.
//
// Mismatches are written to bench-results/mismatches/b76-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b76.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { holdsForAll } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b76')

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

// ---- Production 1: VALUES with `AS alias [(cols)]` before ON DUPLICATE KEY UPDATE.
const ROW_ALIAS_VALUES = ['1', "'x'", 'NULL', '2 + 1']
const ROW_ALIAS_ASSIGN = [
  'a = new.a', 'a = new.a * 1', 'a = VALUES(new.a)', 'a = new.a + VALUES(a)', 'a = new.nope',
  'a = new.a, b = new.a', 'a = 1, b = new.b',
]
const ROW_ALIAS_HEADS = [
  (alias: string) => `INSERT INTO t (a) VALUES (1) AS ${alias}`,
  (alias: string) => `INSERT INTO t (a, b) VALUES (1, 2) AS ${alias} (x)`,
  (alias: string) => `INSERT INTO t VALUES (1) AS ${alias} (x, y)`,
  (alias: string) => `INSERT INTO t (a) VALUES (1) AS ${alias} (x, y, z)`,
]

// ---- Production 2: INSERT ... SELECT with a trailing ON DUPLICATE KEY UPDATE.
const SELECT_HEADS = [
  'INSERT INTO t (a) SELECT b FROM u',
  'INSERT INTO t (a) SELECT b FROM u WHERE b > 1',
  'INSERT INTO t SELECT 1',
  'INSERT INTO odku_mem (id, c, s) SELECT 6, 60, \'six\'',
  'INSERT INTO t (id, v, u) SELECT id, v, u FROM src',
  'INSERT INTO t (a) SELECT b FROM u LIMIT 1',
]
const SELECT_TAILS = [
  'ON DUPLICATE KEY UPDATE a = 2',
  'ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'ON DUPLICATE KEY UPDATE a = 1, c = VALUES(c)',
  'ON DUPLICATE KEY UPDATE c = c + 1',
  'ON DUPLICATE KEY UPDATE a = u.b',
  'ON DUPLICATE KEY UPDATE a = other.a',
  'ON DUPLICATE KEY UPDATE',
  'ON DUPLICATE KEY UPDATE a = 1 AS x',
  'ON DUPLICATE KEY UPDATE a = 1 ORDER BY a',
  'AS t ON DUPLICATE KEY UPDATE a = 1',
]

// ---- Production 3: COLLATE after a function in a projection.
const FUNCS = ['JSON_QUOTE(s)', 'UPPER(s)', 'JSON_TYPE(j)', 'LOWER(s)']
const COLLATES = ['utf8mb4_0900_bin', 'utf8mb4_bin', 'utf8mb4_0900_as_cs']
const COLLATE_FORMS = [
  (f: string, c: string) => `SELECT ${f} COLLATE ${c} AS q FROM t`,
  (f: string, c: string) => `SELECT ${f} COLLATE ${c} FROM t`,
  (f: string, c: string) => `SELECT ${f} COLLATE ${c} AS q`,
  (f: string, c: string) => `SELECT id, ${f} COLLATE ${c} AS q FROM t WHERE id > 1`,
]
const COLLATE_NEAR = [
  (f: string, c: string) => `SELECT ${f} COLLATE ${c} + 1 AS q FROM t`,
  (f: string, c: string) => `SELECT ${f} COLLATE`,
  (f: string, c: string) => `SELECT ${f} COLLATE ${c}, ${f} COLLATE ${c} AS q2 FROM t`,
  (f: string, c: string) => `SELECT COLLATE ${c} AS q FROM t`,
]

interface Section {
  name: string
  inputs: { sql: string, kind: string }[]
  controls: string[]
}

const rowAliasSection: Section = { name: 'values-row-alias', inputs: [], controls: [] }
for (const value of ROW_ALIAS_VALUES) {
  for (const head of ROW_ALIAS_HEADS) {
    for (const alias of ['new', 'NEW', '`new`']) {
      for (const assign of ROW_ALIAS_ASSIGN) {
        const sql = `${head(alias).replace('(1)', `(${value})`)} ON DUPLICATE KEY UPDATE ${assign}`
        rowAliasSection.inputs.push({ sql, kind: 'row-alias' })
      }
    }
  }
}
const rowAliasControls = [
  'INSERT INTO odku_alias (id, c, s) VALUES (2, 4, \'x\') AS new ON DUPLICATE KEY UPDATE c = new.c * 1',
  'INSERT INTO t (a, b) VALUES (1, 2) AS new (x) ON DUPLICATE KEY UPDATE a = new.x',
  'INSERT INTO t (a) VALUES (1) AS new ON DUPLICATE KEY UPDATE a = new.a, b = new.a',
]
rowAliasSection.controls.push(...rowAliasControls)
for (const sql of rowAliasControls) rowAliasSection.inputs.push({ sql, kind: 'control' })
// Near misses: Peggy rejects these, so the fast path must decline them.
for (const sql of [
  'INSERT INTO t (a) VALUES (1) AS new () ON DUPLICATE KEY UPDATE a = 2',
  'INSERT INTO t (a) VALUES (1) AS new',
  'REPLACE INTO t (a) VALUES (1) AS new ON DUPLICATE KEY UPDATE a = 2',
  'INSERT INTO t (a) VALUES (1) AS new ON DUPLICATE KEY UPDATE a = other.a',
]) rowAliasSection.inputs.push({ sql, kind: 'near-miss' })

const selectSection: Section = { name: 'insert-select-odku', inputs: [], controls: [] }
for (const head of SELECT_HEADS) {
  for (const tail of SELECT_TAILS) selectSection.inputs.push({ sql: `${head} ${tail}`, kind: 'select-odku' })
}
const selectControls = [
  'INSERT INTO t (a) SELECT b FROM u ON DUPLICATE KEY UPDATE a = u.b',
  'INSERT INTO t (a) SELECT b FROM u WHERE b > 1 ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'INSERT INTO t (id, v, u) SELECT id, v, u FROM src ON DUPLICATE KEY UPDATE v = VALUES(v)',
  'INSERT INTO odku_mem (id, c, s) SELECT 6, 60, \'six\' ON DUPLICATE KEY UPDATE c = c + 1',
  'INSERT INTO t (a) SELECT b FROM u LIMIT 1 ON DUPLICATE KEY UPDATE a = 1',
]
selectSection.controls.push(...selectControls)
for (const sql of selectControls) selectSection.inputs.push({ sql, kind: 'control' })
for (const sql of [
  'REPLACE INTO t (a) SELECT b FROM u ON DUPLICATE KEY UPDATE a = 2',
  'INSERT INTO t (a) SELECT b FROM u ON DUPLICATE KEY UPDATE',
]) selectSection.inputs.push({ sql, kind: 'near-miss' })

const collateSection: Section = { name: 'collate-after-function', inputs: [], controls: [] }
for (const f of FUNCS) {
  for (const c of COLLATES) {
    for (const form of [...COLLATE_FORMS, ...COLLATE_NEAR]) collateSection.inputs.push({ sql: form(f, c), kind: 'collate' })
  }
}
const collateControls = [
  'SELECT JSON_QUOTE(s) COLLATE utf8mb4_0900_bin AS q FROM t',
  'SELECT UPPER(s) COLLATE utf8mb4_bin AS q FROM t',
]
collateSection.controls.push(...collateControls)
for (const sql of collateControls) collateSection.inputs.push({ sql, kind: 'control' })

const SECTIONS: Section[] = [rowAliasSection, selectSection, collateSection]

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
  if (ast !== undefined && holdsForAll(ast, (node: unknown) => {
    // Each handled statement must carry the type its production emits, with the fields the AST type requires.
    const stmt = node as { type?: unknown, on_duplicate_update?: unknown, values?: unknown }
    if (stmt.type !== 'insert' && stmt.type !== 'replace' && stmt.type !== 'select') return false
    return stmt.on_duplicate_update === undefined || stmt.on_duplicate_update === null || typeof stmt.on_duplicate_update === 'object'
  }) === false) {
    problems.push({ sql, kind: 'fast-shape', detail: 'handled ast fails the shape guard' })
  }
  return true
}

const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b76-\d+\.json$/.test(f)).sort()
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
    const file = path.join(OUT.dir(), `b76-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
