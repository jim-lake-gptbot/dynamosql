import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// MySQL version comments (`/*!NNNNN ... */`). The parser expands them before parsing. A comment
// with no version, or a version <= 80411 (the 8.4.11 server), runs its contents. A larger version
// is skipped. Fixture statements are in version-comments.sql. These checks cover values, rejected
// forms, error offsets, parser reuse, and agreement with the Peggy-only build.

const opts = { database: 'MySQL' }

type Ast = Record<string, unknown>

function astOf(sql: string): Ast {
  return new Parser().astify(sql, opts) as Ast
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

function firstColumnExpr(ast: Ast): Record<string, unknown> {
  const columns = ast.columns as Array<{ expr: Record<string, unknown> }>
  return columns[0].expr
}

const accepted = [
  'SELECT /*!80000 1 */',
  'SELECT 1 /*!80000 + 1 */',
  'SELECT /*!80412 1 */ 2',
  'SELECT /*!800001 1 */ 2',
  'SELECT /*!800001*/',
  'SELECT /*!SQL_NO_CACHE*/ 1',
  'SELECT /*!80000SQL_NO_CACHE */ 1',
  'SELECT /*!80000 1 /* c */ + 1 */',
  'SELECT /*!80000 /*+ x */ 1 */',
  'SELECT /*!50000 1 */ /*!90000 + 100 */',
  "SELECT 'x/*!80000 1 */'",
  'SELECT a FROM t /*!80000 WHERE a = 1 */',
  'CREATE TABLE /*!32312 IF NOT EXISTS*/ t (a INT)',
]

const rejected = [
  '/*!80411 1 */ 2',
  'SELECT /*!80411 1 */ 2',
  'SELECT /*!8000 1 */',
  'SELECT /*!80000 1 -- x */',
  'SELECT /*!',
  'SELECT /*!80000 1',
]

test('SELECT 1 /*!80000 + 1 */ is a binary + expression', () => {
  const expr = firstColumnExpr(astOf('SELECT 1 /*!80000 + 1 */'))
  assert.equal(expr.type, 'binary_expr')
  assert.equal(expr.operator, '+')
})

test('SELECT /*!80412 1 */ 2 skips the comment and gives a single column 2', () => {
  const ast = astOf('SELECT /*!80412 1 */ 2')
  const columns = ast.columns as unknown[]
  assert.equal(columns.length, 1)
  assert.deepEqual(firstColumnExpr(ast), { type: 'number', value: 2 })
})

test('SELECT /*!800001*/ runs the contents as version 80000', () => {
  assert.deepEqual(firstColumnExpr(astOf('SELECT /*!800001*/')), { type: 'number', value: 1 })
})

test('CREATE TABLE /*!32312 IF NOT EXISTS*/ sets if_not_exists', () => {
  const ast = astOf('CREATE TABLE /*!32312 IF NOT EXISTS*/ t (a INT)')
  assert.equal(ast.if_not_exists, 'IF NOT EXISTS')
})

test('a version comment inside a string literal is kept literally', () => {
  const expr = firstColumnExpr(astOf("SELECT 'x/*!80000 1 */'"))
  assert.equal(expr.value, 'x/*!80000 1 */')
})

test('rejected version comment forms throw', () => {
  for (const sql of rejected) assertRejected(sql)
})

test('error offset points into the original SQL at the token MySQL reports', () => {
  const sql = 'SELECT /*!80000 1 */ FRM t'
  let offset = -1
  try {
    new Parser().astify(sql, opts)
  } catch (e) {
    offset = (e as { location: { start: { offset: number } } }).location.start.offset
  }
  // FRM is taken as a column alias, so the error is at the following token `t`.
  assert.equal(offset, sql.indexOf('t', sql.indexOf('FRM') + 3))
})

test('one Parser instance recovers after a rejected input', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('SELECT /*!80411 1 */ 2', opts))
  const ast = parser.astify('SELECT 1 /*!80000 + 1 */', opts) as Ast
  assert.equal(firstColumnExpr(ast).operator, '+')
})

test('release build and Peggy-only build give the same AST for every accepted case', () => {
  for (const sql of accepted) {
    const release = new Parser().astify(sql, opts)
    const peggy = new PeggyParser().astify(sql, opts)
    assert.deepEqual(release, peggy, sql)
  }
})

test('release build and Peggy-only build both reject every rejected case', () => {
  for (const sql of rejected) {
    assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
    assert.throws(() => new PeggyParser().astify(sql, opts), undefined, sql)
  }
})

// A version-comment delimiter is a token to MySQL, so it closes the optimizer hint window after the
// verb. MySQL 8.4.11 ignores the hint in the first four forms (checked with SET_VAR on
// sort_buffer_size) and applies it in the last two, where the hint sits right after the verb.
test('a version comment between the verb and /*+ closes the hint window', () => {
  const ignored = [
    'SELECT /*!80000 /*+ SET_VAR(sort_buffer_size=99999) */ @@sort_buffer_size */',
    'SELECT/*!80000 /*+ SET_VAR(sort_buffer_size=99999) */ */ @@sort_buffer_size',
    'SELECT /*!90000 x */ /*+ SET_VAR(sort_buffer_size=99999) */ @@sort_buffer_size',
    'UPDATE /*!80000 /*+ QB_NAME(u) */ t SET a = 1 */',
  ]
  for (const sql of ignored) {
    for (const P of [Parser, PeggyParser]) assert.equal('optimizer_hints' in (new P().astify(sql, opts) as Ast), false, sql)
  }
  const applied = [
    '/*!80000 SELECT /*+ SET_VAR(sort_buffer_size=99999) */ @@sort_buffer_size */',
    'SELECT /*+ SET_VAR(sort_buffer_size=99999) */ /*!80000 @@sort_buffer_size */',
  ]
  for (const sql of applied) {
    for (const P of [Parser, PeggyParser]) {
      assert.deepEqual((new P().astify(sql, opts) as Ast).optimizer_hints, [{ name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 99999 } }], sql)
    }
  }
})
