import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C3b B4 (exists-follow): a NOT EXISTS operand at the end of a UNION branch, with the
// lock tail after the chain (`... WHERE NOT EXISTS (SELECT 1 FROM tt WHERE uu.id = tt.id) UNION ALL
// SELECT b FROM vv FOR SHARE`). Two narrow extensions: set-op words are legal follows of a subquery
// operand (SUBQUERY_FOLLOW_WORDS — the WHERE reader stops there and the chain reads the UNION), and
// a chain branch's subquery lists now merge per branch: the branch's inner names sit between its
// derived and plain names (chainTableList over each branch's `subTables`), which is the order
// Peggy's one global set takes, and subquery alias keys carry into later branches through the
// chain-level map. The parenthesized-operand union route and derived bodies keep declining their
// subqueries. MySQL 8.4 accepts every pinned positive (zz_parser_chk session 2026-12-28).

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
    sql: 'SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt WHERE uu.id = tt.id) UNION ALL SELECT b FROM vv FOR SHARE',
    tl: ['select::null::tt', 'select::null::uu', 'select::null::vv'],
    cl: ['select::null::a', 'select::uu::id', 'select::tt::id', 'select::null::b'],
  },
  {
    sql: 'SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt WHERE uu.id = tt.id) UNION SELECT b FROM vv UNION SELECT id FROM ww',
    tl: ['select::null::tt', 'select::null::uu', 'select::null::vv', 'select::null::ww'],
    cl: ['select::null::a', 'select::uu::id', 'select::tt::id', 'select::null::b', 'select::null::id'],
  },
  {
    // Bare EXISTS and a quantified operand also stop cleanly at the set-op word.
    sql: 'SELECT a FROM uu WHERE EXISTS (SELECT 1 FROM tt) UNION ALL SELECT b FROM vv',
    tl: ['select::null::tt', 'select::null::uu', 'select::null::vv'],
    cl: ['select::null::a', 'select::null::b'],
  },
  {
    sql: 'SELECT a FROM uu WHERE a = (SELECT MAX(id) FROM tt) UNION SELECT b FROM vv',
    tl: ['select::null::tt', 'select::null::uu', 'select::null::vv'],
    cl: ['select::null::a', 'select::null::id', 'select::null::b'],
  },
  {
    // A second operand in the same branch merges in parse order.
    sql: 'SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt) AND a IN (SELECT 1 FROM ww) UNION SELECT b FROM vv',
    tl: ['select::null::tt', 'select::null::ww', 'select::null::uu', 'select::null::vv'],
    cl: ['select::null::a', 'select::null::b'],
  },
  {
    // A subquery in the LAST branch merges in its own branch slot.
    sql: 'SELECT a FROM uu UNION ALL SELECT b FROM ww WHERE NOT EXISTS (SELECT 1 FROM tt)',
    tl: ['select::null::uu', 'select::null::tt', 'select::null::ww'],
    cl: ['select::null::a', 'select::null::b'],
  },
]

for (const pin of PINS) {
  test(`union branch subquery: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

test('B4 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: a lock clause INSIDE the operand before the set op is not a follow word; the
// parenthesized-operand routes keep their blanket subquery declines.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt) FOR SHARE UNION ALL SELECT b FROM vv', reason: 'exists-follow' },
  { sql: 'SELECT * FROM (SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt)) UNION SELECT b FROM vv', reason: 'subquery-derived' },
  { sql: '(SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt)) UNION SELECT b FROM vv', reason: 'union-subquery' },
]

test('B4 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B4 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('B4 malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt) UNION ALL SELECT b FROM vv FOR')
  assertMatchesPeggy('SELECT a FROM uu WHERE NOT EXISTS (SELECT 1 FROM tt) UNION')
})
