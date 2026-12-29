import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C1 (straight-using, derived-using, json-comma, lateral-comma, derived-union-from,
// 6 corpus ids):
// - join_op takes USING in the grammar's second table_join alternative — STRAIGHT_JOIN included
//   (MySQL 8.4 accepts it too), corpus join/join_cross_straight.sql#28.
// - The same alternative's operand may be a derived table: `JOIN (SELECT ...) s USING (cols)`
//   keeps the keys { expr, as, join, using } in that order (corpus join/join_right.sql#56).
// - table_ref's comma item goes through table_base, so JSON_TABLE with its required alias can
//   follow a comma; the fast path pins it to lists whose earlier items are all JSON_TABLE (no
//   tableList names to order, corpus select/json_table.sql#36).
// - The comma LATERAL head may now be a plain join tail (`ta RIGHT JOIN tb ON ..., LATERAL ...`):
//   the collectTables derived-first pass still orders inner names first, then the plain names in
//   FROM order (corpus join/join_forms.sql#39).
// - A derived-table UNION chain member whose FROM is a single aliased derived table is modeled
//   when no chain member is a plain table (the name order pins), corpus
//   expression/literal_column_names_empty.sql#17. MySQL accepts every pinned positive except
//   `USING (SELECT)` (1064), which stays spec-only.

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

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

const PINS: Pin[] = [
  {
    sql: 'SELECT a.id, b.id AS bid, c.id AS cid FROM a CROSS JOIN b USING (id) STRAIGHT_JOIN c USING (id) ORDER BY a.id',
    tl: ['select::null::a', 'select::null::b', 'select::null::c'],
    cl: ['select::a::id', 'select::b::id', 'select::c::id'],
  },
  { sql: 'SELECT a FROM t STRAIGHT_JOIN b USING (id)', tl: ['select::null::t', 'select::null::b'], cl: ['select::null::a'] },
  { sql: 'SELECT a FROM t STRAIGHT_JOIN b USING (id, x)', tl: ['select::null::t', 'select::null::b'], cl: ['select::null::a'] },
  {
    sql: 'SELECT * FROM a RIGHT JOIN (SELECT id, y FROM b WHERE y < 400) s USING (id) ORDER BY s.id',
    tl: ['select::null::b', 'select::null::a'],
    cl: ['select::null::(.*)', 'select::null::id', 'select::null::y', 'select::s::id'],
  },
  { sql: 'SELECT * FROM a JOIN (SELECT id FROM b) s USING (id)', tl: ['select::null::b', 'select::null::a'], cl: ['select::null::(.*)', 'select::null::id'] },
  { sql: 'SELECT * FROM a JOIN LATERAL (SELECT id FROM b) s USING (id)', tl: ['select::null::b', 'select::null::a'], cl: ['select::null::(.*)', 'select::null::id'] },
  { sql: 'SELECT * FROM a JOIN (SELECT id FROM b) s USING (`id`)', tl: ['select::null::b', 'select::null::a'], cl: ['select::null::(.*)', 'select::null::id'] },
  // MySQL 8.4 rejects the reserved word in the USING list (1064); ident_without_kw_type takes it,
  // so the node is built natively. Spec-only.
  { sql: 'SELECT * FROM a JOIN (SELECT id FROM b) s USING (SELECT)', tl: ['select::null::b', 'select::null::a'], cl: ['select::null::(.*)', 'select::null::id'] },
  {
    sql: "SELECT a.v, b.w FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (v INT PATH '$')) a, JSON_TABLE('[2,3]', '$[*]' COLUMNS (w INT PATH '$')) b ORDER BY a.v, b.w",
    tl: [],
    cl: ['select::a::v', 'select::b::w'],
  },
  {
    sql: "SELECT x FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (v INT PATH '$')) a, JSON_TABLE('[2,3]', '$[*]' COLUMNS (w INT PATH '$')) b, t",
    tl: ['select::null::t'],
    cl: ['select::null::x'],
  },
  {
    sql: 'SELECT ta.id, tb.id AS bid, lt.n FROM ta RIGHT JOIN tb ON ta.id = tb.id, LATERAL (SELECT COUNT(*) AS n FROM tc WHERE tc.id = ta.id) AS lt ORDER BY tb.id',
    tl: ['select::null::tc', 'select::null::ta', 'select::null::tb'],
    cl: ['select::ta::id', 'select::tb::id', 'select::lt::n', 'select::tc::id'],
  },
  { sql: 'SELECT a FROM t JOIN u ON 1, LATERAL (SELECT x AS a FROM v) la', tl: ['select::null::v', 'select::null::t', 'select::null::u'], cl: ['select::null::a', 'select::null::x'] },
  {
    sql: 'SELECT a FROM t LEFT JOIN u ON 1, LATERAL (SELECT x FROM v WHERE v.y = t.z) la, LATERAL (SELECT y FROM w) lb',
    tl: ['select::null::v', 'select::null::w', 'select::null::t', 'select::null::u'],
    cl: ['select::null::a', 'select::null::x', 'select::v::y', 'select::t::z', 'select::null::y'],
  },
  {
    sql: 'SELECT * FROM (SELECT 1 + 1 FROM (SELECT 1 a) t WHERE 1 = 0 UNION SELECT 3 + 3 FROM (SELECT 2 b) u WHERE 1 = 0) x',
    tl: [],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM (SELECT 1 FROM (SELECT a FROM z) t UNION SELECT 2 FROM (SELECT b FROM w) u) x',
    tl: ['select::null::z', 'select::null::w'],
    cl: ['select::null::(.*)', 'select::null::a', 'select::null::b'],
  },
]

for (const pin of PINS) {
  test(`join USING / comma items: ${pin.sql.slice(0, 62)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// The USING keys come after the operand keys, as the grammar's table_join action sets them.
test('derived USING join keeps expr/as/join/using key order and no on key', () => {
  const ast = parser.astify('SELECT * FROM a JOIN (SELECT id FROM b) s USING (id)', opts) as unknown as {
    from: Array<Record<string, unknown>>
  }
  const joined = ast.from[1]
  assert.deepStrictEqual(Object.keys(joined), ['expr', 'as', 'join', 'using'])
  assert.deepStrictEqual(joined.using, [{ type: 'default', value: 'id' }])
  const straight = parser.astify('SELECT a FROM t STRAIGHT_JOIN b USING (id)', opts) as unknown as {
    from: Array<Record<string, unknown>>
  }
  assert.equal(straight.from[1].join, 'STRAIGHT_JOIN')
  assert.equal('on' in straight.from[1], false)
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('C1 join USING/lateral/chain positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify(PINS.map(pin => pin.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); }
        catch (e) { bad.push(api + ' ' + sql + ' (' + e.name + ' ' + (e.reason ?? '') + ')'); }
      }
    }
    if (bad.length) { console.log('NOT-NATIVE\\n' + bad.join('\\n')); process.exit(3); }
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

// Pinned declines. A JSON_TABLE comma item after a plain head stays at json-comma; a JOIN or a
// plain item after the LATERAL run stays at lateral-not-last; mixing a plain table member with
// derived members in a UNION chain (either order) and a plain member with an alias stay at
// derived-union-from; a parenthesized base as a STRAIGHT_JOIN operand stays at table-ref.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: "SELECT x FROM t, JSON_TABLE('[1,2]', '$[*]' COLUMNS (v INT PATH '$')) b", reason: 'json-comma' },
  { sql: 'SELECT a FROM t JOIN u ON 1, LATERAL (SELECT x FROM v) la JOIN w ON 1', reason: 'lateral-not-last' },
  { sql: 'SELECT a FROM t JOIN u ON 1, LATERAL (SELECT x FROM v) la, w', reason: 'lateral-not-last' },
  { sql: 'SELECT * FROM (SELECT 1 FROM (SELECT a FROM z) t UNION SELECT 2 FROM p) x', reason: 'derived-union-from' },
  { sql: 'SELECT * FROM (SELECT 1 FROM p UNION SELECT 2 FROM (SELECT a FROM z) t) x', reason: 'derived-union-from' },
  { sql: 'SELECT * FROM (SELECT 1 FROM t x UNION SELECT 2) x', reason: 'derived-union-from' },
  { sql: 'SELECT a FROM t STRAIGHT_JOIN (t2) b USING (id)', reason: 'table-ref' },
  { sql: 'SELECT * FROM a NATURAL JOIN (SELECT id FROM b) s USING (id)', reason: 'join-kind-paren' },
]

test('C1 join near-miss forms decline to Peggy with the pinned reason', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const lines = [];
    for (const sql of ${JSON.stringify(DECLINES.map(d => d.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); lines.push(api + ' fast'); }
        catch (e) { lines.push(api + ' ' + (e.name === 'FastOnlyTrap' ? e.reason : 'THROW:' + e.name)); }
      }
    }
    console.log(lines.join('\\n'));
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  const lines = out.trim().split('\n')
  assert.equal(lines.length, DECLINES.length * 2)
  DECLINES.forEach((d, i) => {
    assert.equal(lines[i * 2], 'astify ' + d.reason, d.sql)
    assert.equal(lines[i * 2 + 1], 'parse ' + d.reason, d.sql)
  })
})

for (const d of DECLINES) {
  test(`C1 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
