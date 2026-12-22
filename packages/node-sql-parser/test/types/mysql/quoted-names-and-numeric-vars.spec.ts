import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import {
  isSelect, isUpdate, isSetStatement, isInsert_Replace, isCreateDatabase, isCreateSchema,
  isColumnRefItem, isVar,
} from './types.guard.ts';

const parser = new Parser();

function astify(sql: string) {
  return parser.astify(sql);
}

function firstColumnExpr(sql: string) {
  const ast = astify(sql);
  assertType(isSelect, ast);
  return ast.columns[0].expr;
}

test('backtick-quoted table qualifier is a backticks_quote_string object', () => {
  const expr = firstColumnExpr('SELECT `a`.a FROM a');
  assertType(isColumnRefItem, expr);
  assert.deepStrictEqual(expr.table, { type: 'backticks_quote_string', value: 'a' });
  assert.strictEqual(expr.column, 'a');
  assert.strictEqual(expr.db, undefined);
});

test('backtick-quoted db and table qualifiers are both objects', () => {
  const expr = firstColumnExpr('SELECT `zz_parser_chk`.`t`.c FROM zz_parser_chk.t');
  assertType(isColumnRefItem, expr);
  assert.deepStrictEqual(expr.db, { type: 'backticks_quote_string', value: 'zz_parser_chk' });
  assert.deepStrictEqual(expr.table, { type: 'backticks_quote_string', value: 't' });
  assert.strictEqual(expr.column, 'c');
});

test('unquoted qualifiers stay strings next to a quoted one', () => {
  const expr = firstColumnExpr('SELECT a.`b` FROM t');
  assertType(isColumnRefItem, expr);
  assert.strictEqual(expr.table, 'a');
  assert.strictEqual(expr.column, 'b');
});

test('@1 is a var with a name that is text', () => {
  const expr = firstColumnExpr('SELECT @1');
  assertType(isVar, expr);
  assert.strictEqual(expr.name, '1');
  assert.strictEqual(typeof expr.name, 'string');
  assert.strictEqual(expr.prefix, '@');
  assert.deepStrictEqual(expr.members, []);
});

test('@1 inside SET, UPDATE and INSERT keeps the name as text', () => {
  const set = astify('SET @1 = 1');
  assertType(isSetStatement, set);
  assert.strictEqual(set.expr[0].left.name, '1');

  const update = astify('UPDATE t SET a = @1');
  assertType(isUpdate, update);
  assertType(isVar, update.set[0].value);
  assert.strictEqual(update.set[0].value.name, '1');

  const insert = astify('INSERT INTO t (a) VALUES (@1)');
  assertType(isInsert_Replace, insert);
  assert.strictEqual(insert.values.values[0].value[0].name, '1');
});

test('CREATE DATABASE with a backtick name keeps the doubled backtick text', () => {
  const ast = astify('CREATE DATABASE `a``b`');
  assertType(isCreateDatabase, ast);
  assert.deepStrictEqual(ast.database.schema, [{ type: 'backticks_quote_string', value: 'a``b' }]);
  assert.strictEqual(ast.if_not_exists, null);
});

test('CREATE DATABASE IF NOT EXISTS with a reserved word name', () => {
  const ast = astify('CREATE DATABASE IF NOT EXISTS `IF`');
  assertType(isCreateDatabase, ast);
  assert.deepStrictEqual(ast.database.schema, [{ type: 'backticks_quote_string', value: 'IF' }]);
  assert.strictEqual(ast.if_not_exists, 'IF NOT EXISTS');
});

test('CREATE SCHEMA with quoted and unquoted names', () => {
  const quoted = astify('CREATE SCHEMA `x`');
  assertType(isCreateSchema, quoted);
  assert.deepStrictEqual(quoted.schema.schema, [{ type: 'backticks_quote_string', value: 'x' }]);

  const reserved = astify('CREATE SCHEMA `IF`');
  assertType(isCreateSchema, reserved);
  assert.deepStrictEqual(reserved.schema.schema, [{ type: 'backticks_quote_string', value: 'IF' }]);

  const plain = astify('CREATE SCHEMA s');
  assertType(isCreateSchema, plain);
  assert.deepStrictEqual(plain.schema.schema, [{ type: 'default', value: 's' }]);
});

test('column_ref guard rejects a malformed quoted qualifier', () => {
  const expr = firstColumnExpr('SELECT `a`.a FROM a');
  assert.strictEqual(isColumnRefItem(expr), true);

  const wrongType = structuredClone(expr);
  wrongType.table.type = 'default';
  assert.strictEqual(isColumnRefItem(wrongType), false);

  const missingValue = structuredClone(expr);
  delete missingValue.table.value;
  assert.strictEqual(isColumnRefItem(missingValue), false);

  const numericTable = structuredClone(expr);
  numericTable.table = 1;
  assert.strictEqual(isColumnRefItem(numericTable), false);
});

test('var guard rejects a malformed name', () => {
  const expr = firstColumnExpr('SELECT @1');
  assert.strictEqual(isVar(expr), true);

  const boolName = structuredClone(expr);
  boolName.name = true;
  assert.strictEqual(isVar(boolName), false);

  const missingName = structuredClone(expr);
  delete missingName.name;
  assert.strictEqual(isVar(missingName), false);
});

test('CREATE DATABASE guard rejects a malformed name part', () => {
  const ast = astify('CREATE DATABASE `a``b`');
  assert.strictEqual(isCreateDatabase(ast), true);

  const wrongType = structuredClone(ast);
  wrongType.database.schema[0].type = 'backtick';
  assert.strictEqual(isCreateDatabase(wrongType), false);

  const missingValue = structuredClone(ast);
  delete missingValue.database.schema[0].value;
  assert.strictEqual(isCreateDatabase(missingValue), false);
});
