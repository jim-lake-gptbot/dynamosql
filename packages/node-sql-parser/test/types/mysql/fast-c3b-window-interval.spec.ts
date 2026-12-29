import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C3b B3 (window): an INTERVAL frame bound. window_frame_bound takes an interval_expr
// followed by PRECEDING/FOLLOWING and spreads the interval node with a `suffix: {type: 'origin',
// value: <UPPER direction>}`; window_frame_start allows only PRECEDING for the single bound. The
// fast path pins the plain-integer-number form (`RANGE BETWEEN INTERVAL 1 DAY PRECEDING AND CURRENT
// ROW`); a non-numeric interval value (column, parenthesized `INTERVAL (`, string) keeps declining,
// and the unit set is the same INTERVAL_UNITS subset as the expression INTERVAL reader uses. MySQL
// 8.4 accepts every pinned positive (zz_parser_chk session 2026-12-28).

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
    sql: 'SELECT MAX(v) OVER (ORDER BY dt RANGE BETWEEN INTERVAL 1 DAY PRECEDING AND CURRENT ROW) FROM uu',
    tl: ['select::null::uu'],
    cl: ['select::null::v', 'select::null::dt'],
  },
  { sql: 'SELECT MAX(v) OVER (RANGE INTERVAL 1 DAY PRECEDING) FROM uu', tl: ['select::null::uu'], cl: ['select::null::v'] },
  {
    sql: 'SELECT MAX(v) OVER (ROWS BETWEEN INTERVAL 1 DAY PRECEDING AND INTERVAL 2 DAY FOLLOWING) FROM uu',
    tl: ['select::null::uu'],
    cl: ['select::null::v'],
  },
  {
    sql: 'SELECT MAX(v) OVER (RANGE BETWEEN UNBOUNDED PRECEDING AND INTERVAL 1 MONTH FOLLOWING) FROM uu',
    tl: ['select::null::uu'],
    cl: ['select::null::v'],
  },
]

for (const pin of PINS) {
  test(`interval frame bound: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// The bound node is the interval spread plus the uppercase origin suffix, and the unit is stored
// lowercase as Peggy stores it.
test('interval bound keeps the suffix and lowercase unit', () => {
  const ast = parser.astify('SELECT MAX(v) OVER (RANGE INTERVAL 2 Day PRECEDING) FROM t', opts) as unknown as {
    columns: Array<{ expr: { over: { as_window_specification: { window_specification: { window_frame_clause: { type: string, expr: { type: string, unit: string, expr: { type: string, value: number }, suffix: { type: string, value: string } } } } } } } }>
  }
  const frame = ast.columns[0].expr.over.as_window_specification.window_specification.window_frame_clause
  assert.equal(frame.type, 'range')
  assert.equal(frame.expr.type, 'interval')
  assert.equal(frame.expr.unit, 'day')
  assert.equal(frame.expr.expr.type, 'number')
  assert.equal(frame.expr.expr.value, 2)
  assert.deepStrictEqual(frame.expr.suffix, { type: 'origin', value: 'PRECEDING' })
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B3 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: only a plain number value is modeled; the paren form reads as the INTERVAL
// function and GROUPS has no model at all.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT MAX(v) OVER (RANGE INTERVAL a DAY PRECEDING) FROM uu', reason: 'window' },
  { sql: 'SELECT MAX(v) OVER (RANGE INTERVAL (1) DAY PRECEDING) FROM uu', reason: 'window' },
  { sql: 'SELECT MAX(v) OVER (GROUPS INTERVAL 1 DAY PRECEDING) FROM uu', reason: 'window' },
  { sql: 'SELECT MAX(v) OVER (RANGE INTERVAL 1 SELECTS PRECEDING) FROM uu', reason: 'window' },
]

test('B3 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B3 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// Malformed variants keep the error parity through the fallback.
test('B3 malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('SELECT MAX(v) OVER (RANGE INTERVAL 1 DAY) FROM uu')
  assertMatchesPeggy('SELECT MAX(v) OVER (RANGE BETWEEN INTERVAL 1 DAY PRECEDING) FROM uu')
})
