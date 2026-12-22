import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { assertType } from './assert-type'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'
import { isAggrFunc, isSelect, isTableColumnAst, isAST } from './types.guard.ts'

// Wildcards (t.* and *) inside a COUNT argument. MySQL 8.4 rejects each form below with a syntax
// error (1064). Valid forms that keep a wildcard in a projection, a subquery, or a quoted name must
// still parse. Each positive case asserts the COUNT node fields. The Peggy build is the reference
// for every AST compared directly.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function countArgsOf(sql: string): Record<string, unknown> {
  const ast = parser.astify(sql, opts)
  assertType(isSelect, ast)
  const expr = (ast as { columns: Array<{ expr: unknown }> }).columns[0].expr
  assertType(isAggrFunc, expr, sql)
  return expr as Record<string, unknown>
}

function assertRejected(sql: string): void {
  assert.throws(() => parser.astify(sql, opts), undefined, sql)
  assert.throws(() => parser.parse(sql, opts), undefined, sql)
  assert.throws(() => peggy.astify(sql, opts), undefined, sql)
}

// Group C rejections. Each is wildcard arithmetic or a wildcard function argument, with and
// without DISTINCT.
const REJECTED_ARGUMENT_FORMS = [
  't.*+1',
  'a,t.*+1',
  'IF(t.*,1,0)',
]

test('wildcard arithmetic and IF arguments in COUNT are rejected with and without DISTINCT', () => {
  for (const arg of REJECTED_ARGUMENT_FORMS) {
    assertRejected(`SELECT COUNT(${arg}) FROM t`)
    assertRejected(`SELECT COUNT(DISTINCT ${arg}) FROM t`)
  }
})

test('a wildcard in a comma list is rejected, with and without DISTINCT, in the first and later positions', () => {
  assertRejected('SELECT COUNT(t.*, a) FROM t')
  assertRejected('SELECT COUNT(DISTINCT t.*, a) FROM t')
  assertRejected('SELECT COUNT(a, t.*) FROM t')
  assertRejected('SELECT COUNT(DISTINCT a, t.*) FROM t')
  assertRejected('SELECT COUNT(a,t.*+1) FROM t')
  assertRejected('SELECT COUNT(DISTINCT a,t.*+1) FROM t')
})

test('a bare wildcard in COUNT is rejected with and without DISTINCT', () => {
  assertRejected('SELECT COUNT(t.*) FROM t')
  assertRejected('SELECT COUNT(DISTINCT t.*) FROM t')
})

test('the rejected argument forms fail in mixed case, with comments and inside an outer expression', () => {
  assertRejected('select count( T.* + 1 ) from t')
  assertRejected('SELECT COUNT(/* note */ t.*+1) FROM t')
  assertRejected('SELECT COUNT(IF(t.*,1,0)) + 1 FROM t')
  assertRejected('SELECT COUNT(t.*+1) FROM t;')
})

// Positive forms that must keep working.
test('COUNT(*) gives a star argument', () => {
  const expr = countArgsOf('SELECT COUNT(*) FROM t')
  assert.strictEqual(expr.name, 'COUNT')
  assert.deepStrictEqual(expr.args, { expr: { type: 'star', value: '*' } })
})

test('COUNT(2*3) keeps the multiplication as a binary node', () => {
  const expr = countArgsOf('SELECT COUNT(2*3) FROM t')
  const args = expr.args as { distinct: null, expr: Record<string, unknown>, orderby: null, separator: null }
  assert.strictEqual(args.distinct, null)
  assert.strictEqual(args.expr.type, 'binary_expr')
  assert.strictEqual(args.expr.operator, '*')
  assert.deepStrictEqual(args.expr.left, { type: 'number', value: 2 })
  assert.deepStrictEqual(args.expr.right, { type: 'number', value: 3 })
})

test('COUNT(DISTINCT a, t.`*`) keeps the quoted star as a column with quoted_star set', () => {
  const expr = countArgsOf('SELECT COUNT(DISTINCT a, t.`*`) FROM t')
  const args = expr.args as { distinct: string, expr: { type: string, value: Array<Record<string, unknown>> } }
  assert.strictEqual(args.distinct, 'DISTINCT')
  assert.strictEqual(args.expr.type, 'expr_list')
  assert.deepStrictEqual(args.expr.value[0], { type: 'column_ref', table: null, column: 'a', collate: null })
  assert.deepStrictEqual(args.expr.value[1], { type: 'column_ref', table: 't', column: '*', quoted_star: true, collate: null })
})

test('COUNT with a lone quoted star argument parses in both builds', () => {
  for (const sql of ['SELECT COUNT(`*`) FROM t', 'SELECT COUNT(t.`*`) FROM t']) {
    assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts), sql)
  }
})

test('a scalar subquery with a wildcard projection parses in the select list and inside COUNT', () => {
  const plain = 'SELECT (SELECT t.* FROM t) FROM u'
  const plainAst = parser.astify(plain, opts) as { columns: Array<{ expr: { ast: { columns: Array<{ expr: unknown }> } } }> }
  assert.deepStrictEqual(plainAst.columns[0].expr.ast.columns[0].expr, { type: 'column_ref', table: 't', column: '*' })
  assert.deepStrictEqual(parser.astify(plain, opts), peggy.astify(plain, opts), plain)

  const sql = 'SELECT COUNT((SELECT t.* FROM t)) FROM u'
  const expr = countArgsOf(sql)
  const args = expr.args as { expr: { ast?: { columns: Array<{ expr: Record<string, unknown> }> } } }
  assert.deepStrictEqual(args.expr.ast?.columns[0].expr, { type: 'column_ref', table: 't', column: '*' })
  assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts), sql)
})


test('a wildcard projection in an IN subquery and in a WHERE EXISTS subquery stays valid', () => {
  for (const sql of [
    'SELECT a FROM t WHERE a IN (SELECT t.* FROM t)',
    'SELECT COUNT(*) FROM t WHERE EXISTS (SELECT t.* FROM t)',
    'SELECT t.*, a FROM t',
  ]) {
    assertType(isAST, parser.astify(sql, opts), sql)
    assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts), sql)
  }
})

test('parse() wraps the valid COUNT forms as a table-column AST', () => {
  for (const sql of ['SELECT COUNT(*) FROM t', 'SELECT COUNT(2*3) FROM t', 'SELECT COUNT(DISTINCT a, t.`*`) FROM t']) {
    assertType(isTableColumnAst, parser.parse(sql, opts), sql)
  }
})

test('the parser stays reusable after rejecting a COUNT wildcard', () => {
  assert.throws(() => parser.astify('SELECT COUNT(t.*+1) FROM t', opts))
  const expr = countArgsOf('SELECT COUNT(2*3) FROM t')
  assert.strictEqual(expr.name, 'COUNT')
})

// COUNT(DISTINCT a, t.`*`) is left out: sqlify emits the table as a backtick node on reparse on both
// builds (pre-existing), so its round trip does not match the original AST.
test('sqlify of the valid COUNT forms reparses to the same AST', () => {
  for (const sql of ['SELECT COUNT(*) FROM t', 'SELECT COUNT(2*3) FROM t']) {
    const ast = parser.astify(sql, opts)
    const text = parser.sqlify(ast, opts)
    assert.deepStrictEqual(parser.astify(text, opts), ast, sql)
  }
})

test('location mode keeps the valid COUNT forms parseable', () => {
  const sql = 'SELECT COUNT(DISTINCT a, t.`*`) FROM t'
  const result = parser.parse(sql, { ...opts, parseOptions: { includeLocations: true } })
  assertType(isTableColumnAst, result, sql)
})

// The fast build must accept the valid forms with no Peggy fallback, and decline the wildcard
// forms to Peggy, which rejects them. COUNT(DISTINCT a, t.`*`) is not listed: the fast build
// declines it to Peggy, so it cannot pass a fast-only trap.
test('the valid COUNT forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const fastOnly = [
    'SELECT COUNT(*) FROM t',
    'SELECT COUNT(2*3) FROM t',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(fastOnly)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})
