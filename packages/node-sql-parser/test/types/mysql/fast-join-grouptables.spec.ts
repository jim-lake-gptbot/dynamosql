import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-A A1: a derived table nested inside a parenthesized JOIN group must reach the
// parse tableList, in Peggy's order (every derived table's inner names lead, in FROM order, then
// the plain names in FROM order). The corpus repro is join/join_group_outer.sql#76; the minimal
// three-table shape and its near-misses (LEFT JOIN, ungrouped, group at the list head, nested
// group, union and VALUES sources inside the group) are pinned here against the oracle.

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

// Ground truth from the Peggy build: tableList leads with the group-nested derived table's inner
// name, then the plain tables in FROM order.
const PINS: Pin[] = [
  {
    sql: 'SELECT 1 FROM ta RIGHT JOIN (tb JOIN (SELECT c FROM tc) AS dc ON tb.id = dc.id) ON ta.id = tb.id',
    tl: ['select::null::tc', 'select::null::ta', 'select::null::tb'],
    cl: ['select::null::c', 'select::tb::id', 'select::dc::id', 'select::ta::id'],
  },
  {
    sql: 'SELECT 1 FROM ta LEFT JOIN (tb JOIN (SELECT c FROM tc) AS dc ON tb.id = dc.id) ON ta.id = tb.id',
    tl: ['select::null::tc', 'select::null::ta', 'select::null::tb'],
    cl: ['select::null::c', 'select::tb::id', 'select::dc::id', 'select::ta::id'],
  },
  {
    sql: 'SELECT 1 FROM ta INNER JOIN (tb JOIN (SELECT c FROM tc) AS dc ON tb.id = dc.id) ON ta.id = tb.id',
    tl: ['select::null::tc', 'select::null::ta', 'select::null::tb'],
    cl: ['select::null::c', 'select::tb::id', 'select::dc::id', 'select::ta::id'],
  },
  {
    // The corpus repro shape with its column list.
    sql: 'SELECT ta.rid AS a_rid, dc.rid AS c_rid, tb.rid AS b_rid FROM ta RIGHT JOIN (tb JOIN (SELECT rid, id, z FROM tc) AS dc ON tb.id = dc.id) ON ta.id = tb.id ORDER BY tb.rid, dc.rid, ta.rid',
    tl: ['select::null::tc', 'select::null::ta', 'select::null::tb'],
    cl: ['select::ta::rid', 'select::dc::rid', 'select::tb::rid', 'select::null::rid', 'select::null::id',
      'select::null::z', 'select::tb::id', 'select::dc::id', 'select::ta::id'],
  },
  {
    sql: 'SELECT 1 FROM (tb JOIN (SELECT c FROM tc) AS dc ON tb.id = dc.id) JOIN ta ON ta.id = tb.id',
    tl: ['select::null::tc', 'select::null::tb', 'select::null::ta'],
    cl: ['select::null::c', 'select::tb::id', 'select::dc::id', 'select::ta::id'],
  },
  {
    sql: 'SELECT 1 FROM ta JOIN ((tb JOIN (SELECT c FROM tc) d ON tb.x = d.x) JOIN te ON tb.id = te.id) ON ta.id = te.id',
    tl: ['select::null::tc', 'select::null::ta', 'select::null::tb', 'select::null::te'],
    cl: ['select::null::c', 'select::tb::x', 'select::d::x', 'select::tb::id', 'select::te::id', 'select::ta::id'],
  },
  {
    // The group sits in the leading group's trailing joins.
    sql: 'SELECT 1 FROM (a JOIN b ON a.i = b.i) JOIN (tb JOIN (SELECT c FROM tc) d ON tb.x = d.x) ON a.i = tb.x',
    tl: ['select::null::tc', 'select::null::a', 'select::null::b', 'select::null::tb'],
    cl: ['select::a::i', 'select::b::i', 'select::null::c', 'select::tb::x', 'select::d::x'],
  },
  {
    sql: 'SELECT 1 FROM zz, ta JOIN (tb JOIN (SELECT c FROM tc) AS dc ON tb.id = dc.id) ON ta.id = tb.id',
    tl: ['select::null::tc', 'select::null::zz', 'select::null::ta', 'select::null::tb'],
    cl: ['select::null::c', 'select::tb::id', 'select::dc::id', 'select::ta::id'],
  },
  {
    sql: 'SELECT 1 FROM ta JOIN (tb JOIN (SELECT c FROM tc UNION SELECT c FROM td) AS dc ON tb.id = dc.id) ON ta.id = tb.id',
    tl: ['select::null::tc', 'select::null::td', 'select::null::ta', 'select::null::tb'],
    cl: ['select::null::c', 'select::tb::id', 'select::dc::id', 'select::ta::id'],
  },
  {
    // A VALUES source contributes no table name.
    sql: 'SELECT 1 FROM ta JOIN (tb JOIN (VALUES ROW(1), ROW(2)) AS dc ON tb.id = dc.column_1) ON ta.id = tb.id',
    tl: ['select::null::ta', 'select::null::tb'],
    cl: ['select::tb::id', 'select::dc::column_1', 'select::ta::id'],
  },
  {
    // A leading derived table plus a derived member of a join group.
    sql: 'SELECT 1 FROM (SELECT c0 FROM t0) h JOIN (tb JOIN (SELECT c FROM tc) AS dc ON tb.id = dc.id) ON h.c0 = tb.id',
    tl: ['select::null::t0', 'select::null::tc', 'select::null::tb'],
    cl: ['select::null::c0', 'select::null::c', 'select::tb::id', 'select::dc::id', 'select::h::c0'],
  },
]

for (const pin of PINS) {
  test(`group-nested derived tableList: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// Ungrouped near-miss: the plain RIGHT JOIN operand keeps its existing order.
test('ungrouped RIGHT JOIN with a derived operand keeps derived-first order', () => {
  const sql = 'SELECT 1 FROM ta RIGHT JOIN (SELECT c FROM tc) AS dc ON ta.id = dc.id'
  assertMatchesPeggy(sql)
  const p = parser.parse(sql, opts) as { tableList: string[] }
  assert.deepStrictEqual(p.tableList, ['select::null::tc', 'select::null::ta'])
})

// Near-miss rejections: the unpinned group-nested derived forms keep declining to Peggy, and the
// error text stays Peggy's.
test('unpinned group-nested derived shapes decline to Peggy with its error', () => {
  assertMatchesPeggy('SELECT 1 FROM ta JOIN (tb JOIN (SELECT c FROM tc) d ON tb.x = d.x, (SELECT e FROM tf) g ON 1 = 1) ON ta.x = tb.x')
  assertMatchesPeggy('SELECT 1 FROM ta JOIN ((tb JOIN (SELECT c FROM tc) d ON tb.x = d.x) JOIN (SELECT e FROM tf) g ON g.e = d.c ON ...) ON ta.x = tb.x')
})
