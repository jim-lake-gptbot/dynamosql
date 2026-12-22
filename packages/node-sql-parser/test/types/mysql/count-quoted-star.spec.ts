import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isAggrFunc, isBinary } from './types.guard.ts';

// Runs with the release build by default, and with the Peggy-only bundle when
// NODE_SQL_PARSER_BUILD is set. Both APIs (astify and parse) are checked.

const parser = new Parser();
const opts = { database: 'MySQL' };

function countArgs(sql: string) {
  const ast = parser.astify(sql, opts);
  assertType(isSelect, ast);
  const expr = ast.columns[0].expr;
  assertType(isAggrFunc, expr);
  assert.strictEqual(expr.name, 'COUNT');
  return expr.args;
}

function parsedAst(sql: string) {
  return parser.parse(sql, opts).ast;
}

function assertBothApis(sql: string, check: (ast: unknown) => void) {
  check(parser.astify(sql, opts));
  check(parsedAst(sql));
}

function assertRejectedBothApis(sql: string) {
  assert.throws(() => parser.astify(sql, opts), undefined, sql);
  assert.throws(() => parser.parse(sql, opts), undefined, sql);
}

test('COUNT(`*`) is a quoted column named *, not the wildcard', () => {
  assertBothApis('SELECT COUNT(`*`) FROM t', (ast) => {
    assertType(isSelect, ast);
    const args = (ast.columns[0].expr as { args: { expr: unknown; distinct: unknown } }).args;
    assert.deepStrictEqual(args.expr, {
      type: 'column_ref',
      table: null,
      column: '*',
      quoted_star: true,
      collate: null,
    });
    assert.strictEqual(args.distinct, null);
  });
});

test('COUNT(t.`*`) keeps the qualifier and the quoted star', () => {
  const args = countArgs('SELECT COUNT(t.`*`) FROM t');
  assertType(isSelect, parser.astify('SELECT COUNT(t.`*`) FROM t', opts));
  const expr = args.expr as { type: string; table: unknown; column: string; quoted_star?: true };
  assert.strictEqual(expr.type, 'column_ref');
  assert.strictEqual(expr.table, 't');
  assert.strictEqual(expr.column, '*');
  assert.strictEqual(expr.quoted_star, true);
});

test('COUNT(DISTINCT `*`) is a DISTINCT quoted star column', () => {
  const args = countArgs('SELECT COUNT(DISTINCT `*`) FROM t');
  assert.strictEqual(args.distinct, 'DISTINCT');
  const expr = args.expr as { type: string; column: string; quoted_star?: true };
  assert.strictEqual(expr.type, 'column_ref');
  assert.strictEqual(expr.column, '*');
  assert.strictEqual(expr.quoted_star, true);
});

test('COUNT(*) stays the star node', () => {
  const args = countArgs('SELECT COUNT(*) FROM t');
  assert.deepStrictEqual(args.expr, { type: 'star', value: '*' });
  // The star branch of count_arg has never set distinct, so the key is absent.
  assert.strictEqual(args.distinct, undefined);
});

test('COUNT(DISTINCT a) keeps its plain column with no quoted_star field', () => {
  const args = countArgs('SELECT COUNT(DISTINCT a) FROM t');
  assert.strictEqual(args.distinct, 'DISTINCT');
  const expr = args.expr as { type: string; column: string; quoted_star?: true };
  assert.strictEqual(expr.type, 'column_ref');
  assert.strictEqual(expr.column, 'a');
  assert.strictEqual(Object.hasOwn(expr, 'quoted_star'), false);
});

test('COUNT(a*b) stays a multiplication', () => {
  const args = countArgs('SELECT COUNT(a*b) FROM t');
  assertType(isBinary, args.expr);
  assert.strictEqual(args.expr.operator, '*');
  assert.strictEqual((args.expr.left as { column: string }).column, 'a');
  assert.strictEqual((args.expr.right as { column: string }).column, 'b');
});

test('unquoted t.* in a select list has no quoted_star field', () => {
  assertBothApis('SELECT t.* FROM t', (ast) => {
    assertType(isSelect, ast);
    const expr = ast.columns[0].expr as { type: string; column: string; quoted_star?: true };
    assert.strictEqual(expr.type, 'column_ref');
    assert.strictEqual(expr.column, '*');
    assert.strictEqual(Object.hasOwn(expr, 'quoted_star'), false);
  });
});

test('sqlify writes quoted stars back with backticks', () => {
  assert.strictEqual(parser.sqlify(parser.astify('SELECT COUNT(`*`) FROM t', opts), opts), 'SELECT COUNT(`*`) FROM `t`');
  assert.strictEqual(parser.sqlify(parser.astify('SELECT COUNT(DISTINCT `*`) FROM t', opts), opts), 'SELECT COUNT(DISTINCT `*`) FROM `t`');
  assert.strictEqual(parser.sqlify(parser.astify('SELECT COUNT(*) FROM t', opts), opts), 'SELECT COUNT(*) FROM `t`');
  assert.strictEqual(parser.sqlify(parser.astify('SELECT t.* FROM t', opts), opts), 'SELECT `t`.* FROM `t`');
  assert.strictEqual(parser.sqlify(parser.astify('SELECT `*` FROM t', opts), opts), 'SELECT `*` FROM `t`');
});

test('round trips reparse to an equal AST for unqualified quoted stars', () => {
  for (const sql of ['SELECT COUNT(`*`) FROM t', 'SELECT COUNT(DISTINCT `*`) FROM t', 'SELECT `*` FROM t']) {
    const ast = parser.astify(sql, opts);
    const again = parser.astify(parser.sqlify(ast, opts), opts);
    assert.deepStrictEqual(again, ast, sql);
  }
});

test('round trip of a qualified quoted star keeps the star and its quoting', () => {
  // The reparsed qualifier is a backtick object, not the string the first parse gave, which
  // matches how qualified columns already round trip. Only the star fields are asserted here.
  const sql = 'SELECT COUNT(t.`*`) FROM t';
  const text = parser.sqlify(parser.astify(sql, opts), opts);
  assert.strictEqual(text, 'SELECT COUNT(`t`.`*`) FROM `t`');
  const args = countArgs(text);
  const expr = args.expr as { column: string; quoted_star?: true };
  assert.strictEqual(expr.column, '*');
  assert.strictEqual(expr.quoted_star, true);
});

test('COUNT rejects an unquoted wildcard in any argument', () => {
  assertRejectedBothApis('SELECT COUNT(t.*) FROM t');
  assertRejectedBothApis('SELECT COUNT(DISTINCT t.*, a) FROM t');
  assertRejectedBothApis('SELECT COUNT(DISTINCT a, t.*) FROM t');
});
