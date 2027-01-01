// Focused checks for new fast hits on subquery and derived-table SQL, run from test:mysql:quick.
// A counted copy of the candidate bundle records every RESTART, every Peggy fallback, and every
// AST-only fast return for non-SELECT statements (CREATE ... AS SELECT).
// For each supported input the fast route must answer with no restart and no Peggy call, and must
// record a positive fast hit: restart:false for SELECT and fast-astify for CTAS. A fallback control
// must record a Peggy event. The trace must be non-empty. The result must equal the Peggy reference
// after projection.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { candidatePath } from '../bench/select.mjs'
import { loadReference } from '../bench/select.mjs'

const Peggy = await loadReference()

const RESTART_NEEDLE_CTRL = 'if (body !== RESTART) {'
const RESTART_NEEDLE_DIRECT = 'if (ast !== RESTART) {'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);'
const PEGGY_PARSE = 'if (result === UNSUPPORTED) return peggyParse(input, parseOptions);'
const FAST_ASTIFY = '    if (fast !== UNSUPPORTED) return fast.ast;'

const bundle = readFileSync(candidatePath(), 'utf8')
// Bundle shape: control tests an intermediate `body`; the direct-AST build (experiment A) binds the
// final SelectAst as `ast` at the same spot. Exactly one shape may match (count pinned below).
const restartDirect = bundle.split(RESTART_NEEDLE_DIRECT).length - 1
assert.equal(restartDirect + (bundle.split(RESTART_NEEDLE_CTRL).length - 1), 1, 'one RESTART test expected')
const RESTART_NEEDLE = restartDirect === 1 ? RESTART_NEEDLE_DIRECT : RESTART_NEEDLE_CTRL
const RESTART_VAR = restartDirect === 1 ? 'ast' : 'body'
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
assert.equal(bundle.split(PEGGY_PARSE).length - 1, 1, 'one parse Peggy fallback expected')
assert.equal(bundle.split(FAST_ASTIFY).length - 1, 1, 'one AST-only fast return expected')

const dir = mkdtempSync(path.join(os.tmpdir(), 'fast-hits-'))
const file = path.join(dir, 'fast-hits-counted.mjs')
const counted = bundle
  .replace(RESTART_NEEDLE, `globalThis.__fh?.('restart', ${RESTART_VAR} === RESTART); ${RESTART_NEEDLE}`)
  .replace(PEGGY_ASTONLY, `globalThis.__fh?.('peggy-astify'); ${PEGGY_ASTONLY}`)
  .replace(PEGGY_PARSE, `globalThis.__fh?.('peggy-parse'); ${PEGGY_PARSE}`)
  .replace(FAST_ASTIFY, `    if (fast !== UNSUPPORTED) { globalThis.__fh?.('fast-astify'); return fast.ast; }`)
writeFileSync(file, counted)

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): { ast: unknown }
}
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
const Counted = mod.Parser
const reference = new (Peggy as unknown as new () => ParserLike)()

let events: string[] = []
;(globalThis as unknown as { __fh?: (kind: string, restarted?: boolean) => void }).__fh = (kind, restarted) => {
  events.push(restarted === undefined ? kind : `${kind}:${restarted}`)
}

const OPT = { database: 'MySQL' }

// Statements that must take the fast route. Each one was accepted by MySQL 8.4 on scratch tables
// t(a, b) and u(b, c, d, x). Column names match those tables.
const FAST_SQL = [
  'SELECT a FROM t WHERE b IN (SELECT c FROM u)',
  'SELECT a FROM t WHERE b IN (1, 2) AND b NOT IN (SELECT d FROM u)',
  'SELECT a FROM t WHERE EXISTS (SELECT c FROM u WHERE u.x = t.a)',
  'SELECT (SELECT c FROM u) FROM t',
  'SELECT d.b FROM (SELECT b FROM u) AS d',
  'CREATE TABLE z1 AS SELECT a FROM t WHERE b IN (SELECT c FROM u)',
  'CREATE TABLE z2 AS SELECT d.b FROM (SELECT b FROM u) AS d',
  'CREATE TABLE z3 AS SELECT (SELECT c FROM u) AS x FROM t',
  'SELECT a FROM t WHERE b IN (SELECT c FROM u) AND b IN (SELECT d FROM u)',
  'SELECT x.a FROM t AS x WHERE b IN (SELECT c FROM u)',
  'SELECT d.b FROM (SELECT b FROM u WHERE b IN (SELECT c FROM u)) AS d',
  'SELECT d.b FROM (SELECT b FROM t AS q) AS d',
]

let checks = 0
function fastRoute(api: 'astify' | 'parse', sql: string): { events: string[]; result: unknown } {
  events = []
  const parser = new Counted()
  const result = api === 'astify' ? parser.astify(sql, OPT) : parser.parse(sql, OPT)
  return { events: [...events], result }
}

// The route event that proves a fast hit for each statement kind on the AST-only path.
function requiredHit(sql: string): string {
  return /^CREATE\b/i.test(sql) ? 'fast-astify' : 'restart:false'
}

for (const sql of FAST_SQL) {
  for (const api of ['astify', 'parse'] as const) {
    const { events: seen, result } = fastRoute(api, sql)
    const label = `${api} ${sql}`
    const failures = seen.filter((e) => e === 'restart:true' || e.startsWith('peggy'))
    // parse() keeps the full-metadata route, which still declines these shapes to Peggy. Only astify
    // is required to take the AST-only fast route with no restart and no Peggy call.
    if (api === 'astify') {
      assert.ok(seen.length > 0, `empty route trace: ${label}`)
      assert.ok(seen.includes(requiredHit(sql)), `missing positive fast hit ${requiredHit(sql)}: ${label} saw ${seen.join(',') || '(none)'}`)
      assert.deepEqual(failures, [], `fast hit must not restart or call Peggy: ${label} saw ${seen.join(',')}`)
      checks += 2
    }

    const expected = api === 'astify' ? reference.astify(sql, OPT) : reference.parse(sql, OPT)
    assert.deepEqual(result, expected, `result differs from the reference: ${label}`)
    checks += 1
  }
}

// Fallback control: an INSERT whose SELECT branch aliases a table to the target name is declined
// by the fast route (target-name collision) and must reach Peggy. (The previous control, a UNION over
// an IN-subquery, became native-parity after the join-group fix and no longer declines.)
const FALLBACK_SQL = 'INSERT INTO x (id) SELECT x.id FROM a x'
{
  const { events: seen } = fastRoute('astify', FALLBACK_SQL)
  assert.ok(seen.includes('peggy-astify'), `fallback control must reach Peggy: saw ${seen.join(',') || '(none)'}`)
  checks += 1
}

// Nested wrappers ({ ast: ... }) from the fast route carry no list keys, so no list is serialized into them.
// Walk every object. A wrapper is an object with an `ast` key. It must not have tableList or columnList.
function nestedWrappers(value: unknown, found: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) nestedWrappers(item, found)
  } else if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if ('ast' in obj) found.push(obj)
    for (const key of Object.keys(obj)) nestedWrappers(obj[key], found)
  }
  return found
}
for (const sql of FAST_SQL) {
  const parser = new Counted()
  const ast = parser.astify(sql, OPT)
  const wrappers = nestedWrappers(ast)
  assert.ok(wrappers.length > 0, `expected a nested wrapper in ${sql}`)
  for (const w of wrappers) {
    assert.equal('tableList' in w, false, `nested wrapper has tableList: ${sql}`)
    assert.equal('columnList' in w, false, `nested wrapper has columnList: ${sql}`)
  }
  checks += 1
}

console.log(`fast-hits checks passed: ${checks}`)
