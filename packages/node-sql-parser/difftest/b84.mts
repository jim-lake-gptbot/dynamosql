// Check for the AST-only astify route. Compares the candidate release (build/mysql.mjs) with the current Peggy
// reference (bench/reference/mysql.mjs, through bench/select.mjs), raw and without projection. Exact encoded
// equality is used throughout.
// Route coverage comes from a throwaway copy of the candidate bundle in a fresh temp directory, with one counter
// inserted at the RESTART test. The temp directory is removed after the copy is loaded. src/ is not touched.
//
// Usage (from the package dir, on Node 24): tsx difftest/b84.mts
// Exit 1 on any difference, any failing control that is not caught, or any category with zero checks.
//
// The encoder is the key-order and undefined-preserving encoder from t29-release-diff.mts.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { loadReference } from '../bench/select.mjs'

const NEEDLE_CTRL = 'if (body !== RESTART) {'
const NEEDLE_DIRECT = 'if (ast !== RESTART) {'

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
const startHash = sha256(CANDIDATE_BUILD)
console.log(`candidate sha256 (start): ${startHash}`)

// Route counter: a copy of the candidate with one hook at the RESTART test inside the AST-only function.
// The copy lives in a fresh temp directory and is removed after it is imported.
const bundle = readFileSync(CANDIDATE_BUILD, 'utf8')
// Bundle shape: control tests an intermediate `body`; the direct-AST build (experiment A) binds the
// final SelectAst as `ast` at the same spot. Exactly one shape may match (count pinned below).
const b84Direct = bundle.split(NEEDLE_DIRECT).length - 1
assert.equal(b84Direct + (bundle.split(NEEDLE_CTRL).length - 1), 1, 'expected exactly one RESTART test in the candidate bundle')
const NEEDLE = b84Direct === 1 ? NEEDLE_DIRECT : NEEDLE_CTRL
const NEEDLE_VAR = b84Direct === 1 ? 'ast' : 'body'
const countedDir = mkdtempSync(path.join(os.tmpdir(), 'b84-counted-'))
const COUNTED_BUILD = path.join(countedDir, 'b84-counted.mjs')
writeFileSync(COUNTED_BUILD, bundle.replace(NEEDLE, `globalThis.__b84Route?.(${NEEDLE_VAR} === RESTART ? 'restart' : 'ast'); ${NEEDLE}`))
assert.equal(readFileSync(COUNTED_BUILD, 'utf8').split('__b84Route?.(').length - 1, 1, 'hook must appear exactly once')

interface ParserLike {
  parse(sql: string, opt?: unknown): unknown
  astify(sql: string, opt?: unknown): unknown
  tableList(sql: string, opt?: unknown): unknown
  columnList(sql: string, opt?: unknown): unknown
  whiteListCheck(sql: string, whiteList: string[], opt?: unknown): void
}
type ParserCtor = new () => ParserLike

async function loadCtor(file: string): Promise<ParserCtor> {
  const mod = (await import(pathToFileURL(file).href)) as { Parser: ParserCtor }
  return mod.Parser
}
const ReferenceCtor = (await loadReference()) as ParserCtor
const CandidateCtor = await loadCtor(CANDIDATE_BUILD)
const CountedCtor = await loadCtor(COUNTED_BUILD)
rmSync(countedDir, { recursive: true, force: true })
// The current reference already groups `||` at the OR level, so no adapter is applied.
const control = new ReferenceCtor()
const candidate = new CandidateCtor()
const counted = new CountedCtor()

let routeLog: string[] = []
;(globalThis as unknown as { __b84Route?: (kind: string) => void }).__b84Route = (kind: string) => {
  routeLog.push(kind)
}

// Key-order and undefined preserving encoder (copied from t29-release-diff.mts).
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
function same(a: unknown, b: unknown): boolean {
  return encode(a) === encode(b)
}
function diffText(candidateValue: unknown, controlValue: unknown): string {
  return `control=${encode(controlValue).slice(0, 240)} candidate=${encode(candidateValue).slice(0, 240)}`
}
function mutateDeep(v: unknown): void {
  if (v === null || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const x of v) mutateDeep(x)
    v.push('mutated')
    return
  }
  const o = v as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (typeof o[k] === 'string') o[k] = 'mutated'
    else mutateDeep(o[k])
  }
}
function hasKey(v: unknown, key: string): boolean {
  if (v === null || typeof v !== 'object') return false
  if (Array.isArray(v)) return v.some((x) => hasKey(x, key))
  const o = v as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(o, key)) return true
  return Object.values(o).some((x) => hasKey(x, key))
}
function findObject(
  v: unknown,
  pred: (o: Record<string, unknown>, isRoot: boolean) => boolean,
  isRoot = true,
): Record<string, unknown> | undefined {
  if (v === null || typeof v !== 'object') return undefined
  if (Array.isArray(v)) {
    for (const x of v) {
      const hit = findObject(x, pred, false)
      if (hit) return hit
    }
    return undefined
  }
  const o = v as Record<string, unknown>
  if (pred(o, isRoot)) return o
  for (const k of Object.keys(o)) {
    const hit = findObject(o[k], pred, false)
    if (hit) return hit
  }
  return undefined
}
function removeNested(v: unknown): boolean {
  const hit = findObject(v, (o, root) => !root && (Array.isArray(o.tableList) || Array.isArray(o.columnList)))
  if (!hit) return false
  if (Array.isArray(hit.columnList)) delete hit.columnList
  else delete hit.tableList
  return true
}
// Nested query wrappers carry `ast` and no lists. A list that leaks onto a wrapper must be reported.
function leakNestedList(v: unknown): boolean {
  const hit = findObject(v, (o, root) => !root && o.ast !== undefined)
  if (!hit) return false
  hit.tableList = []
  return true
}
// A nested wrapper with its `ast` removed must be reported.
function removeNestedAst(v: unknown): boolean {
  const hit = findObject(v, (o, root) => !root && o.ast !== undefined)
  if (!hit) return false
  delete hit.ast
  return true
}
// The reference result is compared raw. Neither side is projected.
function runControl(_api: 'parse' | 'astify', fn: () => unknown): Outcome {
  return run(fn) as Outcome
}
function reorderFirst(v: unknown): boolean {
  const hit = findObject(v, (o) => Object.keys(o).length >= 2)
  if (!hit) return false
  const entries = Object.entries(hit)
  for (const [k] of entries) delete hit[k]
  for (const [k, val] of entries.reverse()) hit[k] = val
  return true
}
function dropUndefined(v: unknown): boolean {
  const hit = findObject(v, (o) => Object.keys(o).some((k) => o[k] === undefined))
  if (!hit) return false
  const key = Object.keys(hit).find((k) => hit[k] === undefined) as string
  delete hit[key]
  return true
}

const CATS = [
  'eligible',
  'nearmiss',
  'malformed',
  'route-eligible',
  'route-nearmiss',
  'route-malformed',
  't26-astify',
  't26-parse',
  'api-fresh',
  'api-subclass',
  'api-instance',
  'api-dialect',
  'api-helpers',
  'api-located',
  'api-no-loc',
  'api-multiline',
  'api-adjacency',
  'qualifier',
  'nul',
  'failing-control',
] as const
type Cat = typeof CATS[number]
const stats = new Map<Cat, { checks: number, diffs: number }>(CATS.map((c) => [c, { checks: 0, diffs: 0 }]))
const unexpected: string[] = []

// Records one check. `ok` false is a difference, except in failing-control where it means the control was missed.
function check(cat: Cat, label: string, ok: boolean, detail: () => string = () => ''): void {
  const s = stats.get(cat) as { checks: number, diffs: number }
  s.checks++
  if (!ok) {
    s.diffs++
    const d = detail()
    unexpected.push(`[${cat}] ${label}${d ? `: ${d}` : ''}`)
  }
}

const DEFAULT_OPT = { database: 'MySQL' }
const NOTRIM_OPT = { database: 'MySQL', trimQuery: false }
const OPTIONS = [DEFAULT_OPT, NOTRIM_OPT]
const BAD_SQL = 'SELECT x FROM t WHERE a LIKE b ='
const MULTI_SQL = 'SELECT a\nFROM t\nWHERE ('

// Eligible: the AST-only route should take every one of these.
const ITEMS = [
  'a', 'a, a', 'a, b', '1', "'x'", '"y"', 'COUNT(*)', 'UPPER(a)', 'a AS x', 'a x', 'a + 1',
  "'x' AS s", '"y" z', 'a, "lit"', 'NOW()', 'DISTINCT a', 'DISTINCT a, b AS c', '*',
]
const FROMS = ['t', 't AS t1', 't t1', 'db.t', 'db.t AS t1', 'db.t t1']
const TAILS = [
  '', ' WHERE b = 1', " WHERE b = 'x' AND c IS NULL", ' GROUP BY a', ' GROUP BY a HAVING COUNT(*) > 1',
  ' ORDER BY a DESC', ' LIMIT 10', ' LIMIT 1, 2', ' ORDER BY a LIMIT 5',
]
const BASE: string[] = []
for (const item of ITEMS) {
  for (const from of FROMS) {
    for (const tail of TAILS) BASE.push(`SELECT ${item} FROM ${from}${tail}`)
  }
}
// `FROM t AS t` maps t to t twice. With one plain table finishColumnList finds no conflict, and
// the full path accepts it as well, so the AST-only route may take it. It is checked as a fixed
// eligible input below. `... WHERE t.a = 1` stays a near miss, since the qualifier restarts.
const ALIAS_SELF = ['SELECT a FROM t AS t', 'SELECT a FROM t t']
const ELIGIBLE = [...new Set(BASE.flatMap((b) => [
  b,
  `${b};`,
  `/* lead */ ${b}`,
  b.toLowerCase(),
  b.replace(/ /g, '\t'),
  `  ${b}  `,
]))]
// Bare star alone, with and without a table alias, with a trailing semicolon.
ELIGIBLE.push('SELECT * FROM t', 'SELECT * FROM t;', 'SELECT * FROM db.t AS x', '  select   *   from   t   ')
ELIGIBLE.push(...ALIAS_SELF)
// Qualified columns and stars, joins and comma lists: taken by the AST-only route since T30.
// The alias-conflict and prototype-name declines are repeated without lists (see near misses).
ELIGIBLE.push(
  'SELECT t.a FROM t', 'SELECT t.a, a FROM t', 'SELECT t.* FROM t', 'SELECT db.t.c FROM db.t',
  'SELECT x.a FROM t AS x WHERE x.b = 1', 'SELECT t.a FROM t AS t WHERE t.a = 1', 'SELECT db.t.* FROM db.t',
  'SELECT a FROM t JOIN u ON t.id = u.id', 'SELECT a FROM t INNER JOIN u USING (id)',
  'SELECT a FROM t LEFT JOIN u ON t.id = u.id', 'SELECT a FROM t RIGHT JOIN u ON t.id = u.id',
  'SELECT a FROM t CROSS JOIN u', 'SELECT a FROM t, u', 'SELECT x.a, y.b FROM t AS x JOIN u AS y ON x.id = y.id',
  'SELECT x.a FROM t x LEFT JOIN u y ON x.id = y.id WHERE y.id IS NULL ORDER BY x.a',
)

// Near misses: each must restart to the full route.
const NEARMISS = [
  'SELECT a FROM t WHERE b IN (SELECT c FROM u)',
  'SELECT a FROM t WHERE b IN (1, 2) AND c NOT IN (SELECT d FROM u)',
  'SELECT a FROM t WHERE EXISTS (SELECT c FROM u WHERE u.x = t.a)',
  'SELECT (SELECT c FROM u) FROM t',
  'SELECT a FROM (SELECT b FROM u) AS d',
  'SELECT a FROM t UNION SELECT b FROM u',
  'SELECT constructor.a FROM t',
  'SELECT toString.* FROM t',
  'SELECT hasOwnProperty.t.c FROM t',
  'SELECT a FROM t1 AS x, x',
  'SELECT a FROM t1 AS x JOIN t2 AS x ON 1 = 1',
  'SELECT a FROM toString',
  'SELECT a FROM constructor',
  'SELECT *, a FROM t',
  'SELECT a, * FROM t',
]
// Malformed or Peggy-rejected: the route may restart or may fail before the route point (reported as none).
const MALFORMED = [
  'SELECT a FROM t WHERE',
  'SELECT a FROM t WHERE b =',
  'SELECT a FROM t garbage garbage',
  'SELECT a FROM',
  'SELEC a FROM t',
  'SELECT a FROM t LIMIT',
  MULTI_SQL,
]

// T26 inputs, built exactly as difftest/replay-t26.mjs builds them.
const T26: string[] = []
for (const op of ['LIKE', 'NOT LIKE']) {
  for (const rhs of ['-0b11', '+0x01', '-0x01']) {
    for (const tail of ['', '+1', ' + 1', ' + x', ' AND b', ' || 1', ' AS x', ' DIV 2', ' * 2', ' | 3']) {
      T26.push(`SELECT a ${op} ${rhs}${tail}`)
    }
  }
}
for (const name of ['column1', 'column2', 'column123', 'column01', 'column0', 'column10', 'COLUMN1', 'column9x', 'ColumN7']) {
  for (const type of ['INT', 'INT DEFAULT 5', 'VARCHAR(10) NOT NULL', 'INT AFTER c', 'INT FIRST']) {
    T26.push(`ALTER TABLE t CHANGE ${name} y ${type}`)
  }
}
for (const from of ['u `null`', 'u AS `null`', 'u `null` JOIN v ON v.id=`null`.id']) {
  for (const value of ['a', '`null`.a', 'VALUES(a)']) {
    T26.push(`INSERT INTO t (a) SELECT \`null\`.a FROM ${from} ON DUPLICATE KEY UPDATE a = ${value}`)
  }
}

// Compares astify and parse on the candidate with the control, plus the embedded parse ast and error identity.
function compareOne(cat: Cat, sql: string, opt: Record<string, unknown>): void {
  const label = `${JSON.stringify(sql)} ${JSON.stringify(opt)}`
  const cAst = runControl('astify', () => control.astify(sql, opt))
  const dAst = run(() => candidate.astify(sql, opt))
  check(cat, `astify ${label}`, same(dAst, cAst), () => diffText(dAst, cAst))
  const cParse = runControl('parse', () => control.parse(sql, opt))
  const dParse = run(() => candidate.parse(sql, opt))
  check(cat, `parse ${label}`, same(dParse, cParse), () => diffText(dParse, cParse))
  if (dParse.ok) {
    const embedded = (dParse.value as { ast?: unknown }).ast
    check(cat, `astify vs parse().ast ${label}`, dAst.ok && same(dAst.value, embedded), () => diffText(dAst, { ok: true, value: embedded }))
  }
  if (!cAst.ok) check(cat, `astify error ${label}`, !dAst.ok && same(dAst.error, cAst.error), () => diffText(dAst, cAst))
  if (!cParse.ok) check(cat, `parse error ${label}`, !dParse.ok && same(dParse.error, cParse.error), () => diffText(dParse, cParse))
}

// Route check: the counted copy records which branch of the AST-only function ran for one astify call.
function routeOf(sql: string, opt: Record<string, unknown>): string {
  routeLog = []
  run(() => counted.astify(sql, opt))
  if (routeLog.length === 0) return 'none'
  if (routeLog.length > 1) return `multi:${routeLog.join(',')}`
  return routeLog[0] as string
}

// 1. Eligible, near miss and malformed inputs, both option sets.
for (const sql of ELIGIBLE) for (const opt of OPTIONS) compareOne('eligible', sql, opt)
for (const sql of NEARMISS) for (const opt of OPTIONS) compareOne('nearmiss', sql, opt)
for (const sql of MALFORMED) for (const opt of OPTIONS) compareOne('malformed', sql, opt)

// 2. Route coverage (counted copy).
const routeCounts: Record<string, number> = {}
for (const sql of ELIGIBLE) {
  for (const opt of OPTIONS) {
    const r = routeOf(sql, opt)
    routeCounts[`eligible:${r}`] = (routeCounts[`eligible:${r}`] ?? 0) + 1
    check('route-eligible', `route=${r} ${JSON.stringify(sql)} ${JSON.stringify(opt)}`, r === 'ast', () => r)
  }
}
// Supported subquery and derived-table forms take the fast route with no restart. Each must hit ast.
// The mixed bare-star column lists were near misses once; the fast route now handles them with
// exact parse/astify parity to the reference, so the route pin follows the behavior.
const MUST_HIT_AST = new Set([
  'SELECT a FROM t WHERE b IN (SELECT c FROM u)',
  'SELECT a FROM t WHERE b IN (1, 2) AND c NOT IN (SELECT d FROM u)',
  'SELECT a FROM t WHERE EXISTS (SELECT c FROM u WHERE u.x = t.a)',
  'SELECT (SELECT c FROM u) FROM t',
  'SELECT a FROM (SELECT b FROM u) AS d',
  'SELECT *, a FROM t',
  'SELECT a, * FROM t',
])
let mustHitCount = 0
for (const sql of NEARMISS) {
  for (const opt of OPTIONS) {
    const r = routeOf(sql, opt)
    routeCounts[`nearmiss:${r}`] = (routeCounts[`nearmiss:${r}`] ?? 0) + 1
    if (MUST_HIT_AST.has(sql)) {
      mustHitCount += 1
      check('route-nearmiss', `route=${r} ${JSON.stringify(sql)} ${JSON.stringify(opt)}`, r === 'ast', () => r)
    } else {
      check('route-nearmiss', `route=${r} ${JSON.stringify(sql)} ${JSON.stringify(opt)}`, r === 'restart', () => r)
    }
  }
}
if (mustHitCount !== MUST_HIT_AST.size * OPTIONS.length) throw new Error(`must-hit coverage ${mustHitCount}`)
for (const sql of MALFORMED) {
  for (const opt of OPTIONS) {
    const r = routeOf(sql, opt)
    routeCounts[`malformed:${r}`] = (routeCounts[`malformed:${r}`] ?? 0) + 1
    check('route-malformed', `route=${r} ${JSON.stringify(sql)} ${JSON.stringify(opt)}`, r === 'restart' || r === 'none', () => r)
  }
}

// 3. T26 inputs: astify and parse compared separately with the control (expected 0 differences).
for (const sql of T26) {
  const cAst = runControl('astify', () => control.astify(sql, DEFAULT_OPT))
  const dAst = run(() => candidate.astify(sql, DEFAULT_OPT))
  check('t26-astify', JSON.stringify(sql), same(dAst, cAst), () => diffText(dAst, cAst))
  const cParse = runControl('parse', () => control.parse(sql, DEFAULT_OPT))
  const dParse = run(() => candidate.parse(sql, DEFAULT_OPT))
  check('t26-parse', JSON.stringify(sql), same(dParse, cParse), () => diffText(dParse, cParse))
}

// 3a. API: one candidate instance, alternating success, mutation and failure. Each result must match a fresh control result.
{
  const seq = [...ELIGIBLE.slice(0, 300), ...NEARMISS]
  const inst = new CandidateCtor()
  for (const sql of seq) {
    for (const opt of OPTIONS) {
      const expectParse = encode(runControl('parse', () => control.parse(sql, opt)))
      const expectAst = encode(runControl('astify', () => control.astify(sql, opt)))
      const p1 = run(() => inst.parse(sql, opt))
      if (p1.ok) mutateDeep(p1.value)
      run(() => inst.astify(BAD_SQL, opt))
      run(() => inst.parse(BAD_SQL, opt))
      const a1 = run(() => inst.astify(sql, opt))
      if (a1.ok) mutateDeep(a1.value)
      const p2 = run(() => inst.parse(sql, opt))
      check('api-fresh', `parse ${JSON.stringify(sql)}`, encode(p2) === expectParse, () => 'parse after alternation differs')
      const a2 = run(() => inst.astify(sql, opt))
      check('api-fresh', `astify ${JSON.stringify(sql)}`, encode(a2) === expectAst, () => 'astify after alternation differs')
    }
  }
}

// 3b. Subclass that overrides parse: astify must call the overridden parse.
{
  let calls = 0
  class SubParser extends CandidateCtor {
    parse(sql: string, opt?: unknown): unknown {
      calls++
      return super.parse(sql, opt)
    }
  }
  for (const sql of ['SELECT a FROM t', 'SELECT t.a FROM t', 'SELECT a FROM t WHERE b = 1']) {
    const before = calls
    const sub = new SubParser()
    const got = run(() => sub.astify(sql, DEFAULT_OPT))
    const want = runControl('astify', () => control.astify(sql, DEFAULT_OPT))
    check('api-subclass', `calls parse for ${JSON.stringify(sql)}`, calls === before + 1, () => `calls=${calls - before}`)
    check('api-subclass', `astify equals control ${JSON.stringify(sql)}`, same(got, want), () => diffText(got, want))
  }
}

// 3c. Instance with an own parse property: astify must call it.
{
  const inst = new CandidateCtor()
  let calls = 0
  const original = CandidateCtor.prototype.parse
  inst.parse = (sql: string, opt?: unknown): unknown => {
    calls++
    return original.call(inst, sql, opt)
  }
  for (const sql of ['SELECT a FROM t', 'SELECT * FROM t']) {
    const before = calls
    const got = run(() => inst.astify(sql, DEFAULT_OPT))
    const want = runControl('astify', () => control.astify(sql, DEFAULT_OPT))
    check('api-instance', `own parse called for ${JSON.stringify(sql)}`, calls === before + 1, () => `calls=${calls - before}`)
    check('api-instance', `astify equals control ${JSON.stringify(sql)}`, same(got, want), () => diffText(got, want))
  }
}

// 3d. Another dialect.
for (const sql of ['SELECT a FROM t', 'SELECT t.a FROM t', 'SELECT a FROM t WHERE b = 1 LIMIT 2', 'SELECT * FROM t']) {
  compareOne('api-dialect', sql, { database: 'postgresql' })
}

// 3e. tableList, columnList and whiteListCheck.
const HELPER_SQL = [...ELIGIBLE.slice(0, 60), ...NEARMISS]
const WHITELISTS: { label: string, list: string[], opt: Record<string, unknown> }[] = [
  { label: 'table allow', list: ['select::null::t', 'select::null::u'], opt: { database: 'mysql' } },
  { label: 'table deny', list: ['select::null::t'], opt: { database: 'mysql' } },
  { label: 'column allow', list: ['select::null::.*'], opt: { database: 'mysql', type: 'column' } },
  { label: 'column deny', list: ['select::null::a'], opt: { database: 'mysql', type: 'column' } },
]
for (const sql of HELPER_SQL) {
  const cT = run(() => control.tableList(sql, DEFAULT_OPT))
  const dT = run(() => candidate.tableList(sql, DEFAULT_OPT))
  check('api-helpers', `tableList ${JSON.stringify(sql)}`, same(dT, cT), () => diffText(dT, cT))
  const cC = run(() => control.columnList(sql, DEFAULT_OPT))
  const dC = run(() => candidate.columnList(sql, DEFAULT_OPT))
  check('api-helpers', `columnList ${JSON.stringify(sql)}`, same(dC, cC), () => diffText(dC, cC))
  for (const wl of WHITELISTS) {
    const cW = run(() => control.whiteListCheck(sql, wl.list, wl.opt))
    const dW = run(() => candidate.whiteListCheck(sql, wl.list, wl.opt))
    check('api-helpers', `${wl.label} ${JSON.stringify(sql)}`, same(dW, cW), () => diffText(dW, cW))
  }
}

// 3f. includeLocations goes to Peggy: astify must equal control and carry loc.
for (const sql of ['SELECT a FROM t', 'SELECT t.a, b FROM t WHERE c = 1']) {
  const opt = { database: 'MySQL', parseOptions: { includeLocations: true } }
  const cAst = runControl('astify', () => control.astify(sql, opt))
  const dAst = run(() => candidate.astify(sql, opt))
  check('api-located', `astify equals control ${JSON.stringify(sql)}`, same(dAst, cAst), () => diffText(dAst, cAst))
  check('api-located', `loc present ${JSON.stringify(sql)}`, dAst.ok && hasKey(dAst.value, 'loc'))
}

// 3g. Default output has no loc key anywhere.
for (const sql of [...ELIGIBLE, ...NEARMISS]) {
  const a = run(() => candidate.astify(sql, DEFAULT_OPT))
  const p = run(() => candidate.parse(sql, DEFAULT_OPT))
  const leaked = (a.ok && hasKey(a.value, 'loc')) || (p.ok && hasKey(p.value, 'loc'))
  check('api-no-loc', `loc in default output ${JSON.stringify(sql)}`, !leaked)
}

// 3h. Multiline syntax error: same message, line and column on both builds.
{
  const cE = runControl('astify', () => control.astify(MULTI_SQL, DEFAULT_OPT))
  const dE = run(() => candidate.astify(MULTI_SQL, DEFAULT_OPT))
  check('api-multiline', 'astify error identical', same(dE, cE), () => diffText(dE, cE))
  const cStart = (cE.ok ? undefined : (cE.error.location as { start: { line: number, column: number } }).start)
  const dStart = (dE.ok ? undefined : (dE.error.location as { start: { line: number, column: number } }).start)
  check('api-multiline', 'control reports line 3', cStart?.line === 3, () => `line=${cStart?.line}`)
  check('api-multiline', 'start line and column match control', cStart?.line === dStart?.line && cStart?.column === dStart?.column,
    () => `control=${JSON.stringify(cStart)} candidate=${JSON.stringify(dStart)}`)
  console.log(`multiline error start: line ${cStart?.line}, column ${cStart?.column}`)
}

// 3i. Adjacency and signs.
for (const sql of ['SELECT -1, - 1', 'SELECT a FROM t LIMIT -1', 'CREATE TABLE t (a INT DEFAULT -1)']) {
  compareOne('api-adjacency', sql, DEFAULT_OPT)
}
{
  const ok1 = runControl('parse', () => control.parse('SELECT -1, - 1', DEFAULT_OPT)).ok
  check('api-adjacency', 'control accepts SELECT -1, - 1', ok1)
  const create = runControl('astify', () => control.astify('CREATE TABLE t (a INT DEFAULT -1)', DEFAULT_OPT))
  check('api-adjacency', 'control CREATE TABLE default -1 is in the output', create.ok && encode(create.value).includes('-1'))
}

// 3j. Quoted qualifiers. The expected lists are written from MySQL semantics, not from Peggy's output.
// Peggy splits qualifiers at `::` and reads prototype names from a plain object, so the control is wrong here.
// Every case checks: astify equals parse().ast, the parse columnList and tableList match the expected lists,
// and no entry carries function text from a prototype member.
function deepEq(a: unknown, b: unknown): boolean {
  try {
    assert.deepStrictEqual(a, b)
    return true
  } catch {
    return false
  }
}
const QUALIFIER_CASES: { sql: string, columnList: string[], tableList: string[] }[] = [
  // The reproducer: the alias `constructor::x` maps to t, and `a` is unqualified.
  {
    sql: 'SELECT `constructor::x`.a, a LIKE -0x01 FROM t AS `constructor::x`',
    columnList: ['select::t::a', 'select::null::a'],
    tableList: ['select::null::t'],
  },
  { sql: 'SELECT `toString::b`.a, a FROM t AS `toString::b`', columnList: ['select::t::a', 'select::null::a'], tableList: ['select::null::t'] },
  { sql: 'SELECT `valueOf::z`.* FROM t AS `valueOf::z`', columnList: ['select::t::(.*)'], tableList: ['select::null::t'] },
  { sql: 'SELECT `a::b`.a FROM t AS `a::b`', columnList: ['select::t::a'], tableList: ['select::null::t'] },
  { sql: 'SELECT x.a FROM t AS x', columnList: ['select::t::a'], tableList: ['select::null::t'] },
  { sql: 'SELECT t.* FROM t', columnList: ['select::t::(.*)'], tableList: ['select::null::t'] },
  { sql: 'SELECT db.t.* FROM db.t', columnList: ['select::db::t::(.*)'], tableList: ['select::db::t'] },
  { sql: 'SELECT db.t.c FROM db.t', columnList: ['select::db::t::c'], tableList: ['select::db::t'] },
  { sql: 'SELECT a, a, t.a FROM t', columnList: ['select::null::a', 'select::t::a'], tableList: ['select::null::t'] },
  { sql: 'SELECT a, t.a, a FROM t', columnList: ['select::null::a', 'select::t::a'], tableList: ['select::null::t'] },
  { sql: 'SELECT `constructor`.a FROM t AS `constructor`', columnList: ['select::t::a'], tableList: ['select::null::t'] },
  // Collision: `a::b`.c and `a`.`b::c` are different entries, but both join to `select::a::b::c`.
  // The public list keeps one, at the first position, as Peggy's Set does.
  { sql: 'SELECT `a::b`.c, `a`.`b::c` FROM `a::b` JOIN `a`', columnList: ['select::a::b::c'], tableList: ['select::null::a::b', 'select::null::a'] },
]
for (const c of QUALIFIER_CASES) {
  const opt = DEFAULT_OPT
  const dA = run(() => candidate.astify(c.sql, opt))
  const dP = run(() => candidate.parse(c.sql, opt))
  check('qualifier', `astify equals parse().ast ${JSON.stringify(c.sql)}`, dA.ok && dP.ok && same(dA.value, (dP.value as { ast?: unknown }).ast),
    () => diffText(dA, dP))
  const cols = dP.ok ? (dP.value as { columnList?: unknown }).columnList : undefined
  check('qualifier', `parse columnList ${JSON.stringify(c.sql)}`, deepEq(cols, c.columnList), () => `expected ${JSON.stringify(c.columnList)} got ${JSON.stringify(cols)}`)
  const tabs = dP.ok ? (dP.value as { tableList?: unknown }).tableList : undefined
  check('qualifier', `parse tableList ${JSON.stringify(c.sql)}`, deepEq(tabs, c.tableList), () => `expected ${JSON.stringify(c.tableList)} got ${JSON.stringify(tabs)}`)
  const list = Array.isArray(cols) ? cols.map(String) : []
  const leaked = list.some((e) => e.includes('function') || e.includes('[native code]'))
  check('qualifier', `no prototype function text ${JSON.stringify(c.sql)}`, !leaked, () => JSON.stringify(list))
  const nul = list.some((e) => e.includes('\u0000'))
  check('qualifier', `no internal separator in public columnList ${JSON.stringify(c.sql)}`, !nul, () => JSON.stringify(list))
}
{
  // The reproducer's astify tree, written out from MySQL semantics: signed hex `-0x01` is unary minus over hex 01.
  const expectedColumns = [
    {
      expr: { type: 'column_ref', table: { type: 'backticks_quote_string', value: 'constructor::x' }, column: 'a', collate: null },
      as: null,
    },
    {
      expr: {
        type: 'binary_expr',
        operator: 'LIKE',
        left: { type: 'column_ref', table: null, column: 'a', collate: null },
        right: { type: 'unary_expr', operator: '-', expr: { type: 'full_hex_string', prefix: null, value: '01' } },
      },
      as: null,
    },
  ]
  const repro = QUALIFIER_CASES[0].sql
  const got = run(() => candidate.astify(repro, DEFAULT_OPT))
  const gotCols = got.ok ? (got.value as { columns?: unknown }).columns : undefined
  check('qualifier', 'reproducer astify columns are signed hex with null alias', deepEq(gotCols, expectedColumns), () => diffText(got, { ok: true, value: expectedColumns }))
}

// 3k. Literal NUL characters and other data in column entries (BENCH_TODO_STATUS.md section 1). Each SQL string
// holds real U+0000 characters. Every case compares parse and astify with the control. A case with a columnList
// also checks the expected public list, and `fast` cases check that the AST-only route answered.
const NUL = '\u0000'
const NUL_CASES: { sql: string, columnList?: string[], fast?: boolean }[] = [
  { sql: `SELECT 'a${NUL}b', 'a::b'`, columnList: [`select::null::a${NUL}b`, 'select::null::a::b'], fast: true },
  { sql: `SELECT 'a${NUL}${NUL}b', 'a${NUL}${NUL}b', 'a${NUL}${NUL}b'`, columnList: [`select::null::a${NUL}${NUL}b`], fast: true },
  { sql: `SELECT 'a${NUL}n', 'a\\0n', 'a${NUL}nn'`, columnList: [`select::null::a${NUL}n`, 'select::null::a\\0n', `select::null::a${NUL}nn`], fast: true },
  { sql: "SELECT '', '', ''", columnList: ['select::null::'], fast: true },
  { sql: "SELECT 'a`b', `t`.`a` FROM t", columnList: ['select::null::a`b', 'select::t::a'], fast: true },
  { sql: "SELECT 'a::b', 'a::b' FROM t", columnList: ['select::null::a::b'], fast: true },
  { sql: `SELECT 'a${NUL}b';`, columnList: [`select::null::a${NUL}b`], fast: true },
  { sql: `SELECT 'a${NUL}b' FROM t WHERE c IN (SELECT d FROM u)` },
  { sql: `SELECT 'a${NUL}b' FROM (SELECT 1) d` },
]
for (const c of NUL_CASES) {
  compareOne('nul', c.sql, DEFAULT_OPT)
  compareOne('nul', c.sql, NOTRIM_OPT)
  if (c.columnList) {
    const dP = run(() => candidate.parse(c.sql, DEFAULT_OPT))
    const cols = dP.ok ? (dP.value as { columnList?: unknown }).columnList : undefined
    check('nul', `parse columnList ${JSON.stringify(c.sql)}`, deepEq(cols, c.columnList), () => `expected ${JSON.stringify(c.columnList)} got ${JSON.stringify(cols)}`)
  }
  if (c.fast) {
    const r = routeOf(c.sql, DEFAULT_OPT)
    check('nul', `fast route ${JSON.stringify(c.sql)}`, r === 'ast', () => `route=${r}`)
  }
}
{
  // The derived table's wrapper has no lists. The NUL entry sits in the outer columnList.
  const nested = `SELECT 'a${NUL}b' FROM (SELECT 1) d`
  const got = run(() => candidate.astify(nested, DEFAULT_OPT))
  const from = got.ok ? (got.value as { from?: Array<{ expr?: Record<string, unknown> }> }).from : undefined
  const wrapper = from?.[0]?.expr
  check('nul', 'derived wrapper has no list keys', wrapper !== undefined && !('tableList' in wrapper) && !('columnList' in wrapper), () => `got ${JSON.stringify(wrapper)}`)
  const outer = run(() => candidate.parse(nested, DEFAULT_OPT))
  const outerList = outer.ok ? (outer.value as { columnList?: unknown }).columnList : undefined
  check('nul', 'outer columnList keeps NUL entry', deepEq(outerList, [`select::null::a${NUL}b`]), () => `got ${JSON.stringify(outerList)}`)
}

// 4. Failing controls: each mutated copy must be reported as different from its original.
{
  const nested = run(() => candidate.parse('SELECT a FROM t WHERE b IN (SELECT c FROM u)', DEFAULT_OPT))
  const reordered = run(() => candidate.parse('SELECT a AS x, b FROM t', DEFAULT_OPT))
  const undef = run(() => candidate.parse('SELECT UTC_DATE', DEFAULT_OPT))
  assert.ok(nested.ok && reordered.ok && undef.ok, 'failing-control sources must parse')
  const controls: { label: string, original: unknown, mutate: (c: unknown) => boolean }[] = [
    { label: 'nested list leaked onto wrapper', original: (nested.value as { ast?: unknown }).ast, mutate: leakNestedList },
    { label: 'nested ast removed', original: (nested.value as { ast?: unknown }).ast, mutate: removeNestedAst },
    { label: 'key order changed', original: (reordered.value as { ast?: unknown }).ast, mutate: reorderFirst },
    { label: 'undefined own property dropped', original: undef.value, mutate: dropUndefined },
  ]
  for (const ctl of controls) {
    const copy = structuredClone(ctl.original)
    const applied = ctl.mutate(copy)
    check('failing-control', ctl.label, applied && !same(copy, ctl.original), () => 'the comparator did not report the change')
  }
  // Expected-value control: the multiline error line number changed by one must be reported.
  const mErr = runControl('astify', () => control.astify(MULTI_SQL, DEFAULT_OPT))
  if (!mErr.ok) {
    const copy = structuredClone(mErr)
    ;((copy.error.location as { start: { line: number } }).start).line += 1
    check('failing-control', 'multiline line number off by one', !same(copy, mErr), () => 'the comparator did not report the change')
  } else {
    check('failing-control', 'multiline line number off by one', false, () => 'control did not fail')
  }
  // Expected-value control: a changed literal in a parse result must be reported.
  const lit = runControl('astify', () => control.astify('SELECT 1', DEFAULT_OPT))
  const litCopy = structuredClone(lit)
  mutateDeep(litCopy)
  check('failing-control', 'mutated literal value', !same(litCopy, lit), () => 'the comparator did not report the change')
}

// Print counts and decide.
console.log(`eligible inputs: ${ELIGIBLE.length}, near misses: ${NEARMISS.length}, malformed: ${MALFORMED.length}, T26 inputs: ${T26.length}`)
console.log('route counts:', JSON.stringify(routeCounts))
for (const cat of CATS) {
  const s = stats.get(cat) as { checks: number, diffs: number }
  console.log(`${cat.padEnd(18)} checks=${s.checks} diffs=${s.diffs}`)
  if (s.checks === 0) unexpected.push(`[${cat}] zero checks in this category`)
}

const endHash = sha256(CANDIDATE_BUILD)
console.log(`candidate sha256 (end): ${endHash}`)
if (endHash !== startHash) unexpected.push('candidate build hash changed during the run')

if (unexpected.length > 0) {
  console.log(`${unexpected.length} unexpected difference(s) or missing check(s):`)
  for (const line of unexpected.slice(0, 40)) console.log(`  ${line}`)
  process.exit(1)
}
console.log('b84 ok')
