import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D2 index-column / primary-key proofs (corpus ids memory/memory_create_valid.sql#10–11,
// memory/memory_lob_json.sql#17 and #22). The table-level KEY / UNIQUE KEY / PRIMARY KEY column
// list reads cte_idx_column_definition → index_key_part_list → column_idx_ref
// (pegjs/mysql.pegjs:3519): a column with an optional `(N)` prefix. The node keeps the key order
// type, column, suffix, order_by with NO table or collate keys, and the suffix text is the
// grammar action's `(${parseInt(digits)})` — so `b(010)` writes suffix "(10)". The prefix adds no
// columnList entries (verified against the corpus outputs). MySQL 8.4 accepts every positive below
// (zz_parser_chk session 2026-12-29).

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

const PINS: Array<{ sql: string, cl: string[] }> = [
  {
    sql: 'CREATE TEMPORARY TABLE cv_ok_blob_key (id INT PRIMARY KEY, b BLOB, KEY k (b(10)))',
    cl: ['select::null::id', 'create::null::id', 'select::null::b', 'create::null::b'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE lob_key (id INT PRIMARY KEY, b BLOB, t TEXT, KEY k_b (b(10)), KEY k_t (t(5)))',
    cl: ['select::null::id', 'create::null::id', 'select::null::b', 'create::null::b', 'select::null::t', 'create::null::t'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE cv_ok_text_pk (a TEXT, PRIMARY KEY (a(10)))',
    cl: ['select::null::a', 'create::null::a'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE lob_pk_text (a TEXT, PRIMARY KEY (a(10)))',
    cl: ['select::null::a', 'create::null::a'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE wpd2_pref_norm (b BLOB, t TEXT, KEY k2 (b(010), t(3)))',
    cl: ['select::null::b', 'create::null::b', 'select::null::t', 'create::null::t'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE wpd2_unique_pref (b BLOB, t TEXT, UNIQUE KEY uk (b(5), t(2)))',
    cl: ['select::null::b', 'create::null::b', 'select::null::t', 'create::null::t'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE wpd2_mix (b BLOB, t TEXT, KEY k (b(10), t))',
    cl: ['select::null::b', 'create::null::b', 'select::null::t', 'create::null::t'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE wpd2_zero (b BLOB, KEY k (b(0)))',
    cl: ['select::null::b', 'create::null::b'],
  },
  {
    sql: 'CREATE TEMPORARY TABLE wpd2_big (b BLOB, KEY k (b(4294967295)))',
    cl: ['select::null::b', 'create::null::b'],
  },
  {
    sql: 'CREATE TABLE wpd2_pk_sized (a VARCHAR(50), b INT, PRIMARY KEY (a(10), b))',
    cl: ['select::null::a', 'create::null::a', 'select::null::b', 'create::null::b'],
  },
]

for (const pin of PINS) {
  test(`index prefix: ${pin.sql}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, ['create::null::' + pin.sql.match(/TABLE (?:IF NOT EXISTS )?(\S+)/)?.[1]], pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('index prefix node has exactly the column_idx_ref keys and normalized suffix', () => {
  const ast = parser.astify('CREATE TABLE t (b BLOB, KEY k (b(010)))', opts) as {
    create_definitions: Array<{ definition?: Array<Record<string, unknown>> }>
  }
  const oracle = peggy.astify('CREATE TABLE t (b BLOB, KEY k (b(010)))', opts) as {
    create_definitions: Array<{ definition?: Array<Record<string, unknown>> }>
  }
  const part = ast.create_definitions[1].definition[0]
  const ref = oracle.create_definitions[1].definition[0]
  assert.deepStrictEqual(Object.keys(part), Object.keys(ref))
  assert.deepStrictEqual(Object.keys(part), ['type', 'column', 'suffix', 'order_by'])
  assert.equal(part.suffix, '(10)')
  assert.equal(part.order_by, null)
  assert.ok(!('table' in part) && !('collate' in part))
  // No prefix keeps the old shape with no suffix key at all.
  const plain = (parser.astify('CREATE TABLE t (b BLOB, KEY k (b))', opts) as {
    create_definitions: Array<{ definition?: Array<Record<string, unknown>> }>
  }).create_definitions[1].definition[0]
  assert.ok(!('suffix' in plain))
})

test('WP-D2 index-prefix positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines. DESC/ASC after a key part is MySQL-accepted but unmodeled (the grammar keeps the
// raw-case text, and CREATE TABLE lists do not carry an order today) — the list stays on Peggy.
// The functional key part `((a+1))` is unmodeled. b(1.5), b(1 0), b() and b(-10) are also REJECTED
// by Peggy's grammar, so those pins exercise the exact Peggy error through the fallback. A (N)
// prefix in CREATE INDEX keeps its index-prefix-length decline (no corpus ids need it).
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'CREATE TABLE t (b BLOB, KEY k (b(10) DESC))', reason: 'index-column' },
  { sql: 'CREATE TABLE t (b BLOB, KEY k (b(10) asc))', reason: 'index-column' },
  { sql: 'CREATE TABLE t (a INT, KEY k ((a+1)))', reason: 'identifier' },
  { sql: 'CREATE TABLE t (b BLOB, KEY k (b(1.5)))', reason: 'index-prefix-length' },
  { sql: 'CREATE TABLE t (b BLOB, KEY k (b(1 0)))', reason: 'index-prefix-length' },
  { sql: 'CREATE TABLE t (b BLOB, KEY k (b()))', reason: 'index-prefix-length' },
  { sql: 'CREATE TABLE t (b BLOB, KEY k (b(-10)))', reason: 'index-prefix-length' },
  { sql: 'CREATE TABLE t (a TEXT, PRIMARY KEY (a(10) DESC))', reason: 'primary-key' },
  { sql: 'CREATE INDEX ix ON t (b(10))', reason: 'index-prefix-length' },
]

test('WP-D2 index-prefix near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`WP-D2 index-prefix decline keeps Peggy's result or error: ${d.sql.slice(0, 52)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
