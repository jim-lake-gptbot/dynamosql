import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isUpdate, isDelete, isLimit, isLimitValue } from './types.guard';

// Value checks for LIMIT placeholders and DELETE/UPDATE WHERE column predicates.
// Runs on the release build by default. NODE_SQL_PARSER_BUILD selects the Peggy-only build.
const parser = new Parser();

function first(sql: string) {
  const ast = parser.astify(sql);
  return Array.isArray(ast) ? ast[0] : ast;
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

test('LIMIT ? keeps the placeholder as an origin value', () => {
  const sel = first('SELECT a FROM t LIMIT ?');
  assertType(isSelect, sel, 'isSelect LIMIT ?');
  assertType(isLimit, sel.limit, 'isLimit LIMIT ?');
  assert.strictEqual(sel.limit.seperator, '');
  assert.deepStrictEqual(sel.limit.value, [{ type: 'origin', value: '?' }]);
  assertType(isLimitValue, sel.limit.value[0], 'isLimitValue ?');
});

test('LIMIT with OFFSET or comma keeps the separator and both operands', () => {
  assert.strictEqual(first('SELECT a FROM t LIMIT 1, 2').limit.seperator, ',');
  assert.deepStrictEqual(first('SELECT a FROM t LIMIT 1, 2').limit.value, [{ type: 'number', value: 1 }, { type: 'number', value: 2 }]);
  assert.strictEqual(first('SELECT a FROM t LIMIT 1 OFFSET 2').limit.seperator, 'offset');
  assert.deepStrictEqual(first('SELECT a FROM t LIMIT 2 OFFSET ?').limit.value, [{ type: 'number', value: 2 }, { type: 'origin', value: '?' }]);
  assert.strictEqual(first('SELECT a FROM t LIMIT 1').limit.seperator, '');
});

test('UPDATE and DELETE LIMIT ? keep the placeholder', () => {
  const upd = first('UPDATE t SET a = 1 LIMIT ?');
  assertType(isUpdate, upd, 'isUpdate LIMIT ?');
  assert.deepStrictEqual(upd.limit.value, [{ type: 'origin', value: '?' }]);
  const del = first('DELETE FROM t WHERE c = ? LIMIT ?');
  assertType(isDelete, del, 'isDelete LIMIT ?');
  assert.deepStrictEqual(del.limit.value, [{ type: 'origin', value: '?' }]);
  assert.strictEqual(del.where.operator, '=');
  assert.deepStrictEqual(first('DELETE FROM t ORDER BY b DESC LIMIT ?').limit.value, [{ type: 'origin', value: '?' }]);
});

test('DELETE WHERE with a bare column is a column_ref predicate', () => {
  const del = first('DELETE FROM t WHERE a');
  assertType(isDelete, del, 'isDelete WHERE a');
  assert.strictEqual(del.where.type, 'column_ref');
  assert.strictEqual(del.where.column, 'a');
  assert.strictEqual(del.where.table, null);
});

test('DELETE ORDER BY keeps the sort direction and expression', () => {
  const del = first('DELETE FROM t ORDER BY b DESC LIMIT 1');
  assertType(isDelete, del, 'isDelete ORDER BY');
  assert.strictEqual(del.orderby[0].type, 'DESC');
  assert.strictEqual(del.orderby[0].expr.type, 'column_ref');
  assert.strictEqual(del.orderby[0].expr.column, 'b');
});

test('malformed LIMIT placeholders are rejected', () => {
  // MySQL 8.4 rejects these with 1064 (and a bare ? outside a prepared statement).
  assertRejected('SELECT a FROM t LIMIT ? ?');
  assertRejected('SELECT a FROM t LIMIT ,');
  assertRejected('DELETE FROM t WHERE a = 1 LIMIT ? ?');
});
