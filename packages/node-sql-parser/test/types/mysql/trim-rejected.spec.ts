import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isFunction } from './types.guard.ts';

const parser = new Parser();

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

// MySQL 8.4 returns ERROR 1064 (42000) for each of these forms. TRIM accepts only the
// trim_func_clause shapes, so an empty argument list and a comma-separated list are syntax errors.
test('TRIM with two comma-separated arguments is rejected', () => {
  assertRejected('SELECT TRIM("", "") AS result');
  assertRejected('SELECT TRIM("a","b","c")');
  assertRejected('SELECT trim(1, 2) FROM t');
});

test('TRIM with no arguments is rejected', () => {
  assertRejected('SELECT TRIM()');
});

test('TRIM("", "") error points at the comma', () => {
  assert.throws(
    () => parser.astify('SELECT TRIM("", "") AS result'),
    (err: { location?: { start: { line: number; column: number } } }) => {
      assert.strictEqual(err.location?.start.line, 1);
      assert.strictEqual(err.location?.start.column, 15);
      return true;
    },
  );
});

test('TRIM with one argument, with and without a space before the parenthesis, is accepted', () => {
  for (const sql of ['SELECT TRIM("a")', 'SELECT TRIM ("a")']) {
    const ast = parser.astify(sql);
    assertType(isSelect, ast);
    const expr = ast.columns[0].expr;
    assertType(isFunction, expr);
    assert.strictEqual(expr.name.name[0].value, 'trim');
    assert.strictEqual(expr.args.value.length, 1);
  }
});

test('trim as a column name is still a column reference', () => {
  const bare = parser.astify('SELECT trim FROM t');
  assertType(isSelect, bare);
  assert.strictEqual(bare.columns[0].expr.type, 'column_ref');
  assert.strictEqual(bare.columns[0].expr.column, 'trim');

  const qualified = parser.astify('SELECT t.trim FROM t');
  assertType(isSelect, qualified);
  assert.strictEqual(qualified.columns[0].expr.type, 'column_ref');
  assert.strictEqual(qualified.columns[0].expr.table, 't');
  assert.strictEqual(qualified.columns[0].expr.column, 'trim');
});

test('LENGTH and LTRIM with two arguments stay accepted', () => {
  // MySQL accepts the syntax and fails at run time with ERROR 1582, so the parser must keep them.
  assert.doesNotThrow(() => parser.astify('SELECT LENGTH("", "")'));
  assert.doesNotThrow(() => parser.astify('SELECT LTRIM("", "")'));
});
