import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';

const parser = new Parser();

// MySQL 8.4 rejects AS, IGNORE or REPLACE with no query after it (error 1064, syntax error).
function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

function assertRejectedAt(sql: string, line: number, column: number) {
  assert.throws(
    () => parser.astify(sql),
    (err: unknown) => {
      const location = (err as { location?: { start: { line: number, column: number } } }).location;
      assert.ok(location, `no location for: ${sql}`);
      assert.strictEqual(location.start.line, line, `line for: ${sql}`);
      assert.strictEqual(location.start.column, column, `column for: ${sql}`);
      return true;
    },
    sql,
  );
}

test('CREATE TABLE ... AS with no query is rejected', () => {
  assertRejectedAt('CREATE TABLE t1 AS', 1, 19);
  assertRejected('CREATE TABLE t4 (a INT) AS');
  assertRejected('CREATE TABLE t8 IGNORE AS');
});

test('CREATE TABLE ... IGNORE or REPLACE with no query is rejected', () => {
  assertRejectedAt('CREATE TABLE t2 IGNORE', 1, 23);
  assertRejected('CREATE TABLE t3 REPLACE');
  assertRejected('CREATE TABLE t5 (a INT) IGNORE');
});

test('CREATE TABLE with table options and AS with no query is rejected', () => {
  assertRejected('CREATE TABLE t9 ENGINE=MEMORY AS');
});

test('CREATE TABLE with no query and no AS, IGNORE or REPLACE stays accepted', () => {
  assert.strictEqual(parser.astify('CREATE TABLE t6').type, 'create');
  assert.strictEqual(parser.astify('CREATE TABLE t7 ENGINE=MEMORY').type, 'create');
});

test('CREATE TABLE with AS, IGNORE or REPLACE and a query keeps its query', () => {
  const ast = parser.astify('CREATE TABLE t9 REPLACE AS SELECT 1');
  assert.strictEqual(ast.type, 'create');
  assert.strictEqual(ast.ignore_replace, 'replace');
  assert.strictEqual(ast.as, 'as');
  assert.ok(ast.query_expr);
});
