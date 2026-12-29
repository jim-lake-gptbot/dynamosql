import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B5 (unexpected-token, 5 corpus ids): GROUP_CONCAT takes a comma list — count_arg
// reads one or_and_where_expr and the shared expr flattens `a, b` into an unparenthesized
// expr_list — and JSON_VALUE's RETURNING CHAR [(n)] takes a trailing `CHARACTER SET cs` (the
// json_returning character_string_type alternative), where cs is any ident_without_kw_type token:
// a bare word (reserved included), a quoted name, or a quoted string. Corpus repros:
// expression/collation_strings.sql#62-63 and expression/function_json_value.sql#28-30.
// MySQL 8.4 accepts every pinned positive (GROUP_CONCAT is documented with an expr list;
// RETURNING CHAR(n) CHARACTER SET cs is the JSON_VALUE type syntax).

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
  {
    // collation_strings.sql#62 reduced.
    sql: 'SELECT COLLATION(GROUP_CONCAT(u0, l1)) AS a, COERCIBILITY(GROUP_CONCAT(u0, l1)) AS b FROM t WHERE n1 = 1',
    tl: ['select::null::t'],
    cl: ['select::null::u0', 'select::null::l1', 'select::null::n1'],
  },
  {
    // collation_strings.sql#63 reduced.
    sql: 'SELECT COLLATION(GROUP_CONCAT(n1, u0)) AS a FROM t WHERE n1 = 1',
    tl: ['select::null::t'],
    cl: ['select::null::n1', 'select::null::u0'],
  },
  {
    // List plus ORDER BY and SEPARATOR — the extras still follow the whole list.
    sql: "SELECT GROUP_CONCAT(u0, l1 ORDER BY n1 DESC SEPARATOR '/') FROM t",
    tl: ['select::null::t'],
    cl: ['select::null::u0', 'select::null::l1', 'select::null::n1'],
  },
  {
    sql: 'SELECT GROUP_CONCAT(DISTINCT u0, l1 ORDER BY n1) FROM t',
    tl: ['select::null::t'],
    cl: ['select::null::u0', 'select::null::l1', 'select::null::n1'],
  },
  {
    // A parenthesized row stays the flattened expr_list Peggy produces.
    sql: 'SELECT GROUP_CONCAT((u0, l1)) FROM t',
    tl: ['select::null::t'],
    cl: ['select::null::u0', 'select::null::l1'],
  },
  {
    // function_json_value.sql#28.
    sql: `SELECT JSON_VALUE('{"s":"abc"}', '$.s' RETURNING CHAR(3) CHARACTER SET utf8mb4) AS result`,
    tl: [],
    cl: [],
  },
  {
    // Bare CHAR also takes the suffix (no length keys, like character_string_type).
    sql: "SELECT JSON_VALUE('a', '$.s' RETURNING CHAR CHARACTER SET binary) AS r",
    tl: [],
    cl: [],
  },
  {
    // Quoted and string-literal charset values.
    sql: "SELECT JSON_VALUE('a', '$.s' RETURNING CHAR(3) CHARACTER SET `utf8mb4`) AS r",
    tl: [],
    cl: [],
  },
  {
    sql: "SELECT JSON_VALUE('a', '$.s' RETURNING CHAR(3) CHARACTER SET 'x') AS r",
    tl: [],
    cl: [],
  },
]

for (const pin of PINS) {
  test(`GROUP_CONCAT list / RETURNING charset: ${pin.sql.slice(7, 55)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// Node shapes: the comma list lands on args.expr as an unparenthesized expr_list, and the charset
// key is appended after the CHAR suffix keys with the value as written.
test('list expr keeps no parentheses and charset keeps the input spelling', () => {
  const gc = parser.astify('SELECT GROUP_CONCAT(u0, l1) FROM t', opts) as unknown as {
    columns: Array<{ expr: { args: { expr: Record<string, unknown> } } }>
  }
  const expr = gc.columns[0].expr.args.expr as { type: string, value: unknown[] }
  assert.equal(expr.type, 'expr_list')
  assert.equal('parentheses' in expr, false)
  assert.equal(expr.value.length, 2)
  const jv = parser.astify(`SELECT JSON_VALUE('a', '$.s' RETURNING CHAR(3) CHARACTER SET Utf8Mb4) AS r`, opts) as unknown as {
    columns: Array<{ expr: { returning: Record<string, unknown> } }>
  }
  assert.deepStrictEqual(jv.columns[0].expr.returning, {
    type: 'datatype', dataType: 'CHAR', length: 3, parentheses: true, suffix: null, charset: 'Utf8Mb4',
  })
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B5 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines and error parity: CHARSET is not the keyword pair, non-CHAR types take no
// suffix, and a number value is not an ident_without_kw_type. Peggy rejects all three; the fast
// path declines so Peggy keeps producing the exact error.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: "SELECT JSON_VALUE('a', '$.s' RETURNING CHAR(3) CHARSET utf8mb4) AS r", reason: 'unexpected-token' },
  { sql: "SELECT JSON_VALUE('a', '$.s' RETURNING SIGNED CHARACTER SET utf8mb4) AS r", reason: 'unexpected-token' },
  { sql: "SELECT JSON_VALUE('a', '$.s' RETURNING CHAR(3) CHARACTER SET 123) AS r", reason: 'cast-target' },
  // COUNT keeps its no-DISTINCT comma-list ban (count_only_arg guard), unlike GROUP_CONCAT.
  { sql: 'SELECT COUNT(a, b) FROM t', reason: 'unexpected-token' },
]

test('B5 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B5 decline form keeps Peggy's result or error: ${d.sql.slice(7, 60)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
