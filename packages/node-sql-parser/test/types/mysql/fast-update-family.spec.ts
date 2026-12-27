import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { Parser } from './parser-loader.mjs'
import { Parser as FastParser } from '../../../build/mysql.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Step 2d proofs for the UPDATE family on the fast path: WITH routes UPDATE by the outer verb
// and fills the with field; LOW_PRIORITY/IGNORE modifiers pass into the multi-table and join
// paths; the comma list reads real table_refs (PARTITION and alias per item); VALUES(col) parses
// as a call in SET values, with the generic function names WEIGHT_STRING and ST_*; SET targets
// accept the table name, the alias and a `db.` prefix; STRAIGHT_JOIN joins; repeated base tables
// with distinct aliases replay the list merge; and a derived target updates through the shared
// table_ref_list reader. The Peggy build is the reference: acceptance matches the AST, tableList
// and columnList deep-equal, rejections keep the same message and position.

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

function updateResult(sql: string): { tableList: string[], columnList: string[], ast: Record<string, unknown> } {
  const result = parser.parse(sql, opts) as { tableList: string[], columnList: string[], ast: Record<string, unknown> }
  assert.equal(result.ast.type, 'update', sql)
  return result
}

function updateAst(sql: string): Record<string, unknown> {
  return updateResult(sql).ast
}

// Some statements only the grammar answers produce results outside the tracked type surface (the
// grammar accepts DELAYED, HIGH_PRIORITY and QUICK as UPDATE priorities; the AST type and its
// guard only cover the forms the fixtures use). Compare those builds directly, without the
// loader's guard, so the parity check still runs on the exact same values.
const fast = new FastParser()
function assertMatchesPeggyRaw(sql: string): void {
  type Outcome = { value?: unknown, error?: unknown }
  const run = (fn: () => unknown): Outcome => {
    try { return { value: fn() } } catch (error) { return { error } }
  }
  for (const [cand, ref] of [
    [run(() => fast.astify(sql, opts)), run(() => peggy.astify(sql, opts))],
    [run(() => fast.parse(sql, opts)), run(() => peggy.parse(sql, opts))],
  ] as const) {
    if (cand.error !== undefined || ref.error !== undefined) {
      assert.deepStrictEqual(errorShape(cand.error), errorShape(ref.error), sql)
    } else {
      assert.ok(isDeepStrictEqual(cand.value, ref.value), sql)
    }
  }
}

test('WITH routes UPDATE by the outer verb and fills the with field', () => {
  const ast = updateAst('WITH cte AS (SELECT id FROM temp) UPDATE users SET name = "John" WHERE id IN (SELECT id FROM cte)')
  assert.ok(Array.isArray(ast.with))
  const ctes = ast.with as Array<Record<string, unknown>>
  assert.equal(ctes.length, 1)
  assert.deepStrictEqual(ctes[0].name, { type: 'default', value: 'cte' })
  assert.equal((ctes[0].stmt as { ast: { type: string } }).ast.type, 'select')
  assert.equal(ctes[0].columns, null)
  assert.equal(ctes[0].recursive, undefined)
  const merged = updateResult('WITH cte AS (SELECT id FROM temp) UPDATE users SET name = "John" WHERE id IN (SELECT id FROM cte)')
  assert.deepStrictEqual(merged.tableList, ['select::null::temp', 'select::null::cte', 'update::null::users'])
  assert.deepStrictEqual(merged.columnList, ['select::null::id', 'update::null::name'])
  assertMatchesPeggy('WITH cte AS (SELECT id FROM temp) UPDATE users SET name = "John" WHERE id IN (SELECT id FROM cte)')
  assertMatchesPeggy('WITH RECURSIVE cte AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM cte WHERE n < 10) UPDATE users SET level = (SELECT n FROM cte WHERE cte.n = users.id)')
  assertMatchesPeggy('WITH c AS (SELECT 1 AS v) UPDATE IGNORE t JOIN c ON t.id = c.v SET t.a = c.v')
  assertMatchesPeggy('WITH c AS (SELECT id FROM temp) UPDATE t1, t2 SET t1.a = 1')
  assertMatchesPeggy('WITH c AS (SELECT id FROM temp) UPDATE users u1 LEFT JOIN users u2 ON u1.id = u2.id SET u1.a = u2.b')
  assertMatchesPeggy('WITH c AS (SELECT 1 AS v) UPDATE c SET a = 1')
  // The grammar attaches the WITH clause only to SELECT, DELETE and UPDATE, so WITH plus INSERT
  // or REPLACE is a syntax error that both builds report identically.
  assert.throws(() => parser.astify('WITH c AS (SELECT 1 AS v) INSERT INTO t (a) VALUES (1)', opts))
  assertMatchesPeggy('WITH c AS (SELECT 1 AS v) INSERT INTO t (a) VALUES (1)')
  assertMatchesPeggy('WITH c AS (SELECT 1 AS v) REPLACE INTO t (a) VALUES (1)')
})

test('LOW_PRIORITY and IGNORE fill the AST on the multi-table and join paths', () => {
  const joined = updateAst('UPDATE IGNORE t1 INNER JOIN t2 ON t1.id = t2.id SET t1.a = t2.b')
  assert.deepStrictEqual(joined.priority, [])
  assert.equal(joined.ignore, 'ignore')
  assert.deepStrictEqual(
    updateResult('UPDATE IGNORE t1 INNER JOIN t2 ON t1.id = t2.id SET t1.a = t2.b').tableList,
    ['update::null::t1', 'select::null::t2'],
  )
  assert.deepStrictEqual(
    updateResult('UPDATE IGNORE t1 INNER JOIN t2 ON t1.id = t2.id SET t1.a = t2.b').columnList,
    ['select::t1::id', 'select::t2::id', 'select::t2::b', 'update::t1::a'],
  )
  for (const [sql, priority, ignore] of [
    ['UPDATE LOW_PRIORITY t1, t2 SET t1.a = 1', ['low_priority'], null],
    ['UPDATE LOW_PRIORITY IGNORE t1, t2 SET t1.a = t2.b', ['low_priority'], 'ignore'],
    ['UPDATE LOW_PRIORITY LOW_PRIORITY t SET a = 1', ['low_priority', 'low_priority'], null],
    ['UPDATE LOW_PRIORITY t1 STRAIGHT_JOIN t2 ON t1.id = t2.id SET t1.a = 1', ['low_priority'], null],
    ['UPDATE IGNORE users PARTITION (p0) AS u SET u.a = 1 WHERE u.id = 1', [], 'ignore'],
  ] as const) {
    const ast = updateAst(sql)
    assert.deepStrictEqual(ast.priority, priority, sql)
    assert.equal(ast.ignore, ignore, sql)
    assertMatchesPeggy(sql)
  }
  // QUICK, HIGH_PRIORITY and DELAYED decline to the grammar, which takes them as priorities; the
  // results leave the tracked type surface, so they are compared without the loader's guard.
  for (const sql of [
    'UPDATE QUICK t SET a = 1',
    'UPDATE HIGH_PRIORITY t SET a = 1',
    'UPDATE DELAYED t SET a = 1',
    'UPDATE LOW_PRIORITY QUICK t SET a = 1',
  ]) {
    assertMatchesPeggyRaw(sql)
  }
  // The IGNORE-before-priority order is a syntax error in both builds; IGNORE alone with a join
  // is valid and routes through the same path.
  assert.throws(() => parser.astify('UPDATE IGNORE LOW_PRIORITY t SET a = 1', opts))
  assertMatchesPeggy('UPDATE IGNORE LOW_PRIORITY t SET a = 1')
  assertMatchesPeggy('UPDATE IGNORE t JOIN t2 ON t.id = t2.id SET t.a = 1')
})

test('the comma list reads real table_refs with PARTITION and alias per item', () => {
  const aliased = updateResult('UPDATE t1 AS a, t2 AS b SET a.col = b.col WHERE a.id = b.id')
  assert.deepStrictEqual(aliased.ast.table, [
    { db: null, table: 't1', as: 'a' },
    { db: null, table: 't2', as: 'b' },
  ])
  assert.deepStrictEqual(aliased.tableList, ['update::null::t1', 'update::null::t2'])
  assert.deepStrictEqual(aliased.columnList, ['select::t2::col', 'select::t1::id', 'select::t2::id', 'update::t1::col'])
  const partitioned = updateAst('UPDATE t1 PARTITION (p0) AS a, t2 b SET a.col = b.col')
  assert.deepStrictEqual(partitioned.table, [
    { db: null, table: 't1', as: 'a', partition: ['p0'] },
    { db: null, table: 't2', as: 'b' },
  ])
  assertMatchesPeggy('UPDATE t1 AS a, t2 AS b SET a.col = b.col WHERE a.id = b.id')
  assertMatchesPeggy('UPDATE t1 a, t2 b SET a.col = b.col WHERE a.id = b.id')
  assertMatchesPeggy('UPDATE t1 PARTITION (p0) AS a, t2 b SET a.col = b.col')
  assertMatchesPeggy('UPDATE t1, t2 SET t2.a = t1.b')
  assertMatchesPeggy('UPDATE t1 x, t2 SET x.a = 1')
  // A comma list, a join chain and a group keep the multi-table ORDER BY and LIMIT guards.
  for (const sql of [
    'UPDATE t1 AS a, t2 AS b SET a.col = b.col WHERE a.id = b.id ORDER BY a.id',
    'UPDATE t1 AS a, t2 AS b SET a.col = b.col WHERE a.id = b.id LIMIT 2',
    'UPDATE t1 JOIN t2 ON t1.id = t2.id SET t1.a = 1 LIMIT 1',
    'UPDATE (t1, t2) SET t1.a = 1 LIMIT 1',
  ]) {
    assertMatchesPeggy(sql)
  }
})

test('PARTITION on the UPDATE target follows the grammar order', () => {
  const plain = updateAst('UPDATE users PARTITION (p0) SET status = \'x\' WHERE id = 99')
  assert.deepStrictEqual(plain.table, [{ db: null, table: 'users', as: null, partition: ['p0'] }])
  assert.deepStrictEqual(Object.keys(plain.table as object[]), ['0'])
  assert.deepStrictEqual(Object.keys((plain.table as object[])[0]), ['db', 'table', 'as', 'partition'])
  const aliased = updateResult('UPDATE users PARTITION (p0) AS u SET u.status = \'x\' WHERE u.id = 99')
  assert.deepStrictEqual(aliased.ast.table, [{ db: null, table: 'users', as: 'u', partition: ['p0'] }])
  assert.deepStrictEqual(aliased.columnList, ['select::users::id', 'update::users::status'])
  assertMatchesPeggy('UPDATE users PARTITION (p0, p1) SET status = \'x\' WHERE id = 99')
  assertMatchesPeggy('UPDATE users PARTITION (p0) u SET u.status = \'x\' WHERE u.id = 99')
  assertMatchesPeggy('UPDATE users PARTITION (p0) JOIN orders ON users.id = orders.uid SET users.x = 1')
  assertMatchesPeggy('UPDATE t JOIN orders PARTITION (p1) ON t.id = orders.id SET t.a = 1')
  // The grammar keeps PARTITION before the alias, so an alias-first order is rejected, and an
  // empty or repeated PARTITION clause is rejected as well. All match Peggy's throw.
  for (const sql of [
    'UPDATE users u PARTITION (p0) SET u.status = \'x\'',
    'UPDATE t1 a PARTITION (p0), t2 SET a.x = 1',
    'UPDATE users PARTITION () SET a = 1',
    'UPDATE users PARTITION (p0) AS u PARTITION (p1) SET u.a = 1',
  ]) {
    assert.throws(() => parser.astify(sql, opts), undefined, sql)
    assertMatchesPeggy(sql)
  }
})

test('SET values allow VALUES(col) and the generic ST_ and WEIGHT_STRING names', () => {
  const result = updateResult('UPDATE users SET col = VALUES(col)')
  assert.deepStrictEqual(result.columnList, ['select::null::col', 'update::null::col'])
  assertMatchesPeggy('UPDATE users SET col = VALUES(col)')
  assertMatchesPeggy('UPDATE users SET col = VALUES(col), y = VALUES(z)')
  assertMatchesPeggy('UPDATE users SET col = VALUES(col) + 1')
  assertMatchesPeggy('UPDATE users SET col = COALESCE(VALUES(col), 2)')
  assertMatchesPeggy('UPDATE users u SET u.name = VALUES(u.name)')
  for (const sql of [
    'UPDATE users SET name = WEIGHT_STRING(name)',
    'UPDATE users SET geom = ST_GeomFromText(\'POINT(1 1)\')',
    'UPDATE users SET geom = ST_AsText(geom)',
    'UPDATE users SET distance = ST_Distance(geom1, geom2)',
    'UPDATE users SET name = "John" WHERE ST_Contains(geom, point)',
    'UPDATE users SET name = "John" WHERE ST_Within(point, geom)',
    'UPDATE users SET name = "John" WHERE ST_Intersects(geom1, geom2)',
  ]) {
    assertMatchesPeggy(sql)
  }
  // VALUES outside a SET value is not the call form; the fast path declines and the grammar
  // answers. A VALUES call with a qualified column keeps its qualifier and declines.
  assertMatchesPeggy('UPDATE users SET a = 1 WHERE VALUES(a) = 1')
  assertMatchesPeggy('UPDATE users SET VALUES(x) = 1')
  assertMatchesPeggy('UPDATE users SET col = VALUES(t.c)')
})

test('SET targets accept the table name, the alias and a db prefix', () => {
  const byName = updateResult('UPDATE users SET users.name = "John" WHERE id = 1')
  assert.deepStrictEqual(byName.ast.set, [
    { column: 'name', value: { type: 'double_quote_string', value: 'John' }, table: 'users' },
  ])
  assert.deepStrictEqual(byName.columnList, ['select::null::id', 'update::users::name'])
  const byDb = updateResult('UPDATE db.users SET db.users.name = \'x\'')
  assert.deepStrictEqual(byDb.ast.set, [
    { column: 'name', value: { type: 'single_quote_string', value: 'x' }, db: 'db', table: 'users' },
  ])
  assert.deepStrictEqual(byDb.tableList, ['update::db::users'])
  assert.deepStrictEqual(byDb.columnList, ['update::users::name'])
  const mixed = updateResult('UPDATE t SET a = 1, t.b = 2')
  assert.deepStrictEqual(mixed.columnList, ['update::null::a', 'update::t::b'])
  assertMatchesPeggy('UPDATE users u SET users.name = \'x\' WHERE u.id = 1')
  assertMatchesPeggy('UPDATE users u SET u.name = users.x')
  assertMatchesPeggy('UPDATE db.users SET users.name = \'x\'')
  assertMatchesPeggy('UPDATE users SET db.users.name = \'x\'')
  assertMatchesPeggy('UPDATE db.users SET db.users.name = \'x\'')
  assertMatchesPeggy('UPDATE t SET a.b.c = 1')
})

test('STRAIGHT_JOIN joins through the shared reader with its label', () => {
  const ast = updateAst('UPDATE users STRAIGHT_JOIN orders SET users.status = \'active\'')
  const refs = ast.table as Array<Record<string, unknown>>
  assert.equal(refs[1].join, 'STRAIGHT_JOIN')
  assert.equal(refs[1].on, null)
  assertMatchesPeggy('UPDATE users STRAIGHT_JOIN orders SET users.status = \'active\'')
  assertMatchesPeggy('UPDATE users STRAIGHT_JOIN orders ON users.id = orders.uid SET users.status = \'x\'')
  assertMatchesPeggy('UPDATE LOW_PRIORITY t1 STRAIGHT_JOIN t2 ON t1.id = t2.id SET t1.a = 1')
  // NATURAL joins ride the same reader; a USING after STRAIGHT_JOIN declines to the grammar.
  assertMatchesPeggy('UPDATE t1 NATURAL JOIN t2 SET a = 1')
  assertMatchesPeggy('UPDATE t1 NATURAL LEFT JOIN t2 SET a = 1')
  assertMatchesPeggy('UPDATE users u STRAIGHT_JOIN orders USING (uid) SET u.x = 1')
})

test('repeated base tables replay the list merge with distinct aliases', () => {
  for (const join of ['LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'CROSS JOIN']) {
    const tail = join === 'CROSS JOIN' ? 'SET u1.col = u2.col' : 'ON u1.manager_id = u2.id SET u1.manager_name = u2.name'
    const sql = `UPDATE users u1 ${join} users u2 ${tail}`
    assertMatchesPeggy(sql)
    const result = updateResult(sql)
    assert.deepStrictEqual(result.tableList, ['update::null::users', 'select::null::users'], sql)
  }
  const plain = updateResult('UPDATE users u1 LEFT JOIN users u2 ON u1.manager_id = u2.id SET u1.manager_name = u2.name')
  assert.deepStrictEqual(plain.columnList, ['select::users::manager_id', 'select::users::id', 'select::users::name', 'update::users::manager_name'])
  assertMatchesPeggy('UPDATE users u1 CROSS JOIN users u2 SET u1.col = u2.col')
  assertMatchesPeggy('UPDATE users u1 LEFT JOIN users u2 ON u1.id = u2.id SET col = 1')
  assertMatchesPeggy('UPDATE t1 a JOIN t2 b ON a.id = b.id JOIN t1 c ON c.id = a.id SET a.x = 1')
  assertMatchesPeggy('UPDATE t1 a, t1 b SET a.x = b.y')
  // Two references that share one alias conflict, and the reader declines so the grammar answers.
  assertMatchesPeggy('UPDATE t1 AS a, t2 AS a SET a.col = 1')
})

test('a derived table can be the UPDATE target', () => {
  const result = updateResult('UPDATE (SELECT * FROM users WHERE active = 1) AS u SET u.name = "John"')
  assert.deepStrictEqual(result.tableList, ['select::null::users', 'update::null::u'])
  assert.deepStrictEqual(result.columnList, ['select::null::(.*)', 'select::null::active', 'update::u::name'])
  const target = (result.ast.table as Array<Record<string, unknown>>)[0]
  assert.equal(typeof target.expr, 'object')
  assert.equal(target.as, 'u')
  assert.equal((target.expr as { parentheses?: boolean }).parentheses, true)
  assertMatchesPeggy('UPDATE (SELECT * FROM users WHERE active = 1) AS u SET u.name = "John"')
  assertMatchesPeggy('UPDATE (SELECT * FROM users WHERE active = 1) AS u SET u.name = "John" LIMIT 1')
  assertMatchesPeggy('UPDATE (SELECT id FROM users) u SET u.id = 2')
  assertMatchesPeggy('UPDATE (SELECT * FROM users) AS u JOIN orders ON u.id = orders.uid SET u.name = \'x\'')
  assertMatchesPeggy('UPDATE (SELECT id FROM users) AS u (id) SET u.id = 2')
  assertMatchesPeggy('UPDATE (SELECT * FROM users) AS u SET u.not_a_real_col = \'x\'')
  // A derived target with no alias, and a derived target next to a subquery, decline: the model
  // proves the merge only for the aliased shape.
  assertMatchesPeggy('UPDATE (SELECT * FROM users) SET a = 1')
  assertMatchesPeggy('UPDATE (SELECT * FROM users) AS u SET u.name = \'a\' WHERE EXISTS (SELECT 1 FROM orders WHERE orders.uid = u.id)')
})

test('correlated subqueries match the DELETE-wave acceptance boundary', () => {
  for (const sql of [
    'UPDATE users SET name = "John" WHERE EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)',
    'UPDATE users SET total = (SELECT SUM(amount) FROM orders WHERE orders.user_id = users.id)',
    'UPDATE IGNORE t SET a = 1 WHERE EXISTS (SELECT 1 FROM s WHERE s.id = t.id)',
    'UPDATE users SET col = VALUES(col) WHERE EXISTS (SELECT 1 FROM orders WHERE orders.uid = users.id)',
    'UPDATE t1, t2 SET t1.a = 1 WHERE t2.id IN (SELECT id FROM t3)',
  ]) {
    assertMatchesPeggy(sql)
  }
  // An alias rewrite alongside a subquery declines to the grammar, the same boundary as DELETE.
  assertMatchesPeggy('UPDATE users u SET u.name = \'x\' WHERE EXISTS (SELECT 1 FROM orders WHERE orders.uid = u.id)')
  assertMatchesPeggy('UPDATE users u SET u.a = 1 WHERE u.id IN (SELECT id FROM orders WHERE orders.uid = u.id)')
})

test('parenthesized references, groups, hints and the list tail keep the shared shape', () => {
  for (const sql of [
    'UPDATE (t1) SET a = 1',
    'UPDATE (t1, t2) SET t1.a = 1',
    'UPDATE t1 JOIN (t2, t3) ON t1.id = t3.id SET t1.a = 1',
    'UPDATE t1 JOIN (SELECT * FROM users) AS d ON d.id = t1.id SET t1.a = d.name',
    'UPDATE t USE INDEX (i) SET a = 1',
    'UPDATE t FORCE INDEX FOR ORDER BY (i) SET a = 1',
  ]) {
    assertMatchesPeggy(sql)
  }
  const hinted = updateAst('UPDATE /*+ MAX_EXECUTION_TIME(1) */ IGNORE t1, t2 SET t1.a = 1')
  assert.deepStrictEqual(hinted.optimizer_hints, [{ name: 'MAX_EXECUTION_TIME', value: 1 }])
  assert.equal(hinted.ignore, 'ignore')
  assertMatchesPeggy('UPDATE DUAL SET a = 1')
})

// Native-routing proof: the release build with the Peggy trap armed must not fall back for any
// UPDATE form step 2d now owns.
test('the new update forms route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const native = [
    'WITH cte AS (SELECT id FROM temp) UPDATE users SET name = "John" WHERE id IN (SELECT id FROM cte)',
    'WITH RECURSIVE cte AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM cte WHERE n < 10) UPDATE users SET level = (SELECT n FROM cte WHERE cte.n = users.id)',
    'WITH c AS (SELECT 1 AS v) UPDATE IGNORE t JOIN c ON t.id = c.v SET t.a = c.v',
    'WITH c AS (SELECT id FROM temp) UPDATE users u1 LEFT JOIN users u2 ON u1.id = u2.id SET u1.a = u2.b',
    'UPDATE IGNORE t1 INNER JOIN t2 ON t1.id = t2.id SET t1.a = t2.b',
    'UPDATE LOW_PRIORITY IGNORE t1, t2 SET t1.a = t2.b',
    'UPDATE LOW_PRIORITY t1 STRAIGHT_JOIN t2 ON t1.id = t2.id SET t1.a = 1',
    'UPDATE t1 AS a, t2 AS b SET a.col = b.col WHERE a.id = b.id',
    'UPDATE t1 PARTITION (p0) AS a, t2 b SET a.col = b.col',
    'UPDATE users PARTITION (p0) SET status = \'x\' WHERE id = 99',
    'UPDATE users PARTITION (p0) AS u SET u.status = \'x\' WHERE u.id = 99',
    'UPDATE users PARTITION (p0) u SET u.status = \'x\' WHERE u.id = 99',
    'UPDATE users PARTITION (p0) JOIN orders ON users.id = orders.uid SET users.x = 1',
    'UPDATE users SET col = VALUES(col)',
    'UPDATE users SET col = VALUES(col), y = VALUES(z)',
    'UPDATE users SET col = COALESCE(VALUES(col), 2)',
    'UPDATE users u SET u.name = VALUES(u.name)',
    'UPDATE users SET name = WEIGHT_STRING(name)',
    'UPDATE users SET geom = ST_GeomFromText(\'POINT(1 1)\')',
    'UPDATE users SET geom = ST_AsText(geom)',
    'UPDATE users SET distance = ST_Distance(geom1, geom2)',
    'UPDATE users SET name = "John" WHERE ST_Contains(geom, point)',
    'UPDATE users SET name = "John" WHERE ST_Within(point, geom)',
    'UPDATE users SET name = "John" WHERE ST_Intersects(geom1, geom2)',
    'UPDATE users SET users.name = "John" WHERE id = 1',
    'UPDATE db.users SET db.users.name = \'x\'',
    'UPDATE users SET db.users.name = \'x\'',
    'UPDATE db.users SET users.name = \'x\'',
    'UPDATE users SET name = "John" WHERE EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)',
    'UPDATE users SET total = (SELECT SUM(amount) FROM orders WHERE orders.user_id = users.id)',
    'UPDATE IGNORE t SET a = 1 WHERE EXISTS (SELECT 1 FROM s WHERE s.id = t.id)',
    'UPDATE users STRAIGHT_JOIN orders SET users.status = \'active\'',
    'UPDATE users STRAIGHT_JOIN orders ON users.id = orders.uid SET users.status = \'x\'',
    'UPDATE users u1 LEFT JOIN users u2 ON u1.manager_id = u2.id SET u1.manager_name = u2.name',
    'UPDATE users u1 RIGHT JOIN users u2 ON u1.manager_id = u2.id SET u1.manager_name = u2.name',
    'UPDATE users u1 INNER JOIN users u2 ON u1.manager_id = u2.id SET u1.manager_name = u2.name',
    'UPDATE users u1 CROSS JOIN users u2 SET u1.col = u2.col',
    'UPDATE (SELECT * FROM users WHERE active = 1) AS u SET u.name = "John"',
    'UPDATE (SELECT * FROM users WHERE active = 1) AS u SET u.name = "John" LIMIT 1',
    'UPDATE (SELECT * FROM users) AS u JOIN orders ON u.id = orders.uid SET u.name = \'x\'',
    'UPDATE t1 a JOIN t2 b ON a.id = b.id JOIN t1 c ON c.id = a.id SET a.x = 1',
    'UPDATE users u1 LEFT JOIN users u2 ON u1.id = u2.id SET col = 1',
    'UPDATE LOW_PRIORITY t SET a = 1',
    'UPDATE LOW_PRIORITY LOW_PRIORITY t SET a = 1',
    'UPDATE /*+ MAX_EXECUTION_TIME(1) */ IGNORE users SET a = 1',
    'UPDATE t USE INDEX (i) SET a = 1',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const sqls = JSON.parse(process.env.FAST_SQLS);
    const bad = [];
    for (const sql of sqls) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); } catch (e) { if (e.name === 'FastOnlyTrap') bad.push(api + ' ' + sql + ' (' + e.reason + '@' + e.pos + ')'); else throw e; }
      }
    }
    if (bad.length) { console.log(bad.join('\\n')); process.exitCode = 1; } else console.log('all-fast');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname, FAST_SQLS: JSON.stringify(native) },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /all-fast/)
})
