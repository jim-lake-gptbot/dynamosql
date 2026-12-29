import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B3 (char-charset, 5 corpus ids): CHAR(<expr> USING cs) attaches the uppercase
// `USING <CS>` suffix to the last expr_list element whatever its node type — hex ('0xC3A9'
// full_hex_string, X'..' hex_string), NULL, string, var, a call — because the grammar action
// assigns onto `l.value[l.value.length - 1]` unconditionally. The fast path used to allow only a
// number or a column reference. The USING form also carries no over_partition (the rule hardcodes
// `over: null`), so a trailing OVER declines instead of being consumed. Corpus repros:
// expression/function_char.sql#29-32,39. MySQL 8.4 accepts every pinned positive.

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

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

const PINS: Pin[] = [
  { sql: 'SELECT CHAR(0xC3A9 USING utf8mb4) AS char_using_utf8mb4_bytes', tl: [], cl: [] },
  { sql: 'SELECT LENGTH(CHAR(0xC3A9 USING utf8mb4)) AS l', tl: [], cl: [] },
  { sql: 'SELECT CHAR(NULL USING utf8mb4) AS char_using_null', tl: [], cl: [] },
  { sql: "SELECT HEX(CHAR(X'C3A9' USING latin1)) AS char_using_latin1_hex", tl: [], cl: [] },
  { sql: "SELECT CHAR('x' USING utf8) AS s", tl: [], cl: [] },
  { sql: 'SELECT CHAR(@v USING utf8) AS v', tl: [], cl: [] },
  {
    // Suffix on the last element only; CONVERT keeps its inner USING on the column and takes the
    // outer USING on the function node.
    sql: 'SELECT CHAR(1, 2 USING utf8), CHAR(CONVERT(a USING utf8) USING latin1) AS e FROM t',
    tl: ['select::null::t'],
    cl: ['select::null::a'],
  },
  {
    // A COLLATE-ed column_ref carries both keys.
    sql: 'SELECT CHAR(c COLLATE utf8_bin USING latin1) AS d FROM t',
    tl: ['select::null::t'],
    cl: ['select::null::c'],
  },
]

for (const pin of PINS) {
  test(`CHAR USING cs: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// The suffix text uppercases the charset as written; a lowercase input charset matches too.
test('CHAR USING keeps the uppercase suffix and uppercase CHAR name', () => {
  const ast = parser.astify('select char(65 using Utf8Mb4) AS a', opts) as unknown as {
    columns: Array<{ expr: { name: { name: Array<{ value: string }> }, args: { value: Array<Record<string, unknown>> }, over: unknown } }>
  }
  const expr = ast.columns[0].expr
  assert.equal(expr.name.name[0].value, 'CHAR')
  assert.equal(expr.args.value[0].suffix, 'USING UTF8MB4')
  assert.equal(expr.over, null)
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B3 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: the grammar's ident_name charset is kept narrow, and the USING form takes no
// OVER. A quoted charset and a reserved-word charset decline; Peggy is the authority for the
// result (accept or exact error).
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT CHAR(1 USING `utf8mb4`)', reason: 'char-charset' },
  { sql: 'SELECT CHAR(1 USING SELECT)', reason: 'char-charset' },
  // Empty args: the first decline is the reserved word where an expression was expected.
  { sql: 'SELECT CHAR(USING utf8)', reason: 'reserved-word' },
  { sql: 'SELECT CHAR(1 USING utf8) OVER w FROM t', reason: 'trailing-token' },
]

test('B3 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B3 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
