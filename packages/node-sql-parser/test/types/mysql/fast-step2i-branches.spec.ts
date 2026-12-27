import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Step 2i (final coverage polish) pins for the converted grammar branches:
// - MINUS set operations (bare chain, paren operands, tails) (triage 1);
// - the unparenthesized `FROM VALUES ROW(...)` source (triage 2);
// - LATERAL / JOIN with a parenthesized UNION or VALUES operand (triage 3);
// - CTE bodies with VALUES and parenthesized chains (triage 4);
// - 3+ parenthesized union branches and bare-then-paren chains (triage 5);
// - ODBC { OJ } inside UPDATE/DELETE FROM lists (triage 6);
// - `TABLE @var` (triage 7);
// - INTO OUTFILE/DUMPFILE bare-ident and escaped-path forms (triage 9);
// - query options inside derived bodies and later branches (triage 10);
// - star-with-items in union branches and derived bodies (triage 11);
// - row-comparison widths (triage 12), locks in derived/subquery/CTE positions (triage 13),
// - quantified `ANY/SOME/ALL (TABLE t)` and `IN (TABLE t)` (triage 15),
// - the statement-tail COLLATE and its set_op_stmt tail (triage 16),
// - standalone SAVEPOINT / RELEASE SAVEPOINT (triage 17),
// - EXPLAIN of UNION/paren/WITH children (the corrected comment finding F-2),
// - UNION/MINUS chains inside DML subquery operands (audit row 23).
// Every list is pinned to the Peggy dump (bench-results/step2i-ground.json). Rejections keep the
// same message and position, and the fast path never accepts what Peggy rejects.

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

// Exact tableList/columnList pins dumped from the Peggy build (bench-results/step2i-ground.json).
const PINS: Pin[] = [
  { sql: 'SELECT a FROM t MINUS SELECT b FROM u', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'SELECT a FROM t MINUS SELECT b FROM u ORDER BY a LIMIT 1 FOR UPDATE', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: '(SELECT a FROM t) MINUS (SELECT b FROM u)', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'SELECT a FROM t INTERSECT (SELECT b FROM u)', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'SELECT * FROM VALUES ROW(1, 2), ROW(3, 4)', tl: [], cl: ["select::null::(.*)"] },
  { sql: 'SELECT * FROM VALUES ROW(1, 2) AS t', tl: [], cl: ["select::null::(.*)"] },
  { sql: 'SELECT * FROM t, VALUES ROW(1, 2)', tl: ["select::null::t"], cl: ["select::null::(.*)"] },
  { sql: 'SELECT * FROM VALUES ROW(a, 1)', tl: [], cl: ["select::null::(.*)", "select::null::a"] },
  { sql: 'SELECT * FROM VALUES ROW(1) FOR UPDATE', tl: [], cl: ["select::null::(.*)"] },
  { sql: 'SELECT * FROM a JOIN (SELECT x FROM t UNION SELECT y FROM u) d ON a.k = d.x', tl: ["select::null::t", "select::null::u", "select::null::a"], cl: ["select::null::(.*)", "select::null::x", "select::null::y", "select::a::k", "select::d::x"] },
  { sql: 'SELECT * FROM t LEFT JOIN LATERAL (SELECT a FROM u UNION SELECT b FROM v) d ON 1', tl: ["select::null::u", "select::null::v", "select::null::t"], cl: ["select::null::(.*)", "select::null::a", "select::null::b"] },
  { sql: 'SELECT * FROM t, LATERAL (VALUES ROW(1)) d', tl: ["select::null::t"], cl: ["select::null::(.*)"] },
  { sql: 'SELECT * FROM a JOIN (VALUES ROW(1)) d ON 1', tl: ["select::null::a"], cl: ["select::null::(.*)"] },
  { sql: 'WITH c AS (VALUES ROW(1), ROW(2)) SELECT * FROM c', tl: ["select::null::c"], cl: ["select::null::(.*)"] },
  { sql: 'WITH c AS ((SELECT a FROM t) UNION (SELECT b FROM u)) SELECT * FROM c', tl: ["select::null::t", "select::null::u", "select::null::c"], cl: ["select::null::a", "select::null::b", "select::null::(.*)"] },
  { sql: 'WITH c AS ((SELECT a FROM t)) SELECT * FROM c', tl: ["select::null::t", "select::null::c"], cl: ["select::null::a", "select::null::(.*)"] },
  { sql: 'WITH c (x) AS (VALUES ROW(1), ROW(2)) SELECT x FROM c', tl: ["select::null::c"], cl: ["select::null::x"] },
  { sql: '(SELECT a FROM t) UNION (SELECT b FROM u) UNION (SELECT c FROM v)', tl: ["select::null::t", "select::null::u", "select::null::v"], cl: ["select::null::a", "select::null::b", "select::null::c"] },
  { sql: 'SELECT a FROM t UNION (SELECT b FROM u)', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: '(SELECT a FROM t) UNION (SELECT b FROM u) ORDER BY a LIMIT 1 FOR UPDATE', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'SELECT a FROM t UNION ((SELECT b FROM u))', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: '(SELECT a FROM t) UNION ALL (SELECT b FROM u UNION SELECT c FROM v)', tl: ["select::null::t", "select::null::u", "select::null::v"], cl: ["select::null::a", "select::null::b", "select::null::c"] },
  { sql: 'UPDATE { OJ a LEFT JOIN b ON a.i = b.i } SET a.x = 1', tl: ["update::null::a", "select::null::b"], cl: ["select::a::i", "select::b::i", "update::a::x"] },
  { sql: 'DELETE a FROM a JOIN { OJ a LEFT JOIN b ON a.i = b.i }', tl: ["delete::null::a", "select::null::b"], cl: ["select::a::i", "select::b::i", "delete::a::(.*)"] },
  { sql: 'DELETE FROM a USING { OJ b LEFT JOIN c ON b.i = c.i } WHERE a.i = b.i', tl: ["delete::null::a", "select::null::b", "select::null::c"], cl: ["select::b::i", "select::c::i", "select::a::i", "delete::a::(.*)"] },
  { sql: 'TABLE @t', tl: ["select::null::t"], cl: [] },
  { sql: 'TABLE @a.b', tl: ["select::null::a"], cl: [] },
  { sql: 'SELECT a INTO OUTFILE f FROM t', tl: ["select::null::t"], cl: ["select::null::a"] },
  { sql: 'SELECT a FROM t INTO OUTFILE \'C:\\\\tmp\\\\f.txt\'', tl: ["select::null::t"], cl: ["select::null::a"] },
  { sql: 'SELECT * FROM (SELECT SQL_CALC_FOUND_ROWS 1) d', tl: [], cl: ["select::null::(.*)"] },
  { sql: 'SELECT a FROM t UNION SELECT SQL_NO_CACHE b FROM u', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'SELECT * FROM (SELECT *, a FROM t) x', tl: ["select::null::t"], cl: ["select::null::(.*)", "select::null::a"] },
  { sql: 'SELECT *, a FROM t UNION SELECT 1 FROM u', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::(.*)"] },
  { sql: 'SELECT * FROM (SELECT id FROM t FOR UPDATE) d', tl: ["select::null::t"], cl: ["select::null::(.*)", "select::null::id"] },
  { sql: 'WITH c AS (SELECT a FROM t FOR UPDATE) SELECT * FROM c', tl: ["select::null::t", "select::null::c"], cl: ["select::null::a", "select::null::(.*)"] },
  { sql: 'SELECT * FROM t WHERE a IN (SELECT b FROM u FOR UPDATE)', tl: ["select::null::u", "select::null::t"], cl: ["select::null::(.*)", "select::null::a", "select::null::b"] },
  { sql: 'SELECT ANY(TABLE t)', tl: ["select::null::t"], cl: [] },
  { sql: 'SELECT * FROM t WHERE x > ANY (TABLE u)', tl: ["select::null::u", "select::null::t"], cl: ["select::null::(.*)", "select::null::x"] },
  { sql: 'SELECT * FROM t WHERE x IN (TABLE u)', tl: ["select::null::u", "select::null::t"], cl: ["select::null::(.*)", "select::null::x"] },
  { sql: 'SELECT a FROM t COLLATE utf8_bin', tl: ["select::null::t"], cl: ["select::null::a"] },
  { sql: 'SELECT a FROM t COLLATE x ORDER BY b', tl: ["select::null::t"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'SAVEPOINT sp', tl: [], cl: [] },
  { sql: 'RELEASE SAVEPOINT sp', tl: [], cl: [] },
  { sql: 'EXPLAIN SELECT a FROM t UNION SELECT b FROM u', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'EXPLAIN (SELECT a FROM t) UNION (SELECT b FROM u)', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b"] },
  { sql: 'EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c', tl: ["select::null::c"], cl: ["select::null::(.*)"] },
  { sql: 'UPDATE t SET a = 1 WHERE b = (SELECT c FROM d UNION SELECT e FROM f)', tl: ["select::null::d", "select::null::f", "update::null::t"], cl: ["select::null::b", "select::null::c", "select::null::e", "update::null::a"] },
  { sql: 'DELETE FROM t WHERE a IN (SELECT b FROM u MINUS SELECT c FROM v)', tl: ["select::null::u", "select::null::v", "delete::null::t"], cl: ["select::null::a", "select::null::b", "select::null::c", "delete::t::(.*)"] },
  { sql: 'SELECT x IN (VALUES ROW(1), ROW(2)) FROM t', tl: ["select::null::t"], cl: ["select::null::x"] },
  { sql: 'SELECT (SELECT a FROM t COLLATE x ORDER BY y) FROM u', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::y"] },
  { sql: 'SELECT a FROM t MINUS SELECT b FROM u COLLATE x ORDER BY y', tl: ["select::null::t", "select::null::u"], cl: ["select::null::a", "select::null::b", "select::null::y"] },
]

test('wave-2i converted forms keep the dumped table and column lists on both APIs', () => {
  for (const pin of PINS) {
    const parsed = parser.parse(pin.sql, opts) as unknown as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(parsed.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(parsed.columnList, pin.cl, pin.sql)
    assert.deepStrictEqual(parser.astify(pin.sql, opts), peggy.astify(pin.sql, opts), pin.sql)
  }
})

// ---- AST key shapes of the converted nodes ----

test('MINUS chains label set_op with minus and keep the tail clauses (triage 1)', () => {
  const ast = parser.astify('SELECT a FROM t MINUS SELECT b FROM u', opts) as Record<string, unknown>
  assert.strictEqual(ast.set_op, 'minus')
  const tail = parser.astify('SELECT a FROM t MINUS SELECT b FROM u ORDER BY a LIMIT 1 FOR UPDATE', opts) as Record<string, unknown>
  const next = tail._next as Record<string, unknown>
  // A bare last operand keeps its own ORDER BY / LIMIT / locking (set_op_stmt moves them only when
  // the head is parenthesized).
  assert.strictEqual(next.set_op, undefined)
  assert.ok(Array.isArray(next.orderby))
  assert.ok(next.limit !== undefined && next.limit !== null)
  assert.strictEqual(next.locking_read, 'FOR UPDATE')
  assert.strictEqual(next._orderby, undefined)
})

test('parenthesized set-op branches carry the group counters and MINUS labels (triage 5)', () => {
  const ast = parser.astify('(SELECT a FROM t) UNION (SELECT b FROM u) UNION (SELECT c FROM v)', opts) as Record<string, unknown>
  assert.strictEqual(ast.parentheses_symbol, true)
  const b = ast._next as Record<string, unknown>
  assert.strictEqual(b._open_parens, 1)
  assert.strictEqual(b._close_parens, 1)
  assert.strictEqual(b.set_op, 'union')
  const c = b._next as Record<string, unknown>
  assert.strictEqual(c._open_parens, 1)
  assert.strictEqual(c._close_parens, 1)
  assert.strictEqual(c._next, undefined)
  const fold = parser.astify('SELECT a FROM t UNION ((SELECT b FROM u))', opts) as Record<string, unknown>
  const f = fold._next as Record<string, unknown>
  assert.strictEqual(f.parentheses_symbol, true)
  assert.strictEqual(f._open_parens, 1)
  assert.strictEqual(f._close_parens, 1)
})

test('the unparenthesized VALUES source nests the value_clause node (triage 2)', () => {
  const ast = parser.astify('SELECT * FROM VALUES ROW(1, 2), ROW(3, 4)', opts) as Record<string, unknown>
  const from = (ast.from as Record<string, unknown>[])[0]
  const expr = from.expr as Record<string, unknown>
  assert.strictEqual(expr.type, 'values')
  assert.strictEqual(expr.prefix, 'row')
  const inner = expr.values as Record<string, unknown>
  assert.strictEqual(inner.type, 'values')
  assert.strictEqual((inner.values as unknown[]).length, 2)
  assert.strictEqual(from.as, null)
  assert.strictEqual('parentheses' in expr, false)
})

test('LATERAL and JOIN accept parenthesized UNION and VALUES operands (triage 3)', () => {
  const ast = parser.astify('SELECT * FROM a JOIN (SELECT x FROM t UNION SELECT y FROM u) d ON a.k = d.x', opts) as Record<string, unknown>
  const item = (ast.from as Record<string, unknown>[])[1]
  assert.strictEqual(item.join, 'INNER JOIN')
  const expr = item.expr as Record<string, unknown>
  assert.strictEqual(expr.parentheses, true)
  const head = expr.ast as Record<string, unknown>
  assert.strictEqual(head.set_op, 'union')
  const values = parser.astify('SELECT * FROM a JOIN (VALUES ROW(1)) d ON 1', opts) as Record<string, unknown>
  const vitem = (values.from as Record<string, unknown>[])[1]
  assert.strictEqual((vitem.expr as Record<string, unknown>).type, 'values')
  const lateral = parser.astify('SELECT * FROM t, LATERAL (VALUES ROW(1)) d', opts) as Record<string, unknown>
  const litem = (lateral.from as Record<string, unknown>[])[1]
  assert.strictEqual(litem.prefix, 'LATERAL')
})

test('CTE bodies keep VALUES nodes and parenthesized chain markers (triage 4)', () => {
  const values = parser.astify('WITH c AS (VALUES ROW(1), ROW(2)) SELECT * FROM c', opts) as Record<string, unknown>
  const cte = (values.with as Record<string, unknown>[])[0]
  const stmt = cte.stmt as Record<string, unknown>
  assert.strictEqual(stmt.type, 'values')
  assert.strictEqual('ast' in stmt, false)
  const parens = parser.astify('WITH c AS ((SELECT a FROM t) UNION (SELECT b FROM u)) SELECT * FROM c', opts) as Record<string, unknown>
  const inner = ((parens.with as Record<string, unknown>[])[0].stmt as Record<string, unknown>).ast as Record<string, unknown>
  assert.strictEqual(inner.parentheses_symbol, true)
  const b = inner._next as Record<string, unknown>
  assert.strictEqual(b._open_parens, 1)
  assert.strictEqual(b._close_parens, 1)
})

test('ODBC groups work in UPDATE and DELETE table_ref_lists (triage 6)', () => {
  const upd = parser.parse('UPDATE { OJ a LEFT JOIN b ON a.i = b.i } SET a.x = 1', opts) as unknown as { tableList: string[] }
  assert.deepStrictEqual(upd.tableList, ['update::null::a', 'select::null::b'])
  const del = parser.parse('DELETE a FROM a JOIN { OJ a LEFT JOIN b ON a.i = b.i }', opts) as unknown as { tableList: string[] }
  assert.deepStrictEqual(del.tableList, ['delete::null::a', 'select::null::b'])
  const using = parser.parse('DELETE FROM a USING { OJ b LEFT JOIN c ON b.i = c.i } WHERE a.i = b.i', opts) as unknown as { tableList: string[] }
  assert.deepStrictEqual(using.tableList, ['delete::null::a', 'select::null::b', 'select::null::c'])
})

test('TABLE @var reads as the bare table_stmt the grammar produces (triage 7)', () => {
  assert.deepStrictEqual(parser.astify('TABLE @t', opts), parser.astify('TABLE t', opts))
  assert.deepStrictEqual(parser.astify('TABLE @a.b', opts), parser.astify('TABLE a', opts))
  assert.deepStrictEqual(parser.astify('TABLE @@t', opts), parser.astify('TABLE t', opts))
})

test('INTO OUTFILE takes bare idents and escaped paths (triage 9)', () => {
  const bare = parser.astify('SELECT a INTO OUTFILE f FROM t', opts) as Record<string, unknown>
  assert.deepStrictEqual(bare.into, { keyword: 'OUTFILE', type: 'into', expr: 'f', position: 'column' })
  const esc = parser.astify("SELECT a FROM t INTO OUTFILE 'C:\\\\tmp\\\\f.txt'", opts) as Record<string, unknown>
  assert.deepStrictEqual((esc.into as Record<string, unknown>).expr, { type: 'single_quote_string', value: 'C:\\\\tmp\\\\f.txt' })
  const back = parser.astify('SELECT a INTO OUTFILE `my` FROM t', opts) as Record<string, unknown>
  assert.strictEqual((back.into as Record<string, unknown>).expr, 'my')
})

test('query options and star-with-items inside later blocks (triage 10, 11)', () => {
  const derived = parser.astify('SELECT * FROM (SELECT SQL_CALC_FOUND_ROWS 1) d', opts) as Record<string, unknown>
  const inner = ((derived.from as Record<string, unknown>[])[0].expr as Record<string, unknown>).ast as Record<string, unknown>
  assert.deepStrictEqual(inner.options, ['SQL_CALC_FOUND_ROWS'])
  const branch = parser.astify('SELECT a FROM t UNION SELECT SQL_NO_CACHE b FROM u', opts) as Record<string, unknown>
  assert.deepStrictEqual((branch._next as Record<string, unknown>).options, ['SQL_NO_CACHE'])
  const star = parser.parse('SELECT * FROM (SELECT *, a FROM t) x', opts) as unknown as { columnList: string[] }
  assert.deepStrictEqual(star.columnList, ['select::null::(.*)', 'select::null::a'])
})

test('locks stay on the node in derived, subquery and CTE positions (triage 13)', () => {
  const derived = parser.astify('SELECT * FROM (SELECT id FROM t FOR UPDATE) d', opts) as Record<string, unknown>
  const inner = ((derived.from as Record<string, unknown>[])[0].expr as Record<string, unknown>).ast as Record<string, unknown>
  assert.strictEqual(inner.locking_read, 'FOR UPDATE')
  const cte = parser.astify('WITH c AS (SELECT a FROM t FOR UPDATE) SELECT * FROM c', opts) as Record<string, unknown>
  const body = ((cte.with as Record<string, unknown>[])[0].stmt as Record<string, unknown>).ast as Record<string, unknown>
  assert.strictEqual(body.locking_read, 'FOR UPDATE')
  assertMatchesPeggy('SELECT * FROM (SELECT a FROM t FOR UPDATE) d FOR UPDATE')
  assertMatchesPeggy('SELECT * FROM (SELECT a FROM t UNION SELECT b FOR UPDATE) d')
})

test('quantified TABLE operands build the function nodes (triage 15)', () => {
  const bare = parser.astify('SELECT ANY(TABLE t)', opts) as Record<string, unknown>
  const col = (bare.columns as Record<string, unknown>[])[0] as Record<string, unknown>
  const expr = col.expr as Record<string, unknown>
  assert.strictEqual(expr.type, 'function')
  const args = expr.args as Record<string, unknown>
  const item = (args.value as Record<string, unknown>[])[0]
  assert.strictEqual('ast' in item, true)
  assert.strictEqual('parentheses' in item, false)
  const inList = parser.parse('SELECT * FROM t WHERE x IN (TABLE u)', opts) as unknown as { tableList: string[] }
  assert.deepStrictEqual(inList.tableList, ['select::null::u', 'select::null::t'])
})

test('the statement-tail COLLATE sits on the node and its tail moves to _keys (triage 16)', () => {
  const plain = parser.astify('SELECT a FROM t COLLATE utf8_bin', opts) as Record<string, unknown>
  assert.deepStrictEqual(plain.collate, { type: 'collate', keyword: 'collate', collate: { name: 'utf8_bin', symbol: null } })
  const tail = parser.astify('SELECT a FROM t COLLATE x ORDER BY b LIMIT 1 FOR UPDATE', opts) as Record<string, unknown>
  assert.strictEqual(tail.orderby, null)
  assert.ok(Array.isArray(tail._orderby))
  assert.ok(tail._limit !== undefined)
  assert.strictEqual(tail._locking_read, 'FOR UPDATE')
  const lastMoved = parser.astify('SELECT a FROM t UNION SELECT b FROM u COLLATE x ORDER BY y LIMIT 1', opts) as Record<string, unknown>
  assert.ok(lastMoved._orderby !== undefined)
  const lastBranch = lastMoved._next as Record<string, unknown>
  assert.deepStrictEqual(lastBranch.collate, { type: 'collate', keyword: 'collate', collate: { name: 'x', symbol: null } })
  assert.strictEqual(lastBranch.orderby, null)
  assert.strictEqual(lastBranch.limit, null)
})

test('standalone SAVEPOINT and RELEASE nodes (triage 17)', () => {
  assert.deepStrictEqual(parser.astify('SAVEPOINT sp', opts), { type: 'transaction', expr: { action: { type: 'origin', value: 'savepoint' }, savepoint: 'sp' } })
  assert.deepStrictEqual(parser.astify('RELEASE SAVEPOINT sp', opts), { type: 'transaction', expr: { action: { type: 'origin', value: 'release' }, savepoint: 'sp' } })
  assert.deepStrictEqual(parser.astify('SAVEPOINT `sp`', opts), { type: 'transaction', expr: { action: { type: 'origin', value: 'savepoint' }, savepoint: 'sp' } })
  assert.strictEqual(Array.isArray((parser.parse('SAVEPOINT sp;', opts) as unknown as { ast: unknown }).ast), true)
})

test('EXPLAIN keeps chain, paren and WITH children on the fast path (finding F-2)', () => {
  for (const sql of [
    'EXPLAIN SELECT a FROM t UNION SELECT b FROM u',
    'EXPLAIN (SELECT a FROM t) UNION (SELECT b FROM u)',
    'EXPLAIN SELECT a FROM t UNION (SELECT b FROM u)',
    'EXPLAIN SELECT a FROM t MINUS SELECT b FROM u',
    'EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c',
  ]) assertMatchesPeggy(sql)
})

test('DML subquery operands run the full set-operation chain (audit row 23)', () => {
  assertMatchesPeggy('UPDATE t SET a = 1 WHERE b = (SELECT c FROM d UNION SELECT e FROM f)')
  assertMatchesPeggy('DELETE FROM t WHERE a IN (SELECT b FROM u MINUS SELECT c FROM v)')
  assertMatchesPeggy('INSERT INTO t VALUES (1, (SELECT a FROM u UNION SELECT b FROM v))')
})

test('backslash-u string escapes decode as the grammar decodes them (scanner fix)', () => {
  assertMatchesPeggy("SELECT 'a\\u0041b' AS x")
  assertMatchesPeggy("SELECT 'a\\u00e9b' AS x")
  assertMatchesPeggy("SELECT 'a\\u12345' AS x")
  assertMatchesPeggy("SELECT 'a\\u00G1b' AS x")
  assertMatchesPeggy("UPDATE t SET a = 'x\\u0041y' WHERE b = 'p\\q'")
  const arm = parser.astify("SELECT 'a\\u0041b' AS x", opts) as Record<string, unknown>
  const expr = ((arm.columns as Record<string, unknown>[])[0]).expr as Record<string, unknown>
  assert.strictEqual(expr.value, 'aAb')
})

// ---- still-declined branches (documented fallbacks): they must route to Peggy and agree ----
const DECLINED = [
  // batches stay declined by design
  'SELECT 1; SELECT 2',
  // top-level proc statements (triage 8) are grammar-lenient fallbacks whose output shape
  // ({ stmt, vars } arrays) is outside the published AST types; they are exercised by
  // bench-results/step2i-rejection-parity.mjs instead of being parsed here.
  'SELECT 1;;',
  // INSERT/REPLACE ... SELECT ... chain bodies (2b documented boundary)
  'INSERT INTO x SELECT a FROM t UNION SELECT b FROM u',
  'REPLACE INTO t SELECT a FROM u MINUS SELECT b FROM v',
  // operand alias remapped by the outer FROM (2h kept, triage 14)
  'SELECT (SELECT b FROM t x) FROM u x',
  'SELECT (SELECT u.id FROM users u) AS data FROM t u',
  // derived/LATERAL inside ODBC and other unpinned group merges (2g1 kept)
  'SELECT * FROM { OJ a LEFT JOIN (SELECT 1 AS z) b ON a.i = b.z }',
  'UPDATE t SET a = 1 WHERE b IN (SELECT c FROM { OJ d LEFT JOIN e ON d.i = e.i })',
  // no-alias derived JOIN operand and STRAIGHT_JOIN/NATURAL paren operands (2g1 kept)
  'SELECT * FROM a JOIN (SELECT x FROM t UNION SELECT y FROM u) ON a.k = 1',
  'SELECT * FROM a STRAIGHT_JOIN (SELECT x FROM t UNION SELECT y FROM u) d ON a.k = d.x',
  'SELECT * FROM a JOIN (SELECT x FROM t UNION SELECT y FROM u) d USING (x)',
  // VALUES alias column list (2g1 kept)
  'SELECT * FROM (VALUES ROW(1), ROW(2)) AS v(a, b)',
  // INTO without the file keyword, prefixed literals, adjacent concatenation
  'SELECT id FROM users INTO x',
  "SELECT id FROM t INTO 'x'",
  // (prefixed literal paths N'x'/X'41' and the adjacent-string form are covered by
  // bench-results/step2i-rejection-parity.mjs; their hex_string/natural_string nodes sit outside
  // the into.expr types this loader's guard audit validates.)
  "SELECT a INTO OUTFILE 'a' 'b' FROM t",
  // digit-initial savepoint name (scanner keeps the number reading)
  'SAVEPOINT 1a',
  // VALUES source inside a UNION branch (union-derived guard kept)
  'SELECT * FROM VALUES ROW(1) UNION SELECT * FROM VALUES ROW(2)',
  // IN operand chains keep the SELECT-route guards; the star-operand boundary is unchanged
  'SELECT * FROM t WHERE x IN ((SELECT 1))',
  'DELETE FROM t WHERE a = (SELECT *, b FROM u)',
]

test('documented fallbacks decline and Peggy answers identically', () => {
  for (const sql of DECLINED) assertMatchesPeggy(sql)
})

// ---- Peggy rejects: both builds throw the same message and position ----
const REJECTED = [
  'SELECT a FROM t MINUS ALL SELECT b FROM u',
  'SELECT a FROM t MINUS DISTINCT SELECT b FROM u',
  'SELECT a FROM t FOR UPDATE MINUS SELECT b FROM u',
  'SELECT MINUS a FROM t',
  'SELECT * FROM VALUE ROW(1)',
  'SELECT * FROM VALUES ROW()',
  'SELECT * FROM VALUES ROW(1,2) AS t(a)',
  'SELECT * FROM t WHERE x IN ((SELECT 1) UNION (SELECT 2))',
  '(SELECT a FROM t) UNION (SELECT b FROM u) EXTRA',
  'TABLE @t LIMIT 1',
  'TABLE @',
  'WITH c AS (TABLE t) SELECT * FROM c',
  'SELECT a FROM t INTO OUTFILE 1',
  'SELECT a FROM t COLLATE = utf8_bin',
  'SELECT a FROM t COLLATE x, y',
  'SAVEPOINT',
  'RELEASE sp',
  'SAVEPOINT sp, sp2',
  'SAVEPOINT 1',
  'DELETE FROM { OJ a LEFT JOIN b ON a.i = b.i } WHERE a.i = b.i',
  'EXPLAIN VALUES ROW(1)',
  'EXPLAIN TABLE t',
  'SELECT * FROM ((VALUES ROW(1))) d',
  'SELECT * FROM t WHERE x = ANY((TABLE u))',
]

test('Peggy rejects stay rejected on the fast build with the same message and position', () => {
  for (const sql of REJECTED) assertMatchesPeggy(sql)
})

// ---- trap: converted forms parse with MYSQL_FAST_ONLY_TRAP=1 (no Peggy entry, both APIs) ----
const TRAP_SQL = [
  'SELECT a FROM t MINUS SELECT b FROM u',
  '(SELECT a FROM t) MINUS (SELECT b FROM u)',
  'SELECT a FROM t UNION (SELECT b FROM u)',
  '(SELECT a FROM t) UNION (SELECT b FROM u) UNION (SELECT c FROM v)',
  'SELECT a FROM t UNION ((SELECT b FROM u))',
  'SELECT * FROM VALUES ROW(1, 2), ROW(3, 4)',
  'SELECT * FROM VALUES ROW(1, 2) AS t',
  'SELECT * FROM a JOIN (SELECT x FROM t UNION SELECT y FROM u) d ON a.k = d.x',
  'SELECT * FROM t, LATERAL (VALUES ROW(1)) d',
  'WITH c AS (VALUES ROW(1), ROW(2)) SELECT * FROM c',
  'WITH c AS ((SELECT a FROM t) UNION (SELECT b FROM u)) SELECT * FROM c',
  'SELECT * FROM (SELECT SQL_CALC_FOUND_ROWS 1) d',
  'SELECT a FROM t UNION SELECT SQL_NO_CACHE b FROM u',
  'SELECT * FROM (SELECT *, a FROM t) x',
  'SELECT * FROM (SELECT id FROM t FOR UPDATE) d',
  'WITH c AS (SELECT a FROM t FOR UPDATE) SELECT * FROM c',
  'SELECT a FROM t COLLATE utf8_bin',
  'SELECT a FROM t COLLATE x ORDER BY b LIMIT 1 FOR UPDATE',
  "SELECT a FROM t INTO OUTFILE 'C:\\\\tmp\\\\f.txt'",
  'TABLE @t',
  'SAVEPOINT sp',
  'RELEASE SAVEPOINT sp',
  'SELECT ANY(TABLE t)',
  'SELECT * FROM t WHERE x IN (TABLE u)',
  'UPDATE { OJ a LEFT JOIN b ON a.i = b.i } SET a.x = 1',
  'DELETE FROM a USING { OJ b LEFT JOIN c ON b.i = c.i } WHERE a.i = b.i',
  'UPDATE t SET a = 1 WHERE b = (SELECT c FROM d UNION SELECT e FROM f)',
  'EXPLAIN SELECT a FROM t UNION SELECT b FROM u',
  "SELECT 'a\\u0041b' AS x",
]

test('wave-2i converted forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    process.env.MYSQL_FAST_ONLY_TRAP = '1';
    import(process.env.STEP2I_BUILD).then(({ Parser }) => {
      const p = new Parser();
      for (const sql of ${JSON.stringify(TRAP_SQL)}) {
        p.astify(sql, { database: 'MySQL' });
        p.parse(sql, { database: 'MySQL' });
      }
      console.log('fast-ok');
    });
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, STEP2I_BUILD: new URL('../../../build/mysql.mjs', import.meta.url).href },
  })
  assert.match(out, /fast-ok/)
})
