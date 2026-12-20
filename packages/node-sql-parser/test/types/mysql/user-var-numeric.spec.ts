import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isBinary, isSetStatement, isSetAssign, isAssign } from './types.guard.ts';

const parser = new Parser();
const opt = { database: 'MySQL' };

function parseColumnExpr(sql: string) {
  const ast = parser.astify(sql, opt);
  assertType(isSelect, ast);
  return ast.columns[0].expr;
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql, opt), undefined, sql);
}

function assertRoundTrip(sql: string) {
  const ast = parser.astify(sql, opt);
  assert.strictEqual(parser.sqlify(ast, opt), sql);
}

test('SELECT @1 and @01 keep their source text as distinct strings', () => {
  const ast = parser.astify('SELECT @1, @01', opt);
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.columns.map((c: { expr: unknown }) => c.expr), [
    { type: 'var', name: '1', members: [], quoted: null, prefix: '@' },
    { type: 'var', name: '01', members: [], quoted: null, prefix: '@' },
  ]);
  assertRoundTrip('SELECT @1, @01');
});

test('names beyond safe integer precision are kept exactly', () => {
  const expr = parseColumnExpr('SELECT @12345678901234567890');
  assert.deepStrictEqual(expr, { type: 'var', name: '12345678901234567890', members: [], quoted: null, prefix: '@' });
  assertRoundTrip('SELECT @12345678901234567890');
});

test('digit-leading names with dots and letters keep the whole source text', () => {
  assert.deepStrictEqual(parseColumnExpr('SELECT @1.5'), { type: 'var', name: '1.5', members: [], quoted: null, prefix: '@' });
  assert.deepStrictEqual(parseColumnExpr('SELECT @01.a'), { type: 'var', name: '01.a', members: [], quoted: null, prefix: '@' });
  assert.deepStrictEqual(parseColumnExpr('SELECT @1e5'), { type: 'var', name: '1e5', members: [], quoted: null, prefix: '@' });
  assertRoundTrip('SELECT @1.5');
  assertRoundTrip('SELECT @01.a');
  assertRoundTrip('SELECT @1e5');
});

test('quoted user variables keep their meaning and delimiter', () => {
  const ast = parser.astify("SELECT @`01`, @'01', @\"01\"", opt);
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.columns.map((c: { expr: unknown }) => c.expr), [
    { type: 'var', name: '01', members: [], quoted: '`', prefix: '@' },
    { type: 'var', name: '01', members: [], quoted: "'", prefix: '@' },
    { type: 'var', name: '01', members: [], quoted: '"', prefix: '@' },
  ]);
  assertRoundTrip("SELECT @`01`, @'01', @\"01\"");
});

test('a doubled delimiter stays doubled in the name', () => {
  assert.deepStrictEqual(parseColumnExpr("SELECT @'a''b'"), { type: 'var', name: "a''b", members: [], quoted: "'", prefix: '@' });
  assertRoundTrip("SELECT @'a''b'");
});

test('quoted system variable keeps the @@ prefix', () => {
  assert.deepStrictEqual(parseColumnExpr('SELECT @@`autocommit`'), { type: 'var', name: 'autocommit', members: [], quoted: '`', prefix: '@@' });
  assertRoundTrip('SELECT @@`autocommit`');
});

test('SET keeps the variable name as source text', () => {
  const ast = parser.astify('SET @01 = 1', opt);
  assertType(isSetStatement, ast);
  const assign = ast.expr[0];
  assertType(isSetAssign, assign);
  assert.deepStrictEqual(assign.left, { type: 'var', name: '01', members: [], quoted: null, prefix: '@' });
  assert.deepStrictEqual(assign.right, { type: 'number', value: 1 });
  assertRoundTrip('SET @01 = 1');
});

test('assignment in SELECT keeps the variable name as source text', () => {
  const expr = parseColumnExpr('SELECT @01 := 2');
  assertType(isAssign, expr);
  assert.deepStrictEqual(expr.left, { type: 'var', name: '01', members: [], quoted: null, prefix: '@' });
  assert.strictEqual(expr.symbol, ':=');
  assertRoundTrip('SELECT @01 := 2');
});

test('actual numeric literals stay numeric', () => {
  const ast = parser.astify('SELECT 1, 01', opt);
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.columns.map((c: { expr: unknown }) => c.expr), [
    { type: 'number', value: 1 },
    { type: 'number', value: 1 },
  ]);
});

test('a numeric variable inside an expression keeps its name', () => {
  const expr = parseColumnExpr('SELECT @1 + @01');
  assertType(isBinary, expr);
  assert.deepStrictEqual(expr.left, { type: 'var', name: '1', members: [], quoted: null, prefix: '@' });
  assert.deepStrictEqual(expr.right, { type: 'var', name: '01', members: [], quoted: null, prefix: '@' });
  assertRoundTrip('SELECT @1 + @01');
});

test('MySQL rejects unclosed quoted variables and a quoted dotted name', () => {
  assertRejected('SELECT @`01');
  assertRejected("SELECT @'01");
  assertRejected('SELECT @"01');
  assertRejected('SELECT @`a`.`b`');
  assertRejected('SELECT @`` `');
  assertRejected('SET @1');
});
