// Parity for scalar, IN and EXISTS subqueries inside UPDATE, INSERT, REPLACE and DELETE in
// src/mysql-fast. The candidate build is compared with the frozen Peggy reference for parse and
// astify, with and without includeLocations. The reference is projected with projectReference,
// because the candidate omits the tableList and columnList keys on nested select wrappers. Thrown
// errors are compared by message. A counted copy of the candidate bundle must show a fast astify
// hit, and no Peggy call, for an UPDATE with a scalar subquery in SET.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { Parser as Peggy } from '../bench/baseline/mysql.mjs'
import { Parser as Candidate } from '../build/mysql.mjs'
import { projectReference } from './nested-projection.mts'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

const ROOT = path.resolve(path.dirname(CANDIDATE_BUILD), '..')
const CLASSES = JSON.parse(readFileSync(path.join(ROOT, 'bench-results', 'fallback-classes', 'classes.json'), 'utf8')) as
  | Array<{ id: string, sql: string, feature: string }>
  | { occurrences: Array<{ id: string, sql: string, feature: string }> }
const classOccurrences = Array.isArray(CLASSES) ? CLASSES : CLASSES.occurrences
const ROUTES = JSON.parse(readFileSync(path.join(ROOT, 'bench-results', 'batch7-routes', 'route-report.json'), 'utf8')) as {
  occurrences: Array<{ id: string, route: string }>
}
const peggyIds = new Set(ROUTES.occurrences.filter((o) => o.route === 'peggy').map((o) => o.id))
const DML_SUBQUERY = /^(UPDATE|INSERT|REPLACE|DELETE|SET)\b/i
const targetSql = classOccurrences
  .filter((o) => o.feature === 'subquery' && peggyIds.has(o.id) && DML_SUBQUERY.test(o.sql))
  .map((o) => o.sql)
assert.ok(targetSql.length > 0, 'expected peggy-route DML subquery targets')

const VARIANTS = [
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m1) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2), s = (SELECT MIN(v) FROM m2) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) WHERE id IN (SELECT id FROM m3)',
  'UPDATE m1 SET v = (SELECT MAX(x) FROM m2 WHERE y = m1.id) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) WHERE id = (SELECT 1)',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2 AS q) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT 42) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT x FROM m2) WHERE id = 1',
  'UPDATE m1 AS a SET a.v = (SELECT MAX(v) FROM m2) WHERE a.id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) + 1 WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) ORDER BY id LIMIT 3',
  'UPDATE m1 a JOIN m2 b ON a.id = b.id SET a.v = (SELECT MAX(v) FROM m3)',
  'UPDATE m1, m2 SET m1.v = (SELECT MAX(v) FROM m3) WHERE m1.id = m2.id',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2)',
  'UPDATE m1 SET v = (SELECT (SELECT 1)) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2 WHERE id = (SELECT 1)) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) WHERE id = 1 AND v = (SELECT MIN(v) FROM m3)',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) WHERE id = 1;',
  'INSERT INTO d (id, v) VALUES (1, (SELECT MAX(v) FROM s))',
  'INSERT INTO d (id, v) VALUES (1, (SELECT 42))',
  'INSERT INTO d (id, v) VALUES (1, (SELECT v FROM s)), (2, (SELECT w FROM s))',
  'INSERT INTO d (id, v) VALUES (1, (SELECT v FROM s)) ON DUPLICATE KEY UPDATE v = 2',
  'INSERT INTO d (id, v) VALUES (1, 2) ON DUPLICATE KEY UPDATE v = (SELECT MAX(x) FROM s)',
  'INSERT INTO d SET v = (SELECT MAX(v) FROM s)',
  'INSERT INTO d SET id = 3, v = (SELECT MIN(v) FROM s), s = NULL',
  'INSERT INTO d (id) VALUES ((SELECT 1))',
  'INSERT INTO d (id, v) VALUES (1, (SELECT v FROM s WHERE id = 1) * 2 + 1, (SELECT s FROM s2 WHERE id = 2))',
  'REPLACE INTO d (id, v) VALUES (5, (SELECT SUM(v) FROM s))',
  'DELETE FROM m1 WHERE id = (SELECT MIN(id) FROM m2)',
  'DELETE FROM m1 WHERE id = (SELECT MIN(id) FROM m2) AND v = 1',
  'DELETE FROM m1 WHERE id = (SELECT 1)',
  'DELETE FROM m1 WHERE id IN (SELECT id FROM m2)',
  'DELETE FROM m1 WHERE EXISTS (SELECT 1 FROM m2)',
  'DELETE FROM m1 AS a WHERE a.id = (SELECT MIN(id) FROM m2)',
  'DELETE FROM m1 WHERE id = (SELECT MIN(id) FROM m2) ORDER BY id LIMIT 2',
  'DELETE FROM m1 WHERE EXISTS (SELECT 1 FROM m1)',
  'DELETE FROM m1 WHERE id = (SELECT 1 FROM m1) AND v = (SELECT 2 FROM m2)',
  'DELETE FROM m1 WHERE id = (SELECT 1 FROM m2) AND v = (SELECT 2 FROM m1)',
  'DELETE FROM d.m1 WHERE id = (SELECT 1 FROM d.m1)',
  'DELETE FROM d.m1 WHERE id = (SELECT 1 FROM m1)',
  'DELETE FROM m1 WHERE NOT EXISTS (SELECT 1 FROM m1)',
  'SET @result = (SELECT 42)',
  "SET @sub = (SELECT 'q')",
  'SET @a = (SELECT MAX(v) FROM s)',
  'SET @a = (SELECT 1 FROM s)',
  'SET @a = (SELECT v FROM s WHERE id = 1)',
  'SET @a = 1, @b = (SELECT v FROM s)',
  'SET @a = (SELECT x FROM s) + 1',
  'SET @a = (SELECT v FROM s) = 1',
]

// Malformed neighbours and invalid tails: each must decline to Peggy and match its outcome.
const MALFORMED = [
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2 WHERE) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT MAX(v) FROM m2 WHERE id = 1 WHERE id = 2) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT v FROM m2',
  'UPDATE m1 SET v = (SELECT v FROM m2)) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT v, id FROM m2) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT * FROM m2) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT v FROM m2) garbage',
  'UPDATE m1 SET v = (SELECT v FROM m2) WHERE id = 1 garbage',
  'UPDATE m1 SET v = (SELECT v FROM m2 LIMIT 1) WHERE id = 1',
  'UPDATE m1 SET v = (SELECT v FROM (SELECT 1) AS d) WHERE id = 1',
  'INSERT INTO d (id, v) VALUES (1, (SELECT v FROM s)',
  'INSERT INTO d (id, v) VALUES (1, (SELECT v, w FROM s))',
  'INSERT INTO d (id, v) VALUES (1, (SELECT v FROM s)) ON DUPLICATE KEY UPDATE v = (SELECT',
  'DELETE FROM m1 WHERE id = (SELECT MIN(id) FROM m2',
  'DELETE FROM m1 WHERE id = (SELECT MIN(id) FROM m2) garbage',
  'SET @a = (SELECT v FROM s',
]

// Generated combinations: the target, the set operator, and the trailing clause are chosen in a
// fixed order. The first 100 that differ are checked.
const SUB = ['(SELECT MAX(v) FROM m2)', '(SELECT v FROM m3 WHERE id = 2)', '(SELECT 1)', '(SELECT COUNT(*) FROM m4)']
const SHAPES: Array<(l: string, r: string) => string> = [
  (l, r) => `UPDATE m1 SET v = ${l} WHERE id = 1`,
  (l, r) => `UPDATE m1 SET v = ${l} * 2 + 1, s = ${r} WHERE id = 3`,
  (l, r) => `UPDATE m1 SET v = ${l} WHERE id = ${r}`,
  (l, r) => `INSERT INTO d (id, v) VALUES (1, ${l})`,
  (l, r) => `INSERT INTO d SET v = ${l}, s = ${r}`,
  (l, r) => `DELETE FROM m1 WHERE id = ${l} AND v = ${r}`,
  (l, r) => `SET @x = ${l}, @y = ${r}`,
]
const TAILS = ['', ' LIMIT 1', ' garbage', ' ;']
const GENERATED: string[] = []
for (const shape of SHAPES) for (const left of SUB) for (const right of SUB) for (const tail of TAILS) {
  GENERATED.push(`${shape(left, right)}${tail}`.replace(' ;', ';'))
}
const generated = [...new Set(GENERATED)].slice(0, 100)
assert.ok(generated.length >= 100, `expected at least 100 generated statements, got ${generated.length}`)

const ALL = [...new Set([...targetSql, ...VARIANTS, ...MALFORMED, ...generated])]
const OPTIONS: Array<{ database: string, includeLocations?: boolean }> = [
  { database: 'MySQL' },
  { database: 'MySQL', includeLocations: true },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, message: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, message: String((e as Error).message) }
  }
}

const peggy = new (Peggy as unknown as new () => ParserLike)()
const candidate = new (Candidate as unknown as new () => ParserLike)()
let checks = 0
for (const sql of ALL) {
  for (const opt of OPTIONS) {
    for (const api of ['parse', 'astify'] as const) {
      const cand = outcome(() => candidate[api](sql, opt))
      const ref = outcome(() => peggy[api](sql, opt))
      const label = `${api} ${JSON.stringify(opt)} ${sql}`
      if (cand.ok && ref.ok) {
        assert.equal(
          JSON.stringify(cand.value),
          JSON.stringify(projectReference(api, ref.value)),
          `output differs from Peggy: ${label}`,
        )
      } else {
        assert.equal(cand.ok, ref.ok, `accept/reject differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.message, ref.ok ? '' : ref.message, `error differs: ${label}`)
      }
      checks += 1
    }
  }
}

// Route check: a counted copy of the candidate bundle records the route for an UPDATE with a
// scalar subquery in SET. That call must take the fast path, and Peggy must not run.
const bundle = readFileSync(CANDIDATE_BUILD, 'utf8')
const FAST_CALL = '    const fast = tryFastRoute(input, parseOptions, void 0, false);\n    if (fast !== UNSUPPORTED) return fast.ast;'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);\n  return result && result.ast;'
assert.equal(bundle.split(FAST_CALL).length - 1, 1, 'one astOnly fast call expected')
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
const dir = mkdtempSync(path.join(os.tmpdir(), 'dml-subquery-'))
const file = path.join(dir, 'dml-subquery-counted.mjs')
writeFileSync(file, bundle
  .replace(FAST_CALL, `    const fast = tryFastRoute(input, parseOptions, void 0, false);\n    globalThis.__dml?.(fast !== UNSUPPORTED ? 'dml-subquery-fast' : 'dml-subquery-unsupported');\n    if (fast !== UNSUPPORTED) return fast.ast;`)
  .replace(PEGGY_ASTONLY, `  globalThis.__dml?.('peggy-astify');\n${PEGGY_ASTONLY}`))
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
let events: string[] = []
;(globalThis as unknown as { __dml?: (kind: string) => void }).__dml = (kind) => { events.push(kind) }
const ROUTE_SQL = 'UPDATE m1 SET v = (SELECT MAX(v) FROM m2) WHERE id = 1'
events = []
new mod.Parser().astify(ROUTE_SQL, { database: 'MySQL' })
assert.ok(events.includes('dml-subquery-fast'), `UPDATE scalar subquery must take the fast path, saw ${events.join(',') || '(none)'}`)
assert.ok(!events.includes('peggy-astify'), `UPDATE scalar subquery must not call Peggy, saw ${events.join(',')}`)
checks += 2

console.log(`dml-subquery checks passed: ${checks} (${ALL.length} statements, ${targetSql.length} targets)`)
