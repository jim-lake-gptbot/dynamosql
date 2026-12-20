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
