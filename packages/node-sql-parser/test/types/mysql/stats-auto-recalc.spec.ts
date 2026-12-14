import assert from 'node:assert';
import { test } from 'node:test';
import { Parser } from './parser-loader.mjs';

const parser = new Parser();

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

test('ALTER TABLE STATS_AUTO_RECALC with = 1 sets value to "1"', () => {
  const ast = parser.astify('ALTER TABLE u STATS_AUTO_RECALC=1');
  const expr = ast.expr[0];
  assert.strictEqual(expr.resource, 'stats_auto_recalc');
  assert.strictEqual(expr.keyword, 'stats_auto_recalc');
  assert.strictEqual(expr.symbol, '=');
  assert.strictEqual(expr.stats_auto_recalc, '1');
});

test('ALTER TABLE STATS_AUTO_RECALC with = 0 sets value to "0"', () => {
  const ast = parser.astify('ALTER TABLE u STATS_AUTO_RECALC=0');
  assert.strictEqual(ast.expr[0].stats_auto_recalc, '0');
});

test('ALTER TABLE STATS_AUTO_RECALC with = DEFAULT sets value to "default"', () => {
  const ast = parser.astify('ALTER TABLE u STATS_AUTO_RECALC=DEFAULT');
  assert.strictEqual(ast.expr[0].stats_auto_recalc, 'default');
});

test('ALTER TABLE STATS_AUTO_RECALC without = keeps symbol null', () => {
  const ast = parser.astify('ALTER TABLE u STATS_AUTO_RECALC 1');
  assert.strictEqual(ast.expr[0].symbol, null);
  assert.strictEqual(ast.expr[0].stats_auto_recalc, '1');
});

test('ALTER TABLE STATS_PERSISTENT and STATS_AUTO_RECALC together yield both options', () => {
  const ast = parser.astify('ALTER TABLE u STATS_PERSISTENT=1, STATS_AUTO_RECALC=1');
  assert.strictEqual(ast.expr.length, 2);
  assert.strictEqual(ast.expr[0].resource, 'stats_persistent');
  assert.strictEqual(ast.expr[0].stats_persistent, '1');
  assert.strictEqual(ast.expr[1].resource, 'stats_auto_recalc');
  assert.strictEqual(ast.expr[1].stats_auto_recalc, '1');
});

test('ALTER TABLE STATS_AUTO_RECALC sqlify prints the value', () => {
  const sql = parser.sqlify(parser.astify('ALTER TABLE u STATS_AUTO_RECALC=DEFAULT', { database: 'mysql' }), { database: 'mysql' });
  assert.strictEqual(sql, 'ALTER TABLE `u` STATS_AUTO_RECALC = DEFAULT');
});

test('ALTER TABLE STATS_PERSISTENT and STATS_AUTO_RECALC sqlify prints both options', () => {
  const sql = parser.sqlify(parser.astify('ALTER TABLE u STATS_PERSISTENT=1, STATS_AUTO_RECALC=1', { database: 'mysql' }), { database: 'mysql' });
  assert.strictEqual(sql, 'ALTER TABLE `u` STATS_PERSISTENT = 1, STATS_AUTO_RECALC = 1');
});

test('CREATE TABLE STATS_AUTO_RECALC sets the table option', () => {
  const ast = parser.astify('CREATE TABLE u (id INT PRIMARY KEY, a INT) ENGINE=InnoDB STATS_AUTO_RECALC=0');
  const option = ast.table_options[1];
  assert.strictEqual(option.keyword, 'stats_auto_recalc');
  assert.strictEqual(option.symbol, '=');
  assert.strictEqual(option.value, '0');
});

test('STATS_AUTO_RECALC rejects values other than DEFAULT, 0 and 1', () => {
  assertRejected('ALTER TABLE u STATS_AUTO_RECALC=2');
  assertRejected('ALTER TABLE u STATS_AUTO_RECALC=TRUE');
  assertRejected('CREATE TABLE u (id INT) STATS_AUTO_RECALC=2');
});
