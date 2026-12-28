import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Comment/terminator boundaries between the fast parser, the Peggy grammar and MySQL 8.4.
//
// Three invariants the release build must hold for every input here:
//  1. The result equals the standalone Peggy build for both `astify` and `parse` (shape included:
//     a real trailing `;` makes the AST a one-element array, a `;` inside a comment or string does
//     not).
//  2. `SELECT 1 -- hi;` and `INSERT INTO t VALUES (1) #;` end their `;` inside a line comment.
//     MySQL (8.4.11) has no statement separator, so both builds must return ONE object, not an
//     array, through either API.
//  3. A version comment between the verb and a `/*+ ... */` comment closes the hint window (the
//     blanked `/*!NNNNN` marker is a token for MySQL), so no optimizer hints attach. Leading
//     `/* ... */` comments and the EXPLAIN child slice must not shift that check: the marker list
//     is in original coordinates while the readers parse sliced text.
//
// Run on the release (fast) build and again with NODE_SQL_PARSER_BUILD pointing at
// bench-results/peggy-build/mysql.js; the expectations are identical on both. Every input was
// checked against the local MySQL 8.4.11 server (valid statements execute; the `/*!` forms marked
// rejected are rejected by the server too).

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

const IS_RELEASE = !process.env.NODE_SQL_PARSER_BUILD

function underTrap<T>(fn: () => T): T {
  process.env.MYSQL_FAST_ONLY_TRAP = '1'
  try {
    return fn()
  } finally {
    delete process.env.MYSQL_FAST_ONLY_TRAP
  }
}

function isFastRoute(fn: () => unknown): boolean {
  try {
    underTrap(fn)
    return true
  } catch (e) {
    if (e instanceof Error && e.name === 'FastOnlyTrap') return false
    throw e
  }
}

function hasOptimizerHintsKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOptimizerHintsKey)
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => k === 'optimizer_hints' || hasOptimizerHintsKey(v))
  }
  return false
}

type Expected = 'obj' | 'array' | 'reject'

interface Case {
  sql: string
  expected: Expected
  // For 'array': the required element count (default 1).
  len?: number
  hints?: boolean
  fastRoute?: boolean
}

// `expected` is the Peggy shape, verified against the server. `hints` says whether an
// `optimizer_hints` key appears anywhere. `fastRoute: true` demands the release build answers
// without entering Peggy (checked only on the release build).
const cases: Case[] = [
  // --- The four boundary inputs from TODO.md task 1.
  { sql: 'SELECT 1 -- hi;', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'INSERT INTO t VALUES (1) #;', expected: 'obj', hints: false, fastRoute: true },
  { sql: '/* application client */ SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'EXPLAIN FORMAT=JSON SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1', expected: 'obj', hints: false, fastRoute: true },
  // The same semantics through the other write verbs and without EXPLAIN FORMAT.
  { sql: 'EXPLAIN SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1', expected: 'obj', hints: false, fastRoute: true },
  { sql: '/* c */ INSERT /*!90000 x */ /*+ QB_NAME(i) */ INTO t VALUES (1)', expected: 'obj', hints: false, fastRoute: true },
  { sql: '/* c */ REPLACE /*!90000 x */ /*+ QB_NAME(r) */ INTO t VALUES (1)', expected: 'obj', hints: false, fastRoute: true },
  { sql: '/* c */ UPDATE /*!90000 x */ /*+ QB_NAME(u) */ t SET a=2', expected: 'obj', hints: false, fastRoute: true },
  { sql: '/* c */ DELETE /*!90000 x */ /*+ QB_NAME(d) */ FROM t WHERE a=2', expected: 'obj', hints: false, fastRoute: true },

  // --- Line-comment terminators: LF/CRLF/EOL before the `;` delimiter.
  { sql: 'SELECT 1 -- hi ;', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'SELECT 1 -- hi\n;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT 1 -- hi\r\n;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT 1 -- hi\r;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT 1\r\n-- hi;', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'SELECT 1\r\n-- hi\r\n;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'INSERT INTO t VALUES (1) # x;', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'INSERT INTO t VALUES (1) #\n;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'DELETE FROM t WHERE a=1 #;', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'UPDATE t SET a=1 -- x;', expected: 'obj', hints: false, fastRoute: true },

  // --- Quoted markers and `--` without comment semantics.
  { sql: 'SELECT 1--2;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT 1 --2;', expected: 'array', hints: false, fastRoute: true },
  { sql: "SELECT 'a--b';", expected: 'array', hints: false, fastRoute: true },
  { sql: "SELECT 'a#b;';", expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT "a--b;";', expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT 1 AS `a--b`;', expected: 'array', hints: false, fastRoute: true },
  { sql: "SELECT '#';", expected: 'array', hints: false, fastRoute: true },
  { sql: "SELECT '--';", expected: 'array', hints: false, fastRoute: true },
  { sql: "SELECT 1 /* ';' */;", expected: 'array', hints: false, fastRoute: true },
  { sql: "SELECT 1 -- it's here;", expected: 'obj', hints: false, fastRoute: true },
  // Unterminated string and block comment swallow the delimiter: both builders reject, as MySQL does.
  { sql: "SELECT '# -- x;", expected: 'reject' },
  { sql: 'SELECT 1 /* x;', expected: 'reject' },

  // --- Ordinary block comments around the delimiter.
  { sql: 'SELECT 1 /* c */;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT /* x; */ 1;', expected: 'array', hints: false, fastRoute: true },
  { sql: 'SELECT 1 /* c */ -- x;', expected: 'obj', hints: false, fastRoute: true },

  // --- Non-SELECT verbs keep the same terminator semantics.
  { sql: 'EXPLAIN SELECT 1;', expected: 'array', hints: false, fastRoute: true },
  { sql: '/* c */ SELECT 1 -- x;', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'USE test -- x;', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'SET a = 1 #;', expected: 'obj', hints: false, fastRoute: true },

  // --- Multiple statements stay arrays (the route may fall back to Peggy; only equality is fixed).
  { sql: 'SELECT 1; SELECT 2;', expected: 'array', len: 2, hints: false },
  { sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (2);', expected: 'array', len: 2, hints: false },

  // --- Version comment prefixes, short and long, executed and skipped.
  // 4-digit forms carry no version: the contents run, and `SELECT 8000 1` is invalid (the server
  // rejects it too, error 1064).
  { sql: 'SELECT /*!5000 1 */', expected: 'reject' },
  { sql: 'SELECT /*!50000 1 */', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'SELECT /*!80000 1 */ 2', expected: 'reject' },
  { sql: 'SELECT /*!80412 1 */ 2', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'SELECT /*!800001 1 */ 2', expected: 'obj', hints: false, fastRoute: true },
  // An executed version comment (5 digits, <= 80411) still closes the hint window: MySQL reads it
  // as a comment token, and the blanked delimiters are marked.
  { sql: '/* c */ SELECT /*!50000  */ /*+ HINT(y) */ 1', expected: 'obj', hints: false, fastRoute: true },
  { sql: 'SELECT /* c */ /*!90000 x */ /*+ QB_NAME(w) */ 1', expected: 'obj', hints: false, fastRoute: true },
  // Executed contents plus a trailing token: `SELECT 80000 1 /*+ ... */ 2` stays invalid on both.
  { sql: 'SELECT /*!50000 1 */ /*+ QB_NAME(v) */ 2', expected: 'reject' },

  // --- Genuine hints are untouched by the window fix, sliced prefixes included.
  { sql: 'SELECT /*+ QB_NAME(a) */ 1', expected: 'obj', hints: true, fastRoute: true },
  { sql: '/* c */ SELECT /*+ QB_NAME(a) */ 1', expected: 'obj', hints: true, fastRoute: true },
  { sql: 'EXPLAIN FORMAT=JSON SELECT /*+ QB_NAME(a) */ 1', expected: 'obj', hints: true, fastRoute: true },
  // `/* c */ EXPLAIN …` declines today because the explain reader expects EXPLAIN at offset 0 of
  // the sliced text (a pre-existing fallback, not part of this task); only equality is pinned.
  { sql: '/* c */ EXPLAIN SELECT /*+ QB_NAME(e) */ 1', expected: 'obj', hints: true },
  { sql: '/* c */ EXPLAIN /*!90000 v */ SELECT /*+ QB_NAME(z) */ 1', expected: 'obj', hints: true },
  { sql: 'UPDATE /*+ QB_NAME(u) */ t SET a=1', expected: 'obj', hints: true, fastRoute: true },
]

for (const c of cases) {
  const label = JSON.stringify(c.sql)

  test(`astify and parse match Peggy, with the required shape: ${label}`, () => {
    if (c.expected === 'reject') {
      // Both builds reject: the fast path declines or errors exactly where Peggy does.
      assert.throws(() => parser.astify(c.sql, opts), undefined, label)
      assert.throws(() => peggy.astify(c.sql, opts), undefined, label)
      assert.throws(() => parser.parse(c.sql), undefined, label)
      assert.throws(() => peggy.parse(c.sql), undefined, label)
      return
    }
    const fastAst = parser.astify(c.sql, opts)
    assert.deepStrictEqual(fastAst, peggy.astify(c.sql, opts))
    const fastParse = parser.parse(c.sql)
    assert.deepStrictEqual(fastParse.ast, peggy.parse(c.sql).ast)
    if (c.expected === 'obj') {
      assert.ok(!Array.isArray(fastAst), `astify must return one object: ${label}`)
      assert.ok(!Array.isArray(fastParse.ast), `parse().ast must return one object: ${label}`)
    } else {
      const len = c.len ?? 1
      assert.ok(Array.isArray(fastAst) && fastAst.length === len, `astify must return a ${len}-element array: ${label}`)
      assert.ok(Array.isArray(fastParse.ast) && fastParse.ast.length === len, `parse().ast must be a ${len}-element array: ${label}`)
    }
    if (c.hints === false) assert.equal(hasOptimizerHintsKey(fastAst), false, `no hint key allowed: ${label}`)
    if (c.hints === true) assert.equal(hasOptimizerHintsKey(fastAst), true, `hint key required: ${label}`)
  })

  if (c.fastRoute) {
    test(`stays on the fast route: ${label}`, () => {
      if (!IS_RELEASE) return
      assert.ok(isFastRoute(() => parser.astify(c.sql, opts)), `astify entered Peggy: ${label}`)
      assert.ok(isFastRoute(() => parser.parse(c.sql)), `parse entered Peggy: ${label}`)
    })
  }
}

// The exact statement text matters: the `;` sits inside the line comment, so the statement is
// `SELECT 1` with a comment, not a terminated statement.
test('the line comment stays part of the statement and keeps the projection', () => {
  const ast = parser.astify('SELECT 1 -- hi;', opts) as Record<string, unknown>
  assert.equal(ast.type, 'select')
  assert.deepStrictEqual((ast.columns as unknown[]).length, 1)
})

// A version-comment marker must not leak the hint from an earlier statement into a later clean
// call, and must not survive the expansion reset either.
test('a following clean call keeps its own hint and no marker leaks', () => {
  parser.astify('/* application client */ SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1', opts)
  const clean = parser.astify('SELECT /*+ QB_NAME(clean) */ 1', opts)
  assert.deepStrictEqual((clean as Record<string, unknown>).optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'clean' }])
  assert.deepStrictEqual(clean, peggy.astify('SELECT /*+ QB_NAME(clean) */ 1', opts))
  // Re-run the boundary input: the previous clean call must not have shifted the marker window.
  const again = parser.astify('/* application client */ SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1', opts)
  assert.equal(hasOptimizerHintsKey(again), false)
  assert.deepStrictEqual(again, peggy.astify('/* application client */ SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1', opts))
})

// The sliced EXPLAIN child keeps absolute coordinates: an executed version comment and a skipped
// one, in every order, and a clean child afterwards.
test('EXPLAIN child hint windows match Peggy', () => {
  for (const sql of [
    'EXPLAIN FORMAT=JSON SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1',
    'EXPLAIN FORMAT=JSON SELECT /*!50000  */ /*+ QB_NAME(q) */ 1',
    'EXPLAIN FORMAT=JSON SELECT /*+ QB_NAME(q) */ /*!90000 x */ 1',
    'EXPLAIN UPDATE /*!90000 x */ /*+ QB_NAME(q) */ t SET a=1',
    'EXPLAIN FORMAT=JSON SELECT /*+ QB_NAME(k) */ 1',
  ]) {
    const fastAst = parser.astify(sql, opts)
    assert.deepStrictEqual(fastAst, peggy.astify(sql, opts), label(sql))
    assert.deepStrictEqual(parser.parse(sql).ast, peggy.parse(sql).ast, label(sql))
  }
})

function label(sql: string): string {
  return JSON.stringify(sql)
}
