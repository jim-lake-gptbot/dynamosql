import { referenceParser } from './nested-projection.mts'
// Release-level differential for T29. Compares a candidate release bundle with the control fixture
// (difftest/fixtures/t29-control.mjs, loaded through control-loader.mts). Run before and after the optimization.
//
// Usage (from the package dir, on Node 24): tsx difftest/t29-release-diff.mts [candidate.mjs]
// The default candidate is build/mysql.mjs. Exit 1 on any unexpected difference or any category with zero checks.
//
// The encoder below is the key-order and undefined-preserving encoder from b80.mts, copied because b80 does not
// export it. Keep the two copies identical.

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { CONTROL_FIXTURE, loadControlCtor } from './control-loader.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'

const CONTROL_BUILD = CONTROL_FIXTURE
const CANDIDATE = process.argv[2] ?? CANDIDATE_BUILD

interface ParserLike {
  parse(sql: string, opt?: unknown): unknown
  astify(sql: string, opt?: unknown): unknown
  tableList(sql: string, opt?: unknown): unknown
  columnList(sql: string, opt?: unknown): unknown
  whiteListCheck(sql: string, whiteList: string[], opt?: unknown): void
}
type ParserCtor = new () => ParserLike

async function loadParser(file: string): Promise<ParserLike> {
  const mod = (await import(pathToFileURL(file).href)) as { Parser: ParserCtor }
  return new mod.Parser()
}
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const ControlCtor = await loadControlCtor<ParserLike>(CONTROL_BUILD)
const control = referenceParser(orCorrected(new ControlCtor()))
assertOrAdapter(new ControlCtor(), { database: 'mysql' })
const candidate = await loadParser(CANDIDATE)

// Key-order and undefined preserving encoder (copied from b80.mts). JSON.stringify would drop undefined properties.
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

// Replaces every string with 'mutated' and appends 'mutated' to every array, in place.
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

// Returns the first object for which pred is true. The root is passed with isRoot true.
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

// Failing-control mutators. Each returns false when it finds nothing to change.
function removeNested(v: unknown): boolean {
  const hit = findObject(v, (o, root) => !root && (Array.isArray(o.tableList) || Array.isArray(o.columnList)))
  if (!hit) return false
  if (Array.isArray(hit.columnList)) delete hit.columnList
  else delete hit.tableList
  return true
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

type Cat =
  | 'astify-vs-control'
  | 'astify-vs-parse-ast'
  | 'parse-vs-control'
  | 'array-vs-scalar'
  | 'nested-metadata'
  | 'errors'
  | 'fresh-after-mutation'
  | 'alternation'
  | 'whitelist'
  | 'ordered-helpers'
  | 'failing-control'
const CATS: Cat[] = [
  'astify-vs-control',
  'astify-vs-parse-ast',
  'parse-vs-control',
  'array-vs-scalar',
  'nested-metadata',
  'errors',
  'fresh-after-mutation',
  'alternation',
  'whitelist',
  'ordered-helpers',
  'failing-control',
]
const stats = new Map<Cat, { checks: number, diffs: number }>(CATS.map((c) => [c, { checks: 0, diffs: 0 }]))
const unexpected: string[] = []

// Records one check. `ok` false is an unexpected difference, except in failing-control where it means a control was missed.
function check(cat: Cat, label: string, ok: boolean, detail: () => string = () => ''): void {
  const s = stats.get(cat) as { checks: number, diffs: number }
  s.checks++
  if (!ok) {
    s.diffs++
    unexpected.push(`[${cat}] ${label}${detail() ? `: ${detail()}` : ''}`)
  }
}

const DEFAULT_OPT = { database: 'mysql' }
const NOTRIM_OPT = { database: 'MySQL', trimQuery: false }
const OPTIONS = [DEFAULT_OPT, NOTRIM_OPT]
const BAD_SQL = 'SELECT x FROM t WHERE a LIKE b ='

// Nested IN subquery: the wrapper at where.right.value[0] carries its own metadata.
const NESTED_SQL = 'SELECT a FROM t WHERE b IN (SELECT c FROM u)'

const HAND_PICKED = [
  'SELECT a FROM t',
  'SELECT a, a FROM t',
  'SELECT t.a, t.a, a FROM t',
  'SELECT * FROM t',
  'SELECT t.* FROM t',
  'SELECT a AS x FROM t AS t1',
  'SELECT t1.a FROM t AS t1',
  'SELECT u.a FROM t',
  'SELECT t.a FROM t JOIN u ON t.id = u.id',
  'SELECT t.a, u.b FROM t INNER JOIN u ON t.id = u.id',
  'SELECT t.a FROM t LEFT JOIN u USING (id)',
  NESTED_SQL,
  'SELECT a FROM t WHERE b = (SELECT c FROM u)',
  'SELECT a FROM t WHERE EXISTS (SELECT c FROM u WHERE u.x = t.a)',
  'SELECT a FROM t WHERE b IN (1, 2) AND c NOT IN (SELECT d FROM u)',
  'SELECT a FROM t WHERE b = (SELECT c FROM u WHERE d = t.a)',
  'SELECT a FROM (SELECT b FROM u) AS d',
  'SELECT a FROM t UNION SELECT b FROM u',
  'SELECT a FROM t UNION ALL SELECT a FROM t ORDER BY a LIMIT 1',
  'INSERT INTO t (a, b) SELECT c, d FROM u ON DUPLICATE KEY UPDATE a = u.c',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'INSERT INTO t SELECT a FROM u',
  'UPDATE t SET a = 1 WHERE b IN (SELECT c FROM u)',
  'DELETE FROM t WHERE a = 1',
  'SELECT a LIKE -0x01 AND b FROM t',
  'SELECT -1, - 1',
  'SELECT a FROM t LIMIT -1',
  'SELECT a FROM t;',
  'SELECT a FROM t; SELECT b FROM u;',
  'SELECT 1 ; ',
  '  SELECT a FROM t  ',
  '/* lead */ SELECT a FROM t',
  '/*! SELECT */ 1',
  'SELECT UTC_DATE',
  // Malformed tails and failures.
  'SELECT a FROM t WHERE',
  'SELECT a FROM t WHERE b =',
  'SELECT a FROM t garbage garbage',
  'SELECT a FROM',
  'SELEC a FROM t',
  'SELECT a\nFROM\n t WHERE (',
  'SELECT u.a FROM t WHERE',
]
const COLS = ['a', 't.a', 't1.a', 'u.a', '*', 't.*', 'a AS x', 'a, a', 'u.b']
const FROMS = ['t', 't AS t1', 't JOIN u ON t.id = u.id', 't LEFT JOIN u USING (id)']
const WHERES = ['', ' WHERE b = 1', ' WHERE b IN (SELECT c FROM u)', ' WHERE a IN (SELECT c FROM u WHERE d = 1)']
const GENERATED: string[] = []
for (const c of COLS) {
  for (const f of FROMS) {
    for (const w of WHERES) {
      const base = `SELECT ${c} FROM ${f}${w}`
      GENERATED.push(base, `${base};`, `/* lead */ ${base}`)
    }
  }
}
const INPUTS = [...new Set([...HAND_PICKED, ...GENERATED])]

let mixArray = 0
let mixScalar = 0
for (const sql of INPUTS) {
  for (const opt of OPTIONS) {
    const label = `${JSON.stringify(sql)} ${JSON.stringify(opt)}`

    const cAst = run(() => control.astify(sql, opt))
    const dAst = run(() => candidate.astify(sql, opt))
    check('astify-vs-control', label, same(dAst, cAst), () => diffText(dAst, cAst))

    const cParse = run(() => control.parse(sql, opt))
    const dParse = run(() => candidate.parse(sql, opt))
    check('parse-vs-control', label, same(dParse, cParse), () => diffText(dParse, cParse))

    if (dParse.ok) {
      const embedded = (dParse.value as { ast?: unknown }).ast
      check('astify-vs-parse-ast', label, dAst.ok && same(dAst.value, embedded), () => diffText(dAst, { ok: true, value: embedded }))
    }
    if (dAst.ok && cAst.ok) {
      const shapeOk = Array.isArray(dAst.value) === Array.isArray(cAst.value)
      check('array-vs-scalar', label, shapeOk, () => `array=${Array.isArray(dAst.value)} control array=${Array.isArray(cAst.value)}`)
      if (Array.isArray(dAst.value)) mixArray++
      else mixScalar++
    }
    if (!cAst.ok) check('errors', `astify ${label}`, !dAst.ok && same(dAst.error, cAst.error), () => diffText(dAst, cAst))
    if (!cParse.ok) check('errors', `parse ${label}`, !dParse.ok && same(dParse.error, cParse.error), () => diffText(dParse, cParse))

    // Fresh results: mutate a returned object, then parse again.
    const fresh1 = run(() => candidate.parse(sql, opt))
    if (fresh1.ok) mutateDeep(fresh1.value)
    const fresh2 = run(() => candidate.parse(sql, opt))
    check('fresh-after-mutation', `parse ${label}`, same(fresh2, cParse), () => diffText(fresh2, cParse))
    const fresh3 = run(() => candidate.astify(sql, opt))
    if (fresh3.ok) mutateDeep(fresh3.value)
    const fresh4 = run(() => candidate.astify(sql, opt))
    check('fresh-after-mutation', `astify ${label}`, same(fresh4, cAst), () => diffText(fresh4, cAst))

    // One candidate instance: success, failure, mutation, then success again.
    const alt1 = run(() => candidate.parse(sql, opt))
    const alt1Snapshot = encode(alt1)
    if (alt1.ok) mutateDeep(alt1.value)
    run(() => candidate.parse(BAD_SQL, opt))
    const alt2 = run(() => candidate.astify(sql, opt))
    const alt2Snapshot = encode(alt2)
    if (alt2.ok) mutateDeep(alt2.value)
    run(() => candidate.astify(BAD_SQL, opt))
    const alt3 = run(() => candidate.parse(sql, opt))
    check('alternation', label, alt1Snapshot === encode(cParse) && alt2Snapshot === encode(cAst) && same(alt3, cParse), () => diffText(alt3, cParse))

    // Ordered helpers.
    const cTables = run(() => control.tableList(sql, opt))
    const dTables = run(() => candidate.tableList(sql, opt))
    check('ordered-helpers', `tableList ${label}`, same(dTables, cTables), () => diffText(dTables, cTables))
    const cCols = run(() => control.columnList(sql, opt))
    const dCols = run(() => candidate.columnList(sql, opt))
    check('ordered-helpers', `columnList ${label}`, same(dCols, cCols), () => diffText(dCols, cCols))
  }
}

// Whitelist outcomes. Table authorities use the 'select::null::name' form that tableList emits.
const WHITELISTS: { label: string, list: string[], opt: Record<string, unknown> }[] = [
  { label: 'table allow', list: ['select::null::t', 'select::null::u'], opt: { database: 'mysql' } },
  { label: 'table deny', list: ['select::null::t'], opt: { database: 'mysql' } },
  { label: 'column allow', list: ['select::null::.*'], opt: { database: 'mysql', type: 'column' } },
  { label: 'column deny', list: ['select::null::a'], opt: { database: 'mysql', type: 'column' } },
]
for (const wl of WHITELISTS) {
  let allowed = 0
  let denied = 0
  for (const sql of INPUTS) {
    const cOut = run(() => control.whiteListCheck(sql, wl.list, wl.opt))
    const dOut = run(() => candidate.whiteListCheck(sql, wl.list, wl.opt))
    if (cOut.ok) allowed++
    else denied++
    check('whitelist', `${wl.label} ${JSON.stringify(sql)}`, same(dOut, cOut), () => diffText(dOut, cOut))
  }
  check('whitelist', `${wl.label} outcome mix (allowed=${allowed} denied=${denied})`, allowed > 0 && denied > 0)
}

// Nested metadata on the IN subquery wrapper, for astify and for parse(...).ast.
function wrapperOf(ast: unknown): { tableList?: unknown, columnList?: unknown } | undefined {
  const where = (ast as { where?: { right?: { value?: unknown[] } } } | undefined)?.where
  return where?.right?.value?.[0] as { tableList?: unknown, columnList?: unknown } | undefined
}
// Nested query wrappers carry no tableList/columnList keys on the candidate.
function nestedProblem(ast: unknown): string | undefined {
  const w = wrapperOf(ast)
  if (w === undefined) return 'nested wrapper missing'
  if ('tableList' in w || 'columnList' in w) return 'nested wrapper carries a list key'
  return undefined
}
for (const opt of OPTIONS) {
  const label = `${JSON.stringify(NESTED_SQL)} ${JSON.stringify(opt)}`
  const dAst = run(() => candidate.astify(NESTED_SQL, opt))
  const dParse = run(() => candidate.parse(NESTED_SQL, opt))
  const astProblem = dAst.ok ? nestedProblem(dAst.value) : 'astify threw'
  check('nested-metadata', `astify ${label}`, astProblem === undefined, () => astProblem as string)
  const parseProblem = dParse.ok ? nestedProblem((dParse.value as { ast?: unknown }).ast) : 'parse threw'
  check('nested-metadata', `parse ${label}`, parseProblem === undefined, () => parseProblem as string)
}

// Failing controls: each comparison must report a difference for a deliberately broken copy.
// The raw control build still emits nested lists, so the mutator has something to remove.
const nestedSource = run(() => new ControlCtor().parse(NESTED_SQL, DEFAULT_OPT))
const undefSource = run(() => candidate.parse('SELECT UTC_DATE', DEFAULT_OPT))
assert.ok(nestedSource.ok && undefSource.ok, 'failing-control sources must parse')
const controls: { label: string, original: unknown, mutate: (c: unknown) => boolean }[] = [
  { label: 'nested list removed', original: nestedSource.value, mutate: removeNested },
  { label: 'key reordered', original: nestedSource.value, mutate: reorderFirst },
  { label: 'undefined own property dropped', original: undefSource.value, mutate: dropUndefined },
]
for (const ctl of controls) {
  const copy = structuredClone(ctl.original)
  const applied = ctl.mutate(copy)
  const caught = applied && !same(copy, ctl.original)
  check('failing-control', ctl.label, caught, () => 'the comparison did not report the change')
}

// Print counts and decide.
console.log(`candidate: ${CANDIDATE}`)
console.log(`control:   ${CONTROL_BUILD}`)
console.log(`inputs: ${INPUTS.length}, option sets: ${OPTIONS.length}, successful array-shaped ast: ${mixArray}, scalar: ${mixScalar}`)
check('array-vs-scalar', 'both array and scalar ast were compared', mixArray > 0 && mixScalar > 0)
for (const cat of CATS) {
  const s = stats.get(cat) as { checks: number, diffs: number }
  console.log(`${cat.padEnd(22)} checks=${s.checks} diffs=${s.diffs}`)
  if (s.checks === 0) unexpected.push(`[${cat}] zero checks in this category`)
}
if (unexpected.length > 0) {
  console.log(`${unexpected.length} unexpected difference(s) or missing check(s):`)
  for (const line of unexpected.slice(0, 20)) console.log(`  ${line}`)
  process.exit(1)
}
console.log('t29 release diff ok')
