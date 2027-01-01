// Parity for join groups with a trailing derived JOIN operand, first-seen tableList order with
// column-clause subqueries, and INSERT ... SELECT ... UNION alias/target collisions in the MySQL
// fast parser (src/mysql-fast/select.ts, fast-parser bugs 1-3, frozen 2026-12-29). Before the fix
// the first suite shape threw a TypeError inside gTableRefTail, a column-clause scalar's tables
// landed after the derived tables in tableList, and a UNION chain that read only the last
// branch's aliases accepted an alias/target collision natively instead of declining to Peggy.
// The suite statements come from bench/regressions/join-group-alias.json; the candidate build
// must equal the frozen Peggy reference for parse and astify, and the suite SELECT statements
// must be served by the fast SELECT route (no Peggy call) under astify. The suite INSERT/REPLACE
// statements decline to Peggy inside the candidate; the parity loop covers them through it.
//
// Usage (from the package dir):
//   node --import tsx difftest/join-group-alias.mts   (exits nonzero on failure)
// The release under test is chosen by bench/select.mjs (DIFFTEST_CANDIDATE, then
// VERIFY_CANDIDATE_BUILD, then build/mysql.mjs), same as difftest/collate.mts.

import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { candidatePath, loadReference, loadRelease } from '../bench/select.mjs'

const Peggy = await loadReference()
const Candidate = await loadRelease()

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

// Tracked inputs: bench/regressions/join-group-alias.json (14 statements checked on local
// MySQL 8.4; see bench-results/agentB/RESULT.md).
const REGRESSIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'regressions')
const suite = JSON.parse(readFileSync(path.join(REGRESSIONS, 'join-group-alias.json'), 'utf8')) as { suite: string, statements: string[] }
assert.equal(suite.suite, 'join-group-alias', 'suite name must match the file name')
assert.equal(suite.statements.length, 14, 'expected 14 join-group-alias targets')

// Neighbourhood statements: parity against the reference, verified on the fixed tree
// (bench-results/agentB/probe.txt, repro-fixed.txt). The decline entries keep the
// peggy-parity behaviour pinned too.
const VARIANTS = [
  'SELECT * FROM (a JOIN b ON a.id=b.id) JOIN (SELECT 1 AS id) y USING(id)',
  'SELECT y.id FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)',
  'SELECT a.id FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) a USING(id)',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) WHERE y.id > 1',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) ORDER BY id LIMIT 2',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id), c',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y',
  'SELECT * FROM (a JOIN b USING(id)) JOIN LATERAL (SELECT 1 AS id) y ON TRUE',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) UNION SELECT 1',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) STRAIGHT_JOIN c ON c.id=a.id',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) RIGHT JOIN c ON c.id=a.id',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) JOIN (SELECT 2 AS id) z USING(id)',
  'SELECT * FROM ((a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)) JOIN (SELECT 2 AS id) z USING(id)',
  'SELECT * FROM (a JOIN b USING(id)) NATURAL JOIN (SELECT 1 AS id) y',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (VALUES ROW(1)) y(id)',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y (z) USING(id)',
  'INSERT INTO t (id) SELECT id FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)',
  'UPDATE (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) SET a.id=1',
  'DELETE a FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)',
  'SELECT (SELECT id FROM e) FROM a JOIN b ON a.id=b.id',
  'SELECT * FROM a JOIN (SELECT id FROM c) y USING(id)',
  'SELECT (SELECT id FROM e) FROM a',
  'SELECT (SELECT id FROM e) FROM (SELECT id FROM f) g',
  'SELECT (SELECT id FROM e) FROM a WHERE b IN (SELECT id FROM f)',
  'SELECT (SELECT id FROM t1) AS a, (SELECT id FROM t2) AS b FROM c JOIN (SELECT id FROM t3) d ON d.id=c.id',
  'INSERT INTO x (id) SELECT x.id FROM a x',
  'INSERT INTO t (a) SELECT 1 FROM z y UNION SELECT 2 ON DUPLICATE KEY UPDATE a=1',
  'INSERT INTO x (id) SELECT id FROM a UNION SELECT id FROM x',
  'INSERT INTO a (id) SELECT id FROM a',
]

// Malformed neighbours: candidate and reference must accept or reject identically (Peggy's error,
// reached through the fast decline, or a native fast error with the same message and class).
const MALFORMED = [
  'SELECT * FROM (a JOIN b ON a.id=b.id) c',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id) c',
  'INSERT INTO null (id) SELECT id FROM a n UNION SELECT 1',
  'SELECT * FROM (a JOIN b USING(id)) JOIN',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id y USING(id)',
  'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id',
  'SELECT * FROM (a JOIN b USING(id) JOIN (SELECT 1 AS id) y USING(id)',
  'INSERT INTO x (id) SELECT x.id FROM a x UNION ALL',
  'REPLACE INTO x (id) SELECT x.id FROM a x UNION',
]

const ALL = [...new Set([...suite.statements, ...VARIANTS, ...MALFORMED])]
const OPTIONS: Array<{ database: string, includeLocations?: boolean }> = [
  { database: 'MySQL' },
  { database: 'MySQL', includeLocations: true },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, name?: string, message?: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, name: (e as Error).name, message: String((e as Error).message) }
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
        assert.equal(JSON.stringify(cand.value), JSON.stringify(ref.value), `output differs from Peggy: ${label}`)
      } else {
        assert.equal(cand.ok, ref.ok, `accept/reject differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.message, ref.ok ? '' : ref.message, `error differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.name, ref.ok ? '' : ref.name, `error class differs: ${label}`)
      }
      checks += 1
    }
  }
}

// Route check: a counted copy of the candidate bundle must show the fast SELECT route, and no
// Peggy call, for every suite SELECT under astify (the TypeError bug and the tableList order fix
// are only pinned if these stay native). The suite INSERT/REPLACE statements are excluded: two
// of them decline to Peggy on purpose (bug 3), the others ride the DML fast routes.
const bundle = readFileSync(candidatePath(), 'utf8')
// Bundle shape: control binds an intermediate `body` and converts it; the direct-AST build (experiment A)
// binds the final SelectAst as `ast`. Exactly one shape may match (count pinned below).
const SELECT_FAST_CTRL = '        const body = parseSelectAstOnly(stripped.text);\n        if (body !== RESTART) {'
const SELECT_FAST_DIRECT = '        const ast = parseSelectAstOnly(stripped.text);\n        if (ast !== RESTART) {'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);\n  return result && result.ast;'
const selectDirect = bundle.split(SELECT_FAST_DIRECT).length - 1
assert.equal(selectDirect + (bundle.split(SELECT_FAST_CTRL).length - 1), 1, 'one SELECT astOnly branch expected')
const SELECT_FAST = selectDirect === 1 ? SELECT_FAST_DIRECT : SELECT_FAST_CTRL
const SELECT_VAR = selectDirect === 1 ? 'ast' : 'body'
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
const dir = mkdtempSync(path.join(os.tmpdir(), 'join-group-alias-'))
const file = path.join(dir, 'counted.mjs')
writeFileSync(file, bundle
  .replace(SELECT_FAST, `        const ${SELECT_VAR} = parseSelectAstOnly(stripped.text);\n        globalThis.__jga?.(${SELECT_VAR} === RESTART ? 'select-restart' : 'select-fast');\n        if (${SELECT_VAR} !== RESTART) {`)
  .replace(PEGGY_ASTONLY, `  globalThis.__jga?.('peggy-astify');\n${PEGGY_ASTONLY}`))
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
let events: string[] = []
;(globalThis as unknown as { __jga?: (kind: string) => void }).__jga = (kind) => { events.push(kind) }
const counted = new mod.Parser()
for (const sql of suite.statements) {
  if (!/^SELECT\b/i.test(sql)) continue
  events = []
  counted.astify(sql, { database: 'MySQL' })
  assert.ok(events.includes('select-fast'), `must take the fast SELECT route: ${sql} saw ${events.join(',') || '(none)'}`)
  assert.ok(!events.includes('peggy-astify'), `must not call Peggy: ${sql} saw ${events.join(',') || '(none)'}`)
}

console.log(`join-group-alias: ok (${ALL.length} statements, ${checks} checks, ${suite.statements.length} targets)`)
