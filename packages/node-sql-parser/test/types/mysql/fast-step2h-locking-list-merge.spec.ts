import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Step 2h proofs for the locking clauses and the list-merge guards:
// - locking on the set_op_stmt tail of a parenthesized union head, the last operand of a bare
//   UNION chain, the closing branch of a parenthesized chain, the OF list (incl. backticked and
//   unknown names) and the NOWAIT / SKIP LOCKED options (select.sql#1108-1114);
// - FROM-less subquery operands merging without table entries (decimal-literal.sql#32,
//   select.sql#713/#956/#1145/#1159/#1160);
// - qualified column entries inside WITH bodies (select.sql#653);
// - bare star as the column_clause head item: the entry is recorded after the tail items
//   (select.sql#704);
// - a multi-column subquery right operand of a row comparison (select.sql#717) and a UNION chain
//   inside a comparison subquery (select.sql#1161);
// - a derived table nested in a DML/SELECT subquery FROM (delete.sql#67);
// - the parse-only trio: multiple scalar subqueries, a joined inner FROM, and an alias column list
//   beside a subquery (select.sql#118/#124/#1168).
// Every node, tableList and columnList is pinned to the Peggy reference; rejections keep the same
// message and position, and the fast path never accepts what Peggy rejects.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

// Accept-vs-accept (deep-equal for both APIs, including tableList/columnList on parse) and
// throw-vs-throw with the same message and position.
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

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

// Exact list pins dumped from the Peggy build (bench-results/step2h-ground.json).
const PINS: Pin[] = [
  // Locking on the parenthesized head's statement tail (select.sql#1108/#1109).
  { sql: '(SELECT id FROM t) ORDER BY id LIMIT 1 FOR UPDATE', tl: ['select::null::t'], cl: ['select::null::id'] },
  { sql: '(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF t', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::id'] },
  { sql: '(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF t, u SKIP LOCKED', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::id'] },
  { sql: '(SELECT id FROM t) UNION (SELECT id FROM u) ORDER BY 1 LIMIT 1 FOR UPDATE OF t', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::id'] },
  { sql: '(SELECT id FROM t) UNION (SELECT `u`) FOR UPDATE OF `u`', tl: ['select::null::t'], cl: ['select::null::id', 'select::null::u'] },
  { sql: '(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF unknown', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::id'] },
  // Locking on the closing branch of a parenthesized chain and the last operand of a bare chain
  // (select.sql#1110-#1114).
  { sql: '(SELECT id FROM t FOR UPDATE) UNION (SELECT id FROM u FOR UPDATE)', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::id'] },
  { sql: 'SELECT 1 FROM t UNION SELECT 1 FROM u FOR UPDATE', tl: ['select::null::t', 'select::null::u'], cl: [] },
  { sql: 'SELECT 1 FROM t UNION SELECT 1 FROM u FOR UPDATE NOWAIT', tl: ['select::null::t', 'select::null::u'], cl: [] },
  { sql: 'SELECT 1 FROM t UNION SELECT 1 FROM u ORDER BY 1 LIMIT 1 LOCK IN SHARE MODE', tl: ['select::null::t', 'select::null::u'], cl: [] },
  { sql: 'SELECT 1 FROM t UNION SELECT 1 FROM u FOR UPDATE NOWAIT FOR SHARE SKIP LOCKED', tl: ['select::null::t', 'select::null::u'], cl: [] },
  // FROM-less subquery operands.
  { sql: 'SELECT (SELECT 1)', tl: [], cl: [] },
  { sql: "SELECT b LIKE (SELECT 'x') ESCAPE '|' FROM t", tl: ['select::null::t'], cl: ['select::null::b', 'select::null::x'] },
  { sql: 'SELECT a FROM t WHERE (SELECT 1)', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT 1 FROM t WHERE a > ALL (SELECT 1)', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT 1 FROM t WHERE a <> SOME (SELECT 1)', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT * FROM t WHERE x = (SELECT .5)', tl: ['select::null::t'], cl: ['select::null::(.*)', 'select::null::x'] },
  { sql: "SELECT (SELECT 'abc') AS x", tl: [], cl: ['select::null::abc'] },
  { sql: 'SELECT ((SELECT 1))', tl: [], cl: [] },
  { sql: 'SELECT (SELECT 1) FROM t WHERE (SELECT 2)', tl: ['select::null::t'], cl: [] },
  { sql: 'SELECT (SELECT 1) AS a, (SELECT 2) AS b', tl: [], cl: [] },
  { sql: 'SELECT (SELECT 1) UNION (SELECT 2)', tl: [], cl: [] },
  // FROM-less subquery operands in DML predicates.
  { sql: 'UPDATE t SET a = (SELECT 1)', tl: ['update::null::t'], cl: ['update::null::a'] },
  { sql: 'DELETE FROM t WHERE a IN (SELECT 1)', tl: ['delete::null::t'], cl: ['select::null::a', 'delete::t::(.*)'] },
  // Qualified CTE body entries (select.sql#653).
  {
    sql: 'WITH RECURSIVE cte AS (SELECT name COLLATE utf8_bin AS n FROM users WHERE id = 1 UNION ALL SELECT name FROM users WHERE name COLLATE utf8_bin > cte.n LIMIT 5) SELECT * FROM cte',
    tl: ['select::null::users', 'select::null::cte'],
    cl: ['select::null::name', 'select::null::id', 'select::cte::n', 'select::null::(.*)'],
  },
  { sql: 'WITH cte AS (SELECT a AS x FROM t UNION ALL SELECT b FROM u WHERE a > cte.x) SELECT * FROM cte', tl: ['select::null::t', 'select::null::u', 'select::null::cte'], cl: ['select::null::a', 'select::null::b', 'select::cte::x', 'select::null::(.*)'] },
  { sql: 'WITH cte AS (SELECT cte.n FROM x) SELECT * FROM u AS cte', tl: ['select::null::x', 'select::null::u'], cl: ['select::u::n', 'select::null::(.*)'] },
  { sql: 'WITH a AS (SELECT x FROM t), b AS (SELECT a.y FROM a) SELECT * FROM b', tl: ['select::null::t', 'select::null::a', 'select::null::b'], cl: ['select::null::x', 'select::a::y', 'select::null::(.*)'] },
  { sql: 'WITH cte AS (SELECT c.a AS x FROM cte c) SELECT * FROM cte', tl: ['select::null::cte'], cl: ['select::cte::a', 'select::null::(.*)'] },
  // CTE-body aliases stay in Peggy's global tableAlias for the outer statement (and for operands);
  // a later body's registration of the same name wins.
  { sql: 'WITH a AS (SELECT c.x FROM t c), b AS (SELECT c.y FROM u c) SELECT * FROM b', tl: ['select::null::t', 'select::null::u', 'select::null::b'], cl: ['select::t::x', 'select::u::y', 'select::null::(.*)'] },
  { sql: 'WITH a AS (SELECT c.x FROM t c), b AS (SELECT y FROM u c WHERE c.q = 1) SELECT b.y FROM a, b', tl: ['select::null::t', 'select::null::u', 'select::null::a', 'select::null::b'], cl: ['select::t::x', 'select::null::y', 'select::u::q', 'select::b::y'] },
  { sql: 'WITH a AS (SELECT x FROM t c) SELECT (SELECT c.y FROM u) FROM v', tl: ['select::null::t', 'select::null::u', 'select::null::v'], cl: ['select::null::x', 'select::t::y'] },
  // Bare star as the column_clause head item (select.sql#704).
  {
    sql: "SELECT *, MATCH(title, body) AGAINST ('search') AS score FROM articles WHERE MATCH(title, body) AGAINST ('search')",
    tl: ['select::null::articles'],
    cl: ['select::null::title', 'select::null::body', 'select::null::(.*)'],
  },
  { sql: 'SELECT *, a FROM t', tl: ['select::null::t'], cl: ['select::null::a', 'select::null::(.*)'] },
  { sql: 'SELECT a, * FROM t', tl: ['select::null::t'], cl: ['select::null::a', 'select::null::(.*)'] },
  { sql: 'SELECT *, t.* FROM t', tl: ['select::null::t'], cl: ['select::t::(.*)', 'select::null::(.*)'] },
  { sql: 'SELECT t.*, * FROM t', tl: ['select::null::t'], cl: ['select::t::(.*)', 'select::null::(.*)'] },
  { sql: "SELECT *, 'x' FROM t", tl: ['select::null::t'], cl: ['select::null::x', 'select::null::(.*)'] },
  { sql: "SELECT 'x', * FROM t", tl: ['select::null::t'], cl: ['select::null::x', 'select::null::(.*)'] },
  { sql: 'SELECT *, a FROM t WHERE b = 1', tl: ['select::null::t'], cl: ['select::null::a', 'select::null::(.*)', 'select::null::b'] },
  { sql: 'SELECT *, (SELECT 1) FROM t', tl: ['select::null::t'], cl: ['select::null::(.*)'] },
  { sql: 'SELECT *, a FROM t FOR UPDATE', tl: ['select::null::t'], cl: ['select::null::a', 'select::null::(.*)'] },
  { sql: 'SELECT *, COUNT(*) FROM t', tl: ['select::null::t'], cl: ['select::null::(.*)'] },
  { sql: 'SELECT *, * FROM t', tl: ['select::null::t'], cl: ['select::null::(.*)'] },
  { sql: 'SELECT *, a FROM t, u', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::a', 'select::null::(.*)'] },
  // Row comparison with a multi-column subquery (select.sql#717) and quantified forms.
  { sql: 'SELECT * FROM users WHERE (id, name) = (SELECT user_id, user_name FROM orders LIMIT 1)', tl: ['select::null::orders', 'select::null::users'], cl: ['select::null::(.*)', 'select::null::id', 'select::null::name', 'select::null::user_id', 'select::null::user_name'] },
  { sql: 'SELECT * FROM users WHERE (id, name) = (SELECT user_id FROM orders)', tl: ['select::null::orders', 'select::null::users'], cl: ['select::null::(.*)', 'select::null::id', 'select::null::name', 'select::null::user_id'] },
  { sql: 'SELECT * FROM users WHERE (id) = (SELECT user_id, user_name FROM orders)', tl: ['select::null::orders', 'select::null::users'], cl: ['select::null::(.*)', 'select::null::id', 'select::null::user_id', 'select::null::user_name'] },
  { sql: 'SELECT * FROM users WHERE a = (SELECT x, y FROM t)', tl: ['select::null::t', 'select::null::users'], cl: ['select::null::(.*)', 'select::null::a', 'select::null::x', 'select::null::y'] },
  { sql: 'SELECT (a, b) = (SELECT x, y FROM t) FROM u', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::a', 'select::null::b', 'select::null::x', 'select::null::y'] },
  { sql: 'SELECT * FROM users WHERE (id, name) = (SELECT user_id, user_name)', tl: ['select::null::users'], cl: ['select::null::(.*)', 'select::null::id', 'select::null::name', 'select::null::user_id', 'select::null::user_name'] },
  // UNION chain inside a comparison subquery (select.sql#1161).
  { sql: 'SELECT 1 FROM t WHERE a > ANY (SELECT 1 UNION SELECT 2)', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT 1 FROM t WHERE a > (SELECT 1 UNION SELECT 2)', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT 1 FROM t WHERE a IN (SELECT 1 UNION SELECT 2)', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT (SELECT 1 UNION SELECT 2)', tl: [], cl: [] },
  { sql: 'SELECT 1 FROM t WHERE EXISTS (SELECT 1 UNION SELECT 2)', tl: ['select::null::t'], cl: [] },
  { sql: 'SELECT 1 FROM t WHERE a > ANY (SELECT 1 FROM u UNION SELECT 2 FROM v)', tl: ['select::null::u', 'select::null::v', 'select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT 1 FROM t WHERE a > ANY (SELECT x FROM u UNION SELECT y FROM v)', tl: ['select::null::u', 'select::null::v', 'select::null::t'], cl: ['select::null::a', 'select::null::x', 'select::null::y'] },
  // The parse-only trio (select.sql#118/#124/#1168) and merge companions.
  {
    sql: 'SELECT (SELECT COUNT(*) FROM orders WHERE orders.user_id = u.id) as order_count, (SELECT MAX(created_at) FROM orders WHERE orders.user_id = u.id) as last_order FROM users u',
    tl: ['select::null::orders', 'select::null::users'],
    cl: ['select::orders::user_id', 'select::users::id', 'select::null::created_at'],
  },
  { sql: 'SELECT (SELECT u.id FROM users u JOIN orders o ON u.id = o.user_id) AS data', tl: ['select::null::users', 'select::null::orders'], cl: ['select::users::id', 'select::orders::user_id'] },
  { sql: 'SELECT * FROM (SELECT a, b FROM t) AS d(x, y) WHERE x > ALL (SELECT id FROM u)', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::(.*)', 'select::null::a', 'select::null::b', 'select::null::x', 'select::null::id'] },
  { sql: 'SELECT (SELECT a FROM t1), (SELECT b FROM t2), (SELECT c FROM t3)', tl: ['select::null::t1', 'select::null::t2', 'select::null::t3'], cl: ['select::null::a', 'select::null::b', 'select::null::c'] },
  { sql: "SELECT (SELECT 'x'), (SELECT 'y')", tl: [], cl: ['select::null::x', 'select::null::y'] },
  { sql: 'SELECT (SELECT u.id FROM users u JOIN orders o ON u.id = o.user_id WHERE o.x = 1) AS data FROM v', tl: ['select::null::users', 'select::null::orders', 'select::null::v'], cl: ['select::users::id', 'select::orders::user_id', 'select::orders::x'] },
  { sql: 'SELECT (SELECT a.x FROM t a) FROM u', tl: ['select::null::t', 'select::null::u'], cl: ['select::t::x'] },
  { sql: 'SELECT x, y FROM (SELECT a, b FROM t) AS d(x, y) WHERE x > ALL (SELECT id FROM u)', tl: ['select::null::t', 'select::null::u'], cl: ['select::null::x', 'select::null::y', 'select::null::a', 'select::null::b', 'select::null::id'] },
  // Derived table nested in a DML/SELECT subquery FROM (delete.sql#67).
  { sql: 'DELETE FROM users WHERE id IN (SELECT id FROM (SELECT id FROM temp) AS subq)', tl: ['select::null::temp', 'delete::null::users'], cl: ['select::null::id', 'delete::users::(.*)'] },
  { sql: 'DELETE FROM users WHERE id IN (SELECT id FROM (SELECT id FROM (SELECT id FROM deep) AS a) AS b)', tl: ['select::null::deep', 'delete::null::users'], cl: ['select::null::id', 'delete::users::(.*)'] },
  { sql: 'UPDATE users SET name = 1 WHERE id IN (SELECT id FROM (SELECT id FROM temp) AS subq)', tl: ['select::null::temp', 'update::null::users'], cl: ['select::null::id', 'update::null::name'] },
  { sql: 'DELETE FROM users WHERE EXISTS (SELECT 1 FROM (SELECT 1 FROM temp) AS s)', tl: ['select::null::temp', 'delete::null::users'], cl: ['delete::users::(.*)'] },
  { sql: 'SELECT * FROM t WHERE id IN (SELECT id FROM (SELECT id FROM u) x)', tl: ['select::null::u', 'select::null::t'], cl: ['select::null::(.*)', 'select::null::id'] },
  { sql: 'DELETE FROM users WHERE id IN (SELECT id FROM (SELECT id FROM temp) AS subq) AND name = (SELECT n FROM z)', tl: ['select::null::temp', 'select::null::z', 'delete::null::users'], cl: ['select::null::id', 'select::null::name', 'select::null::n', 'delete::users::(.*)'] },
]

test('step 2h converted shapes match Peggy on both APIs', () => {
  for (const pin of PINS) {
    const parsed = parser.parse(pin.sql, opts)
    assert.deepStrictEqual(parsed.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(parsed.columnList, pin.cl, pin.sql)
    assertMatchesPeggy(pin.sql)
  }
})

// Head-node keys for the locking clauses: the statement-tail clauses land on the top node as
// _orderby/_limit/_locking_read; a branch keeps its own locking_read inside the parentheses.
function topNode(ast: Record<string, unknown>): Record<string, unknown> {
  return ast
}

test('the locking clause keys land where the grammar attaches them', () => {
  {
    const ast = parser.astify('(SELECT id FROM t) ORDER BY id LIMIT 1 FOR UPDATE', opts) as unknown as Record<string, unknown>
    assert.equal(ast.parentheses_symbol, true)
    assert.equal(ast.locking_read, null)
    assert.equal(ast.orderby, null)
    assert.equal(ast.limit, null)
    assert.equal(ast._locking_read, 'FOR UPDATE')
    assert.ok(Array.isArray(ast._orderby) && (ast._orderby as unknown[]).length === 1)
    assert.deepEqual(ast._limit, { seperator: '', value: [{ type: 'number', value: 1 }] })
    assert.ok(!('_next' in ast))
  }
  {
    const ast = parser.astify('(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF t', opts) as unknown as Record<string, unknown>
    assert.equal(ast.parentheses_symbol, true)
    assert.equal(ast._locking_read, 'FOR UPDATE OF t')
    const next = ast._next as Record<string, unknown>
    assert.deepEqual(next._open_parens, 1)
    assert.deepEqual(next._close_parens, 1)
    assert.equal(next.locking_read, null)
    assert.equal(ast.set_op, 'union')
  }
  {
    const ast = parser.astify('(SELECT id FROM t FOR UPDATE) UNION (SELECT id FROM u FOR UPDATE)', opts) as unknown as Record<string, unknown>
    assert.equal(ast.parentheses_symbol, true)
    assert.equal(ast.locking_read, 'FOR UPDATE')
    assert.ok(!('_locking_read' in ast))
    const next = ast._next as Record<string, unknown>
    assert.equal(next.locking_read, 'FOR UPDATE')
  }
  {
    const ast = parser.astify('SELECT 1 FROM t UNION SELECT 1 FROM u ORDER BY 1 LIMIT 1 LOCK IN SHARE MODE', opts) as unknown as Record<string, unknown>
    assert.ok(!('_locking_read' in ast))
    const last = ast._next as Record<string, unknown>
    assert.equal(last.locking_read, 'LOCK IN SHARE MODE')
    assert.ok(Array.isArray(last.orderby))
    assert.ok(last.limit !== null)
  }
  {
    const ast = parser.astify('(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF t FOR SHARE OF u', opts) as unknown as Record<string, unknown>
    assert.equal(ast._locking_read, 'FOR UPDATE OF t FOR SHARE OF u')
  }
  {
    const ast = parser.astify('(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF t, u SKIP LOCKED', opts) as unknown as Record<string, unknown>
    assert.equal(ast._locking_read, 'FOR UPDATE OF t, u SKIP LOCKED')
  }
})

// Rejections and near-misses keep Peggy's exact message and position (or reject identically).
const REJECT_OR_BOUNDARY = [
  // Locking clause before LIMIT: Peggy throws 'LIMIT must come before FOR UPDATE...'.
  'SELECT id FROM t FOR UPDATE LIMIT 1',
  // Unparenthesized operand followed by a set operator cannot hold a locking clause.
  'SELECT 1 FROM t FOR UPDATE UNION SELECT 1 FROM u',
  'SELECT 1 FROM t FOR UPDATE UNION SELECT 1 FROM u FOR UPDATE',
  // OF list: unknown table is accepted as text; a double-quoted name throws in Peggy.
  '(SELECT id FROM t) FOR UPDATE OF unknown',
  '(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF "t"',
  // Two locking clauses on one union tail are kept once, joined.
  '(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE FOR SHARE',
  // FROM-less subquery with a star / multi-column scalar head.
  'SELECT (SELECT *)',
  'SELECT (SELECT a, b)',
  'SELECT (SELECT (SELECT 1))',
  // Star-with-items inside a chain branch or derived body stays declined (lists unmodeled there).
  'SELECT *, a FROM t UNION SELECT 1 FROM u',
  'SELECT * FROM (SELECT *, a FROM t) x',
  // Row width mismatch against a non-subquery row keeps the old decline; both still reject it.
  'SELECT * FROM users WHERE (a, b) = (c)',
  // Parenthesized chain folded in a derived paren, and ODBC/derived list guards, unchanged.
  'SELECT 1 FROM (VALUES ROW(1)) AS t2',
  // CTE body alias names collide with an outer alias of another meaning -> conservative decline.
  'WITH cte AS (SELECT c.a AS x FROM cte c) SELECT * FROM cte z',
]

test('lock, list-merge and star boundaries keep Peggy behavior on both APIs', () => {
  for (const sql of REJECT_OR_BOUNDARY) {
    assertMatchesPeggy(sql)
  }
})

// AST-only route and collectMeta route agree on the converted trio forms.
test('astify and parse agree on the converted forms', () => {
  for (const sql of [
    'SELECT (SELECT 1) FROM t WHERE (SELECT 2)',
    'SELECT *, a FROM t FOR UPDATE',
    '(SELECT id FROM t FOR UPDATE) UNION (SELECT id FROM u FOR UPDATE) FOR UPDATE',
    'SELECT 1 FROM t WHERE a > ANY (SELECT 1 FROM u UNION SELECT 2 FROM v)',
    'WITH cte AS (SELECT cte.n FROM x) SELECT * FROM u AS cte',
    'DELETE FROM users WHERE id IN (SELECT id FROM (SELECT id FROM temp) AS subq)',
  ]) {
    const astOnly = parser.astify(sql, opts)
    const full = parser.parse(sql, opts).ast
    assert.deepStrictEqual(topNode(astOnly as unknown as Record<string, unknown>), topNode(full as unknown as Record<string, unknown>), sql)
  }
})

const STEP2H_SQL = [
  '(SELECT id FROM t) ORDER BY id LIMIT 1 FOR UPDATE',
  '(SELECT id FROM t) UNION (SELECT id FROM u) FOR UPDATE OF t',
  '(SELECT id FROM t FOR UPDATE) UNION (SELECT id FROM u FOR UPDATE)',
  'SELECT 1 FROM t UNION SELECT 1 FROM u FOR UPDATE',
  'SELECT 1 FROM t UNION SELECT 1 FROM u FOR UPDATE NOWAIT',
  'SELECT 1 FROM t UNION SELECT 1 FROM u ORDER BY 1 LIMIT 1 LOCK IN SHARE MODE',
  'SELECT (SELECT 1)',
  "SELECT b LIKE (SELECT 'x') ESCAPE '|' FROM t",
  'SELECT a FROM t WHERE (SELECT 1)',
  'SELECT 1 FROM t WHERE a > ALL (SELECT 1)',
  'SELECT 1 FROM t WHERE a <> SOME (SELECT 1)',
  'SELECT * FROM t WHERE x = (SELECT .5)',
  'WITH RECURSIVE cte AS (SELECT name COLLATE utf8_bin AS n FROM users WHERE id = 1 UNION ALL SELECT name FROM users WHERE name COLLATE utf8_bin > cte.n LIMIT 5) SELECT * FROM cte',
  "SELECT *, MATCH(title, body) AGAINST ('search') AS score FROM articles WHERE MATCH(title, body) AGAINST ('search')",
  'SELECT * FROM users WHERE (id, name) = (SELECT user_id, user_name FROM orders LIMIT 1)',
  'SELECT 1 FROM t WHERE a > ANY (SELECT 1 UNION SELECT 2)',
  'SELECT * FROM (SELECT a, b FROM t) AS d(x, y) WHERE x > ALL (SELECT id FROM u)',
  'SELECT (SELECT u.id FROM users u JOIN orders o ON u.id = o.user_id) AS data',
  'DELETE FROM users WHERE id IN (SELECT id FROM (SELECT id FROM temp) AS subq)',
  'SELECT (SELECT COUNT(*) FROM orders WHERE orders.user_id = u.id) as order_count, (SELECT MAX(created_at) FROM orders WHERE orders.user_id = u.id) as last_order FROM users u',
]

test('step 2h converted forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(STEP2H_SQL)}) p.astify(sql, { database: 'MySQL' });
    for (const sql of ${JSON.stringify(STEP2H_SQL)}) p.parse(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})
