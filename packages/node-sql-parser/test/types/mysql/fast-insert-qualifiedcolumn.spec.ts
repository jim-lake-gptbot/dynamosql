import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-A A3: an INSERT/REPLACE assignment or ODKU value may qualify a column with the
// target table name (`t.col`, the existing-row reference MySQL 8.4 takes next to the `AS new`
// row alias). The five corpus shapes (insert/on_duplicate_alias.sql#7/#11/#13/#15 and
// memory/memory_insert_column_ref.sql#12) are pinned here; foreign and three-part qualifiers
// keep declining to Peggy.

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

const PINS: Array<{ sql: string, tl: string[], cl: string[] }> = [
  {
    sql: "INSERT INTO odku_alias (id, c, s) VALUES (1, 7, 'z') AS new ON DUPLICATE KEY UPDATE s = new.s, c = odku_alias.c + new.c",
    tl: ['insert::null::odku_alias'],
    cl: ['select::new::s', 'select::odku_alias::c', 'select::new::c', 'insert::odku_alias::id',
      'insert::odku_alias::c', 'insert::odku_alias::s'],
  },
  {
    sql: "INSERT INTO odku_alias (id, c, s) VALUES (2, 4, 'x') AS new ON DUPLICATE KEY UPDATE c = odku_alias.c * 100",
    tl: ['insert::null::odku_alias'],
    cl: ['select::odku_alias::c', 'insert::odku_alias::id', 'insert::odku_alias::c', 'insert::odku_alias::s'],
  },
  {
    sql: "INSERT INTO odku_alias (id, c, s) VALUES (2, 4, 'x') AS new ON DUPLICATE KEY UPDATE c = new.c * 10, s = CONCAT(odku_alias.s, new.s)",
    tl: ['insert::null::odku_alias'],
    cl: ['select::new::c', 'select::odku_alias::s', 'select::new::s', 'insert::odku_alias::id',
      'insert::odku_alias::c', 'insert::odku_alias::s'],
  },
  {
    sql: "INSERT INTO odku_alias (id, c, s) VALUES (3, 1, 'p'), (3, 2, 'q') AS new ON DUPLICATE KEY UPDATE c = odku_alias.c + new.c",
    tl: ['insert::null::odku_alias'],
    cl: ['select::odku_alias::c', 'select::new::c', 'insert::odku_alias::id', 'insert::odku_alias::c',
      'insert::odku_alias::s'],
  },
  {
    sql: 'INSERT INTO colref SET b = colref.a + 1, a = 2',
    tl: ['insert::null::colref'],
    cl: ['select::colref::a', 'insert::colref::(.*)'],
  },
  {
    // VALUES() call mixed with a table-qualified reference in the same tail.
    sql: 'INSERT INTO t (id, c) VALUES (1, 2) ON DUPLICATE KEY UPDATE c = t.c + VALUES(c)',
    tl: ['insert::null::t'],
    cl: ['select::t::c', 'select::null::c', 'insert::t::id', 'insert::t::c'],
  },
  {
    sql: 'INSERT INTO t (id, c) VALUES (1, 2) AS new ON DUPLICATE KEY UPDATE c = new.c, id = t.id + new.c',
    tl: ['insert::null::t'],
    cl: ['select::new::c', 'select::t::id', 'insert::t::id', 'insert::t::c'],
  },
  {
    sql: 'INSERT INTO t SET b = t.a + 1, a = 2',
    tl: ['insert::null::t'],
    cl: ['select::t::a', 'insert::t::(.*)'],
  },
  {
    sql: 'REPLACE INTO t SET a = t.b',
    tl: ['insert::null::t'],
    cl: ['select::t::b', 'insert::t::(.*)'],
  },
  {
    // A quoted target name keeps the raw (unquoted) qualifier match.
    sql: 'INSERT INTO `my t` SET a = `my t`.b',
    tl: ['insert::null::my t'],
    cl: ['select::my t::b', 'insert::my t::(.*)'],
  },
]

for (const pin of PINS) {
  test(`insert qualified target column: ${pin.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('A3 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Near-miss declines: foreign and three-part qualifiers are not modeled and keep declining. The
// first two are forms Peggy still ACCEPTS (a grammar leniency MySQL answers at execution), the
// last two are forms Peggy REJECTS with a syntax error; all keep release parity either way.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = othertable.b', reason: 'qualified-column' },
  // A three-part db.tbl.col reference is MySQL-valid but stays on the Peggy route.
  { sql: 'INSERT INTO db.t SET a = db.t.b', reason: 'qualified-column' },
  { sql: 'INSERT INTO t (a) VALUES (t.c)', reason: 'value-column-ref' },
  { sql: 'INSERT INTO t SET a = t.b WHERE 1', reason: 'trailing-token' },
]

test('A3 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`A3 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
