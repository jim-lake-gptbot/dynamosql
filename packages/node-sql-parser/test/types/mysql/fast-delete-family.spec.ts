import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Step 2c proofs for the DELETE family on the fast path: modifier words fill the AST fields with
// the delete_stmt action's dedupe semantics; the target list, the USING clause, single-table
// PARTITION and the WITH routing produce nodes, tableList and columnList identical to Peggy.
// The Peggy build is the reference for every AST compared here; rejections keep the same message
// and position, and the fast path never accepts what Peggy rejects.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

// Accept-vs-accept and throw-vs-throw with the same message and position, for both APIs.
function assertMatchesPeggy(sql: string): void {
  type Outcome = { value?: unknown, error?: unknown }
  const run = (fn: () => unknown): Outcome => {
    try { return { value: fn() } } catch (error) { return { error } }
  }
  for (const [cand, ref] of [
    [run(() => parser.astify(sql, opts)), run(() => peggy.astify(sql, opts))],
    [run(() => parser.parse(sql, opts)), run(() => peggy.parse(sql, opts))],
  ] as const) {
    if (cand.error !== undefined || ref.error !== undefined) {
      assert.deepStrictEqual(errorShape(cand.error), errorShape(ref.error), sql)
    } else {
      assert.deepStrictEqual(cand.value, ref.value, sql)
    }
  }
}

function deleteAst(sql: string): Record<string, unknown> {
  const ast = parser.astify(sql, opts) as Record<string, unknown>
  assert.equal(ast.type, 'delete', sql)
  return ast
}

test('modifier words fill priority and ignore with the grammar dedupe, QUICK never sets quick', () => {
  const cases: Array<[string, string[], 'ignore' | null]> = [
    ['DELETE LOW_PRIORITY QUICK IGNORE FROM t', ['low_priority', 'quick'], 'ignore'],
    ['DELETE QUICK LOW_PRIORITY IGNORE FROM t', ['quick', 'low_priority'], 'ignore'],
    ['DELETE LOW_PRIORITY LOW_PRIORITY FROM t', ['low_priority'], null],
    ['DELETE QUICK QUICK FROM t', ['quick'], null],
    ['DELETE IGNORE IGNORE FROM t', [], 'ignore'],
    ['DELETE IGNORE QUICK IGNORE FROM t', ['quick'], 'ignore'],
    ['DELETE QUICK FROM t', ['quick'], null],
    ['DELETE LOW_PRIORITY FROM t', ['low_priority'], null],
    ['DELETE IGNORE FROM t', [], 'ignore'],
  ]
  for (const [sql, priority, ignore] of cases) {
    const ast = deleteAst(sql)
    assert.deepStrictEqual(ast.priority, priority, sql)
    assert.equal(ast.quick, null, sql)
    assert.equal(ast.ignore, ignore, sql)
    assert.deepStrictEqual(ast.table, [{ db: null, table: 't', as: null, addition: true }], sql)
    assertMatchesPeggy(sql)
  }
})

test('modifiers keep the verb hint and combine with every body form', () => {
  for (const sql of [
    'DELETE /*+ QB_NAME(qb) */ LOW_PRIORITY FROM t',
    'DELETE LOW_PRIORITY /*+ QB_NAME(qb) */ FROM t',
    'DELETE LOW_PRIORITY QUICK IGNORE a FROM a JOIN b ON a.id = b.id',
    'DELETE QUICK users FROM users JOIN orders ON users.id = orders.user_id',
    'DELETE LOW_PRIORITY QUICK IGNORE FROM users x PARTITION (p0) WHERE x.id = 99',
    'WITH c AS (SELECT 1 FROM t1) DELETE LOW_PRIORITY QUICK IGNORE FROM t2 WHERE id IN (SELECT 1 FROM c)',
  ]) {
    assertMatchesPeggy(sql)
  }
  const hinted = deleteAst('DELETE /*+ QB_NAME(qb) */ QUICK IGNORE FROM t')
  assert.deepStrictEqual(hinted.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'qb' }])
  assert.deepStrictEqual(hinted.priority, ['quick'])
  assert.equal(hinted.ignore, 'ignore')
  // A hint after a modifier is an ordinary comment and is not recorded.
  const plain = deleteAst('DELETE LOW_PRIORITY /*+ QB_NAME(qb) */ FROM t')
  assert.equal('optimizer_hints' in plain, false)
})

test('the single-table form fills PARTITION on the reference only, in the grammar key order', () => {
  const ast = deleteAst('DELETE FROM users x PARTITION (p0, p1) WHERE x.id = 1')
  assert.deepStrictEqual(Object.keys((ast.from as object[])[0]), ['db', 'table', 'as', 'partition'])
  assert.deepStrictEqual(ast.from, [{ db: null, table: 'users', as: 'x', partition: ['p0', 'p1'] }])
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'users', as: 'x', addition: true }])
  assert.equal((ast.table as object[])[0].partition, undefined)
  assertMatchesPeggy('DELETE FROM users PARTITION (p0) WHERE id = 99')
  assertMatchesPeggy('DELETE FROM users PARTITION (p0, p1) WHERE id = 99 ORDER BY id LIMIT 1')
  assertMatchesPeggy('DELETE FROM users AS x PARTITION (p0) WHERE x.id = 99')
  assertMatchesPeggy('DELETE FROM users x PARTITION (p1) WHERE x.id > 0 ORDER BY x.id DESC LIMIT 10')
})

test('the target-list form fills table without addition and keeps the FROM list shape', () => {
  const ast = deleteAst('DELETE t1, t2 FROM users t1 JOIN orders t2 ON t1.id = t2.user_id WHERE t1.id = 1')
  assert.deepStrictEqual(ast.table, [{ db: null, table: 't1', as: null }, { db: null, table: 't2', as: null }])
  assert.equal((ast.table as object[])[0].addition, undefined)
  assert.equal(ast.using, null)
  const refs = ast.from as Array<Record<string, unknown>>
  assert.equal(refs[1].join, 'INNER JOIN')
  assert.notEqual(refs[1].on, undefined)
  assertMatchesPeggy('DELETE t1, t2 FROM users t1 JOIN orders t2 ON t1.id = t2.user_id WHERE t1.id = 1')
  assertMatchesPeggy('DELETE u FROM users u LEFT JOIN orders o ON u.id = o.user_id WHERE o.id IS NULL')
  assertMatchesPeggy('DELETE t1 FROM t1 STRAIGHT_JOIN t2 ON t1.id = t2.id')
  assertMatchesPeggy('DELETE t1, t2 FROM t1 INNER JOIN t2 USING (id)')
  assertMatchesPeggy('DELETE zz_parser_chk.a.* FROM zz_parser_chk.a JOIN b ON a.id=b.id')
  assertMatchesPeggy('DELETE a, b.*, c FROM a JOIN b ON a.id=b.id JOIN c ON c.id=a.id')
  assertMatchesPeggy('DELETE `a`.* FROM `a` JOIN `b` USING (id)')
  assertMatchesPeggy('DELETE users FROM users PARTITION (p0) AS users WHERE users.id = 99')
  assertMatchesPeggy('DELETE a FROM a WHERE id IN (SELECT 1 FROM dual)')
  assertMatchesPeggy('DELETE `dual` FROM `dual`')
})

test('the target-list tableList marks every target delete:: and USING tables select::', () => {
  assert.deepStrictEqual(
    parser.parse('DELETE t1, t2 FROM users t1 JOIN orders t2 ON t1.id = t2.user_id', opts).tableList,
    ['delete::null::users', 'select::null::orders', 'delete::null::t1', 'delete::null::t2'],
  )
  assert.deepStrictEqual(
    parser.parse('DELETE t, u.* FROM t JOIN u ON t.id = u.id', opts).tableList,
    ['delete::null::t', 'delete::null::u'],
  )
  assert.deepStrictEqual(
    parser.parse('DELETE FROM a USING a, b', opts).tableList,
    ['delete::null::a', 'select::null::b'],
  )
  assert.deepStrictEqual(
    parser.parse('DELETE FROM t WHERE id IN (SELECT id FROM t)', opts).tableList,
    ['delete::null::t'],
  )
})

test('the USING clause fills from with the targets and using with the table_ref_list', () => {
  const ast = deleteAst('DELETE FROM a USING (a)')
  assert.equal(ast.table === null, false)
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'a', as: null, addition: true }])
  assert.deepStrictEqual(ast.from, [{ db: null, table: 'a', as: null }])
  assert.deepStrictEqual(ast.using, [{ db: null, table: 'a', as: null, parentheses: true }])
  const grouped = deleteAst('DELETE FROM a USING ((a JOIN b ON a.id = b.id))')
  assert.deepStrictEqual(Object.keys(grouped.using as object), ['expr', 'parentheses', 'joins'])
  assert.equal((grouped.using as { parentheses: { length: number } }).parentheses.length, 2)
  assert.deepStrictEqual(grouped.table, [{ db: null, table: 'a', as: null, addition: true }])
  assert.equal(deleteAst('DELETE FROM a, b.* USING a JOIN b ON a.id = b.id').table, null)
  assertMatchesPeggy('DELETE FROM a USING (a)')
  assertMatchesPeggy('DELETE FROM a USING ((a JOIN b ON a.id = b.id))')
  assertMatchesPeggy('DELETE FROM a, b.*, c USING a JOIN b ON a.id=b.id JOIN c ON c.id=a.id')
  assertMatchesPeggy('DELETE FROM t USING u, v WHERE t.id = u.id')
  assertMatchesPeggy('DELETE FROM t USING (SELECT 1) AS x WHERE t.id = x.id')
})

test('WITH routes DELETE by the outer statement and fills the with field', () => {
  const ast = deleteAst('WITH cte AS (SELECT id FROM temp) DELETE FROM users WHERE id IN (SELECT id FROM cte)')
  assert.ok(Array.isArray(ast.with))
  const ctes = ast.with as Array<Record<string, unknown>>
  assert.equal(ctes.length, 1)
  assert.deepStrictEqual(ctes[0].name, { type: 'default', value: 'cte' })
  assert.equal((ctes[0].stmt as { ast: { type: string } }).ast.type, 'select')
  assert.equal(ctes[0].columns, null)
  assert.equal(ctes[0].recursive, undefined)
  assertMatchesPeggy('WITH cte AS (SELECT id FROM temp) DELETE FROM users WHERE id IN (SELECT id FROM cte)')
  assertMatchesPeggy('WITH RECURSIVE cte AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM cte WHERE n < 5) DELETE FROM users WHERE id IN (SELECT n FROM cte)')
  assertMatchesPeggy('WITH cte1 AS (SELECT id FROM t1), cte2 AS (SELECT id FROM t2) DELETE FROM users WHERE id IN (SELECT id FROM cte1) OR id IN (SELECT id FROM cte2)')
  assertMatchesPeggy('WITH c AS (SELECT 1) DELETE c FROM c')
  assertMatchesPeggy('WITH c AS (SELECT 1) DELETE t FROM t JOIN c ON t.id = c.id')
  const merged = parser.parse('WITH cte AS (SELECT id FROM temp) DELETE FROM users WHERE id IN (SELECT id FROM cte)', opts)
  assert.deepStrictEqual(merged.tableList, ['select::null::temp', 'select::null::cte', 'delete::null::users'])
})

test('CONVERT and POSITION first-argument forms parse natively in DELETE', () => {
  assertMatchesPeggy('DELETE FROM users WHERE CONVERT(id, CHAR) = \'123\'')
  assertMatchesPeggy('DELETE FROM users WHERE POSITION(id IN name) > 0')
  assertMatchesPeggy('DELETE t FROM t WHERE CONVERT(a, CHAR) = 1 AND POSITION(x IN y) = 2')
  const ast = deleteAst('DELETE FROM users WHERE CONVERT(id, CHAR) = \'123\'')
  assert.equal((ast.where as { left: { type: string } }).left.type, 'function')
})

test('multi-table forms decline LIMIT and ORDER BY, keeping the single-table restriction', () => {
  for (const sql of [
    'DELETE t1 FROM t1 JOIN t2 LIMIT 1',
    'DELETE t1 FROM t1 JOIN t2 ORDER BY a',
    'DELETE FROM t1, t2 LIMIT 1',
    'DELETE FROM t USING u LIMIT 1',
    'DELETE FROM t USING (SELECT 1) AS x ORDER BY t.id',
  ]) {
    assert.throws(() => parser.astify(sql, opts), undefined, sql)
    assert.throws(() => peggy.astify(sql, opts), undefined, sql)
    assertMatchesPeggy(sql)
  }
  // The single-table branch keeps LIMIT, but only one row count.
  assert.throws(() => parser.astify('DELETE LOW_PRIORITY FROM t LIMIT 1, 2', opts))
  assertMatchesPeggy('DELETE LOW_PRIORITY FROM t LIMIT 1')
})

test('alias-before-PARTITION order is accepted, PARTITION-before-alias is rejected like Peggy', () => {
  assertMatchesPeggy('DELETE FROM users x PARTITION (p0) WHERE x.id = 99')
  assertMatchesPeggy('DELETE FROM users PARTITION (p0) AS x WHERE x.id = 99')
  assertMatchesPeggy('DELETE FROM `t` PARTITION (p0) AS x WHERE x.id = 1')
})

test('correlated EXISTS predicates naming subquery tables match Peggy', () => {
  assertMatchesPeggy('DELETE FROM users WHERE EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)')
  assertMatchesPeggy('DELETE FROM users WHERE NOT EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)')
  assertMatchesPeggy('DELETE t FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.b)')
  // An unknown qualifier still declines to Peggy, which keeps accepting it.
  assert.ok(isDeepStrictEqual(
    parser.astify('DELETE FROM t WHERE zz.a = 1', opts),
    peggy.astify('DELETE FROM t WHERE zz.a = 1', opts),
  ))
})
