import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D1 alter-rename-form proofs (corpus ids memory/memory_alter_change.sql#12/15/21/24,
// memory/memory_alter_index.sql#31/33/35/39, memory/memory_alter_index_error.sql#21/24,
// memory/memory_alter_multi.sql#6). The grammar rules ALTER_RENAME_COLUMN (pegjs/mysql.pegjs:2210)
// and ALTER_RENAME_INDEX (:2166) add:
//   RENAME COLUMN old TO new   → {action, type, resource:'column', keyword:'column', old_column, prefix:'to', column}
//   RENAME INDEX|KEY old TO new → {action, type, resource:'index', keyword, old_index, prefix:'to', index}
// The COLUMN names are column_ref (bare or backtick here; qualified and COLLATE forms keep
// declining) and record select column entries in text order; the INDEX names are `ident` strings
// with no column entries. MySQL 8.4 accepts every positive below (zz_parser_chk session
// 2026-12-29, ALTERs executed on scratch tables; the error-table variants like RENAME INDEX nope
// are runtime 1176s of syntactically valid SQL).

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
  { sql: 'ALTER TABLE mch RENAME COLUMN code_n TO code_r', tl: ['alter::null::mch'], cl: ['select::null::code_n', 'select::null::code_r'] },
  { sql: 'ALTER TABLE mr RENAME COLUMN a TO a2, RENAME COLUMN c TO c2', tl: ['alter::null::mr'], cl: ['select::null::a', 'select::null::a2', 'select::null::c', 'select::null::c2'] },
  { sql: 'ALTER TABLE ix RENAME INDEX cn_a TO cn_a_new', tl: ['alter::null::ix'], cl: [] },
  { sql: 'ALTER TABLE ix RENAME KEY cn_a_new TO cn_a2', tl: ['alter::null::ix'], cl: [] },
  { sql: 'ALTER TABLE rc RENAME INDEX ub TO ub_new', tl: ['alter::null::rc'], cl: [] },
  { sql: 'ALTER TABLE ie RENAME KEY ia TO ib', tl: ['alter::null::ie'], cl: [] },
  { sql: 'ALTER TABLE t RENAME COLUMN `key` TO `k2`', tl: ['alter::null::t'], cl: ['select::null::key', 'select::null::k2'] },
  { sql: 'ALTER TABLE t RENAME INDEX `a` TO b', tl: ['alter::null::t'], cl: [] },
  { sql: 'ALTER TABLE db1.t RENAME COLUMN a TO b', tl: ['alter::db1::t'], cl: ['select::null::a', 'select::null::b'] },
]

for (const pin of PINS) {
  test(`alter rename: ${pin.sql}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('RENAME COLUMN keeps the grammar action key order', () => {
  const ast = parser.astify('ALTER TABLE t RENAME COLUMN a TO b', opts) as {
    expr: Array<Record<string, unknown>>
  }
  assert.deepStrictEqual(Object.keys(ast.expr[0]), ['action', 'type', 'resource', 'keyword', 'old_column', 'prefix', 'column'])
  assert.equal(ast.expr[0].prefix, 'to')
  assert.deepStrictEqual(ast.expr[0].old_column, { type: 'column_ref', table: null, column: 'a', collate: null })
  assert.deepStrictEqual(ast.expr[0].column, { type: 'column_ref', table: null, column: 'b', collate: null })
})

test('RENAME INDEX keeps resource index for the KEY synonym', () => {
  const idx = parser.astify('ALTER TABLE t RENAME INDEX a TO b', opts) as { expr: Array<Record<string, unknown>> }
  assert.deepStrictEqual(Object.keys(idx.expr[0]), ['action', 'type', 'resource', 'keyword', 'old_index', 'prefix', 'index'])
  assert.equal(idx.expr[0].keyword, 'index')
  assert.equal(idx.expr[0].resource, 'index')
  const key = parser.astify('ALTER TABLE t RENAME KEY a TO b', opts) as { expr: Array<Record<string, unknown>> }
  assert.equal(key.expr[0].keyword, 'key')
  assert.equal(key.expr[0].resource, 'index')
})

test('multi-action ALTER ends in RENAME COLUMN', () => {
  const sql = 'ALTER TABLE mu ADD COLUMN c INT NOT NULL DEFAULT 3, ADD INDEX ic (c), DROP INDEX kb, RENAME COLUMN a TO a2'
  assertMatchesPeggy(sql)
  assertBytesMatchPeggy(sql)
  const ast = parser.astify(sql, opts) as { expr: Array<Record<string, unknown>> }
  assert.equal(ast.expr.length, 4)
  assert.equal(ast.expr[3].action, 'rename')
  assert.equal(ast.expr[3].resource, 'column')
  const p = parser.parse(sql, opts) as { tableList: string[], columnList: string[] }
  assert.deepStrictEqual(p.tableList, ['alter::null::mu'])
  // The `ADD COLUMN` keyword contributes its own select entry (grammar ALTER_ADD_COLUMN adds it
  // when the COLUMN word is present), then the RENAME COLUMN pair follows.
  assert.deepStrictEqual(p.columnList, [
    'select::null::c', 'create::null::c', 'select::null::COLUMN', 'select::null::a', 'select::null::a2',
  ])
})

test('WP-D1 rename positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify([...PINS.map(pin => pin.sql), 'ALTER TABLE t RENAME TO t2', 'ALTER TABLE t RENAME COLUMN a TO b, RENAME INDEX x TO y'])}) {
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

// Pinned declines: qualified column_ref sides are unmodeled (Peggy accepts `a.b`, MySQL 8.4
// rejects); a COLLATE suffix is unmodeled; single/double-quoted INDEX names reach only Peggy's
// ident (quoted_ident) and MySQL rejects the single-quoted form.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'ALTER TABLE t RENAME COLUMN a.b TO c', reason: 'rename-column-qualified' },
  { sql: 'ALTER TABLE t RENAME COLUMN a TO b.c', reason: 'rename-column-qualified' },
  { sql: 'ALTER TABLE t RENAME COLUMN a TO b COLLATE x', reason: 'trailing-token' },
  { sql: 'ALTER TABLE t RENAME COLUMN a AS b', reason: 'alter-rename-form' },
  { sql: 'ALTER TABLE t RENAME COLUMN x', reason: 'alter-rename-form' },
  { sql: "ALTER TABLE t RENAME INDEX 'a' TO b", reason: 'identifier' },
  { sql: 'ALTER TABLE t RENAME INDEX a.b TO c', reason: 'rename-index-qualified' },
  { sql: 'ALTER TABLE t RENAME KEY ia AS ib', reason: 'alter-rename-form' },
  { sql: 'ALTER TABLE t RENAME COLUMN SELECT TO x', reason: 'reserved-word' },
]

test('WP-D1 rename declines fall back with the pinned reason', () => {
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
  test(`WP-D1 rename decline keeps Peggy's result or error: ${d.sql.slice(0, 50)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('WP-D1 rename malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('ALTER TABLE t RENAME COLUMN a TO')
  assertMatchesPeggy('ALTER TABLE t RENAME COLUMN')
  assertMatchesPeggy('ALTER TABLE t RENAME INDEX a TO')
  assertMatchesPeggy('ALTER TABLE t RENAME KEY ia')
  assertMatchesPeggy('ALTER TABLE t RENAME COLUMN "a" TO b')
})
