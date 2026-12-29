import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D2 CTAS chain (table-ref ×3, create-paren-trailing ×1), derived-inner-from ×1 and the
// SUBSTRING ... FROM unexpected-token ×3 proofs.
//  - CTAS tail: create_table_stmt reads `qe:set_op_stmt?` (pegjs/mysql.pegjs:1133), so a
//    parenthesized head and a UNION tail after the `)` are the plain statement chain; the CTAS
//    query_expr is byte-equal to the standalone statement AST (checked against the oracle). The
//    create route now runs the shared set-op engine (parseSetOpChainAt) instead of the single
//    paren-only reader.
//  - derived-inner-from: a derived body's FROM is now also accepted as a flat join CHAIN of plain
//    un-aliased tables (select.ts, WP-D2 note); snapshot and merged entries match Peggy
//    (ctas_types/join_nullability.sql#69). Aliased/comma/derived-member bodies keep declining.
//  - substring_func_clause (grammar :5820): `SUBSTRING(str FROM pos [FOR len])` — name is the fixed
//    lowercase origin 'substring', separator is ' FROM ' or the [FROM, FOR] origin pair; the
//    comma form keeps the generic node. Speculative reader rolls back cleanly for comma forms.
// MySQL 8.4 accepted every positive form (zz_parser_chk session 2026-12-29, with cs1/cs2 tables).

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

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

function assertBytesMatchPeggy(sql: string): void {
  assert.equal(JSON.stringify(parser.astify(sql, opts)), JSON.stringify(peggy.astify(sql, opts)), sql)
  assert.equal(JSON.stringify(parser.parse(sql, opts)), JSON.stringify(peggy.parse(sql, opts)), sql)
}

// The three table-ref corpus ids and the create-paren one, verbatim.
const U158 = 'CREATE TEMPORARY TABLE t_u1 AS (SELECT id, n FROM s1 UNION SELECT id, m FROM s2) UNION SELECT id, id FROM s3'
const U162 = 'CREATE TEMPORARY TABLE t_u3 AS (SELECT id AS x, v AS y, dt AS z FROM s1 UNION SELECT m, v, dt FROM s2) UNION ALL SELECT NULL, d, NULL FROM s3'
const U166 = 'CREATE TEMPORARY TABLE t_u4 AS (SELECT id AS x, d AS y FROM s1 UNION SELECT m, d FROM s2) UNION SELECT u, NULL FROM s3 ORDER BY x DESC LIMIT 3'
const P51 = 'CREATE TEMPORARY TABLE t_s11 AS (SELECT id AS x FROM s1 ORDER BY id LIMIT 2) UNION ALL (SELECT m FROM s2 ORDER BY m LIMIT 1) ORDER BY x LIMIT 2'
const DERIV69 = 'CREATE TEMPORARY TABLE t_jn_deriv_inner_left AS SELECT d.k AS d_k, d.dx AS d_x, d.dyn AS d_dyn, d.dyn + 1 AS d_dyn_plus, tc.z AS c_z, IFNULL(d.dyn, 0) AS d_dyn_ifnull FROM (SELECT ta.id AS k, ta.x AS dx, tb.yn AS dyn FROM ta LEFT JOIN tb ON ta.id = tb.id) AS d RIGHT JOIN tc ON d.k = tc.id'

const FN12 = [
  'CREATE TEMPORARY TABLE t_fn_substr AS SELECT',
  '  SUBSTRING(s, 1, 1) AS ss_s, SUBSTRING(sn, 1, 1) AS ss_sn, SUBSTRING(s, nn, 1) AS ss_nn,',
  "  SUBSTRING(s, 0, 1) AS ss_zero, SUBSTRING(s, 10, 1) AS ss_out, SUBSTR(s, 2) AS sub_s,",
  "  MID(s, 1, 1) AS mid_s, MID(sn, 1, 1) AS mid_sn, SUBSTRING(s FROM 1 FOR 1) AS ss_from,",
  '  SUBSTRING(s FROM sn FOR 1) AS ss_from_sn, SUBSTRING_INDEX(s, \'b\', 1) AS si_s,',
  '  LEFT(s, 2) AS l_s, LEFT(s, nn) AS l_nn, LEFT(s, -1) AS l_neg, LEFT(sn, 1) AS l_sn,',
  '  RIGHT(s, -1) AS r_neg, RIGHT(sn, 1) AS r_sn',
  'FROM src',
].join('\n')

const SF72 = [
  'CREATE TEMPORARY TABLE t_str_substr_from AS SELECT',
  "  SUBSTRING('abcdef' FROM 2) AS a_f2, SUBSTRING('abcdef' FROM 2 FOR 3) AS a_f23, SUBSTRING('abcdef' FROM -3) AS a_fneg, SUBSTRING('abcdef' FROM -3 FOR 2) AS a_fneg2,",
  "  SUBSTRING('abcdef' FROM 0) AS a_f0, SUBSTRING('abcdef' FROM 2 FOR 0) AS a_f20, SUBSTRING('abcdef' FROM 2 FOR -1) AS a_f2n, SUBSTRING('abcdef' FROM 2 FOR 100) AS a_f2100,",
  "  SUBSTRING('abcdef' FROM 1.5) AS a_fd, SUBSTRING('abcdef' FROM 2 FOR 2.5) AS a_fd2, SUBSTRING(NULL FROM 1) AS a_fn, SUBSTRING('abc' FROM NULL) AS a_fn2, SUBSTRING('abc' FROM 1 FOR NULL) AS a_fn3,",
  "  SUBSTRING(12345 FROM 2) AS a_fi, SUBSTRING(12.50 FROM 2 FOR 2) AS a_fdec",
].join('\n')

const SF76 = [
  'CREATE TEMPORARY TABLE t_str_substr_from_col AS SELECT',
  '  SUBSTRING(s FROM 2) AS a_f2, SUBSTRING(s FROM i) AS a_fi, SUBSTRING(s FROM 2 FOR i) AS a_f2i, SUBSTRING(s FROM 2 FOR 3) AS a_f23, SUBSTRING(s FROM n FOR n) AS a_fnn,',
  '  SUBSTRING(sn FROM 2) AS a_fg, SUBSTRING(c FROM 2 FOR 2) AS a_fc, SUBSTRING(t FROM 2) AS a_ft, SUBSTRING(i FROM 1) AS a_fint, SUBSTRING(d FROM 2) AS a_fd',
  'FROM src_str',
].join('\n')

const PINS: Array<{ sql: string, tl: string[], cl: string[] }> = [
  { sql: U158, tl: ['select::null::s1', 'select::null::s2', 'select::null::s3', 'create::null::t_u1'], cl: ['select::null::id', 'select::null::n', 'select::null::m'] },
  { sql: U162, tl: ['select::null::s1', 'select::null::s2', 'select::null::s3', 'create::null::t_u3'], cl: ['select::null::id', 'select::null::v', 'select::null::dt', 'select::null::m', 'select::null::d'] },
  { sql: U166, tl: ['select::null::s1', 'select::null::s2', 'select::null::s3', 'create::null::t_u4'], cl: ['select::null::id', 'select::null::d', 'select::null::m', 'select::null::u', 'select::null::x'] },
  { sql: P51, tl: ['select::null::s1', 'select::null::s2', 'create::null::t_s11'], cl: ['select::null::id', 'select::null::m', 'select::null::x'] },
  {
    sql: DERIV69,
    tl: ['select::null::ta', 'select::null::tb', 'select::null::tc', 'create::null::t_jn_deriv_inner_left'],
    cl: ['select::d::k', 'select::d::dx', 'select::d::dyn', 'select::tc::z', 'select::ta::id', 'select::ta::x', 'select::tb::yn', 'select::tb::id', 'select::tc::id'],
  },
  { sql: FN12, tl: ['select::null::src', 'create::null::t_fn_substr'], cl: ['select::null::s', 'select::null::sn', 'select::null::nn'] },
  { sql: SF72, tl: ['create::null::t_str_substr_from'], cl: [] },
  { sql: SF76, tl: ['select::null::src_str', 'create::null::t_str_substr_from_col'], cl: ['select::null::s', 'select::null::i', 'select::null::n', 'select::null::sn', 'select::null::c', 'select::null::t', 'select::null::d'] },
  // The comma form keeps its generic node (regression).
  { sql: 'CREATE TABLE t (a INT)', tl: ['create::null::t'], cl: ['select::null::a', 'create::null::a'] },
  // Lowercase input keeps the canonical 'substring' node name; SUBSTR has no FROM form (Peggy
  // errors, so it stays in the DECLINES list).
  { sql: 'SELECT SUBSTRING(s FROM 1 FOR 2) AS x, SUBSTRING(s FROM 1) AS y, SUBSTRING(s, 1, 2) AS z, substring(s from 1) AS v FROM t', tl: ['select::null::t'], cl: ['select::null::s'] },
  // Fixture-backed shapes.
  { sql: 'CREATE TABLE ctas_chain AS (SELECT id FROM users UNION SELECT id FROM users) UNION SELECT id FROM users', tl: ['select::null::users', 'create::null::ctas_chain'], cl: ['select::null::id'] },
  { sql: 'CREATE TABLE ctas_chain2 AS (SELECT id AS x FROM users ORDER BY id LIMIT 2) UNION ALL (SELECT id AS x FROM users ORDER BY id LIMIT 1) ORDER BY x LIMIT 2', tl: ['select::null::users', 'create::null::ctas_chain2'], cl: ['select::null::id', 'select::null::x'] },
  { sql: 'CREATE TABLE ctas_paren2 AS (SELECT id FROM users)', tl: ['select::null::users', 'create::null::ctas_paren2'], cl: ['select::null::id'] },
  { sql: 'CREATE TABLE substr_cols AS SELECT SUBSTRING(name FROM 2) AS f, SUBSTRING(name, 1, 2) AS g, SUBSTRING(name FROM 1 FOR 2) AS h FROM users', tl: ['select::null::users', 'create::null::substr_cols'], cl: ['select::null::name'] },
  // The plain select equivalents (engine regression).
  { sql: '(SELECT id FROM s1 UNION SELECT id FROM s2) UNION SELECT id FROM s3', tl: ['select::null::s1', 'select::null::s2', 'select::null::s3'], cl: ['select::null::id'] },
  { sql: 'SELECT a FROM (SELECT x1 FROM j1 JOIN j2 ON j1.id = j2.id) d', tl: ['select::null::j1', 'select::null::j2'], cl: ['select::null::a', 'select::null::x1', 'select::j1::id', 'select::j2::id'] },
  // Parenthesized operands on both sides of the UNION (was create-paren-trailing before WP-D2).
  { sql: 'CREATE TABLE t AS (SELECT a FROM u ORDER BY a) UNION (SELECT b FROM v)', tl: ['select::null::u', 'select::null::v', 'create::null::t'], cl: ['select::null::a', 'select::null::b'] },
]

for (const pin of PINS) {
  test(`wpd2 ctas/substring: ${pin.sql.replace(/\s+/g, ' ').slice(0, 58)}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('substring FROM node keeps the fixed lowercase name and separator forms', () => {
  const noFor = parser.astify('SELECT SUBSTRING(s FROM 1) AS x', opts) as { columns: Array<{ expr: Record<string, unknown> }> }
  const node = noFor.columns[0].expr
  assert.deepStrictEqual(Object.keys(node), ['type', 'name', 'args', 'over', 'separator'])
  assert.deepStrictEqual(node.name, { name: [{ type: 'origin', value: 'substring' }] })
  assert.equal(node.separator, ' FROM ')
  const withFor = parser.astify('SELECT SUBSTRING(s FROM 1 FOR 2) AS x', opts) as unknown as { columns: Array<{ expr: { separator: unknown } }> }
  assert.deepStrictEqual(withFor.columns[0].expr.separator, [{ type: 'origin', value: 'FROM' }, { type: 'origin', value: 'FOR' }])
  const comma = parser.astify('SELECT SUBSTRING(s, 1, 2) AS x', opts) as { columns: Array<{ expr: Record<string, unknown> }> }
  assert.deepStrictEqual(comma.columns[0].expr.name, { name: [{ type: 'default', value: 'SUBSTRING' }] })
  assert.ok(!('separator' in comma.columns[0].expr))
})

test('WP-D2 ctas/substring positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify(PINS.map(pin => pin.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); }
        catch (e) { bad.push(api + ' ' + sql.slice(0, 50) + ' (' + e.name + ' ' + (e.reason ?? '') + ')'); }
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

// Pinned declines:
//  - CTAS chains that the engine declines for list reasons keep their reasons (derived bodies with
//    a JOIN inside a UNION chain member, subqueries inside a branch, comma FROM lists in a derived
//    body, aliased derived join members).
//  - `SUBSTRING(s FOR 1)` and incomplete FROM runs are also Peggy ERRORS (grammar needs FROM) —
//    pinned through the fallback; lowercase `substring(... FROM ...)` parses the same node.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'CREATE TABLE t AS SELECT a FROM (SELECT x FROM (SELECT 1 AS x) y JOIN z ON y.x = z.x) d', reason: 'derived-inner-from' },
  { sql: 'CREATE TABLE t AS SELECT a FROM (SELECT x FROM j1, j2) d', reason: 'derived-inner-from' },
  { sql: 'CREATE TABLE t AS SELECT a FROM (SELECT x FROM j1 x1 JOIN j2 ON x1.id = j2.id) d', reason: 'derived-inner-from' },
  { sql: 'SELECT SUBSTRING(s FOR 1) AS x FROM t', reason: 'unexpected-token' },
  { sql: 'SELECT SUBSTR(s FROM 1) AS x FROM t', reason: 'unexpected-token' },
  { sql: 'SELECT SUBSTRING(s FROM) AS x FROM t', reason: 'unexpected-token' },
  { sql: 'SELECT SUBSTRING(s FROM 1 FOR) AS x FROM t', reason: 'unexpected-token' },
  { sql: 'SELECT SUBSTRING(s FROM 1, 2) AS x FROM t', reason: 'unexpected-token' },
]

test('WP-D2 ctas/substring near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`wpd2 ctas/substring decline keeps Peggy's result or error: ${d.sql.slice(0, 52)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
