// Pinned regressions for COLLATE after SUBSTRING: the jsonb_expr suffix belongs on the function
// node (last key), never on the statement. The fast parser used to skip the shared suffix handling
// on the FROM/FOR forms and the statement tail absorbed it (see difftest/substring-collate.mts).
// Runs against build/mysql.js at gate time and against the Peggy build via NODE_SQL_PARSER_BUILD;
// assertions are the required behavior, matching the grammar's substring_func_clause + jsonb_expr.
import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isFunction } from './types.guard.ts';

const parser = new Parser();

const COLLATE = { type: 'collate', keyword: 'collate', collate: { name: 'utf8mb4_bin', symbol: null } };

function selectAst(sql: string) {
  const ast = parser.astify(sql);
  assertType(isSelect, ast, sql);
  return ast;
}

test('SUBSTRING FROM + COLLATE lands on the function node, not the statement', () => {
  const ast = selectAst("SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin");
  const expr = ast.columns[0].expr;
  assertType(isFunction, expr);
  assert.deepStrictEqual(Object.keys(expr), ['type', 'name', 'args', 'over', 'separator', 'collate']);
  assert.deepStrictEqual(expr.collate, COLLATE);
  assert.strictEqual(expr.separator, ' FROM ');
  assert.strictEqual(ast.collate, null);
});

test('SUBSTRING FROM FOR + COLLATE keeps the [FROM, FOR] separator and gains collate last', () => {
  const ast = selectAst("SELECT SUBSTRING('abc' FROM 1 FOR 2) COLLATE utf8mb4_bin");
  const expr = ast.columns[0].expr;
  assertType(isFunction, expr);
  assert.deepStrictEqual(expr.separator, [{ type: 'origin', value: 'FROM' }, { type: 'origin', value: 'FOR' }]);
  assert.strictEqual(expr.args!.value.length, 3);
  assert.deepStrictEqual(expr.collate, COLLATE);
  assert.strictEqual(ast.collate, null);
});

test('SUBSTRING comma form + COLLATE matches the FROM form placement', () => {
  const ast = selectAst("SELECT SUBSTRING('abc', 1, 2) COLLATE utf8mb4_bin");
  const expr = ast.columns[0].expr;
  assertType(isFunction, expr);
  assert.deepStrictEqual(Object.keys(expr), ['type', 'name', 'args', 'over', 'collate']);
  assert.deepStrictEqual(expr.collate, COLLATE);
  assert.strictEqual(ast.collate, null);
});

test('collated SUBSTRING aliases and a collated MID pair in one list', () => {
  const ast = selectAst("SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin AS c, MID('abcdef',2) COLLATE utf8mb4_bin");
  assert.strictEqual(ast.columns.length, 2);
  const first = ast.columns[0].expr;
  assertType(isFunction, first);
  assert.deepStrictEqual(first.collate, COLLATE);
  assert.strictEqual(ast.columns[0].as, 'c');
  const second = ast.columns[1].expr;
  assertType(isFunction, second);
  assert.deepStrictEqual(second.collate, COLLATE);
  assert.strictEqual(ast.collate, null);
});

test('COLLATE on a SUBSTRING argument of CONCAT stays on the inner function node', () => {
  const ast = selectAst("SELECT CONCAT(SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin, 'z')");
  const arg = ast.columns[0].expr.args!.value[0];
  assert.deepStrictEqual(Object.keys(arg), ['type', 'name', 'args', 'over', 'separator', 'collate']);
  assert.deepStrictEqual(arg.collate, COLLATE);
  assert.strictEqual(ast.collate, null);
});

test('SUBSTRING of a parenthesized subquery takes the COLLATE suffix too', () => {
  const ast = selectAst("SELECT SUBSTRING((SELECT 'abc') FROM 1) COLLATE utf8mb4_bin");
  const expr = ast.columns[0].expr;
  assertType(isFunction, expr);
  assert.strictEqual((expr.args!.value[0] as { ast?: { type?: string } }).ast!.type, 'select');
  assert.deepStrictEqual(expr.collate, COLLATE);
  assert.strictEqual(ast.collate, null);
});

test('COLLATE on SUBSTRING in GROUP BY and ORDER BY stays on the item nodes', () => {
  const ast = selectAst('SELECT 1 FROM t GROUP BY SUBSTRING(s FROM 1) COLLATE utf8mb4_bin ORDER BY SUBSTRING(s FROM 1) COLLATE utf8mb4_bin');
  assertType(isFunction, ast.groupby!.columns[0]);
  assert.deepStrictEqual(ast.groupby!.columns[0].collate, COLLATE);
  assertType(isFunction, ast.orderby![0].expr);
  assert.deepStrictEqual(ast.orderby![0].expr.collate, COLLATE);
  assert.strictEqual(ast.collate, null);
});

test('trailing and repeated COLLATE forms after the FROM clause are rejected', () => {
  assert.throws(() => parser.astify("SELECT SUBSTRING('abc' FROM 1) COLLATE"), undefined, "SELECT SUBSTRING('abc' FROM 1) COLLATE");
  assert.throws(() => parser.astify("SELECT SUBSTRING('abc' FROM 1 FOR 2 FOR 3)"), undefined, "SELECT SUBSTRING('abc' FROM 1 FOR 2 FOR 3)");
});
