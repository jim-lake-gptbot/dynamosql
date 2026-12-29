import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C1 (cast-target, convert-charset, convert-operand, 5 corpus ids):
// JSON_VALUE(... RETURNING REAL) gives { dataType: 'REAL', suffix: [] } (json_returning's
// data_type alternative; the type word is uppercased, REAL(4) and REAL AS FLOAT are errors).
// convert_args' USING alternative reads `or_and_where_expr __ MY_KW_USING __ ident_name`, so the
// `USING <CS>` suffix lands on the whole operand node whatever its type (hex literal, a call, a
// nested CONVERT, a binary chain, a CASE, a unary or a COLLATE-ed column) and the charset word may
// be a reserved word (`USING BINARY`, `USING SELECT`). Only the comma (type) form keeps the narrow
// leaf-operand list. Corpus repros: memory/memory_json_returning.sql#31,
// expression/cast_targets.sql#41-42, expression/binary_string_functions.sql#37,
// expression/charset_bytes.sql#11. MySQL 8.4 accepts every pinned positive except
// `CONVERT(a USING SELECT)` (1064), which is pinned as a spec-only native form.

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
  { sql: "SELECT id, JSON_VALUE(doc, '$.df' RETURNING REAL) AS v FROM jr ORDER BY id", tl: ['select::null::jr'], cl: ['select::null::id', 'select::null::doc'] },
  { sql: "SELECT JSON_VALUE(doc, '$.p' RETURNING real) AS v FROM t", tl: ['select::null::t'], cl: ['select::null::doc'] },
  { sql: "SELECT CONVERT('abc' USING binary) AS cu_binary", tl: [], cl: [] },
  { sql: 'SELECT CONVERT(12 USING binary) AS cu_binary_number', tl: [], cl: [] },
  { sql: "SELECT CONVERT(X'61' USING utf8mb4) AS a, CONVERT(UNHEX('C3A9') USING utf8mb4) AS b", tl: [], cl: [] },
  { sql: "SELECT HEX(CONVERT(CONVERT('é' USING latin1) USING binary)) AS latin1_convert_binary_hex", tl: [], cl: [] },
  { sql: 'SELECT CONVERT(a + b USING utf8mb4) AS s FROM t', tl: ['select::null::t'], cl: ['select::null::a', 'select::null::b'] },
  { sql: 'SELECT CONVERT(CASE WHEN a THEN 1 END USING binary) AS c FROM t', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT CONVERT(-a USING utf8mb4) AS s FROM t', tl: ['select::null::t'], cl: ['select::null::a'] },
  { sql: 'SELECT CONVERT(a COLLATE utf8mb4_bin USING utf8mb4) AS s FROM t', tl: ['select::null::t'], cl: ['select::null::a'] },
  // MySQL 8.4 rejects the reserved word as charset (1064); Peggy accepts, so this stays
  // spec-only with a pinned native route.
  { sql: 'SELECT CONVERT(a USING SELECT) AS s FROM t', tl: ['select::null::t'], cl: ['select::null::a'] },
  // WP-D2: a generic-name call operand parses (functions.ts accepts non-special names), so the
  // earlier `function` decline became a native accept. MySQL 8.4 rejects f() at runtime (1305),
  // so this is spec-only parity, matching Peggy's func_common node.
  { sql: 'SELECT CONVERT(f(x) USING latin1) AS a FROM t', tl: ['select::null::t'], cl: ['select::null::x'] },
]

for (const pin of PINS) {
  test(`CONVERT USING / RETURNING REAL: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// sqlify must print the operand node's string suffix back, so every operand kind the grammar
// accepts round-trips: binary, unary and CASE operands used to drop `USING <charset>` (the
// column_ref, function and literal operand kinds already printed it). Fixture lines are
// select.sql#1245-1248 plus the corpus forms pinned above.
const SQLIFY_PINS: Array<{ sql: string, out: string }> = [
  {
    sql: 'SELECT CONVERT(a + b USING utf8mb4) AS convert_using_add FROM t',
    out: 'SELECT CONVERT(`a` + `b` USING UTF8MB4) AS `convert_using_add` FROM `t`',
  },
  {
    sql: 'SELECT CONVERT(CASE WHEN a THEN 1 END USING binary) AS convert_using_case FROM t',
    out: 'SELECT CONVERT(CASE WHEN `a` THEN 1 END USING BINARY) AS `convert_using_case` FROM `t`',
  },
  {
    sql: 'SELECT CONVERT(-a USING utf8mb4) AS convert_using_unary FROM t',
    out: 'SELECT CONVERT(-`a` USING UTF8MB4) AS `convert_using_unary` FROM `t`',
  },
  {
    sql: 'SELECT CONVERT(a COLLATE utf8mb4_bin USING utf8mb4) AS convert_using_collate FROM t',
    out: 'SELECT CONVERT(`a` COLLATE utf8mb4_bin USING UTF8MB4) AS `convert_using_collate` FROM `t`',
  },
  {
    sql: "SELECT HEX(CONVERT(CONVERT('é' USING latin1) USING binary)) AS latin1_convert_binary_hex",
    out: "SELECT HEX(CONVERT(CONVERT('é' USING LATIN1) USING BINARY)) AS `latin1_convert_binary_hex`",
  },
  {
    sql: "SELECT CONVERT(UNHEX('C3A9') USING utf8mb4) AS convert_using_unhex",
    out: "SELECT CONVERT(UNHEX('C3A9') USING UTF8MB4) AS `convert_using_unhex`",
  },
];

for (const pin of SQLIFY_PINS) {
  test(`CONVERT USING sqlify prints the compound operand suffix: ${pin.sql.slice(0, 60)}`, () => {
    const ast = parser.astify(pin.sql, opts);
    const out = parser.sqlify(ast, opts) as string;
    assert.strictEqual(out, pin.out);
    // Reparsing the printed SQL yields the same AST, on the fast build and the Peggy oracle.
    assert.deepStrictEqual(parser.astify(out, opts), ast);
    const peggyAst = peggy.astify(pin.sql, opts);
    assert.strictEqual(peggy.sqlify(peggyAst, opts), pin.out);
    assert.deepStrictEqual(peggy.astify(pin.out, opts), peggyAst);
  });
}

// The suffix keeps the uppercase charset name and lands on the operand node itself.
test('CONVERT USING attaches the uppercase suffix to the operand node', () => {
  const ast = parser.astify("SELECT CONVERT(CONVERT('é' USING latin1) USING binary) AS c", opts) as unknown as {
    columns: Array<{ expr: { args: { value: Array<Record<string, unknown>> } } }>
  }
  const outer = ast.columns[0].expr
  assert.deepStrictEqual(outer.args.value[0], {
    type: 'function',
    name: { name: [{ type: 'origin', value: 'convert' }] },
    args: { type: 'expr_list', value: [{ type: 'single_quote_string', value: 'é', suffix: 'USING LATIN1' }] },
    suffix: 'USING BINARY',
  })
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('C1 convert/real positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines. REAL takes no bare precision and no AS FLOAT tail; a quoted or numeric
// CONVERT charset and a missing charset decline. (WP-D2 note: generic call names now parse, so the
// old f(x) `function` decline moved to the PINS list above.) Peggy is the authority for the result.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: "SELECT JSON_VALUE(doc, '$.p' RETURNING REAL(4)) AS v FROM t", reason: 'cast-target' },
  { sql: "SELECT JSON_VALUE(doc, '$.p' RETURNING REAL(4,2)) AS v FROM t", reason: 'cast-target' },
  { sql: "SELECT JSON_VALUE(doc, '$.p' RETURNING REAL AS FLOAT) AS v FROM t", reason: 'unexpected-token' },
  { sql: "SELECT CONVERT(a USING 'x') AS s", reason: 'convert-charset' },
  { sql: 'SELECT CONVERT(a USING 1) AS s', reason: 'convert-charset' },
  { sql: 'SELECT CONVERT(a USING) AS s', reason: 'convert-charset' },
  // The comma (type) form keeps the narrow operand list: a call operand declines here.
  { sql: 'SELECT CONVERT(UNHEX(a), SIGNED) AS s FROM t', reason: 'convert-operand' },
]

test('C1 convert/real near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`C1 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}
