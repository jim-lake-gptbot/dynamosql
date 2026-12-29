import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C3b B13/B14 (reserved-word): WITH inside a derived table, and a join group whose
// members are derived tables (`... NATURAL JOIN ((SELECT ...) dx JOIN (SELECT ...) dy ON dx.x2 =
// dy.y2)`).
//   B13: table_base's derived alternative reaches select_stmt, whose nake rule takes the
//   with_clause prefix, so the derived body may start with WITH. The body chain is read through the
//   shared seed engine stopping at the `)`; only a single-branch body whose CTEs add no column
//   entries is modeled (a body with its own entries would need the outer list as its starting list,
//   which is unpinned), and the CTE names leak into the outer alias map like the top-level route.
//   B14: collectTables already adds a group's derived members' inner names in its derived-first pass
//   (before the plain names), and the member aliases never rewrite a qualifier, so a group head or
//   operand may now be a derived table. A too-greedy parenthesis run landing on the inner SELECT/
//   VALUES verb backtracks like the PEG's LPAREN+.
// MySQL 8.4 accepts every pinned positive (zz_parser_chk session 2026-12-28).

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

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

const PINS: Pin[] = [
  {
    sql: 'SELECT a FROM (WITH c AS (SELECT 1 AS a) SELECT a FROM c) d',
    tl: ['select::null::c'],
    cl: ['select::null::a'],
  },
  {
    // The CTE names stay visible and the derived alias keeps its own entries.
    sql: 'SELECT a FROM (WITH c AS (SELECT 1 AS a) SELECT a FROM c) d, uu WHERE uu.a = d.a',
    tl: ['select::null::c', 'select::null::uu'],
    cl: ['select::null::a', 'select::uu::a', 'select::d::a'],
  },
  {
    // Group of derived members behind a NATURAL JOIN: inner names first in FROM order, then the
    // plain head, and the member aliases keep their qualifiers.
    sql: 'SELECT x1 FROM tt NATURAL JOIN ((SELECT id AS x1, a AS x2 FROM uu) dx JOIN (SELECT id AS y1, b AS y2 FROM vv) dy ON dx.x2 = dy.y2)',
    tl: ['select::null::uu', 'select::null::vv', 'select::null::tt'],
    cl: ['select::null::x1', 'select::null::id', 'select::null::a', 'select::null::b', 'select::dx::x2', 'select::dy::y2'],
  },
  {
    // The simplest group-with-derived-member: a plain head aliased and one derived member.
    sql: 'SELECT * FROM (uu x JOIN (SELECT 1 m FROM ww) w ON 1)',
    tl: ['select::null::ww', 'select::null::uu'],
    cl: ['select::null::(.*)'],
  },
]

for (const pin of PINS) {
  test(`derived WITH and group derived members: ${pin.sql.slice(0, 58)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// The derived body keeps `with` on its select node and parentheses on the wrapper.
test('derived WITH node shape', () => {
  const ast = parser.astify('SELECT a FROM (WITH c AS (SELECT 1 AS a) SELECT a FROM c) d', opts) as unknown as {
    from: Array<{ expr: { ast: { with: Array<{ name: { value: string } }>, type: string }, parentheses?: boolean }, as: string }>
  }
  assert.equal(ast.from[0].expr.ast.type, 'select')
  assert.equal(ast.from[0].expr.ast.with[0].name.value, 'c')
  assert.equal(ast.from[0].expr.parentheses, true)
  assert.equal(ast.from[0].as, 'd')
})

test('B13/B14 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: a CTE body that registers column entries, a folded `((WITH ...))`, a WITH in a
// JOIN operand (not the list head), a VALUES member, and a group that is given an alias (Peggy
// throws there).
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT a FROM (WITH c AS (SELECT x FROM t) SELECT a FROM c) d', reason: 'derived-with-entries' },
  { sql: 'SELECT a FROM ((WITH c AS (SELECT 1 a) SELECT a FROM c)) d', reason: 'derived-not-select' },
  { sql: 'SELECT * FROM uu JOIN (WITH c AS (SELECT 1 a) SELECT a FROM c) d ON 1', reason: 'table-ref' },
  { sql: 'SELECT * FROM (LATERAL (SELECT 1) x JOIN uu ON 1)', reason: 'derived-not-select' },
]

test('B13/B14 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B13/B14 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// The group node never takes an alias (Peggy throws), and a missing WITH list declines (both pinned
// through the error-parity route).
test('B13/B14 malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('SELECT * FROM (uu JOIN (SELECT 1 m FROM ww) w ON 1) y')
  assertMatchesPeggy('SELECT a FROM (WITH c AS (SELECT 1 AS a) SELECT a FROM c')
})
