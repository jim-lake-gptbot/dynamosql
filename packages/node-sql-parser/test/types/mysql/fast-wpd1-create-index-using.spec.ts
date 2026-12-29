import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D1 column-list-end proofs (corpus ids ddl/show_create.sql#2, ddl/show_index.sql#2,
// memory/memory_enum_key_error.sql#9, setup/setup_mvcc.sql#24/28/33). The create_definition rules
// create_index_definition (pegjs/mysql.pegjs:2337), create_constraint_unique (:2398) and
// create_constraint_primary (:2380) take an index_options run after the column list; the only
// modeled option member is index_type (`USING BTREE | USING HASH`, repeated as often as it
// appears), stored in `index_options` as a list — NOT in `index_type`, which the grammar fills
// only for the pre-list position. The index columns contribute no columnList entries. MySQL 8.4
// accepts every positive below (zz_parser_chk session 2026-12-29, CREATE TABLE executed, including
// the ENGINE=MEMORY HASH/BTREE variants and the ENUM unique-BTREE shape from the corpus).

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
  {
    sql: 'CREATE TEMPORARY TABLE show_idx_probe (id INT NOT NULL, a VARCHAR(5), b INT, PRIMARY KEY (id), UNIQUE KEY ua (a) USING HASH, KEY kb (b) USING BTREE) ENGINE=MEMORY',
    tl: ['create::null::show_idx_probe'],
    cl: ['select::null::id', 'create::null::id', 'select::null::a', 'create::null::a', 'select::null::b', 'create::null::b'],
  },
  {
    sql: "CREATE TEMPORARY TABLE tb (id INT PRIMARY KEY, e ENUM('x','y') NOT NULL, UNIQUE KEY uq_b (e) USING BTREE)",
    tl: ['create::null::tb'],
    cl: ['select::null::id', 'create::null::id', 'select::null::e', 'create::null::e'],
  },
  { sql: 'CREATE TABLE ct (a INT, KEY k (a) USING BTREE)', tl: ['create::null::ct'], cl: ['select::null::a', 'create::null::a'] },
  { sql: 'CREATE TABLE ct (id INT, PRIMARY KEY (id) USING HASH)', tl: ['create::null::ct'], cl: ['select::null::id', 'create::null::id'] },
  { sql: 'CREATE TABLE ct (a INT, UNIQUE (a) USING HASH)', tl: ['create::null::ct'], cl: ['select::null::a', 'create::null::a'] },
  { sql: 'CREATE TABLE ct (a INT, KEY k (a) USING BTREE USING HASH)', tl: ['create::null::ct'], cl: ['select::null::a', 'create::null::a'] },
  { sql: 'CREATE TABLE ct (a INT, KEY k (a) USING BTREE, a2 INT)', tl: ['create::null::ct'], cl: ['select::null::a', 'create::null::a', 'select::null::a2', 'create::null::a2'] },
]

for (const pin of PINS) {
  test(`index USING option: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('USING lands in index_options, not index_type', () => {
  const ast = parser.astify('CREATE TABLE ct (a INT, KEY k (a) USING BTREE)', opts) as {
    create_definitions: Array<Record<string, unknown>>
  }
  const idx = ast.create_definitions[1]
  assert.deepStrictEqual(Object.keys(idx), ['index', 'definition', 'keyword', 'index_type', 'resource', 'index_options'])
  assert.equal(idx.index_type, null)
  assert.deepStrictEqual(idx.index_options, [{ keyword: 'using', type: 'btree' }])
  const run = parser.astify('CREATE TABLE ct (a INT, KEY k (a) USING BTREE USING HASH)', opts) as {
    create_definitions: Array<{ index_options: unknown[] }>
  }
  assert.deepStrictEqual(run.create_definitions[1].index_options, [{ keyword: 'using', type: 'btree' }, { keyword: 'using', type: 'hash' }])
  const uniq = parser.astify('CREATE TABLE ct (a INT, UNIQUE KEY u (a) USING HASH)', opts) as {
    create_definitions: Array<Record<string, unknown>>
  }
  assert.deepStrictEqual(Object.keys(uniq.create_definitions[1]), ['constraint', 'definition', 'constraint_type', 'keyword', 'index_type', 'index', 'resource', 'index_options'])
  assert.equal(uniq.create_definitions[1].index_options === null, false)
})

test('WP-D1 index USING positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify([...PINS.map(pin => pin.sql)])}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); }
        catch (e) { bad.push(api + ' ' + sql.slice(0, 40) + ' (' + e.name + ' ' + (e.reason ?? '') + ')'); }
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

// Pinned declines: the other index_option members (KEY_BLOCK_SIZE, VISIBLE, WITH PARSER, COMMENT)
// and the pre-list USING position stay unmodeled; Peggy accepts each, MySQL 8.4 accepts them too,
// so the fallback output must stay equal.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'CREATE TABLE ct (a INT, KEY k (a) USING BTREE KEY_BLOCK_SIZE 8)', reason: 'column-list-end' },
  { sql: 'CREATE TABLE ct (a INT, KEY k (a) VISIBLE)', reason: 'column-list-end' },
  { sql: 'CREATE TABLE ct (id INT, PRIMARY KEY (id) USING HASH KEY_BLOCK_SIZE 2)', reason: 'column-list-end' },
  { sql: 'CREATE TABLE ct (a INT, KEY USING HASH (a))', reason: 'reserved-word' },
]

test('WP-D1 index USING declines fall back with the pinned reason', () => {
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
  test(`WP-D1 index decline keeps Peggy's result: ${d.sql.slice(0, 52)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('WP-D1 index malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('CREATE TABLE ct (a INT, KEY k (a) USING)')
  assertMatchesPeggy('CREATE TABLE ct (a INT, KEY k (a) USING x)')
  assertMatchesPeggy('CREATE TABLE ct (a INT, KEY k (a) USING HASH COLLATE x)')
})
