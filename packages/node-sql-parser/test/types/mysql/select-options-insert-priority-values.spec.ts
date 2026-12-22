import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isInsert_Replace } from './types.guard';

// Value checks for SELECT quantifiers and options, and INSERT/REPLACE priority prefixes.
// Runs on the release build by default. NODE_SQL_PARSER_BUILD selects the Peggy-only build.
const parser = new Parser();

function first(sql: string) {
  const ast = parser.astify(sql);
  return Array.isArray(ast) ? ast[0] : ast;
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

test('SELECT ALL and DISTINCTROW are emitted as their own distinct values', () => {
  const all = first('SELECT ALL * FROM t');
  assertType(isSelect, all, 'isSelect ALL');
  assert.strictEqual(all.distinct, 'ALL');
  const row = first('SELECT DISTINCTROW a FROM t');
  assertType(isSelect, row, 'isSelect DISTINCTROW');
  assert.strictEqual(row.distinct, 'DISTINCTROW');
  assert.strictEqual(first('select distinctrow a from t').distinct, 'DISTINCTROW');
  assert.strictEqual(first('SELECT all a FROM t').distinct, 'ALL');
  assert.strictEqual(first('SELECT DISTINCT a FROM t').distinct, 'DISTINCT');
});

test('SELECT options are uppercased whatever the source casing', () => {
  assert.deepStrictEqual(first('SELECT sql_no_cache id FROM t').options, ['SQL_NO_CACHE']);
  assert.deepStrictEqual(first('SELECT SQL_NO_CACHE DISTINCT id FROM t').options, ['SQL_NO_CACHE']);
  assert.strictEqual(first('SELECT SQL_NO_CACHE DISTINCT id FROM t').distinct, 'DISTINCT');
  assert.deepStrictEqual(first('SELECT SQL_CALC_FOUND_ROWS sql_big_result a FROM t').options, ['SQL_CALC_FOUND_ROWS', 'SQL_BIG_RESULT']);
  assert.deepStrictEqual(first('SELECT high_priority straight_join a FROM t').options, ['HIGH_PRIORITY', 'STRAIGHT_JOIN']);
  assert.strictEqual(first('SELECT a FROM t').options, null);
  assert.strictEqual(first('SELECT a FROM t').distinct, null);
});

test('INSERT priority and IGNORE prefixes keep the documented order', () => {
  const high = first('INSERT HIGH_PRIORITY INTO t (a) VALUES (1)');
  assertType(isInsert_Replace, high, 'isInsert_Replace high');
  assert.strictEqual(high.prefix, 'high_priority into');
  assert.strictEqual(first('INSERT LOW_PRIORITY IGNORE INTO t (a) VALUES (1)').prefix, 'low_priority ignore into');
  assert.strictEqual(first('INSERT DELAYED IGNORE t (a) VALUES (1)').prefix, 'delayed ignore');
  assert.strictEqual(first('INSERT HIGH_PRIORITY IGNORE t (a) VALUES (1)').prefix, 'high_priority ignore');
  assert.strictEqual(first('INSERT low_priority ignore into t (a) VALUES (1)').prefix, 'low_priority ignore into');
  assert.strictEqual(first('REPLACE LOW_PRIORITY INTO t (a) VALUES (1)').prefix, 'low_priority into');
});

test('MySQL 8.4 rejects a second priority keyword and a priority after IGNORE', () => {
  // Error 1064 on MySQL 8.4 for each form.
  assertRejected('INSERT LOW_PRIORITY DELAYED t (a) VALUES (1)');
  assertRejected('INSERT HIGH_PRIORITY DELAYED t (a) VALUES (1)');
  assertRejected('INSERT IGNORE LOW_PRIORITY INTO t (a) VALUES (1)');
  assertRejected('INSERT ignore low_priority into t (a) VALUES (1)');
});

test('MySQL 8.4 rejects a repeated SELECT set quantifier', () => {
  // Error 1221 (Incorrect usage of ALL and DISTINCT) on MySQL 8.4, not 1064. Both builds reject it.
  assertRejected('SELECT ALL DISTINCT a FROM t');
  assertRejected('SELECT DISTINCT ALL a FROM t');
});
