import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C1 (arrow-operand, introducer, like-operand, exists-follow, 6 corpus ids):
// - jsonb_expr: a COLLATE directly after an arrow path string is literal_basic's own collate_expr,
//   so it lands on the path node as `suffix: { collate }` and the chain may continue (corpus
//   memory/memory_json_collation.sql#78).
// - literal_basic attaches any `collate_expr` after an introducer string, even a charset-mismatched
//   one; MySQL only rejects the pair at 1253 (Peggy parses it), so `_utf8mb4'a' COLLATE latin1_bin`
//   is a pinned native form, spec-only (corpus expression/collation_charset_mismatch_error.sql#5-6).
// - like_op_right: the NULL pattern is `literal`, and escape_op attaches ESCAPE to the null node as
//   an `escape` key (corpus expression/like_escape.sql#20-21).
// - A bare EXISTS reaches Peggy through the generic func_call, so operator tails fold over the
//   function node (`EXISTS (...) + 1`, corpus select/subquery.sql#45). NOT EXISTS instead goes
//   through exists_expr, where no tail is possible; that form still declines.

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
    sql: "SELECT COUNT(*) AS c FROM gcol GROUP BY j ->> '$.s' COLLATE utf8mb4_0900_ai_ci ORDER BY c",
    tl: ['select::null::gcol'],
    cl: ['select::null::j', 'select::null::c'],
  },
  { sql: "SELECT a FROM t WHERE j -> '$.p' COLLATE utf8mb4_bin = 1", tl: ['select::null::t'], cl: ['select::null::a', 'select::null::j'] },
  {
    // MySQL rejects the arrow chain continuing past a COLLATE-ed path (1064); Peggy folds it, so
    // this shape is pinned natively but stays out of the fixtures.
    sql: "SELECT j ->> '$.s' COLLATE utf8mb4_bin -> '$.t' AS d FROM t",
    tl: ['select::null::t'],
    cl: ['select::null::j'],
  },
  { sql: "SELECT _utf8mb4'a' COLLATE latin1_bin", tl: [], cl: ['select::null::a'] },
  { sql: "SELECT _latin1'a' COLLATE utf8mb4_bin", tl: [], cl: ['select::null::a'] },
  { sql: "SELECT _utf8mb4'x' COLLATE utf8mb4_bin AS intro_collate", tl: [], cl: ['select::null::x'] },
  { sql: "SELECT 'x' LIKE NULL ESCAPE '!' AS like_escape_null_pattern", tl: [], cl: [] },
  { sql: "SELECT 'x' NOT LIKE NULL ESCAPE '!' AS not_like_escape_null_pattern", tl: [], cl: [] },
  { sql: "SELECT 'x' LIKE NULL ESCAPE NULL AS like_escape_null_value", tl: [], cl: [] },
  { sql: "SELECT a LIKE NULL ESCAPE '!' AS col_like_null_escape FROM t", tl: ['select::null::t'], cl: ['select::null::a'] },
  // MySQL rejects the multi-character escape at execution (1210); Peggy parses it. Spec-only.
  {
    sql: "SELECT 'x' LIKE NULL ESCAPE '!!' AND y = 1 AS c FROM t WHERE z LIKE NULL ESCAPE '!'",
    tl: ['select::null::t'],
    cl: ['select::null::y', 'select::null::z'],
  },
  { sql: 'SELECT EXISTS (SELECT 1 FROM sub_mem.u WHERE c = 5) + 1 AS plus_one', tl: ['select::sub_mem::u'], cl: ['select::null::c'] },
  // A parenthesized EXISTS and an EXISTS in a call argument list end at `)` and `,`, as before.
  {
    sql: 'SELECT id FROM sub_mem.t WHERE (EXISTS (SELECT 1 FROM sub_mem.u WHERE c = 5)) = 1 ORDER BY id',
    tl: ['select::sub_mem::u', 'select::sub_mem::t'],
    cl: ['select::null::id', 'select::null::c'],
  },
  { sql: "SELECT IF(EXISTS (SELECT 1 FROM sub_mem.u WHERE c = 5), 'yes', 'no') AS if_result", tl: ['select::sub_mem::u'], cl: ['select::null::c'] },
  { sql: 'SELECT * FROM t WHERE EXISTS (SELECT 1 FROM u) IS NULL', tl: ['select::null::u', 'select::null::t'], cl: ['select::null::(.*)'] },
  { sql: 'SELECT EXISTS (SELECT 1 FROM u) NOT IN (1) AS e', tl: ['select::null::u'], cl: [] },
  { sql: 'SELECT * FROM t WHERE EXISTS (SELECT 1 FROM u) + 1 > 0', tl: ['select::null::u', 'select::null::t'], cl: ['select::null::(.*)'] },
]

for (const pin of PINS) {
  test(`operand tails: ${pin.sql.slice(0, 62)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// The COLLATE-ed arrow path keeps the suffix on the string node, not the binary node.
test('arrow COLLATE suffix attaches to the path string node', () => {
  const ast = parser.astify("SELECT j ->> '$.s' COLLATE utf8mb4_bin AS d FROM t", opts) as unknown as {
    columns: Array<{ expr: { operator: string, right: Record<string, unknown> } }>
  }
  const expr = ast.columns[0].expr
  assert.equal(expr.operator, '->>')
  assert.equal(expr.right.type, 'single_quote_string')
  assert.equal((expr.right.suffix as { collate: { collate: { name: string } } }).collate.collate.name, 'utf8mb4_bin')
})

// The mismatched introducer keeps the node shape: prefix as written plus suffix.collate.
test('mismatched introducer collate keeps prefix and suffix', () => {
  const ast = parser.astify("SELECT _utf8mb4'a' COLLATE latin1_bin", opts) as unknown as {
    columns: Array<{ expr: Record<string, unknown> }>
  }
  const expr = ast.columns[0].expr
  assert.equal(expr.type, 'single_quote_string')
  assert.equal(expr.prefix, '_utf8mb4')
  assert.deepStrictEqual((expr.suffix as { collate: { collate: { name: string } } }).collate.collate, { name: 'latin1_bin', symbol: null })
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('C1 operand-tail positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines, each one token away from an accepted form. N'x' + COLLATE declines (the
// national_string path is unpinned). Reserved and quoted collation names decline in
// parseCollateSuffix. SOUNDS LIKE has no escape clause; a COLLATE or a `+` after a NULL pattern
// is not a literal tail in the grammar. NOT EXISTS takes no tail (exists_expr ends at the
// statement), and a bare word after a subquery is not a foldable operator.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: "SELECT N'x' COLLATE utf8mb4_bin", reason: 'introducer' },
  { sql: "SELECT _utf8mb4'a' COLLATE default", reason: 'collate' },
  { sql: "SELECT _utf8mb4'a' COLLATE binary", reason: 'collate' },
  { sql: "SELECT _utf8mb4'a' COLLATE 'latin1'", reason: 'collate' },
  { sql: "SELECT 'x' LIKE NULL COLLATE latin1_bin AS cn", reason: 'like-operand' },
  { sql: "SELECT 'x' SOUNDS LIKE NULL ESCAPE '!' AS sn", reason: 'like-operand' },
  { sql: "SELECT 'x' LIKE NULL + 1 AS an", reason: 'like-operand' },
  { sql: 'SELECT NOT EXISTS (SELECT 1) + 1 AS e', reason: 'exists-follow' },
  { sql: 'SELECT EXISTS (SELECT 1) x AS e', reason: 'exists-follow' },
  { sql: 'SELECT EXISTS (SELECT 1 FROM u) . 1 AS e', reason: 'exists-follow' },
]

test('C1 operand-tail near-miss forms decline to Peggy with the pinned reason', () => {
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
