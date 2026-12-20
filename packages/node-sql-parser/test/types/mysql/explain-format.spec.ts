import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'module';
import { Parser } from './parser-loader.mjs';

// Peggy-only bundle, used as the reference for deep-equality checks.
const require = createRequire(import.meta.url);
const { Parser: PeggyParser } = require('../../../bench-results/peggy-build/mysql.js');

const opts = { database: 'MySQL' };
const parser = new Parser();
const peggy = new PeggyParser();

function explainOf(sql: string) {
  const ast = parser.astify(sql, opts);
  assert.strictEqual(ast.type, 'explain', sql);
  return ast;
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql, opts), undefined, sql);
  assert.throws(() => parser.parse(sql, opts), undefined, sql);
}

test('EXPLAIN FORMAT values are normalized to upper case', () => {
  assert.strictEqual(explainOf('EXPLAIN FORMAT=JSON SELECT a FROM t').format, 'JSON');
  assert.strictEqual(explainOf('EXPLAIN FORMAT=TREE SELECT a FROM t').format, 'TREE');
  assert.strictEqual(explainOf('EXPLAIN FORMAT=TRADITIONAL SELECT a FROM t').format, 'TRADITIONAL');
  assert.strictEqual(explainOf('explain format = json select a from t').format, 'JSON');
  assert.strictEqual(explainOf("EXPLAIN FORMAT='tree' SELECT a FROM t").format, 'TREE');
  assert.strictEqual(explainOf('EXPLAIN FORMAT="TRADITIONAL" SELECT a FROM t').format, 'TRADITIONAL');
});

test('FORMAT does not change the child SELECT', () => {
  const withFormat = explainOf('EXPLAIN FORMAT=JSON SELECT a FROM t WHERE a = 1');
  const plain = explainOf('EXPLAIN SELECT a FROM t WHERE a = 1');
  assert.deepStrictEqual(withFormat.expr, plain.expr);
  assert.strictEqual(withFormat.expr.type, 'select');
  assert.strictEqual(withFormat.expr.where.operator, '=');
});

test('plain EXPLAIN has no format key', () => {
  const ast = explainOf('EXPLAIN SELECT a FROM t');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(ast, 'format'), false);
  assert.strictEqual(ast.expr.type, 'select');
});

test('sqlify emits FORMAT before the child statement', () => {
  assert.strictEqual(
    parser.sqlify(explainOf('EXPLAIN FORMAT=JSON SELECT a FROM t'), opts),
    'EXPLAIN FORMAT=JSON SELECT `a` FROM `t`',
  );
  assert.strictEqual(
    parser.sqlify(explainOf("EXPLAIN FORMAT='tree' SELECT a FROM t"), opts),
    'EXPLAIN FORMAT=TREE SELECT `a` FROM `t`',
  );
  assert.strictEqual(
    parser.sqlify(explainOf('EXPLAIN SELECT a FROM t'), opts),
    'EXPLAIN SELECT `a` FROM `t`',
  );
});

test('parse -> sqlify -> parse gives an equal AST', () => {
  const sqls = [
    'EXPLAIN FORMAT=JSON SELECT a FROM t',
    'EXPLAIN FORMAT=TREE SELECT a, b FROM t WHERE a > 1',
    'EXPLAIN FORMAT=TRADITIONAL SELECT a FROM t',
    'EXPLAIN SELECT a FROM t',
  ];
  for (const sql of sqls) {
    const ast = parser.astify(sql, opts);
    const out = parser.sqlify(ast, opts);
    assert.deepStrictEqual(parser.astify(out, opts), ast, sql);
  }
});

test('FORMAT statements match the Peggy reference for astify and parse', () => {
  const sqls = [
    'EXPLAIN FORMAT=JSON SELECT a FROM t',
    'explain format = tree select a from t',
    "EXPLAIN FORMAT='TRADITIONAL' SELECT a FROM t",
  ];
  for (const sql of sqls) {
    assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts), sql);
    assert.deepStrictEqual(parser.parse(sql, opts), peggy.parse(sql, opts), sql);
  }
});

test('duplicate FORMAT is rejected', () => {
  assertRejected('EXPLAIN FORMAT=JSON FORMAT=TREE SELECT a FROM t');
  assertRejected('EXPLAIN FORMAT=TRADITIONAL FORMAT=JSON SELECT 1');
});

test('unknown FORMAT value is rejected', () => {
  assertRejected('EXPLAIN FORMAT=XML SELECT a FROM t');
  assertRejected("EXPLAIN FORMAT='YAML' SELECT a FROM t");
});

test('FORMAT without a child statement is rejected', () => {
  assertRejected('EXPLAIN FORMAT=JSON');
  assertRejected('EXPLAIN FORMAT=JSON t');
  assertRejected('EXPLAIN FORMAT=JSON t a');
});

test('FORMAT without = is rejected', () => {
  assertRejected('EXPLAIN FORMAT JSON SELECT a FROM t');
});
