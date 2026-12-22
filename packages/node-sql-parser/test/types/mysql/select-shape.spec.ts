import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isAggrFunc, isExprList, isFrom, isAST } from './types.guard.ts';

const parser = new Parser();

function parseSelect(sql: string) {
  const ast = parser.astify(sql);
  assertType(isSelect, ast);
  return ast;
}

test('Select.where accepts a parsed expression and rejects a string', () => {
  const ast = parseSelect('SELECT a FROM t WHERE a = 1');
  assert.strictEqual(isSelect(ast), true);
  const mutated = { ...ast, where: 'a = 1' };
  assert.strictEqual(isSelect(mutated), false);
});

test('Select.where accepts a bare variable (grammar form) and a FulltextSearch-free null', () => {
  const ast = parseSelect('SELECT a FROM t WHERE @v');
  assert.strictEqual(ast.where?.type, 'var');
  assert.strictEqual(isSelect({ ...ast, where: null }), true);
});

test('Select.having rejects an array', () => {
  const ast = parseSelect('SELECT a FROM t GROUP BY a HAVING COUNT(*) > 1');
  assert.strictEqual(isSelect(ast), true);
  assert.strictEqual(isSelect({ ...ast, having: [ast.having] }), false);
});

test('ExprList.value rejects a non-array payload', () => {
  const list = { type: 'expr_list', value: 'x' };
  assert.strictEqual(isExprList(list), false);
  assert.strictEqual(isExprList({ type: 'expr_list', value: [{ type: 'number', value: 1 }] }), true);
  assert.strictEqual(isExprList({ type: 'expr_list', value: null }), true);
});

test('AggrFunc args.expr must be present', () => {
  const ast = parseSelect('SELECT COUNT(a) FROM t');
  const aggr = ast.columns[0].expr;
  assertType(isAggrFunc, aggr);
  assert.strictEqual(isAggrFunc(aggr), true);
  const { expr: _omit, ...argsWithoutExpr } = aggr.args;
  assert.strictEqual(isAggrFunc({ ...aggr, args: argsWithoutExpr }), false);
});

test('AggrFunc args.expr accepts star', () => {
  const ast = parseSelect('SELECT COUNT(*) FROM t');
  const aggr = ast.columns[0].expr;
  assertType(isAggrFunc, aggr);
  assert.strictEqual(aggr.args.expr.type, 'star');
  assert.strictEqual(isAggrFunc(aggr), true);
});

test('From rejects a bare string in the from array', () => {
  assert.strictEqual(isFrom('t'), false);
  const ast = parseSelect('SELECT a FROM t JOIN u ON t.id = u.id');
  const from = ast.from;
  assert.ok(Array.isArray(from));
  assert.strictEqual(isFrom(from[0]), true);
  assert.strictEqual(isFrom(from[1]), true);
});

test('Full statement rejects a select whose from is a number', () => {
  const ast = parseSelect('SELECT a FROM t');
  assert.strictEqual(isAST({ ...ast, from: 7 }), false);
});
