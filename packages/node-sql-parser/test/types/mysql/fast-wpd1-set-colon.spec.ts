import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D1 set-form proofs (corpus ids expression/set_statements.sql#1/3/5; expression/variables_error.sql#1
// is a Peggy-REJECTED statement, kept as a pinned decline below — only Peggy can produce its exact
// error). The grammar set_stmt assignment rules (pegjs/mysql.pegjs:6363 set_stmt_assign_list,
// :6368 set_stmt_assign, :6350 assign_stmt) take `KW_ASSIGN / KW_ASSIGIN_EQUAL`, i.e. `:=` or `=`,
// for both the system-variable and the user-variable alternative, and store the typed symbol on the
// assign node. ON/OFF stay bool values for a bare target and stay invalid after a `@` target,
// identically for both symbols. MySQL 8.4 accepts every positive below (zz_parser_chk session
// 2026-12-29; user-variable SETs executed session-scoped, values read back correctly).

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
}

const PINS: Pin[] = [
  { sql: 'SET @var := 5' },
  { sql: "SET @s := CONCAT('a', 'b')" },
  { sql: 'SET @a = 1, @b := 2' },
  { sql: 'SET x := 1' },
  { sql: 'SET autocommit := ON' },
  { sql: 'SET autocommit := ON, sql_safe_updates := OFF' },
  { sql: "SET @@sql_mode := 'ONLY_FULL_GROUP_BY'" },
  { sql: 'SET @q := -1.5' },
  { sql: 'SET GLOBAL x := 1' },
]

for (const pin of PINS) {
  test(`set :=: ${pin.sql}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
  })
}

test('the assign node keeps type, left, symbol, right order with the typed symbol', () => {
  const ast = parser.astify('SET @var := 5', opts) as {
    expr: Array<Record<string, unknown>>
  }
  assert.deepStrictEqual(Object.keys(ast.expr[0]), ['type', 'left', 'symbol', 'right'])
  assert.equal(ast.expr[0].symbol, ':=')
  assert.deepStrictEqual(ast.expr[0].left, { type: 'var', name: 'var', members: [], prefix: '@' })
  assert.deepStrictEqual(ast.expr[0].right, { type: 'number', value: 5 })
  const mixed = parser.parse('SET @a = 1, @b := 2', opts) as { ast: { expr: Array<{ symbol: string }> } }
  assert.deepStrictEqual(mixed.ast.expr.map(item => item.symbol), ['=', ':='])
  assert.deepStrictEqual(mixed.tableList, [])
  assert.deepStrictEqual(mixed.columnList, [])
})

// The assignment array carries the scope as an own `keyword` property, as the grammar action does.
test('the expr list mirrors the grammar keyword property placement', () => {
  const ast = parser.astify('SET GLOBAL x := 1', opts) as { keyword: string | null, expr: unknown[] }
  assert.equal(ast.keyword, 'GLOBAL')
  assert.equal((ast.expr as Array<unknown> & { keyword?: string }).keyword, 'GLOBAL')
})

test('WP-D1 set positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify([...PINS.map(pin => pin.sql), 'SET autocommit = 1', 'SET @x = 1, @@y = 2'])}) {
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

// Pinned declines: ON/OFF after a `@` target are not expressions (Peggy throws, as does MySQL);
// a backtick name is not a var target; a trailing junk word after a parsed item declines at the
// end check. `SET invalid_syntax` (corpus expression/variables_error.sql#1) has NO parse in any
// engine: it must keep declining so Peggy raises its exact error.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SET @x := ON', reason: 'set-value' },
  { sql: 'SET `x` := 1', reason: 'set-name' },
  { sql: 'SET x := 1 junk', reason: 'trailing-token' },
  { sql: 'SET invalid_syntax', reason: 'set-form' },
]

test('WP-D1 set declines fall back with the pinned reason', () => {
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
  test(`WP-D1 set decline keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('WP-D1 set malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('SET @a :=')
  assertMatchesPeggy('SET x := ')
  assertMatchesPeggy('SET x := := 1')
  assertMatchesPeggy('SET')
})
