import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSetStatement } from './types.guard.ts';

const parser = new Parser();

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql));
}

function firstAssign(sql: string) {
  const ast = parser.astify(sql, { database: 'mysql' });
  assertType(isSetStatement, ast);
  const item = ast.expr[0];
  assert.strictEqual(item.type, 'assign');
  return item;
}

test('SET system variable = bare ON is a bool true value, not a column', () => {
  const item = firstAssign('SET autocommit = on');
  assert.deepStrictEqual(item.right, { type: 'bool', value: true });
});

test('SET system variable = bare OFF is a bool false value, not a column', () => {
  const item = firstAssign('SET autocommit = off');
  assert.deepStrictEqual(item.right, { type: 'bool', value: false });
});

test('bare ON and OFF are case-insensitive', () => {
  assert.deepStrictEqual(firstAssign('SET autocommit = ON').right, {
    type: 'bool',
    value: true,
  });
  assert.deepStrictEqual(firstAssign('SET autocommit = OFF').right, {
    type: 'bool',
    value: false,
  });
});

test('bare ON and OFF keep the variable name and assign symbol', () => {
  const item = firstAssign('SET @@session.autocommit = off');
  assert.strictEqual(item.left.name, 'session');
  assert.deepStrictEqual(item.left.members, ['autocommit']);
  assert.strictEqual(item.left.prefix, '@@');
  assert.strictEqual(item.symbol, '=');
  assert.deepStrictEqual(item.right, { type: 'bool', value: false });
});

test('bare ON in := assignment is a bool true value', () => {
  const item = firstAssign('SET autocommit := on');
  assert.strictEqual(item.symbol, ':=');
  assert.deepStrictEqual(item.right, { type: 'bool', value: true });
});

test('bare ON and OFF in a multi-variable SET each get their own bool value', () => {
  const ast = parser.astify(
    'SET autocommit = off, sql_safe_updates = on',
    { database: 'mysql' },
  );
  assertType(isSetStatement, ast);
  assert.strictEqual(ast.expr.length, 2);
  assert.deepStrictEqual(ast.expr[0].right, { type: 'bool', value: false });
  assert.deepStrictEqual(ast.expr[1].right, { type: 'bool', value: true });
});

test('SET autocommit = on sqlifies to the TRUE keyword', () => {
  const ast = parser.astify('SET autocommit = on', { database: 'mysql' });
  assert.strictEqual(
    parser.sqlify(ast, { database: 'mysql' }),
    'SET autocommit = TRUE',
  );
});

test('SET autocommit = off sqlifies to the FALSE keyword', () => {
  const ast = parser.astify('SET autocommit = off', { database: 'mysql' });
  assert.strictEqual(
    parser.sqlify(ast, { database: 'mysql' }),
    'SET autocommit = FALSE',
  );
});

test('bare ON and OFF stay rejected for user variables and in expressions', () => {
  // MySQL 8.4 rejects each of these with ERROR 1064.
  assertRejected('SET @x = on');
  assertRejected('SET autocommit = on + 0');
  assertRejected('SET autocommit = on OR 0');
});

test('bare ON in UPDATE SET stays rejected', () => {
  // MySQL 8.4 rejects this with ERROR 1064.
  assertRejected('UPDATE t SET a = on WHERE id = 1');
});
