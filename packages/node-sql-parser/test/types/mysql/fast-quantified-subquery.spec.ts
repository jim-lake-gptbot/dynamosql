import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Comparison operators followed by ANY, SOME or ALL and a parenthesized subquery. Peggy has no rule
// for the quantifier. It parses the keyword as a generic function call named with the input
// spelling, whose only argument is the subquery. The Peggy build is the reference for every AST.

const opts = { database: 'MySQL' }

function whereOf(sql: string): Record<string, unknown> {
  const ast = new Parser().astify(sql, opts) as Record<string, unknown>
  return ast.where as Record<string, unknown>
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

test('a comparison with ALL or ANY over a subquery gives a binary_expr with a function operand', () => {
  const where = whereOf('SELECT a FROM t WHERE a > ALL (SELECT x FROM t)')
  assert.strictEqual(where.type, 'binary_expr')
  assert.strictEqual(where.operator, '>')
  assert.deepStrictEqual(where.left, { type: 'column_ref', table: null, column: 'a', collate: null })
  const right = where.right as Record<string, unknown>
  assert.strictEqual(right.type, 'function')
  assert.deepStrictEqual(right.name, { name: [{ type: 'default', value: 'ALL' }] })
  assert.strictEqual(right.over, null)
  const args = right.args as { type: string, value: Array<Record<string, unknown>> }
  assert.strictEqual(args.type, 'expr_list')
  assert.strictEqual(args.value.length, 1)
  assert.strictEqual((args.value[0].ast as Record<string, unknown>).type, 'select')
  assert.strictEqual(args.value[0].parentheses, undefined)
})

test('the quantifier keeps its input spelling in the function name', () => {
  const lower = whereOf('SELECT a FROM t WHERE a = some (SELECT x FROM t)').right as Record<string, unknown>
  assert.deepStrictEqual(lower.name, { name: [{ type: 'default', value: 'some' }] })
  const mixed = whereOf('SELECT a FROM t WHERE a = Any (SELECT x FROM t)').right as Record<string, unknown>
  assert.deepStrictEqual(mixed.name, { name: [{ type: 'default', value: 'Any' }] })
})

test('each comparison operator takes a quantified subquery', () => {
  for (const op of ['=', '<>', '!=', '<', '<=', '>', '>=']) {
    const where = whereOf(`SELECT a FROM t WHERE a ${op} SOME (SELECT x FROM t)`)
    assert.strictEqual(where.operator, op)
    assert.strictEqual((where.right as Record<string, unknown>).type, 'function')
  }
})

test('a quantified subquery binds tighter than AND and OR, and NOT applies to the whole comparison', () => {
  const and = whereOf('SELECT a FROM t WHERE a <= ALL (SELECT x FROM t) AND b = 1') as Record<string, unknown>
  assert.strictEqual(and.operator, 'AND')
  assert.strictEqual((and.left as Record<string, unknown>).operator, '<=')
  assert.strictEqual((and.right as Record<string, unknown>).operator, '=')

  const or = whereOf('SELECT a FROM t WHERE b = 1 OR a >= SOME (SELECT x FROM t)') as Record<string, unknown>
  assert.strictEqual(or.operator, 'OR')
  assert.strictEqual((or.right as Record<string, unknown>).operator, '>=')

  const not = whereOf('SELECT a FROM t WHERE NOT a < ALL (SELECT x FROM t)') as Record<string, unknown>
  assert.strictEqual(not.type, 'unary_expr')
  assert.strictEqual(not.operator, 'NOT')
  assert.strictEqual((not.expr as Record<string, unknown>).operator, '<')
})

test('arithmetic on the left binds before the comparison', () => {
  const where = whereOf('SELECT a FROM t WHERE a + 1 > ALL (SELECT x FROM t)') as Record<string, unknown>
  assert.strictEqual(where.operator, '>')
  const left = where.left as Record<string, unknown>
  assert.strictEqual(left.operator, '+')
  assert.strictEqual((where.right as Record<string, unknown>).type, 'function')
})

test('a correlated reference inside the subquery keeps its qualifier', () => {
  const where = whereOf('SELECT a FROM t WHERE a > ALL (SELECT x FROM u WHERE u.k = t.k)')
  const inner = (where.right as { args: { value: Array<{ ast: { where: Record<string, unknown> } }> } }).args.value[0].ast
  assert.strictEqual(inner.where.operator, '=')
  assert.deepStrictEqual((inner.where.right as Record<string, unknown>).table, 't')
})

test('a parameter marker inside the subquery is kept', () => {
  const where = whereOf('SELECT a FROM t WHERE a > ALL (SELECT x FROM t WHERE x = ?)')
  const inner = (where.right as { args: { value: Array<{ ast: { where: Record<string, unknown> } }> } }).args.value[0].ast
  assert.deepStrictEqual(inner.where.right, { type: 'origin', value: '?' })
})

test('nested subqueries are declined to Peggy and still match it', () => {
  const sql = 'SELECT a FROM t WHERE a > ALL (SELECT x FROM t WHERE x IN (SELECT y FROM u))'
  assert.deepStrictEqual(new Parser().astify(sql, opts), new PeggyParser().astify(sql, opts))
})

test('the fast AST equals the Peggy AST for every accepted form', () => {
  const release = new Parser()
  const peggy = new PeggyParser()
  for (const sql of [
    'SELECT a FROM t WHERE a > ALL (SELECT x FROM t)',
    'SELECT a FROM t WHERE a = SOME (SELECT x FROM t)',
    'SELECT a FROM t WHERE a = any (SELECT x FROM t)',
    'SELECT a FROM t WHERE a <> ANY (SELECT x FROM t WHERE x = a)',
    'SELECT a FROM t WHERE a != ALL (SELECT x FROM t)',
    'SELECT a FROM t WHERE a <= ALL (SELECT x FROM t) AND b = 1',
    'SELECT a FROM t WHERE b = 1 OR a >= SOME (SELECT x FROM t)',
    'SELECT a FROM t WHERE NOT a < ALL (SELECT x FROM t)',
    'SELECT a FROM t WHERE a + 1 > ALL (SELECT x FROM t)',
    'SELECT a FROM t WHERE a > ALL (SELECT x FROM t WHERE x = ?)',
    'SELECT a FROM t WHERE a > ALL (SELECT x FROM t WHERE x IN (SELECT y FROM u))',
  ]) {
    assert.deepStrictEqual(release.astify(sql, opts), peggy.astify(sql, opts), sql)
    assert.deepStrictEqual(release.parse(sql, opts), peggy.parse(sql, opts), sql)
  }
})

test('mixed case, comments between tokens, quoted identifiers and a trailing semicolon', () => {
  const release = new Parser()
  const peggy = new PeggyParser()
  for (const sql of [
    'select a from t where a > all (select x from t)',
    'SELECT a FROM t WHERE a /* c */ > /* c */ ALL /* c */ ( SELECT x FROM t )',
    'SELECT `a` FROM `t` WHERE `a` > ALL (SELECT `x` FROM `t`);',
  ]) {
    assert.deepStrictEqual(release.astify(sql, opts), peggy.astify(sql, opts), sql)
  }
})

test('location mode matches Peggy for a quantified subquery', () => {
  const sql = 'SELECT a FROM t WHERE a > ALL (SELECT x FROM t)'
  const loc = { database: 'MySQL', parseOptions: { includeLocations: true } }
  assert.deepStrictEqual(new Parser().astify(sql, loc), new PeggyParser().astify(sql, loc), sql)
})

// Peggy's own reparse of this sqlify output is not equal to the original AST: the subquery loses its
// `{ ast }` wrapper. So the check here is that the fast build emits the same text as Peggy and that
// its reparse of that text equals Peggy's reparse, not that the round trip reproduces the first AST.
test('sqlify of a quantified subquery matches Peggy and reparses the same as Peggy', () => {
  const release = new Parser()
  const peggy = new PeggyParser()
  for (const sql of [
    'SELECT a FROM t WHERE a > ALL (SELECT x FROM t)',
    'SELECT a FROM t WHERE a = ANY (SELECT x FROM t WHERE x = ?)',
    'SELECT a FROM t WHERE NOT a < ALL (SELECT x FROM t)',
  ]) {
    const text = release.sqlify(release.astify(sql, opts), opts)
    assert.strictEqual(text, peggy.sqlify(peggy.astify(sql, opts), opts), sql)
    assert.deepStrictEqual(release.astify(text, opts), peggy.astify(text, opts), sql)
  }
})

test('EXPLAIN of a quantified subquery matches Peggy', () => {
  const release = new Parser()
  const peggy = new PeggyParser()
  for (const sql of [
    'EXPLAIN SELECT a FROM t WHERE a > ALL (SELECT x FROM t)',
    'EXPLAIN SELECT a FROM t WHERE a = SOME (SELECT x FROM t WHERE x = ?)',
  ]) {
    assert.deepStrictEqual(release.astify(sql, opts), peggy.astify(sql, opts), sql)
  }
})

test('the parser is reusable after a rejected quantified subquery', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('SELECT a FROM t WHERE a > ANY (SELECT', opts))
  const ast = parser.astify('SELECT a FROM t WHERE a > ALL (SELECT x FROM t)', opts) as Record<string, unknown>
  assert.strictEqual((ast.where as Record<string, unknown>).operator, '>')
})

// These forms must reach the fast path with no Peggy fallback. The trap throws FastOnlyTrap
// whenever Peggy is entered, so a child process with MYSQL_FAST_ONLY_TRAP=1 shows the route.
const FAST_ONLY_SQL = [
  'SELECT a FROM t WHERE a > ALL (SELECT x FROM t)',
  'SELECT a FROM t WHERE a = any (SELECT x FROM t)',
  'SELECT a FROM t WHERE a <= SOME (SELECT x FROM t) AND b = 1',
  'SELECT a FROM t WHERE NOT a < ALL (SELECT x FROM t)',
  'SELECT a FROM t WHERE a + 1 > ALL (SELECT x FROM t)',
  'EXPLAIN SELECT a FROM t WHERE a > ALL (SELECT x FROM t)',
]

test('quantified forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(FAST_ONLY_SQL)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

// Rejected forms. MySQL 8.4 rejects each of these, so the parser must too. Peggy also accepts some
// of them (`a > ALL ()`, `a LIKE ANY (SELECT 1)`, `a <=> ALL (SELECT ...)`); those are listed in the
// report as Peggy gaps, not asserted here.
test('empty, incomplete and missing-operator quantified forms are rejected', () => {
  for (const sql of [
    'SELECT a FROM t WHERE a > ANY (SELECT',
    'SELECT a FROM t WHERE a > ALL 1',
    'SELECT a FROM t WHERE a ANY (SELECT 1)',
  ]) {
    assertRejected(sql)
  }
})
