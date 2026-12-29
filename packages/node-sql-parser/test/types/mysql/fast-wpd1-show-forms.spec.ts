import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D1 show-form proofs (corpus ids ddl/show_create_database.sql#13–19, ddl/show_error.sql#3,
// ddl/show_index.sql#2–6, ddl/show_warnings.sql#1). The grammar show_stmt branches (read-only
// reference, pegjs/mysql.pegjs:2878/2957/2946) add:
//   SHOW {INDEX | INDEXES | KEYS} FROM [db.]tbl [{FROM | IN} db]   → {type, keyword, from}
//   SHOW CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] name           → {type, keyword, suffix, if_not_exists, database}
//   SHOW {WARNINGS | ERRORS}                                       → {type, keyword, limit}
// KEYS maps onto keyword 'indexes'; the second FROM/IN replaces the table's db, and no LIKE/WHERE
// tail exists on the INDEX branch. MySQL 8.4 accepts every positive below (zz_parser_chk session
// 2026-12-29; SHOW INDEX forms ran on a real users table, SHOW WARNINGS/ERRORS ran clean).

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

// Key-order proof: JSON.stringify of the whole release result equals the whole Peggy result.
function assertBytesMatchPeggy(sql: string): void {
  assert.equal(JSON.stringify(parser.astify(sql, opts)), JSON.stringify(peggy.astify(sql, opts)), sql)
  assert.equal(JSON.stringify(parser.parse(sql, opts)), JSON.stringify(peggy.parse(sql, opts)), sql)
}

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

const PINS: Pin[] = [
  { sql: 'SHOW CREATE DATABASE test_scd_default', tl: [], cl: [] },
  { sql: 'SHOW CREATE SCHEMA test_scd_default', tl: [], cl: [] },
  { sql: 'SHOW CREATE DATABASE IF NOT EXISTS test_scd_default', tl: [], cl: [] },
  { sql: 'SHOW CREATE DATABASE select', tl: [], cl: [] },
  { sql: 'SHOW INDEX FROM show_idx_probe', tl: [], cl: [] },
  { sql: 'SHOW INDEXES FROM show_idx_probe', tl: [], cl: [] },
  { sql: 'SHOW KEYS FROM show_idx_probe FROM _dynamodb', tl: [], cl: [] },
  { sql: 'SHOW INDEX FROM show_idx_probe IN _dynamodb', tl: [], cl: [] },
  { sql: 'SHOW INDEX FROM _dynamodb.no_such_table_for_show', tl: [], cl: [] },
  { sql: 'SHOW INDEX FROM `show_idx_probe`', tl: [], cl: [] },
  { sql: 'SHOW WARNINGS', tl: [], cl: [] },
  { sql: 'SHOW ERRORS', tl: [], cl: [] },
]

for (const pin of PINS) {
  test(`show form: ${pin.sql}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('SHOW CREATE DATABASE keeps the grammar key order and explicit undefined', () => {
  const bare = parser.astify('SHOW CREATE DATABASE db1', opts) as Record<string, unknown>
  const oracleBare = peggy.astify('SHOW CREATE DATABASE db1', opts) as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(bare), Object.keys(oracleBare))
  assert.deepStrictEqual(Object.keys(bare), ['type', 'keyword', 'suffix', 'if_not_exists', 'database'])
  assert.equal(bare.database, 'db1')
  assert.equal(bare.suffix, 'database')
  // Absent IF NOT EXISTS is an explicit undefined value, as the grammar action writes it.
  assert.ok('if_not_exists' in bare, 'if_not_exists key present')
  assert.equal(bare.if_not_exists, undefined)
  const withIf = parser.astify('SHOW CREATE SCHEMA IF NOT EXISTS db1', opts) as Record<string, unknown>
  const oracleWith = peggy.astify('SHOW CREATE SCHEMA IF NOT EXISTS db1', opts) as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(withIf), Object.keys(oracleWith))
  assert.equal(withIf.keyword, 'create')
  assert.equal(withIf.suffix, 'schema')
  assert.equal(withIf.if_not_exists, 'IF NOT EXISTS')
})

test('SHOW INDEX family maps the keyword and merges the second db', () => {
  const idx = parser.astify('SHOW INDEX FROM t', opts) as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(idx), ['type', 'keyword', 'from'])
  assert.equal(idx.keyword, 'index')
  assert.deepStrictEqual(idx.from, [{ db: null, table: 't', as: null }])
  assert.equal((parser.astify('SHOW INDEXES FROM t', opts) as Record<string, unknown>).keyword, 'indexes')
  assert.equal((parser.astify('SHOW KEYS FROM t', opts) as Record<string, unknown>).keyword, 'indexes')
  // The second FROM/IN replaces the table's db, so one entry keeps one db value.
  assert.deepStrictEqual((parser.astify('SHOW INDEX FROM db1.t FROM db2', opts) as Record<string, unknown>).from, [{ db: 'db2', table: 't', as: null }])
  assert.deepStrictEqual((parser.astify('SHOW KEYS FROM db1.t IN db2', opts) as Record<string, unknown>).from, [{ db: 'db2', table: 't', as: null }])
  const warn = parser.astify('SHOW WARNINGS', opts) as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(warn), ['type', 'keyword', 'limit'])
  assert.equal(warn.keyword, 'warnings')
  assert.equal(warn.limit, null)
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('WP-D1 show positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify([...PINS.map(pin => pin.sql), 'SHOW COLUMNS FROM users', 'SHOW CREATE TABLE users'])}) {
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

// Pinned declines: the INDEX branch has no LIKE/WHERE tail and one plain table only; the DATABASE
// name is a bare word (quoted names are accepted by Peggy but rejected by MySQL 8.4); a LIMIT after
// WARNINGS is unmodeled; DUAL keeps its table_base decline.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SHOW FULL INDEX FROM t', reason: 'show-form' },
  { sql: 'SHOW INDEXES', reason: 'show-form' },
  { sql: 'SHOW INDEX FROM t x', reason: 'trailing-token' },
  { sql: 'SHOW INDEX FROM t, u', reason: 'trailing-token' },
  { sql: 'SHOW KEYS FROM DUAL', reason: 'dual-prefix' },
  { sql: 'SHOW INDEX FROM `constructor`', reason: 'prototype-name' },
  { sql: 'SHOW CREATE DATABASE `x`', reason: 'show-db-name' },
  { sql: 'SHOW CREATE DATABASE 5', reason: 'show-db-name' },
  { sql: 'SHOW CREATE DATABASE IF NOT', reason: 'show-if-not-exists' },
  { sql: "SHOW CREATE DATABASE x LIKE 'y'", reason: 'trailing-token' },
  { sql: 'SHOW CREATE DATABASE x IN y', reason: 'trailing-token' },
  { sql: 'SHOW WARNINGS LIMIT 1', reason: 'show-limit' },
  { sql: 'SHOW ERRORS LIMIT 10', reason: 'show-limit' },
]

test('WP-D1 show near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`WP-D1 show decline keeps Peggy's result or error: ${d.sql.slice(0, 50)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// Malformed variants keep the exact Peggy error through the fallback.
test('WP-D1 show malformed forms throw Peggy errors', () => {
  assertMatchesPeggy("SHOW INDEX FROM t LIKE 'p'")
  assertMatchesPeggy('SHOW CREATE DATABASE x')
  assertMatchesPeggy('SHOW CREATE SCHEMA')
  assertMatchesPeggy('SHOW INDEX FROM')
})
