import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Property checks for INTERVAL expressions, MATCH ... AGAINST, postfix COLLATE after CASE, and
// CAST charset targets. Each expected value below is written by hand from MySQL 8.4 syntax, not
// copied from Peggy. Peggy is the reference only for the deep-equal checks.

const opts = { database: 'MySQL' }

function astOf(sql: string): Record<string, unknown> {
  return new Parser().astify(sql, opts) as Record<string, unknown>
}

function selectExpr(sql: string, index = 0): Record<string, unknown> {
  const ast = astOf(sql) as { columns: Array<{ expr: Record<string, unknown> }> }
  return ast.columns[index].expr
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

// ---- INTERVAL expressions ----

test('a bare INTERVAL operand keeps its value expression and lowercase unit', () => {
  const expr = selectExpr('SELECT INTERVAL 1 DAY + NOW()')
  assert.strictEqual(expr.type, 'binary_expr')
  assert.strictEqual(expr.operator, '+')
  assert.deepStrictEqual(expr.left, { type: 'interval', expr: { type: 'number', value: 1 }, unit: 'day' })
})

test('INTERVAL unit spelling is case-insensitive and the stored unit is lowercase', () => {
  const expr = selectExpr('select interval 2 hour + created_at from t')
  assert.deepStrictEqual(expr.left, { type: 'interval', expr: { type: 'number', value: 2 }, unit: 'hour' })
})

test('a parenthesized INTERVAL operand keeps the parentheses flag on its binary expression', () => {
  const expr = selectExpr('SELECT (INTERVAL 1 DAY + NOW())')
  assert.strictEqual(expr.type, 'binary_expr')
  assert.strictEqual(expr.parentheses, true)
  assert.deepStrictEqual(expr.left, { type: 'interval', expr: { type: 'number', value: 1 }, unit: 'day' })
})

test('INTERVAL works in EXPLAIN and keeps the select inside', () => {
  const ast = new Parser().astify('EXPLAIN SELECT INTERVAL 1 DAY + created_at FROM users', opts) as Record<string, unknown>
  const stmt = ast as { expr: { columns: Array<{ expr: Record<string, unknown> }> } }
  assert.deepStrictEqual(stmt.expr.columns[0].expr.left, { type: 'interval', expr: { type: 'number', value: 1 }, unit: 'day' })
})

// ---- MATCH ... AGAINST ----

test('MATCH with two columns and no modifier has no mode', () => {
  const expr = selectExpr('SELECT MATCH(title, body) AGAINST (\'search term\') FROM articles')
  assert.strictEqual(expr.type, 'fulltext_search')
  assert.strictEqual(expr.match, 'match')
  assert.strictEqual(expr.against, 'against')
  assert.deepStrictEqual(expr.columns, [
    { type: 'column_ref', table: null, column: 'title', collate: null },
    { type: 'column_ref', table: null, column: 'body', collate: null },
  ])
  assert.deepStrictEqual(expr.expr, { type: 'single_quote_string', value: 'search term' })
  assert.strictEqual(expr.mode, null)
})

test('MATCH modifiers are stored as upper-cased origin text', () => {
  const natural = selectExpr('SELECT MATCH(a) AGAINST (\'x\' In Natural Language Mode) FROM t')
  assert.deepStrictEqual(natural.mode, { type: 'origin', value: 'IN NATURAL LANGUAGE MODE' })
  const expansion = selectExpr('SELECT MATCH(a) AGAINST (\'x\' with query expansion) FROM t')
  assert.deepStrictEqual(expansion.mode, { type: 'origin', value: 'WITH QUERY EXPANSION' })
  const boolean = selectExpr('SELECT MATCH(a) AGAINST ("x" IN BOOLEAN MODE) FROM t')
  assert.deepStrictEqual(boolean.mode, { type: 'origin', value: 'IN BOOLEAN MODE' })
  assert.deepStrictEqual(boolean.expr, { type: 'double_quote_string', value: 'x' })
})

test('MATCH with the natural-language-plus-expansion modifier keeps the whole modifier', () => {
  const ast = astOf('SELECT MATCH(title) AGAINST (\'search\' IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) FROM articles') as {
    columns: Array<{ expr: Record<string, unknown> }>,
  }
  assert.deepStrictEqual(ast.columns[0].expr.mode, { type: 'origin', value: 'IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION' })
})

test('MATCH with a parameter marker operand', () => {
  const expr = selectExpr('SELECT MATCH(a) AGAINST (? WITH QUERY EXPANSION) FROM t')
  assert.deepStrictEqual(expr.expr, { type: 'origin', value: '?' })
  assert.deepStrictEqual(expr.mode, { type: 'origin', value: 'WITH QUERY EXPANSION' })
})

test('MATCH keeps an alias and the table qualifier of a column', () => {
  const ast = astOf('SELECT MATCH(t.title) AGAINST (\'search\') AS score FROM articles t') as {
    columns: Array<{ expr: Record<string, unknown>, as: string | null }>,
  }
  assert.strictEqual(ast.columns[0].as, 'score')
  assert.deepStrictEqual(ast.columns[0].expr.columns, [{ type: 'column_ref', table: 't', column: 'title', collate: null }])
})

// ---- CAST charset targets ----

test('CAST CHAR(n) CHARACTER SET keeps the length in dataType text and the charset as suffix', () => {
  const expr = selectExpr('SELECT CAST(c AS CHAR(10) CHARACTER SET utf8mb4) FROM t')
  assert.strictEqual(expr.type, 'cast')
  assert.deepStrictEqual(expr.target, [{
    dataType: 'CHAR(10)',
    suffix: [{ type: 'origin', value: 'CHARACTER SET' }, { type: 'default', value: 'utf8mb4' }],
  }])
})

test('CAST CHAR CHARSET uses the CHARSET keyword as written, upper-cased', () => {
  const expr = selectExpr('select cast(c as char charset Latin1) from t')
  assert.deepStrictEqual(expr.target, [{
    dataType: 'CHAR',
    suffix: [{ type: 'origin', value: 'CHARSET' }, { type: 'default', value: 'Latin1' }],
  }])
})

test('CAST CHAR CHARACTER SET accepts a quoted string name and a double-quoted name', () => {
  const single = selectExpr('SELECT CAST(c AS CHAR CHARACTER SET \'utf8mb4\') FROM t')
  assert.deepStrictEqual(single.target, [{
    dataType: 'CHAR',
    suffix: [{ type: 'origin', value: 'CHARACTER SET' }, { type: 'single_quote_string', value: 'utf8mb4' }],
  }])
  const double = selectExpr('SELECT CAST(c AS CHAR(3) CHARSET "utf8mb4") FROM t')
  assert.deepStrictEqual(double.target, [{
    dataType: 'CHAR(3)',
    suffix: [{ type: 'origin', value: 'CHARSET' }, { type: 'double_quote_string', value: 'utf8mb4' }],
  }])
})

test('CAST CHAR CHARACTER SET binary keeps binary as a default name', () => {
  const expr = selectExpr('SELECT CAST(c AS CHAR CHARACTER SET binary) FROM t')
  assert.deepStrictEqual(expr.target, [{
    dataType: 'CHAR',
    suffix: [{ type: 'origin', value: 'CHARACTER SET' }, { type: 'default', value: 'binary' }],
  }])
})

// ---- postfix COLLATE after CASE ----

test('COLLATE after END sits on the case node as a collate key', () => {
  const expr = selectExpr('SELECT CASE WHEN 1 THEN \'a\' END COLLATE utf8_bin')
  assert.strictEqual(expr.type, 'case')
  assert.deepStrictEqual(expr.collate, {
    type: 'collate',
    keyword: 'collate',
    collate: { name: 'utf8_bin', symbol: null },
  })
})

test('COLLATE after END works with a FROM clause and an alias', () => {
  const ast = astOf('SELECT CASE WHEN 1 THEN 1 END COLLATE utf8mb4_bin AS c FROM t') as {
    columns: Array<{ expr: Record<string, unknown>, as: string | null }>,
  }
  assert.strictEqual(ast.columns[0].as, 'c')
  assert.strictEqual((ast.columns[0].expr.collate as { collate: { name: string } }).collate.name, 'utf8mb4_bin')
})

// ---- fast route and Peggy agreement ----

const FAST_ONLY_SQL = [
  'SELECT INTERVAL 1 DAY + NOW()',
  'SELECT (INTERVAL 1 DAY + NOW())',
  'EXPLAIN SELECT INTERVAL 1 DAY + created_at FROM users',
  'SELECT MATCH(title, body) AGAINST (\'search term\') FROM articles',
  'SELECT MATCH(title) AGAINST (\'search\') AS score FROM articles',
  'SELECT * FROM articles WHERE MATCH(title, body) AGAINST (\'search\' IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION)',
  'SELECT MATCH(a) AGAINST ("x" IN BOOLEAN MODE) FROM t',
  'SELECT MATCH(a) AGAINST (? WITH QUERY EXPANSION) FROM t',
  'SELECT CAST(c AS CHAR(10) CHARACTER SET utf8mb4) FROM t',
  'SELECT CAST(c AS CHAR CHARSET utf8mb4) FROM t',
  'SELECT CAST(c AS CHAR CHARACTER SET \'utf8mb4\') FROM t',
  'SELECT CAST(c AS CHAR CHARACTER SET "utf8mb4") FROM t',
  'SELECT CAST(c AS CHAR CHARACTER SET binary) FROM t',
  'SELECT CASE WHEN 1 THEN \'a\' END COLLATE utf8_bin',
  'SELECT CASE WHEN 1 THEN 1 END COLLATE utf8mb4_bin FROM t',
]

test('the new expression forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(FAST_ONLY_SQL)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

test('the new expression forms deep-equal Peggy for astify and parse', () => {
  const fast = new Parser()
  const peggy = new PeggyParser()
  for (const sql of FAST_ONLY_SQL) {
    assert.deepStrictEqual(fast.astify(sql, opts), peggy.astify(sql, opts), sql)
    assert.deepStrictEqual(fast.parse(sql, opts), peggy.parse(sql, opts), sql)
  }
})

// Peggy's sqlify drops the COLLATE after CASE, so a reparse of that one form loses the collate key.
// The fast path matches Peggy here, so that statement is left out of the round trip.
test('sqlify output of the new forms reparses to an equal AST', () => {
  const parser = new Parser()
  for (const sql of FAST_ONLY_SQL.filter((s) => !s.includes('CASE WHEN'))) {
    const ast = parser.astify(sql, opts)
    const again = parser.astify(parser.sqlify(ast, opts), opts)
    assert.deepStrictEqual(again, ast, sql)
  }
})

// ---- rejected neighbors (MySQL 8.4 rejects each one; Peggy rejects each one) ----

test('INTERVAL without a unit, or with a unit before the value, is rejected', () => {
  for (const sql of [
    'SELECT INTERVAL 1 + NOW()',
    'SELECT INTERVAL DAY + NOW()',
  ]) {
    assertRejected(sql)
  }
})

test('MATCH with a bad modifier, extra tokens, or a non-column argument is rejected', () => {
  for (const sql of [
    'SELECT MATCH(a) AGAINST (\'x\' IN BOOLEAN MODE EXTRA) FROM t',
    'SELECT MATCH(a) AGAINST (\'x\' IN NATURAL MODE) FROM t',
    'SELECT MATCH(a, \'x\') AGAINST (\'y\') FROM t',
  ]) {
    assertRejected(sql)
  }
})

test('CAST charset clauses with no name, an extra COLLATE, or a non-CHAR target are rejected', () => {
  for (const sql of [
    'SELECT CAST(\'a\' AS CHAR CHARSET)',
    'SELECT CAST(\'a\' AS CHAR CHARACTER SET)',
    'SELECT CAST(\'a\' AS CHAR CHARACTER SET utf8mb4 COLLATE utf8mb4_bin)',
  ]) {
    assertRejected(sql)
  }
})

test('the parser is reusable after a rejected INTERVAL, MATCH or CAST form', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('SELECT MATCH(a) AGAINST (\'x\' IN NATURAL MODE) FROM t', opts))
  assert.throws(() => parser.astify('SELECT CAST(\'a\' AS CHAR CHARSET)', opts))
  const ast = parser.astify('SELECT INTERVAL 1 DAY + NOW()', opts) as { columns: Array<{ expr: Record<string, unknown> }> }
  assert.strictEqual(ast.columns[0].expr.type, 'binary_expr')
})

test('a trailing semicolon does not change the new expression AST', () => {
  const list = new Parser().astify('SELECT CASE WHEN 1 THEN 1 END COLLATE utf8_bin;', opts) as Array<Record<string, unknown>>
  assert.ok(Array.isArray(list))
  const cols = (list[0] as { columns: Array<{ expr: Record<string, unknown> }> }).columns
  assert.strictEqual(cols[0].expr.type, 'case')
})

// ---- step 2f: expression-level keyword forms (ARRAY casts, CONVERT suffixes, COUNT lists,
// extended LIKE, $/dq/GO aliases, COLLATE chains, DATE_TRUNC, EXISTS…THEN, qualified calls,
// db.table names, unary ±INTERVAL) ----

function assertMatchesPeggy(sql: string): void {
  type Outcome = { value?: unknown, error?: unknown }
  const run = (fn: () => unknown): Outcome => {
    try { return { value: fn() } } catch (error) { return { error } }
  }
  const fast = new Parser()
  const peggy = new PeggyParser()
  for (const [cand, ref] of [
    [run(() => fast.astify(sql, opts)), run(() => peggy.astify(sql, opts))],
    [run(() => fast.parse(sql, opts)), run(() => peggy.parse(sql, opts))],
  ] as const) {
    if (cand.error !== undefined || ref.error !== undefined) {
      assert.deepStrictEqual(errorShape(cand.error), errorShape(ref.error), sql)
    } else {
      assert.deepStrictEqual(cand.value, ref.value, sql)
    }
  }
}

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

test('CAST takes the ARRAY suffix on every target, as array_suffix on the target node', () => {
  const target = (sql: string): Record<string, unknown> =>
    (selectExpr(sql).target as Record<string, unknown>[])[0]
  assert.deepStrictEqual(target('SELECT CAST(col AS CHAR(12) ARRAY) FROM t'),
    { dataType: 'CHAR', length: 12, parentheses: true, suffix: null, array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS UNSIGNED ARRAY) FROM t'),
    { dataType: 'UNSIGNED', array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS SIGNED ARRAY) FROM t'),
    { dataType: 'SIGNED', array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS SIGNED INTEGER ARRAY) FROM t'),
    { dataType: 'SIGNED', array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS DATE ARRAY) FROM t'),
    { dataType: 'DATE', array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS DECIMAL(10,2) ARRAY) FROM t'),
    { dataType: 'DECIMAL', length: 10, scale: 2, parentheses: true, suffix: [], array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS DECIMAL ARRAY) FROM t'),
    { dataType: 'DECIMAL', suffix: [], array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS BINARY(4) ARRAY) FROM t'),
    { dataType: 'BINARY', length: 4, parentheses: true, suffix: [], array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS CHAR CHARACTER SET utf8mb4 ARRAY) FROM t'),
    { dataType: 'CHAR', suffix: [{ type: 'origin', value: 'CHARACTER SET' }, { type: 'default', value: 'utf8mb4' }], array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS CHAR UNICODE ARRAY) FROM t'),
    { dataType: 'CHAR', suffix: [{ type: 'origin', value: 'UNICODE' }], array_suffix: true })
  assert.deepStrictEqual(target('SELECT CAST(col AS CHAR(10) BYTE ARRAY) FROM t'),
    { dataType: 'BINARY', length: 10, parentheses: true, suffix: [], array_suffix: true })
  for (const sql of [
    'SELECT CAST(col AS CHAR(12) ARRAY) FROM t',
    'SELECT CAST(col AS CHAR ARRAY) FROM t',
    'SELECT CAST(col AS NCHAR(3) ARRAY) FROM t',
    'SELECT CAST(col AS DOUBLE PRECISION ARRAY) FROM t',
    'SELECT CAST(col AS TIME(3) ARRAY) FROM t',
    'SELECT CAST(col AS DATETIME(3) ARRAY) FROM t',
    'SELECT CAST(col AS JSON ARRAY) FROM t',
    'SELECT CAST(col AS YEAR ARRAY) FROM t',
    'SELECT CAST(col AS CHAR BYTE) FROM t',
    'SELECT CAST(col AS CHAR(12) array) FROM t',
    'SELECT CAST(x AS CHAR ARRAY) COLLATE utf8_bin',
    'SELECT CAST(col AS CHAR ARRAY ARRAY) FROM t',
    'SELECT CAST(col AS CHAR BYTE BINARY) FROM t',
    'SELECT CAST(col AS ARRAY) FROM t',
    'SELECT CAST(col AS DECIMAL(70) ARRAY) FROM t',
  ]) assertMatchesPeggy(sql)
})

test('CONVERT second args keep the suffix shapes the convert_args action builds', () => {
  const arg = (sql: string): Record<string, unknown> =>
    ((selectExpr(sql).args as { value: Record<string, unknown>[] }).value)[1]
  assert.deepStrictEqual(arg('SELECT CONVERT(c, CHAR(10) CHARACTER SET utf8mb4) FROM t'),
    { type: 'origin', value: 'CHAR(10)', suffix: { prefix: 'CHARACTER SET', type: 'default', value: 'utf8mb4' } })
  assert.deepStrictEqual(arg('SELECT CONVERT(c, CHAR CHARSET utf8mb4) FROM t'),
    { type: 'origin', value: 'CHAR CHARSET utf8mb4' })
  assert.deepStrictEqual(arg('SELECT CONVERT(c, CHAR UNICODE) FROM t'),
    { type: 'origin', value: 'CHAR UNICODE' })
  assert.deepStrictEqual(arg('SELECT CONVERT(c, CHAR BINARY) FROM t'),
    { type: 'origin', value: 'CHAR BINARY' })
  assert.deepStrictEqual(arg('SELECT CONVERT(c, CHAR BYTE) FROM t'),
    { type: 'datatype', dataType: 'BINARY', length: 1, parentheses: true, suffix: [] })
  assert.deepStrictEqual(arg('SELECT CONVERT(c, CHAR(5) BYTE) FROM t'),
    { type: 'datatype', dataType: 'BINARY', length: 5, parentheses: true, suffix: [] })
  for (const sql of [
    'SELECT CONVERT(c, CHAR(10) CHARACTER SET utf8mb4) FROM t',
    "SELECT CONVERT(c, CHAR CHARACTER SET 'utf8') FROM t",
    'SELECT CONVERT(c, CHAR CHARSET utf8mb4) FROM t',
    'SELECT CONVERT(c, CHAR(10) CHARSET utf8) FROM t',
    'SELECT CONVERT(c, CHAR UNICODE) FROM t',
    'SELECT CONVERT(c, CHAR ASCII) FROM t',
    'SELECT CONVERT(c, CHAR BINARY) FROM t',
    'SELECT CONVERT(c, CHAR BYTE) FROM t',
    'SELECT CONVERT(c, CHAR(5) BYTE) FROM t',
    'SELECT CONVERT(c, CHAR(10) CHARACTER SET BINARY) FROM t',
    'SELECT CONVERT(c, DECIMAL(10,2)) FROM t',
    'SELECT CONVERT(c, UNSIGNED INTEGER) FROM t',
    // ARRAY is a CAST-only suffix: convert_args uses cast_target_base, so Peggy throws.
    'SELECT CONVERT(c, CHAR(10) ARRAY) FROM t',
    'SELECT CONVERT(c, SIGNED ARRAY) FROM t',
  ]) assertMatchesPeggy(sql)
})

test('COUNT takes ALL and a DISTINCT comma list with the count_only_arg nodes', () => {
  const args = (sql: string): Record<string, unknown> => selectExpr(sql).args as Record<string, unknown>
  assert.deepStrictEqual(args('SELECT COUNT(ALL a) FROM t'), {
    distinct: null,
    expr: { type: 'column_ref', table: null, column: 'a', collate: null },
    orderby: null,
    separator: null,
  })
  assert.deepStrictEqual(args('SELECT COUNT(ALL *) FROM t'), { expr: { type: 'star', value: '*' } })
  const list = args('SELECT COUNT(DISTINCT a, b) FROM t')
  assert.equal(list.distinct, 'DISTINCT')
  const exprList = list.expr as { type: string, parentheses?: unknown, value: unknown[] }
  assert.equal(exprList.type, 'expr_list')
  assert.equal(exprList.parentheses, undefined)
  assert.equal(exprList.value.length, 2)
  for (const sql of [
    'SELECT COUNT(ALL a) FROM t',
    'SELECT COUNT(ALL *) FROM t',
    'SELECT COUNT(DISTINCT a, b) FROM t',
    'SELECT COUNT(DISTINCT a, b, c) FROM t',
    'SELECT COUNT(DISTINCT a, UPPER(b)) FROM t',
    'SELECT COUNT(DISTINCT a, b) OVER () FROM t',
    'SELECT count(all a) FROM t',
    'SELECT SUM(DISTINCT a, b) FROM t',
    'SELECT COUNT(a, b) FROM t',
    'SELECT COUNT(ALL a, b) FROM t',
    'SELECT COUNT(DISTINCT a ORDER BY b) FROM t',
    'SELECT COUNT(ALL (a, b)) FROM t',
  ]) assertMatchesPeggy(sql)
})

test('LIKE takes double-quoted patterns, longer escapes, and parenthesized or call operands', () => {
  const right = (sql: string): Record<string, unknown> =>
    selectExpr(sql).right as Record<string, unknown>
  assert.deepStrictEqual(right("SELECT b LIKE (c) ESCAPE '|' FROM t"), {
    type: 'column_ref', table: null, column: 'c', collate: null, parentheses: true,
    escape: { type: 'ESCAPE', value: { type: 'single_quote_string', value: '|' } },
  })
  assert.deepStrictEqual(right('SELECT b LIKE "p" ESCAPE "c" FROM t'), {
    type: 'double_quote_string', value: 'p',
    escape: { type: 'ESCAPE', value: { type: 'double_quote_string', value: 'c' } },
  })
  assert.deepStrictEqual(right("SELECT b LIKE c ESCAPE 'ab' FROM t").escape,
    { type: 'ESCAPE', value: { type: 'single_quote_string', value: 'ab' } })
  for (const sql of [
    'SELECT * FROM t WHERE name LIKE "test\\\\\\\\%" ESCAPE "\\\\\\\\"',
    "SELECT * FROM users WHERE name LIKE 'test%' ESCAPE '\\\\'",
    "SELECT * FROM users WHERE name NOT LIKE 'test%' ESCAPE '\\\\'",
    'SELECT b LIKE "p" ESCAPE "c" FROM t',
    "SELECT b LIKE (c) ESCAPE '|' FROM t",
    "SELECT b LIKE MAX(c) ESCAPE '|' FROM t",
    "SELECT b LIKE (a, b) ESCAPE '|' FROM t",
    "SELECT b LIKE \"p\" ESCAPE 'c' FROM t",
    "SELECT b LIKE 'p' ESCAPE \"c\" FROM t",
    "SELECT b LIKE c ESCAPE 'xy' FROM t",
    "SELECT b LIKE CONCAT('a','b') ESCAPE '|' FROM t",
    'SELECT b LIKE (c) = 1 FROM t',
    "SELECT b NOT LIKE (c) ESCAPE 'x' FROM t",
    "SELECT b LIKE () FROM t",
    "SELECT b LIKE 'p' ESCAPE NULL ESCAPE 'x' FROM t",
    "SELECT b LIKE c COLLATE utf8_bin ESCAPE '|' FROM t",
  ]) assertMatchesPeggy(sql)
})

test('aliases: AS $a, AS "x", and GO as a bare or AS alias at select-list and table positions', () => {
  const alias = (sql: string): unknown =>
    (astOf(sql) as { columns: Array<{ as: unknown }> }).columns[0].as
  assert.equal(alias('SELECT 1 AS $a'), '$a')
  assert.equal(alias('SELECT 1 AS "x"'), 'x')
  assert.equal(alias('SELECT 1 GO'), 'GO')
  assert.equal(alias('SELECT 1 AS GO'), 'GO')
  assert.equal(alias('SELECT a go FROM t'), 'go')
  assert.equal((astOf('SELECT a FROM t GO') as { from: Array<{ as: unknown }> }).from[0].as, 'GO')
  for (const sql of [
    'SELECT 1 AS $a',
    'SELECT 1 AS "x"',
    'SELECT 1 GO',
    'SELECT a go FROM t',
    'SELECT a FROM t GO',
    'SELECT a FROM t AS GO',
    'SELECT a FROM t1 GO JOIN t2 ON t1.x = t2.y',
    'SELECT a FROM t GO WHERE a = 1',
    'DELETE FROM users GO',
    'SELECT 1 AS $ FROM t',
    'SELECT $a FROM t',
    'SELECT $a AS $b FROM t',
    'SELECT 1 MINUS',
    'SELECT 1 AS MINUS',
    'SELECT 1 PRIMARY',
    'SELECT 1 AS PRIMARY',
    'SELECT a FROM t MINUS',
    'SELECT 1 GO GO',
    'SELECT 1 AS $$ FROM t',
    'SELECT 1 AS "a""b" FROM t',
    'SELECT 1 AS "" FROM t',
    'SELECT 1 ORDER BY a GO',
    'SELECT a FROM t GROUP BY a GO',
    'UPDATE t SET a = 1 GO',
  ]) assertMatchesPeggy(sql)
})

test('COLLATE chains follow the per-node attach points of the grammar', () => {
  // column_ref: the jsonb_expr COLLATE overwrites the column rule's own one.
  assert.deepStrictEqual(selectExpr('SELECT name COLLATE utf8_bin COLLATE utf8_general_ci FROM users'),
    { type: 'column_ref', table: null, column: 'name', collate: { type: 'collate', keyword: 'collate', collate: { name: 'utf8_general_ci', symbol: null } } })
  // parenthesized operand: the outer COLLATE lands on the parenthesized node.
  assert.deepStrictEqual(selectExpr('SELECT (name COLLATE utf8_bin) COLLATE utf8_general_ci FROM users'),
    { type: 'column_ref', table: null, column: 'name', collate: { type: 'collate', keyword: 'collate', collate: { name: 'utf8_general_ci', symbol: null } }, parentheses: true })
  // strings: first in suffix, second as a direct collate key.
  assert.deepStrictEqual(selectExpr("SELECT _binary'test' COLLATE utf8_bin"),
    { type: 'single_quote_string', value: 'test', prefix: '_binary', suffix: { collate: { type: 'collate', keyword: 'collate', collate: { name: 'utf8_bin', symbol: null } } } })
  const chained = selectExpr("SELECT _binary'test' COLLATE a COLLATE b")
  assert.deepStrictEqual(chained.suffix, { collate: { type: 'collate', keyword: 'collate', collate: { name: 'a', symbol: null } } })
  assert.deepStrictEqual(chained.collate, { type: 'collate', keyword: 'collate', collate: { name: 'b', symbol: null } })
  for (const sql of [
    'SELECT name COLLATE utf8_bin COLLATE utf8_general_ci FROM users',
    'SELECT (name COLLATE utf8_bin) COLLATE utf8_general_ci FROM users',
    "SELECT _binary'test' COLLATE utf8_bin",
    "SELECT _binary'test' COLLATE utf8_bin COLLATE utf8_bin",
    "SELECT _binary'test' COLLATE a COLLATE b COLLATE c",
    'SELECT a COLLATE x COLLATE y COLLATE z FROM t',
    'SELECT 1 COLLATE x COLLATE y',
    "SELECT 'a' COLLATE x COLLATE y FROM t",
    "SELECT N'a' COLLATE x",
    "SELECT _utf8mb4'x' COLLATE utf8mb4_bin COLLATE y",
    'SELECT `name` COLLATE a COLLATE b FROM t',
    'SELECT t.name COLLATE a COLLATE b FROM t',
  ]) assertMatchesPeggy(sql)
})

test('DATE_TRUNC builds the extract_func origin node', () => {
  const node = selectExpr('SELECT DATE_TRUNC(a, MONTH) FROM t')
  assert.deepStrictEqual(node.name, { name: [{ type: 'origin', value: 'date_trunc' }] })
  const args = (node.args as { value: Record<string, unknown>[] }).value
  assert.deepStrictEqual(args[1], { type: 'origin', value: 'MONTH' })
  assert.equal(node.over, null)
  for (const sql of [
    'SELECT DATE_TRUNC(created_at, MONTH) FROM orders',
    "SELECT DATE_TRUNC('2020-01-01', month)",
    'SELECT DATE_TRUNC(a, months) FROM t',
    'SELECT DATE_TRUNC(a, NOW()) FROM t',
    'SELECT DATE_TRUNC(a) FROM t',
    'SELECT DATE_TRUNC(a, `MONTH`) FROM t',
    'SELECT DATE_TRUNC(a, DAY_HOUR) FROM t',
  ]) assertMatchesPeggy(sql)
})

test('EXISTS inside CASE takes THEN and ELSE after the subquery', () => {
  for (const sql of [
    "SELECT CASE WHEN EXISTS (SELECT 1 FROM orders WHERE user_id = users.id) THEN 'has_orders' ELSE 'no_orders' END FROM users",
    'SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM t) THEN 1 ELSE 2 END FROM t',
    'SELECT CASE WHEN a = 1 THEN EXISTS (SELECT 1 FROM t) ELSE 2 END FROM t',
    'SELECT IF(EXISTS (SELECT 1 FROM t), 1, 2) FROM t',
    'SELECT CASE WHEN EXISTS (SELECT 1 FROM t) AND EXISTS (SELECT 2 FROM u) THEN 1 ELSE 2 END FROM t',
  ]) assertMatchesPeggy(sql)
  const node = selectExpr('SELECT CASE WHEN EXISTS (SELECT 1 FROM t) THEN 1 ELSE 2 END FROM t')
  const args = node.args as Array<Record<string, unknown>>
  const cond = args[0].cond as Record<string, unknown>
  assert.equal(cond.type, 'function')
  assert.deepStrictEqual((cond.name as { name: Array<Record<string, unknown>> }).name[0], { type: 'default', value: 'EXISTS' })
})

test('qualified function calls and dotted table names match the grammar accept-lists', () => {
  assert.deepStrictEqual(selectExpr('SELECT mydb.UPPER(name) FROM users').name, {
    name: [{ type: 'default', value: 'UPPER' }],
    schema: { type: 'default', value: 'mydb' },
  })
  for (const sql of [
    'SELECT mydb.UPPER(name) FROM users',
    'SELECT mydb.myfunc(id) FROM users',
    'SELECT schema.myfunc(id) FROM users',
    'SELECT mydb.`UPPER`(name) FROM users',
    'SELECT `mydb`.UPPER(name) FROM users',
    'SELECT mydb.myfunc() FROM t',
    'SELECT mydb.myfunc FROM t',
    'SELECT mydb.myfunc(a, b) FROM t',
    'SELECT mydb.count(a) FROM t',
    'SELECT mydb.cast(a AS CHAR) FROM t',
    'SELECT mydb.upper(a) OVER () FROM t',
    'SELECT mydb.UPPER(name) COLLATE x FROM t',
    'SELECT a.b.c(id) FROM t',
    'SELECT mydb.date_add(a, 1) FROM t',
    'SELECT mydb.interval(1,2) FROM t',
    'SELECT * FROM db.table',
    'SELECT * FROM db.select',
    'SELECT * FROM db.TABLE t2',
    'SELECT * FROM table.db',
    'SELECT db.table FROM t',
    'UPDATE db.table SET a = 1',
    'DELETE FROM db.table',
    'INSERT INTO db.table VALUES (1)',
  ]) assertMatchesPeggy(sql)
})

test('unary ±/!/~ INTERVAL heads nest as plain unary_expr nodes over the interval', () => {
  for (const sql of [
    'SELECT -INTERVAL 1 DAY + NOW() FROM t',
    'SELECT +INTERVAL 1 DAY + NOW() FROM t',
    'SELECT ~INTERVAL 1 DAY + NOW() FROM t',
    'SELECT !INTERVAL 1 DAY + NOW() FROM t',
    'SELECT - -INTERVAL 1 DAY + NOW() FROM t',
    'SELECT -INTERVAL 1 DAY + INTERVAL 1 DAY + NOW() FROM t',
    'SELECT - INTERVAL 1 DAY + NOW() FROM t',
    'SELECT -INTERVAL 1 DAY FROM t',
    'SELECT -INTERVAL 1 DAY - NOW() FROM t',
    'SELECT 1 + -INTERVAL 1 DAY FROM t',
    'SELECT * FROM t WHERE -INTERVAL 1 DAY + NOW() = x',
    "SELECT -INTERVAL '1' DAY + NOW() FROM t",
    'SELECT NOT -INTERVAL 1 DAY + NOW() FROM t',
    'SELECT -INTERVAL(a, b) + 1 FROM t',
    'UPDATE t SET a = 1 WHERE -INTERVAL 1 DAY + NOW() < b',
    'INSERT INTO t VALUES (-INTERVAL 1 DAY + NOW())',
    'SELECT ~~~INTERVAL 1 DAY + NOW() FROM t',
  ]) assertMatchesPeggy(sql)
  const node = selectExpr('SELECT -INTERVAL 1 DAY + NOW() FROM t')
  assert.equal(node.operator, '+')
  assert.deepStrictEqual(node.left, {
    type: 'unary_expr',
    operator: '-',
    expr: { type: 'interval', expr: { type: 'number', value: 1 }, unit: 'day' },
  })
})

// Every step 2f converted form parses natively (no fallback) under the trap build.
const STEP2F_SQL = [
  'SELECT CAST(col AS CHAR(12) ARRAY) FROM t',
  'SELECT CAST(col AS UNSIGNED ARRAY) FROM t',
  'SELECT CAST(col AS DECIMAL(10,2) ARRAY) FROM t',
  'SELECT CAST(col AS CHAR BYTE) FROM t',
  'SELECT CONVERT(c, CHAR(10) CHARACTER SET utf8mb4) FROM t',
  'SELECT CONVERT(c, CHAR CHARSET utf8mb4) FROM t',
  'SELECT CONVERT(c, CHAR UNICODE) FROM t',
  'SELECT CONVERT(c, CHAR BYTE) FROM t',
  'SELECT COUNT(ALL a) FROM t',
  'SELECT COUNT(DISTINCT a, b) FROM t',
  'SELECT * FROM t WHERE name LIKE "test\\\\\\\\%" ESCAPE "\\\\\\\\"',
  "SELECT b LIKE (c) ESCAPE '|' FROM t",
  "SELECT b LIKE MAX(c) ESCAPE '|' FROM t",
  'SELECT 1 AS $a',
  'SELECT 1 AS "x"',
  'SELECT 1 GO',
  'SELECT a FROM t GO',
  'SELECT name COLLATE utf8_bin COLLATE utf8_general_ci FROM users',
  'SELECT (name COLLATE utf8_bin) COLLATE utf8_general_ci FROM users',
  "SELECT _binary'test' COLLATE utf8_bin",
  'SELECT DATE_TRUNC(created_at, MONTH) FROM orders',
  "SELECT CASE WHEN EXISTS (SELECT 1 FROM orders WHERE user_id = users.id) THEN 'has_orders' ELSE 'no_orders' END FROM users",
  'SELECT mydb.UPPER(name) FROM users',
  'SELECT schema.myfunc(id) FROM users',
  'SELECT * FROM db.table',
  'SELECT -INTERVAL 1 DAY + NOW() FROM t',
]

test('step 2f forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(STEP2F_SQL)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})
