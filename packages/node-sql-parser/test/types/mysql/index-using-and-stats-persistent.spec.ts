import assert from 'node:assert';
import { test } from 'node:test';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isAlter, isCreateIndex } from './types.guard.ts';

const parser = new Parser();

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

test('CREATE INDEX USING after the column list sets index_using', () => {
  const ast = parser.astify('CREATE INDEX ix5 ON t (a) USING BTREE');
  assertType(isCreateIndex, ast);
  assert.deepStrictEqual(ast.index_using, { keyword: 'using', type: 'btree' });
  assert.strictEqual(ast.index_options, null);
});

test('CREATE UNIQUE INDEX USING after the column list sets index_using', () => {
  const ast = parser.astify('CREATE UNIQUE INDEX ux5 ON t (b) USING BTREE');
  assertType(isCreateIndex, ast);
  assert.deepStrictEqual(ast.index_using, { keyword: 'using', type: 'btree' });
  assert.strictEqual(ast.index_options, null);
});

test('CREATE INDEX USING before ON sets index_using', () => {
  const ast = parser.astify('CREATE INDEX idx USING HASH ON t (col)');
  assertType(isCreateIndex, ast);
  assert.deepStrictEqual(ast.index_using, { keyword: 'using', type: 'hash' });
  assert.strictEqual(ast.index_options, null);
});

test('CREATE INDEX with USING before ON and after the column list keeps the leading one in index_using', () => {
  const ast = parser.astify('CREATE INDEX idx USING HASH ON t (col) USING BTREE');
  assertType(isCreateIndex, ast);
  assert.deepStrictEqual(ast.index_using, { keyword: 'using', type: 'hash' });
  assert.deepStrictEqual(ast.index_options, [{ keyword: 'using', type: 'btree' }]);
});

test('CREATE INDEX USING followed by KEY_BLOCK_SIZE keeps the other options', () => {
  const ast = parser.astify('CREATE INDEX idx1 ON users (name) USING BTREE KEY_BLOCK_SIZE = 8');
  assertType(isCreateIndex, ast);
  assert.deepStrictEqual(ast.index_using, { keyword: 'using', type: 'btree' });
  assert.strictEqual(ast.index_options.length, 1);
  assert.strictEqual(ast.index_options[0].type, 'key_block_size');
});

test('CREATE INDEX sqlify puts USING after the column list', () => {
  const sql = parser.sqlify(parser.astify('CREATE INDEX ix5 ON t (a) USING BTREE', { database: 'mysql' }), { database: 'mysql' });
  assert.strictEqual(sql, 'CREATE INDEX `ix5` ON `t` (`a`) USING BTREE');
});

test('ALTER TABLE STATS_PERSISTENT with = 1 sets value to "1"', () => {
  const ast = parser.astify('ALTER TABLE t STATS_PERSISTENT=1');
  assertType(isAlter, ast);
  const expr = ast.expr[0];
  assert.strictEqual(expr.resource, 'stats_persistent');
  assert.strictEqual(expr.keyword, 'stats_persistent');
  assert.strictEqual(expr.symbol, '=');
  assert.strictEqual(expr.stats_persistent, '1');
});

test('ALTER TABLE STATS_PERSISTENT with = 0 sets value to "0"', () => {
  const ast = parser.astify('ALTER TABLE t STATS_PERSISTENT=0');
  assertType(isAlter, ast);
  assert.strictEqual(ast.expr[0].stats_persistent, '0');
});

test('ALTER TABLE STATS_PERSISTENT with = DEFAULT sets value to "default"', () => {
  const ast = parser.astify('ALTER TABLE t STATS_PERSISTENT=DEFAULT');
  assertType(isAlter, ast);
  assert.strictEqual(ast.expr[0].stats_persistent, 'default');
});

test('ALTER TABLE STATS_PERSISTENT without = keeps symbol null', () => {
  const ast = parser.astify('ALTER TABLE t STATS_PERSISTENT 1');
  assertType(isAlter, ast);
  assert.strictEqual(ast.expr[0].symbol, null);
  assert.strictEqual(ast.expr[0].stats_persistent, '1');
});

test('ALTER TABLE STATS_PERSISTENT sqlify prints the value', () => {
  const sql = parser.sqlify(parser.astify('ALTER TABLE t STATS_PERSISTENT=DEFAULT', { database: 'mysql' }), { database: 'mysql' });
  assert.strictEqual(sql, 'ALTER TABLE `t` STATS_PERSISTENT = DEFAULT');
});

test('STATS_PERSISTENT rejects values other than DEFAULT, 0 and 1', () => {
  assertRejected('ALTER TABLE t STATS_PERSISTENT=2');
  assertRejected('ALTER TABLE t STATS_PERSISTENT=TRUE');
});
