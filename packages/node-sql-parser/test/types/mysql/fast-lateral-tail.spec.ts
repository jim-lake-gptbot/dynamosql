import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B7 (lateral-not-last, 1 corpus id): a comma LATERAL item may be followed by more
// comma LATERAL items. The pre-2g1 guard allowed exactly `plain, LATERAL` and required the item to
// be last; table_base takes each list member through the same optional-LATERAL alternative, and
// the collectTables derived-first pass already orders the names (each LATERAL's inner tables in
// FROM order, then the plain head), so the tail is modeled while a JOIN, a plain table or a
// non-uppercase LATERAL still declines. Corpus repro: join/lateral.sql#21 (two LATERAL items
// chained through la.ta). MySQL 8.4 accepts every pinned positive.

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
    // lateral.sql#21: t1, then two chained LATERAL items (lb correlated to la).
    sql: 'SELECT t1.id AS t1_id, la.t2_x AS la_x, lb.label AS lb_label FROM mem_lateral.t1, LATERAL (SELECT t2.x AS t2_x, t2.a AS ta FROM mem_lateral.t2 WHERE t2.a = t1.a) la, LATERAL (SELECT t3.label AS label FROM mem_lateral.t3 WHERE t3.a = la.ta) lb ORDER BY t1_id, la_x, lb_label',
    tl: ['select::mem_lateral::t2', 'select::mem_lateral::t3', 'select::mem_lateral::t1'],
    cl: ['select::t1::id', 'select::la::t2_x', 'select::lb::label', 'select::t2::x', 'select::t2::a',
      'select::t1::a', 'select::t3::label', 'select::t3::a', 'select::la::ta', 'select::null::t1_id',
      'select::null::la_x', 'select::null::lb_label'],
  },
  {
    // Reduced two-LATERAL shape: inner names lead in FROM order, head plain table last.
    sql: 'SELECT t.a AS ta, lb.b AS lb FROM t, LATERAL (SELECT u.x AS a FROM u WHERE u.x = t.a) la, LATERAL (SELECT v.y AS b FROM v WHERE v.y = la.a) lb',
    tl: ['select::null::u', 'select::null::v', 'select::null::t'],
    cl: ['select::t::a', 'select::lb::b', 'select::u::x', 'select::v::y', 'select::la::a'],
  },
  {
    // Three LATERAL items.
    sql: 'SELECT a, b, c FROM t, LATERAL (SELECT x AS a FROM u) la, LATERAL (SELECT y AS b FROM v) lb, LATERAL (SELECT z AS c FROM w) lc',
    tl: ['select::null::u', 'select::null::v', 'select::null::w', 'select::null::t'],
    cl: ['select::null::a', 'select::null::b', 'select::null::c', 'select::null::x', 'select::null::y', 'select::null::z'],
  },
  {
    // A second LATERAL with its column alias list (also exercises the B4 count-free list).
    sql: 'SELECT la.c, lb.d FROM t, LATERAL (SELECT u.x AS q FROM u) la(c), LATERAL (SELECT v.y AS r FROM v WHERE v.y = la.c) lb(d)',
    tl: ['select::null::u', 'select::null::v', 'select::null::t'],
    cl: ['select::la::c', 'select::lb::d', 'select::u::x', 'select::v::y'],
  },
  {
    // WP-C1: a joined head is a plain item with a join key, so the LATERAL may follow it
    // (join/join_forms.sql#39 shape reduced). The inner names still lead the plain names.
    sql: 'SELECT a FROM t JOIN u ON 1, LATERAL (SELECT x AS a FROM v) la',
    tl: ['select::null::v', 'select::null::t', 'select::null::u'],
    cl: ['select::null::a', 'select::null::x'],
  },
]

for (const pin of PINS) {
  test(`comma LATERAL tail: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// The LATERAL items keep prefix before the alias keys, as the grammar places it.
test('each LATERAL item keeps the prefix key', () => {
  const ast = parser.astify('SELECT a, b FROM t, LATERAL (SELECT x AS a FROM u) la, LATERAL (SELECT y AS b FROM v) lb', opts) as unknown as {
    from: Array<{ prefix?: string, as: string }>
  }
  assert.equal(ast.from[1].prefix, 'LATERAL')
  assert.equal(ast.from[2].prefix, 'LATERAL')
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B7 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: the tail must stay all-LATERAL. A JOIN, a plain item, or a lowercase lateral
// keeps declining at the same reasons as before. The joined-head form (was lateral-comma) moved
// to the pins with WP-C1.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT a FROM t, LATERAL (SELECT x AS a FROM u) la JOIN v ON 1', reason: 'lateral-not-last' },
  { sql: 'SELECT a FROM t, LATERAL (SELECT x AS a FROM u) la, v', reason: 'lateral-not-last' },
  { sql: 'SELECT a FROM t, LATERAL (SELECT x AS a FROM u) la, LATERAL (SELECT y FROM v) lb, (SELECT 1 AS z FROM w) m', reason: 'lateral-not-last' },
  { sql: 'SELECT a FROM t, lateral (SELECT x AS a FROM u) la, LATERAL (SELECT y FROM v) lb', reason: 'lateral-case' },
]

test('B7 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B7 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
