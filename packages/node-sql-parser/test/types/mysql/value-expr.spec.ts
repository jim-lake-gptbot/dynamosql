import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isBinary, isValueExpr, isBoolValueExpr, isNullValueExpr, isNumberValueExpr, isStringValueExpr } from './types.guard.ts';

const parser = new Parser();

function parseColumnExpr(sql: string) {
  const ast = parser.astify(sql);
  assertType(isSelect, ast);
  return ast.columns[0].expr;
}

test('bool literal parses with a boolean value', () => {
  const expr = parseColumnExpr('SELECT TRUE AS v');
  assertType(isBoolValueExpr, expr);
  assert.strictEqual(expr.type, 'bool');
  assert.strictEqual(expr.value, true);
});

test('bool literal FALSE parses with value false', () => {
  const expr = parseColumnExpr('SELECT FALSE AS v');
  assertType(isBoolValueExpr, expr);
  assert.strictEqual(expr.value, false);
});

test('NULL parses with value null', () => {
  const expr = parseColumnExpr('SELECT NULL AS v');
  assertType(isNullValueExpr, expr);
  assert.strictEqual(expr.value, null);
});

test('decimal spelling is kept as a string', () => {
  const expr = parseColumnExpr('SELECT 0.50 AS v');
  assertType(isNumberValueExpr, expr);
  assert.strictEqual(expr.value, '0.50');
});

test('integer literal parses as a JS number', () => {
  const expr = parseColumnExpr('SELECT 42 AS v');
  assertType(isNumberValueExpr, expr);
  assert.strictEqual(expr.value, 42);
});

test('string literal parses with a string value', () => {
  const expr = parseColumnExpr(`SELECT 'abc' AS v`);
  assertType(isStringValueExpr, expr);
  assert.strictEqual(expr.value, 'abc');
});

test('guard rejects a bool node carrying the string "false"', () => {
  const expr = parseColumnExpr('SELECT FALSE AS v');
  assertType(isBoolValueExpr, expr);
  const mutated = { ...expr, value: 'false' };
  assert.strictEqual(isValueExpr(mutated), false);
  assert.strictEqual(isBoolValueExpr(mutated), false);
});

test('guard rejects a null node carrying the string "null"', () => {
  const expr = parseColumnExpr('SELECT NULL AS v');
  const mutated = { ...expr, value: 'null' };
  assert.strictEqual(isValueExpr(mutated), false);
  assert.strictEqual(isNullValueExpr(mutated), false);
});

test('guard rejects a number node carrying a boolean', () => {
  const expr = parseColumnExpr('SELECT 1 AS v');
  const mutated = { ...expr, value: true };
  assert.strictEqual(isValueExpr(mutated), false);
  assert.strictEqual(isNumberValueExpr(mutated), false);
});

test('guard rejects a string node carrying a number', () => {
  const expr = parseColumnExpr(`SELECT 'abc' AS v`);
  const mutated = { ...expr, value: 7 };
  assert.strictEqual(isValueExpr(mutated), false);
  assert.strictEqual(isStringValueExpr(mutated), false);
});

test('guard rejects a value node with no value field', () => {
  const expr = parseColumnExpr('SELECT 1 AS v');
  const { value: _omitted, ...withoutValue } = expr;
  assert.strictEqual(isValueExpr(withoutValue), false);
});

test('guard rejects a binary_expr missing its right operand', () => {
  const ast = parser.astify('SELECT 1 + 2 AS v');
  assertType(isSelect, ast);
  const binary = ast.columns[0].expr;
  assertType(isBinary, binary);
  const { right: _right, ...missingRight } = binary;
  assert.strictEqual(isBinary(missingRight), false);
});

test('guard rejects a binary_expr missing its operator', () => {
  const ast = parser.astify('SELECT 1 + 2 AS v');
  assertType(isSelect, ast);
  const binary = ast.columns[0].expr;
  assertType(isBinary, binary);
  const { operator: _operator, ...missingOperator } = binary;
  assert.strictEqual(isBinary(missingOperator), false);
});
