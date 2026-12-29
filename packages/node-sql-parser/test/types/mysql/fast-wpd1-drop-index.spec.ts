import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D1 drop-kind proofs (corpus ids memory/memory_alter_index.sql#28, memory/memory_btree_index_error.sql#21/22,
// memory/memory_tx_implicit_commit.sql#40, memory/memory_tx_implicit_commit_temp.sql#28,
// memory/memory_unique_error.sql#10). The grammar drop_stmt INDEX branch (pegjs/mysql.pegjs:1477)
// reads `DROP INDEX <column_ref> ON <table_name> [ALGORITHM/LOCK]` and builds
// {type:'drop', keyword:'index', name, table, options}; it adds nothing to tableList, and the
// column_ref records one select column entry. MySQL 8.4 accepts the plain and qualified forms
// (zz_parser_chk session 2026-12-29; DROP INDEX executed on scratch tables — the corpus variants
// like DROP INDEX ue_missing are runtime 1091s of syntactically valid SQL).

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

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

const PINS: Pin[] = [
  { sql: 'DROP INDEX ic ON ix', tl: [], cl: ['select::null::ic'] },
  { sql: 'DROP INDEX bte_n_c ON bte_n', tl: [], cl: ['select::null::bte_n_c'] },
  { sql: 'DROP INDEX `ix_name` ON `tbl`', tl: [], cl: ['select::null::ix_name'] },
  { sql: 'DROP INDEX idx_name ON mydb.users', tl: [], cl: ['select::null::idx_name'] },
]

for (const pin of PINS) {
  test(`drop index: ${pin.sql}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('DROP INDEX keeps the grammar key order', () => {
  const ast = parser.astify('DROP INDEX ic ON ix', opts) as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(ast), ['type', 'keyword', 'name', 'table', 'options'])
  assert.deepStrictEqual(ast.name, { type: 'column_ref', table: null, column: 'ic', collate: null })
  assert.deepStrictEqual(ast.table, { db: null, table: 'ix' })
  assert.equal(ast.options, null)
  const qualified = parser.astify('DROP INDEX idx ON db1.t1', opts) as { table: Record<string, unknown> }
  assert.deepStrictEqual(qualified.table, { db: 'db1', table: 't1' })
})

test('WP-D1 drop index positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify([...PINS.map(pin => pin.sql), 'DROP TABLE t', 'DROP DATABASE d'])}) {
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

// Pinned declines: the drop_index_opt (ALGORITHM/LOCK) tail, the qualified index name (Peggy's
// column_ref accepts `a.b`, MySQL 8.4 rejects it) and TEMPORARY (Peggy errors, so this is the
// error-parity route) stay on the grammar.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'DROP INDEX idx ON users ALGORITHM = INPLACE', reason: 'trailing-token' },
  { sql: 'DROP INDEX idx ON users LOCK = NONE', reason: 'trailing-token' },
  { sql: 'DROP INDEX a.b ON t', reason: 'drop-index-qualified' },
]

test('WP-D1 drop index declines fall back with the pinned reason', () => {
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
  test(`WP-D1 drop decline keeps Peggy's result: ${d.sql.slice(0, 46)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('WP-D1 drop malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('DROP TEMPORARY INDEX x ON t')
  assertMatchesPeggy('DROP INDEX ic ON')
  assertMatchesPeggy('DROP INDEX ic ix')
  assertMatchesPeggy('DROP INDEX ic ON a.b.c')
  assertMatchesPeggy('DROP INDEX ic')
})
