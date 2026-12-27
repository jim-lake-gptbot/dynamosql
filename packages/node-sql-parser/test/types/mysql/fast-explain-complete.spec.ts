import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// EXPLAIN of a set operation chain or of a write statement (UPDATE, DELETE, INSERT, REPLACE),
// plain and with FORMAT=. The Peggy build is the reference: fast output must deep-equal it.
// Run this spec on the fast build and again with NODE_SQL_PARSER_BUILD set to the Peggy build.

const opts = { database: 'MySQL' }

interface ExplainNode {
  type: string
  expr: Record<string, unknown>
  format?: string
}

function explainOf(sql: string): ExplainNode {
  return new Parser().astify(sql, opts) as unknown as ExplainNode
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

// Round trip: sqlify the whole EXPLAIN, reparse it, and compare with the original AST.
function assertRoundTrip(sql: string): void {
  const parser = new Parser()
  const ast = parser.astify(sql, opts)
  const text = parser.sqlify(ast, opts)
  assert.deepStrictEqual(parser.astify(text, opts), ast, `${sql} -> ${text}`)
}

test('EXPLAIN UNION ALL gives a select chain with set_op and the second branch', () => {
  const ast = explainOf('EXPLAIN SELECT 1 AS a UNION ALL SELECT 2')
  assert.strictEqual(ast.type, 'explain')
  assert.strictEqual(ast.expr.type, 'select')
  assert.strictEqual(ast.expr.set_op, 'union all')
  const next = ast.expr._next as Record<string, unknown>
  assert.strictEqual(next.type, 'select')
  assert.strictEqual(ast.format, undefined)
})

test('UNION ALL is case-insensitive and keeps the set operator in lower case', () => {
  const ast = explainOf('explain select 1 union all select 2')
  assert.strictEqual(ast.expr.set_op, 'union all')
})

test('EXPLAIN UPDATE, DELETE, INSERT and REPLACE give their own node type under expr', () => {
  assert.strictEqual(explainOf('EXPLAIN UPDATE t SET a = 1 WHERE b = 2').expr.type, 'update')
  assert.strictEqual(explainOf('EXPLAIN DELETE FROM t WHERE a = 1').expr.type, 'delete')
  assert.strictEqual(explainOf('EXPLAIN INSERT INTO t VALUES (1, 2)').expr.type, 'insert')
  assert.strictEqual(explainOf('EXPLAIN REPLACE INTO t (a, b) VALUES (1, 2)').expr.type, 'replace')
})

test('EXPLAIN UPDATE keeps the SET assignment and WHERE of the child', () => {
  const expr = explainOf('EXPLAIN UPDATE t SET a = 1 WHERE b = 2').expr
  const set = expr.set as Array<Record<string, unknown>>
  assert.strictEqual(set.length, 1)
  assert.strictEqual(set[0].column, 'a')
  assert.notStrictEqual(expr.where, null)
})

test('EXPLAIN INSERT ... SET keeps the set list and has no column list', () => {
  const expr = explainOf('EXPLAIN INSERT INTO t SET a = 1').expr
  assert.strictEqual(expr.type, 'insert')
  assert.strictEqual(expr.columns, null)
  assert.strictEqual((expr.set as unknown[]).length, 1)
})

test('FORMAT= is stored uppercase on the explain node for each format and for a write child', () => {
  assert.strictEqual(explainOf('EXPLAIN FORMAT=JSON SELECT 1 UNION SELECT 2').format, 'JSON')
  assert.strictEqual(explainOf('EXPLAIN FORMAT=TREE UPDATE t SET a = 1').format, 'TREE')
  assert.strictEqual(explainOf("EXPLAIN FORMAT='TRADITIONAL' DELETE FROM t").format, 'TRADITIONAL')
  assert.strictEqual(explainOf('explain format = json insert into t values (1)').format, 'JSON')
})

test('parentheses on the branches keep the group, and ORDER BY and LIMIT stay with the union', () => {
  const ast = explainOf('EXPLAIN (SELECT 1 AS a) UNION (SELECT 2) ORDER BY a LIMIT 1')
  assert.strictEqual(ast.expr.type, 'select')
  assert.strictEqual(ast.expr.set_op, 'union')
  assert.notStrictEqual(ast.expr._orderby, undefined)
  assert.notStrictEqual(ast.expr._orderby, null)
  assert.notStrictEqual(ast.expr._limit, undefined)
  assert.notStrictEqual(ast.expr._limit, null)
  const next = ast.expr._next as Record<string, unknown>
  assert.strictEqual(next.orderby, null)
  assert.strictEqual(next.limit, null)
})

test('a set operation with a trailing ORDER BY and LIMIT parses with both on the union', () => {
  const ast = explainOf('EXPLAIN FORMAT=JSON SELECT 1 AS a UNION ALL SELECT 2 ORDER BY a LIMIT 1')
  assert.strictEqual(ast.format, 'JSON')
  assert.notStrictEqual(ast.expr._orderby, null)
  assert.notStrictEqual(ast.expr._limit, null)
})

test('a placeholder in a write child parses as a parameter, not a literal', () => {
  // MySQL 8.4 accepts `?` in these forms only as the text of a PREPARE statement.
  const expr = explainOf('EXPLAIN INSERT INTO t VALUES (?, ?)').expr
  assert.strictEqual(expr.type, 'insert')
  const values = expr.values as { values: Array<{ value: Array<Record<string, unknown>> }> }
  assert.strictEqual(values.values[0].value.length, 2)
  assert.strictEqual(values.values[0].value[0].type, 'origin')
})

test('a trailing semicolon wraps the explain in a one-element list', () => {
  const parsed = new Parser().parse('EXPLAIN UPDATE t SET a = 1;', opts) as unknown as { ast: ExplainNode[] }
  assert.ok(Array.isArray(parsed.ast))
  assert.strictEqual(parsed.ast.length, 1)
  assert.strictEqual(parsed.ast[0].type, 'explain')
  assert.strictEqual(parsed.ast[0].expr.type, 'update')
})

test('a leading comment and mixed case on the write child do not change the AST', () => {
  const plain = explainOf('EXPLAIN UPDATE t SET a = 1')
  assert.deepStrictEqual(explainOf('EXPLAIN /* c */ update t set a = 1'), plain)
})

test('tableList and columnList name the write target and the union operands', () => {
  const parsed = new Parser().parse('EXPLAIN DELETE FROM t WHERE a = 1', opts)
  assert.ok(parsed.tableList.includes('delete::null::t'))
  const union = new Parser().parse('EXPLAIN SELECT a FROM u UNION ALL SELECT b FROM v', opts)
  assert.ok(union.tableList.includes('select::null::u'))
  assert.ok(union.tableList.includes('select::null::v'))
})

test('EXPLAIN t col stays a DESCRIBE-style desc node', () => {
  const ast = new Parser().astify('EXPLAIN t a', opts) as unknown as { type: string; keyword: string }
  assert.strictEqual(ast.type, 'desc')
  assert.strictEqual(ast.keyword, 'explain')
})

test('round trip: sqlify then reparse gives the same AST for each form', () => {
  for (const sql of [
    'EXPLAIN SELECT 1 AS a UNION ALL SELECT 2',
    'EXPLAIN UPDATE t SET a = 1 WHERE b = 2',
    'EXPLAIN FORMAT=TREE DELETE FROM t WHERE a = 1',
    'EXPLAIN INSERT INTO t VALUES (1, 2)',
    'EXPLAIN REPLACE INTO t (a, b) VALUES (1, 2)',
    'EXPLAIN INSERT INTO t SET a = 1',
  ]) {
    assertRoundTrip(sql)
  }
})

// Pre-existing: the shared union serializer prints `ORDER BY a` as `ORDER BY a ASC`, so the
// reparsed AST differs from the original (`type` becomes 'ASC'), with or without EXPLAIN. These
// two forms check that the union tail survives and that the reparse matches Peggy's reparse.
function assertRoundTripMatchesPeggy(sql: string): void {
  const parser = new Parser()
  const text = parser.sqlify(parser.astify(sql, opts), opts)
  assert.match(text, /ORDER BY .* LIMIT 1$/, text)
  assert.deepStrictEqual(parser.astify(text, opts), new PeggyParser().astify(text, opts), text)
}

test('a FORMAT union with ORDER BY and LIMIT on a column name survives sqlify and reparse', () => {
  assertRoundTripMatchesPeggy('EXPLAIN FORMAT=JSON SELECT 1 AS a UNION SELECT 2 ORDER BY a LIMIT 1')
})

test('a parenthesized union with ORDER BY and LIMIT on a column name survives sqlify and reparse', () => {
  assertRoundTripMatchesPeggy('EXPLAIN (SELECT 1 AS a) UNION (SELECT 2) ORDER BY a LIMIT 1')
})

test('malformed write children are rejected, as MySQL rejects them', () => {
  for (const sql of [
    'EXPLAIN UPDATE t SET',
    'EXPLAIN INSERT INTO t',
    'EXPLAIN DELETE FROM',
    'EXPLAIN REPLACE INTO t',
    'EXPLAIN FORMAT=JSON UPDATE t SET',
    'EXPLAIN SELECT 1 UNION',
    'EXPLAIN SELECT 1 UNION ALL',
  ]) {
    assertRejected(sql)
  }
})

test('a bad FORMAT name or missing FORMAT value is rejected', () => {
  assertRejected('EXPLAIN FORMAT=XML SELECT 1')
  assertRejected('EXPLAIN FORMAT= UPDATE t SET a = 1')
})

// These forms must reach the fast path with no Peggy fallback. The trap throws FastOnlyTrap
// whenever Peggy is entered, so a child process with MYSQL_FAST_ONLY_TRAP=1 shows the route.
const FAST_ONLY_SQL = [
  'EXPLAIN UPDATE t SET a = 1 WHERE b = 2',
  'EXPLAIN DELETE FROM t WHERE a = 1',
  'EXPLAIN INSERT INTO t VALUES (1, 2)',
  'EXPLAIN INSERT INTO t SET a = 1',
  'EXPLAIN REPLACE INTO t (a, b) VALUES (1, 2)',
  'EXPLAIN FORMAT=JSON UPDATE t SET a = 1',
  'EXPLAIN FORMAT=TREE DELETE FROM t WHERE a = 1',
  "EXPLAIN FORMAT='TRADITIONAL' INSERT INTO t (a) VALUES (1)",
]

test('fast-supported EXPLAIN write forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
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

// Wave 2i converted the EXPLAIN-of-UNION child (the grammar's explain_child includes set_op_stmt;
// the old decline rested on a comment claiming the opposite). The child now stays on the fast
// path: under the trap it must parse, and the deep-equal test below covers the result.
const EXPLAIN_CHAIN_2I = [
  'EXPLAIN SELECT 1 UNION ALL SELECT 2',
  'EXPLAIN SELECT a FROM t UNION SELECT b FROM u ORDER BY a LIMIT 1',
  'EXPLAIN (SELECT a FROM t) UNION (SELECT b FROM u)',
  'EXPLAIN SELECT a FROM t UNION (SELECT b FROM u)',
  'EXPLAIN SELECT a FROM t MINUS SELECT b FROM u',
  'EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c',
]

test('EXPLAIN of chain children stays on the fast path (wave 2i)', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    for (const sql of ${JSON.stringify(EXPLAIN_CHAIN_2I)}) new Parser().astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
  const peggy = new PeggyParser()
  const fast = new Parser()
  for (const sql of EXPLAIN_CHAIN_2I) {
    assert.deepStrictEqual(fast.parse(sql, opts), peggy.parse(sql, opts), sql)
  }
})

// Fast AST must deep-equal Peggy's, for every accepted input of this spec.
test('fast and Peggy parse results are deep-equal for every accepted form', () => {
  const fast = new Parser()
  const peggy = new PeggyParser()
  for (const sql of [
    ...FAST_ONLY_SQL,
    'EXPLAIN SELECT 1 AS a UNION ALL SELECT 2',
    'EXPLAIN FORMAT=JSON SELECT 1 AS a UNION SELECT 2 ORDER BY a LIMIT 1',
    'EXPLAIN (SELECT 1 AS a) UNION (SELECT 2) ORDER BY a LIMIT 1',
    'EXPLAIN /* c */ UPDATE t SET a = 1;',
    'EXPLAIN t a',
  ]) {
    assert.deepStrictEqual(fast.parse(sql, opts), peggy.parse(sql, opts), sql)
  }
})
