import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser, BUNDLE_PATH as PEGGY_BUNDLE } from './peggy-oracle.mjs';

// WP-D2 create-database-trailing proofs (corpus ids ddl/show_create_database.sql#8–12,
// setup/setup.sql#2). The grammar create_db_stmt (pegjs/mysql.pegjs:812) takes
// `c:create_db_definition?` after the name: a whitespace-separated run (NO commas) of
// create_option_character_set (grammar :2524):
//   [DEFAULT] {CHARACTER SET | CHARSET | COLLATE} [=] mysql_charset_value
//   → { keyword: lowercased-with-default-prefix, symbol: '='|null, value }
// mysql_charset_value (:2517) is a quoted name or a bare non-reserved ident_name; the grammar
// also lets BINARY, GO and MINUS through bare (they are reserved). Only the bare form is modeled;
// quoted values decline. The option node adds no tableList or columnList entries (corpus-verified).
// MySQL 8.4 accepted every positive below (zz_parser_chk session 2026-12-29: CHARACTER SET binary /
// COLLATE binary / DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin all created cleanly); GO and
// MINUS parse but error 1115 at runtime, so they are spec pins without fixtures.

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
  defs: number | null // create_definitions length, null when absent
}

const PINS: Pin[] = [
  // The six corpus shapes.
  { sql: 'CREATE DATABASE test_scd_utf8mb3 CHARACTER SET utf8mb3', defs: 1 },
  { sql: 'CREATE DATABASE test_scd_utf8mb3_bin CHARACTER SET utf8mb3 COLLATE utf8mb3_bin', defs: 2 },
  { sql: 'CREATE DATABASE test_scd_utf8mb4_ci CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci', defs: 2 },
  { sql: 'CREATE DATABASE test_scd_utf8mb4_bin CHARACTER SET utf8mb4 COLLATE utf8mb4_bin', defs: 2 },
  { sql: 'CREATE DATABASE test_scd_ascii_bin CHARACTER SET ascii COLLATE ascii_bin', defs: 2 },
  { sql: 'CREATE DATABASE IF NOT EXISTS _dynamodb COLLATE UTF8MB4_0900_BIN', defs: 1 },
  // Fixture-backed variants (test/types/mysql/create.sql) and the DEFAULT prefixes.
  { sql: 'CREATE DATABASE mydb CHARACTER SET utf8mb4', defs: 1 },
  { sql: 'CREATE DATABASE mydb CHARSET = utf8mb4', defs: 1 },
  { sql: 'CREATE DATABASE mydb DEFAULT CHARSET utf8mb4', defs: 1 },
  { sql: 'CREATE DATABASE mydb DEFAULT COLLATE = utf8mb4_general_ci', defs: 1 },
  { sql: 'CREATE DATABASE mydb DEFAULT CHARACTER SET utf8mb4', defs: 1 },
  { sql: 'CREATE SCHEMA sch_x DEFAULT CHARSET utf8mb4', defs: 1 },
  { sql: 'CREATE SCHEMA sch_y COLLATE utf8mb4_bin CHARACTER SET utf8mb4', defs: 2 },
  { sql: 'CREATE DATABASE wpd2_bin CHARACTER SET binary', defs: 1 },
  { sql: 'CREATE DATABASE wpd2_binc COLLATE binary', defs: 1 },
  { sql: 'CREATE DATABASE IF NOT EXISTS wpd2_multi DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin', defs: 2 },
  { sql: 'CREATE DATABASE `quoted db` CHARACTER SET utf8mb4', defs: 1 },
  // Grammar-allowed reserved exception, MySQL 1115 at runtime → spec pin, no fixture.
  { sql: 'CREATE DATABASE wpd2_go CHARACTER SET go', defs: 1 },
  { sql: 'CREATE DATABASE wpd2_minus CHARACTER SET minus', defs: 1 },
  { sql: 'CREATE DATABASE x CHARACTER SET BINARY COLLATE BINARY', defs: 2 },
]

for (const pin of PINS) {
  test(`create database options: ${pin.sql}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[], ast: { create_definitions: unknown[] | null } }
    assert.deepStrictEqual(p.tableList, [], pin.sql)
    assert.deepStrictEqual(p.columnList, [], pin.sql)
    if (pin.defs === null) {
      assert.equal(p.ast.create_definitions, null, pin.sql)
    } else {
      assert.equal(p.ast.create_definitions.length, pin.defs, pin.sql)
    }
  })
}

test('create database option nodes keep the grammar key order and value shape', () => {
  const ast = parser.astify('CREATE DATABASE d DEFAULT CHARACTER SET = utf8mb4 COLLATE utf8mb4_bin', opts) as {
    create_definitions: Array<Record<string, unknown>>
  }
  const oracle = peggy.astify('CREATE DATABASE d DEFAULT CHARACTER SET = utf8mb4 COLLATE utf8mb4_bin', opts) as {
    create_definitions: Array<Record<string, unknown>>
  }
  assert.deepStrictEqual(Object.keys(ast.create_definitions[0]), Object.keys(oracle.create_definitions[0]))
  assert.deepStrictEqual(Object.keys(ast.create_definitions[0]), ['keyword', 'symbol', 'value'])
  assert.equal(ast.create_definitions[0].keyword, 'default character set')
  assert.equal(ast.create_definitions[0].symbol, '=')
  assert.deepStrictEqual(ast.create_definitions[0].value, { type: 'default', value: 'utf8mb4' })
  assert.equal(ast.create_definitions[1].keyword, 'collate')
  assert.equal(ast.create_definitions[1].symbol, null)
  // The value keeps the input casing, as Peggy writes the ident_name text.
  assert.deepStrictEqual(ast.create_definitions[1].value, { type: 'default', value: 'utf8mb4_bin' })
  const lower = parser.astify('CREATE DATABASE d CHARACTER SET Utf8Mb4', opts) as { create_definitions: Array<{ value: { value: string } }> }
  assert.equal(lower.create_definitions[0].value.value, 'Utf8Mb4')
  // create_definitions stays null when absent (the shape WP-D1 already had).
  const bare = parser.astify('CREATE DATABASE d', opts) as { create_definitions: unknown }
  assert.equal(bare.create_definitions, null)
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('WP-D2 create-database positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: quoted charset values are unmodeled and outside the public type model
// (types/mysql.d.ts DatabaseOption.value is DefaultValue only), so they are pinned only through the
// unguarded bundles below — the loader's generated guard rejects that shape even from Peggy itself;
// reserved values other than the grammar's BINARY/GO/MINUS list decline; a token that cannot start
// an option keeps the old create-database-trailing decline; comma-separated options decline (the
// grammar separates them with whitespace only).
const QUOTED_VALUE_DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: "CREATE DATABASE x CHARACTER SET 'utf8mb4'", reason: 'create-db-option' },
  { sql: 'CREATE DATABASE x CHARACTER SET "utf8mb4"', reason: 'create-db-option' },
  { sql: 'CREATE DATABASE x CHARACTER SET `utf8mb4`', reason: 'create-db-option' },
]

const DECLINES: Array<{ sql: string, reason: string }> = [
  ...QUOTED_VALUE_DECLINES,
  { sql: 'CREATE DATABASE x COLLATE select', reason: 'create-db-option' },
  { sql: 'CREATE DATABASE x CHARACTER SET default', reason: 'create-db-option' },
  { sql: 'CREATE DATABASE x CHARACTER', reason: 'create-db-option' },
  { sql: 'CREATE DATABASE x DEFAULT', reason: 'create-database-trailing' },
  { sql: 'CREATE DATABASE x ENGINE=InnoDB', reason: 'create-database-trailing' },
  { sql: 'CREATE DATABASE x CHARACTER SET utf8mb4, COLLATE utf8mb4_bin', reason: 'create-database-trailing' },
  { sql: 'CREATE DATABASE x CHARACTER SET utf8mb4 DEFAULT select 1', reason: 'create-database-trailing' },
  { sql: 'CREATE SCHEMA s CHARACTER SET utf8mb4 5', reason: 'create-database-trailing' },
  { sql: 'CREATE DATABASE x CHARSET', reason: 'create-db-option' },
]

test('WP-D2 create-database near-miss forms decline to Peggy with the pinned reason', () => {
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
  if (QUOTED_VALUE_DECLINES.includes(d)) continue
  test(`WP-D2 create-database decline keeps Peggy's result or error: ${d.sql.slice(0, 50)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// The quoted-value shapes go through the fallback to Peggy, but the generated public guard does not
// model DatabaseOption quoted values even for Peggy's own output. Pin their parity through the two
// unguarded bundles instead: JSON.stringify equals on both APIs, so the release (Peggy fallback)
// result is byte-identical to the standalone oracle.
test('WP-D2 quoted charset values keep byte parity through the unguarded bundles', () => {
  const script = `
    const { Parser: Fast } = require(process.env.FAST_BUILD);
    const { Parser: Peggy } = require(process.env.PEGGY_BUILD);
    const fast = new Fast();
    const pg = new Peggy();
    const bad = [];
    for (const sql of ${JSON.stringify(QUOTED_VALUE_DECLINES.map(d => d.sql))}) {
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

// Malformed variants keep the exact Peggy error through the fallback.
test('WP-D2 create-database malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('CREATE DATABASE x CHARACTER SET select')
  assertMatchesPeggy('CREATE DATABASE')
  assertMatchesPeggy('CREATE SCHEMA s COLLATE')
})
