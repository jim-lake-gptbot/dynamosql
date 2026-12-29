import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B6 (json-table-context, 2 corpus ids): JSON_TABLE inside a derived body, a scalar
// `= (SELECT ...)` operand, or an IN operand joins the fast path. A JSON_TABLE item contributes no
// tableList name (it is a call, not a table), so the derived snapshot and the operand merge stay
// empty for it; only the plain-table alias and join keys of the derived-inner-from guard had to
// treat it as derived-like. JOIN-operand and CREATE-paren contexts keep declining. Corpus repros:
// select/json_table.sql#28-29. MySQL 8.4 accepts every pinned positive.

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
    // json_table.sql#28: JSON_TABLE inside a derived body that also has an ORDER BY.
    sql: "SELECT x.v FROM (SELECT v FROM JSON_TABLE('[3,1,2]', '$[*]' COLUMNS (v INT PATH '$')) t ORDER BY v) x",
    tl: [],
    cl: ['select::x::v', 'select::null::v'],
  },
  {
    // json_table.sql#29: JSON_TABLE inside a scalar `= (SELECT ...)` operand.
    sql: "SELECT 1 AS a FROM (SELECT 1) x WHERE 3 = (SELECT MAX(v) FROM JSON_TABLE('[3,1,2]', '$[*]' COLUMNS (v INT PATH '$')) t)",
    tl: [],
    cl: ['select::null::v'],
  },
  {
    // IN operand route: the outer table is the only name.
    sql: "SELECT 1 FROM t WHERE 3 IN (SELECT v FROM JSON_TABLE('[3,1,2]', '$[*]' COLUMNS (v INT PATH '$')) t)",
    tl: ['select::null::t'],
    cl: ['select::null::v'],
  },
  {
    // Derived body plus an outer JOIN through it.
    sql: "SELECT x.v FROM (SELECT v FROM JSON_TABLE('[3,1,2]', '$[*]' COLUMNS (v INT PATH '$')) t) x JOIN ta ON x.v = ta.id",
    tl: ['select::null::ta'],
    cl: ['select::x::v', 'select::null::v', 'select::ta::id'],
  },
]

for (const pin of PINS) {
  test(`JSON_TABLE context: ${pin.sql.slice(7, 55)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B6 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: the JOIN-operand body (its list merge is unpinned) and a UNION branch keep
// declining, and both still reach Peggy's acceptance/error unchanged.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: "SELECT v FROM t1 JOIN (SELECT v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) t) d ON 1", reason: 'json-table-context' },
  { sql: "SELECT v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) t UNION ALL SELECT w FROM tw", reason: 'union-json-table' },
]

test('B6 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B6 decline form keeps Peggy's result or error: ${d.sql.slice(7, 55)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
