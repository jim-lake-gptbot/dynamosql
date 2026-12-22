import { test } from 'node:test';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isNestedQueryAst, isSelect } from './types.guard.ts';
import assert from 'node:assert/strict';

const parser = new Parser();

test('Subquery in column returns NestedQueryAst', () => {
  const ast = parser.astify("SELECT id, (SELECT name FROM users WHERE users.id = t.user_id) as user_name FROM t");
  assertType(isSelect, ast);
  assertType(isNestedQueryAst, ast.columns[1].expr);
  assert.equal('tableList' in ast.columns[1].expr, false);
  assert.equal('columnList' in ast.columns[1].expr, false);
});

test('Subquery ast is Select type', () => {
  const ast = parser.astify("SELECT id, (SELECT name FROM users) as user_name FROM t");
  assertType(isSelect, ast);
  assertType(isNestedQueryAst, ast.columns[1].expr);
  assertType(isSelect, ast.columns[1].expr.ast);
  assert.equal('tableList' in ast.columns[1].expr, false);
  assert.equal('columnList' in ast.columns[1].expr, false);
});

test('Multiple subqueries in SELECT', () => {
  const ast = parser.astify("SELECT (SELECT COUNT(*) FROM orders WHERE orders.user_id = u.id) as order_count, (SELECT MAX(created_at) FROM orders WHERE orders.user_id = u.id) as last_order FROM users u");
  assertType(isSelect, ast);
  assertType(isNestedQueryAst, ast.columns[0].expr);
  assertType(isNestedQueryAst, ast.columns[1].expr);
  for (const col of ast.columns) {
    assert.equal('tableList' in col.expr, false);
    assert.equal('columnList' in col.expr, false);
  }
});
