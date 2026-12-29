import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser, BUNDLE_PATH as PEGGY_BUNDLE } from './peggy-oracle.mjs';

// WP-D2 alter-action / alter-default-form proofs (corpus ids memory/memory_alter_add.sql#38/#40,
// memory/memory_alter_add_error.sql#17, memory/memory_alter_table_opts.sql#10, and
// memory/memory_alter_default.sql#5/#19). Grammar references:
//  - ALTER_ADD_COLUMN (mysql.pegjs:2062) has two COMMA alter_validation alternatives BEFORE the
//    plain ones; alter_validation (:2113) is `WITH | WITHOUT VALIDATION`, stored uppercase. A
//    matched item carries `validation` between `suffix` and `type` and adds NO select::null::COLUMN
//    entry — that entry is only a PEG backtracking side effect of the failing validation attempts
//    on plain items (verified: #38 has no COLUMN entry, a plain ADD does).
//  - ALTER_CONVERT_CHARSET (:2003): `CONVERT TO (CHARACTER SET | CHARSET) value [COLLATE value]`,
//    node {action,keyword,resource,type,charset,[collate]}; charset values are mysql_charset_value
//    plus the bare DEFAULT; COLLATE only adds its key when present.
//  - ALTER_COLUMN_DEFAULT (:1967): the COLUMN word is OPTIONAL (`keyword` stays 'column'); the
//    default value is the full expr (bare literals parse), while SET VISIBLE/INVISIBLE comes from
//    ALTER_COLUMN_VISIBILITY (:1954) and keeps requiring the COLUMN word.
// MySQL 8.4 accepted every positive below (zz_parser_chk session 2026-12-29, incl. the two-item
// validation run and CONVERT TO CHARSET DEFAULT); the quoted-charset forms are already fixtures
// (test/types/mysql/alter.sql#365–369) that decline to Peggy on purpose.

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

const PINS: Array<{ sql: string, tl: string[], cl: string[] }> = [
  {
    sql: 'ALTER TABLE ad ADD COLUMN wv INT, WITH VALIDATION',
    tl: ['alter::null::ad'],
    cl: ['select::null::wv', 'create::null::wv'],
  },
  {
    sql: 'ALTER TABLE ad ADD COLUMN wv2 INT, WITHOUT VALIDATION',
    tl: ['alter::null::ad'],
    cl: ['select::null::wv2', 'create::null::wv2'],
  },
  {
    sql: 'ALTER TABLE ae ADD COLUMN w INT, WITH VALIDATION, ADD COLUMN w INT',
    tl: ['alter::null::ae'],
    cl: ['select::null::w', 'create::null::w', 'select::null::COLUMN'],
  },
  {
    sql: 'ALTER TABLE ot CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci',
    tl: ['alter::null::ot'],
    cl: [],
  },
  {
    sql: 'ALTER TABLE dd ALTER COLUMN a SET DEFAULT 7',
    tl: ['alter::null::dd'],
    cl: ['select::null::a'],
  },
  {
    sql: 'ALTER TABLE de ALTER COLUMN a SET DEFAULT 5',
    tl: ['alter::null::de'],
    cl: ['select::null::a'],
  },
  // Plain ADD keeps its backtracking COLUMN entry (regression pin for the new branch).
  {
    sql: 'ALTER TABLE t ADD COLUMN c1 INT',
    tl: ['alter::null::t'],
    cl: ['select::null::c1', 'create::null::c1', 'select::null::COLUMN'],
  },
  {
    sql: 'ALTER TABLE t3 ADD COLUMN c1 INT, WITH VALIDATION, ADD COLUMN c2 INT',
    tl: ['alter::null::t3'],
    cl: ['select::null::c1', 'create::null::c1', 'select::null::c2', 'create::null::c2', 'select::null::COLUMN'],
  },
  // Optional COLUMN word and the bare-literal default (alter.sql fixtures cover these shapes).
  { sql: "ALTER TABLE users ALTER email SET DEFAULT 'x'", tl: ['alter::null::users'], cl: ['select::null::email'] },
  { sql: 'ALTER TABLE dd2 ALTER a SET DEFAULT 1 + 2', tl: ['alter::null::dd2'], cl: ['select::null::a'] },
  { sql: 'ALTER TABLE dd3 ALTER COLUMN b SET DEFAULT NULL', tl: ['alter::null::dd3'], cl: ['select::null::b'] },
  { sql: "ALTER TABLE dd4 ALTER COLUMN b SET DEFAULT 'it''s'", tl: ['alter::null::dd4'], cl: ['select::null::b'] },
  { sql: 'ALTER TABLE dd5 ALTER COLUMN b SET DEFAULT (CURRENT_TIMESTAMP(3))', tl: ['alter::null::dd5'], cl: ['select::null::b'] },
  { sql: 'ALTER TABLE dd6 ALTER COLUMN b DROP DEFAULT', tl: ['alter::null::dd6'], cl: ['select::null::b'] },
  { sql: 'ALTER TABLE dd7 ALTER b DROP DEFAULT', tl: ['alter::null::dd7'], cl: ['select::null::b'] },
  { sql: 'ALTER TABLE dd8 ALTER COLUMN a SET VISIBLE', tl: ['alter::null::dd8'], cl: ['select::null::a'] },
  // CONVERT forms (alter.sql fixtures #366–369).
  { sql: 'ALTER TABLE t CONVERT TO CHARSET utf8mb4 COLLATE utf8mb4_bin', tl: ['alter::null::t'], cl: [] },
  { sql: 'ALTER TABLE t CONVERT TO CHARSET DEFAULT', tl: ['alter::null::t'], cl: [] },
  { sql: 'ALTER TABLE t CONVERT TO CHARSET binary', tl: ['alter::null::t'], cl: [] },
  { sql: 'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4', tl: ['alter::null::t'], cl: [] },
]

for (const pin of PINS) {
  test(`wpd2 alter: ${pin.sql}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('validation node keeps the grammar key order between suffix and type', () => {
  const ast = parser.astify('ALTER TABLE t ADD COLUMN c INT, WITH VALIDATION', opts) as {
    expr: Array<Record<string, unknown>>
  }
  const oracle = peggy.astify('ALTER TABLE t ADD COLUMN c INT, WITH VALIDATION', opts) as {
    expr: Array<Record<string, unknown>>
  }
  assert.deepStrictEqual(Object.keys(ast.expr[0]), Object.keys(oracle.expr[0]))
  assert.deepStrictEqual(Object.keys(ast.expr[0]), ['action', 'column', 'definition', 'resource', 'keyword', 'suffix', 'validation', 'type'])
  assert.equal(ast.expr[0].validation, 'WITH VALIDATION')
  const lower = parser.astify('ALTER TABLE t ADD COLUMN c INT, with validation', opts) as {
    expr: Array<{ validation: string }>
  }
  assert.equal(lower.expr[0].validation, 'WITH VALIDATION')
  const conv = parser.astify('ALTER TABLE t CONVERT TO CHARSET DEFAULT', opts) as { expr: Array<Record<string, unknown>> }
  assert.deepStrictEqual(Object.keys(conv.expr[0]), ['action', 'keyword', 'resource', 'type', 'charset'])
  assert.equal(conv.expr[0].charset, 'DEFAULT')
  const withCo = parser.astify('ALTER TABLE t CONVERT TO CHARSET DEFAULT COLLATE utf8mb4_bin', opts) as { expr: Array<Record<string, unknown>> }
  assert.deepStrictEqual(Object.keys(withCo.expr[0]), ['action', 'keyword', 'resource', 'type', 'charset', 'collate'])
})

test('WP-D2 alter positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: the validation suffix needs its comma; SET VISIBLE/INVISIBLE needs the COLUMN
// word (ALTER_COLUMN_VISIBILITY); CONVERT keeps its shape and value rules (quoted / reserved charsets
// decline, MySQL 8.4 accepts the quoted form — Peggy decides, matching the alter.sql fixtures); a
// row constructor default and the bare SELECT default decline; a qualified column declines.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'ALTER TABLE t ADD COLUMN c INT WITH VALIDATION', reason: 'column-option' },
  { sql: 'ALTER TABLE t ADD COLUMN c INT, WITH VALIDATION, ADD COLUMN d INT, WITHOUT', reason: 'alter-action' },
  { sql: 'ALTER TABLE t ADD COLUMN c INT, VALIDATION', reason: 'alter-action' },
  { sql: 'ALTER TABLE t ALTER x SET VISIBLE', reason: 'alter-default-form' },
  { sql: 'ALTER TABLE t ALTER INDEX i VISIBLE', reason: 'reserved-word' },
  { sql: 'ALTER TABLE t CONVERT CHARACTER SET x', reason: 'alter-convert-form' },
  { sql: 'ALTER TABLE t CONVERT TO x', reason: 'alter-convert-form' },
  { sql: "ALTER TABLE t CONVERT TO CHARSET 'utf8mb4'", reason: 'convert-charset' },
  { sql: 'ALTER TABLE t CONVERT TO CHARACTER SET select', reason: 'convert-charset' },
  { sql: 'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4 COLLATE "x"', reason: 'convert-collate' },
  { sql: 'ALTER TABLE t ALTER COLUMN a SET DEFAULT', reason: 'unexpected-end' },
  { sql: 'ALTER TABLE t ALTER COLUMN t.x SET DEFAULT 1', reason: 'alter-column-qualified' },
]

test('WP-D2 alter near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`wpd2 alter decline keeps Peggy's result or error: ${d.sql.slice(0, 52)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// `SET DEFAULT (1, 2)` declines (row constructor), and Peggy's own result (default is an
// expr_list node) is outside the generated type model — the guard rejects it even from Peggy —
// so it is pinned byte-equal through the two unguarded bundles instead.
test('WP-D2 row-constructor default keeps byte parity through the unguarded bundles', () => {
  const script = `
    const { Parser: Fast } = require(process.env.FAST_BUILD);
    const { Parser: Peggy } = require(process.env.PEGGY_BUILD);
    const fast = new Fast();
    const pg = new Peggy();
    const bad = [];
    for (const sql of ['ALTER TABLE t ALTER COLUMN a SET DEFAULT (1, 2)']) {
      for (const api of ['astify', 'parse']) {
        try {
          const a = JSON.stringify(fast[api](sql, { database: 'MySQL' }));
          const b = JSON.stringify(pg[api](sql, { database: 'MySQL' }));
          if (a !== b) bad.push(api + ' DIFF ' + sql);
        } catch (e) { bad.push(api + ' THROW ' + sql + ' ' + e.message); }
      }
    }
    if (bad.length) { console.log('DIFF\\n' + bad.join('\\n')); process.exit(3); }
    console.log('parity-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname,
      PEGGY_BUILD: PEGGY_BUNDLE,
    },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /parity-ok/)
})
