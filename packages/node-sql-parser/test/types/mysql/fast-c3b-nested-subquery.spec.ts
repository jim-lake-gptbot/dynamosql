import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C3b B15 (subquery-nested): a subquery operand inside another subquery operand
// (`WHERE id IN (SELECT id FROM vv WHERE a > ALL (SELECT id FROM ww))`). The operand reader already
// incremented subqueryDepth for its inner parser; the blanket nested-operand decline is replaced by
// the same per-level merges: the body select keeps its nested names in subqueryTables (innermost
// registers first), the non-chain operand merge passes them through collectTables (they sit before
// the body's plain FROM names), and the body's nested alias keys fold into the operand alias map
// with the same conflict decline. The operand-body derived-table decline (subquery-derived) and the
// paren-first and not-select guards stay at every depth. MySQL 8.4 accepts every pinned positive
// (zz_parser_chk session 2026-12-28).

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
    sql: 'SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE a > ALL (SELECT id FROM ww))',
    tl: ['select::null::ww', 'select::null::vv', 'select::null::uu'],
    cl: ['select::null::id', 'select::null::a'],
  },
  {
    sql: 'SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE id IN (SELECT id FROM ww))',
    tl: ['select::null::ww', 'select::null::vv', 'select::null::uu'],
    cl: ['select::null::id'],
  },
  {
    // Three levels, with an alias inside.
    sql: 'SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE id IN (SELECT q FROM ww w2 WHERE w2.id > ALL (SELECT 1)))',
    tl: ['select::null::ww', 'select::null::vv', 'select::null::uu'],
    cl: ['select::null::id', 'select::null::q', 'select::ww::id'],
  },
  {
    // EXISTS inside IN (both operand kinds at the second depth).
    sql: 'SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE NOT EXISTS (SELECT 1 FROM ww WHERE ww.id = vv.id))',
    tl: ['select::null::ww', 'select::null::vv', 'select::null::uu'],
    cl: ['select::null::id', 'select::ww::id', 'select::vv::id'],
  },
  {
    // Scalar subquery inside a quantified operand.
    sql: 'SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE a > ALL (SELECT MAX(q) FROM ww WHERE ww.b < uu.c))',
    tl: ['select::null::ww', 'select::null::vv', 'select::null::uu'],
    cl: ['select::null::id', 'select::null::a', 'select::null::q', 'select::ww::b', 'select::uu::c'],
  },
]

for (const pin of PINS) {
  test(`nested subquery operand: ${pin.sql.slice(0, 58)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

test('B15 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: a WITH-prefixed nested body stays at the operand verb decline (the seed route is
// pinned for the derived and statement positions only); a doubled inner parenthesis is not a SELECT
// verb at the operand position. Derived-table and second-operand guards keep their declines at
// every depth (pinned in the sibling specs).
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT id FROM uu WHERE id IN (WITH c AS (SELECT 1 a) SELECT a FROM c)', reason: 'reserved-word' },
  { sql: 'SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE a > ALL ((SELECT 1)))', reason: 'subquery-not-select' },
]

test('B15 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B15 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('B15 malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE a > ALL (SELECT id FROM ww')
  assertMatchesPeggy('SELECT id FROM uu WHERE id IN (SELECT id FROM vv WHERE a > ALL SELECT id FROM ww)')
})
