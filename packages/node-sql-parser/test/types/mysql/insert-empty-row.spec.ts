import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isInsert_Replace } from './types.guard.ts';

const parser = new Parser();

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

test('INSERT with empty column list and empty row gives empty columns and empty expr_list', () => {
  const ast = parser.astify('INSERT INTO orders () VALUES ()');
  assertType(isInsert_Replace, ast);
  assert.deepStrictEqual(ast.columns, []);
  assert.strictEqual(ast.values?.type, 'values');
  if (ast.values?.type !== 'values') assert.fail('expected values');
  assert.strictEqual(ast.values.values.length, 1);
  assert.strictEqual(ast.values.values[0].type, 'expr_list');
  assert.deepStrictEqual(ast.values.values[0].value, []);
});

test('INSERT with no column list and empty row gives columns null and empty expr_list', () => {
  const ast = parser.astify('INSERT INTO orders VALUES ()');
  assertType(isInsert_Replace, ast);
  assert.strictEqual(ast.columns, null);
  if (ast.values?.type !== 'values') assert.fail('expected values');
  assert.strictEqual(ast.values.values.length, 1);
  assert.deepStrictEqual(ast.values.values[0].value, []);
});

test('INSERT with several empty rows gives one empty expr_list per row', () => {
  const ast = parser.astify('INSERT INTO orders () VALUES (), ()');
  assertType(isInsert_Replace, ast);
  if (ast.values?.type !== 'values') assert.fail('expected values');
  assert.strictEqual(ast.values.values.length, 2);
  for (const row of ast.values.values) {
    assert.strictEqual(row.type, 'expr_list');
    assert.deepStrictEqual(row.value, []);
  }
});

test('INSERT with ROW() empty rows keeps the ROW prefix on each row', () => {
  const ast = parser.astify('INSERT INTO orders VALUES ROW(), ROW()');
  assertType(isInsert_Replace, ast);
  if (ast.values?.type !== 'values') assert.fail('expected values');
  assert.strictEqual(ast.values.values.length, 2);
  for (const row of ast.values.values) {
    assert.deepStrictEqual(row.value, []);
    assert.strictEqual(row.prefix, 'row');
  }
});

test('REPLACE with empty column list and empty row gives empty columns', () => {
  const ast = parser.astify('REPLACE INTO orders () VALUES ()');
  assertType(isInsert_Replace, ast);
  assert.strictEqual(ast.type, 'replace');
  assert.deepStrictEqual(ast.columns, []);
  if (ast.values?.type !== 'values') assert.fail('expected values');
  assert.deepStrictEqual(ast.values.values[0].value, []);
});

test('INSERT with empty row and ON DUPLICATE KEY UPDATE keeps the update set', () => {
  const ast = parser.astify('INSERT INTO orders () VALUES () ON DUPLICATE KEY UPDATE name = "Jane"');
  assertType(isInsert_Replace, ast);
  assert.deepStrictEqual(ast.columns, []);
  if (ast.values?.type !== 'values') assert.fail('expected values');
  assert.deepStrictEqual(ast.values.values[0].value, []);
  assert.ok(ast.on_duplicate_update);
  assert.strictEqual(ast.on_duplicate_update.set.length, 1);
  assert.strictEqual(ast.on_duplicate_update.set[0].column, 'name');
});

test('empty column list records the all-columns table entry in columnList', () => {
  const { columnList, tableList } = parser.parse('INSERT INTO orders () VALUES ()');
  assert.ok(tableList.includes('insert::null::orders'));
  assert.ok(columnList.includes('insert::orders::(.*)'));
});

test('sqlify keeps the empty column list and empty row', () => {
  assert.strictEqual(
    parser.sqlify(parser.astify('INSERT INTO orders () VALUES ()')),
    'INSERT INTO `orders` () VALUES ()',
  );
  assert.strictEqual(
    parser.sqlify(parser.astify('INSERT INTO orders () VALUES (), ()')),
    'INSERT INTO `orders` () VALUES (), ()',
  );
  assert.strictEqual(
    parser.sqlify(parser.astify('INSERT INTO orders VALUES ()')),
    'INSERT INTO `orders` VALUES ()',
  );
  assert.strictEqual(
    parser.sqlify(parser.astify('REPLACE INTO orders () VALUES ()')),
    'REPLACE INTO `orders` () VALUES ()',
  );
});

test('sqlify output re-parses to the same empty-row AST', () => {
  const sql = 'INSERT INTO orders () VALUES ()';
  const once = parser.sqlify(parser.astify(sql));
  const twice = parser.sqlify(parser.astify(once));
  assert.strictEqual(twice, once);
});

test('MySQL rejects these forms, so the parser must too', () => {
  // Column count mismatch: MySQL 8.4 returns error 1136.
  assertRejected('INSERT INTO orders () VALUES (1)');
  // Standalone VALUES cannot take an empty row: MySQL 8.4 returns error 1064.
  assertRejected('VALUES ()');
  // Stray second row group: MySQL 8.4 returns error 1064.
  assertRejected('INSERT INTO orders () VALUES ()()');
  // Column list after an empty column list: MySQL 8.4 returns error 1064.
  assertRejected('INSERT INTO orders () (1)');
});
