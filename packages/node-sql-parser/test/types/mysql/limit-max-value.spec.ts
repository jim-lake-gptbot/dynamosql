import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isLimit, isLimitValue } from './types.guard';

// Value checks for LIMIT and OFFSET values above Number.MAX_SAFE_INTEGER.
// The parser keeps the source digits as a string in a `bigint` node, so no precision is lost.
const parser = new Parser();

function limitOf(sql: string) {
  const ast = parser.astify(sql);
  assert.ok(!Array.isArray(ast));
  assertType(isSelect, ast, `isSelect: ${sql}`);
  assertType(isLimit, ast.limit, `isLimit: ${sql}`);
  return ast.limit;
}

test('LIMIT 18446744073709551615 keeps every digit in a bigint value', () => {
  const limit = limitOf('SELECT a FROM t LIMIT 18446744073709551615');
  assert.strictEqual(limit.seperator, '');
  assert.deepStrictEqual(limit.value, [{ type: 'bigint', value: '18446744073709551615' }]);
  assertType(isLimitValue, limit.value[0], 'isLimitValue bigint');
});

test('LIMIT 9007199254740993 (above MAX_SAFE_INTEGER) is a bigint, not a rounded number', () => {
  const limit = limitOf('SELECT a FROM t LIMIT 9007199254740993');
  assert.deepStrictEqual(limit.value, [{ type: 'bigint', value: '9007199254740993' }]);
});

test('leading zeros do not change the bigint digits or the accepted range', () => {
  const limit = limitOf('SELECT a FROM t LIMIT 00018446744073709551615');
  assert.deepStrictEqual(limit.value, [{ type: 'bigint', value: '00018446744073709551615' }]);
});

test('LIMIT 1 keeps the safe integer as a number', () => {
  const limit = limitOf('SELECT a FROM t LIMIT 000000000000000000000000001');
  assert.deepStrictEqual(limit.value, [{ type: 'number', value: 1 }]);
});

test('LIMIT a, b and LIMIT a OFFSET b keep the separator and both bigint operands', () => {
  const comma = limitOf('SELECT a FROM t LIMIT 1, 18446744073709551615');
  assert.strictEqual(comma.seperator, ',');
  assert.deepStrictEqual(comma.value, [
    { type: 'number', value: 1 },
    { type: 'bigint', value: '18446744073709551615' },
  ]);
  const offset = limitOf('SELECT a FROM t LIMIT 18446744073709551615 OFFSET 18446744073709551615');
  assert.strictEqual(offset.seperator, 'offset');
  assert.deepStrictEqual(offset.value, [
    { type: 'bigint', value: '18446744073709551615' },
    { type: 'bigint', value: '18446744073709551615' },
  ]);
});

test('sqlify writes the bigint LIMIT digits back out unchanged', () => {
  const sql = 'SELECT a FROM t LIMIT 9007199254740993, 18446744073709551615';
  const ast = parser.astify(sql);
  assert.strictEqual(parser.sqlify(ast), 'SELECT `a` FROM `t` LIMIT 9007199254740993, 18446744073709551615');
});
