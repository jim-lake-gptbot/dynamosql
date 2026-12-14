import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';
import type { Alter, AlterSetColumnDefault, AlterDropColumnDefault, Binary } from '../../../types/mysql.d.ts';

const parser = new Parser();

function alterExpr(sql: string) {
  const ast = parser.astify(sql, { database: 'mysql' }) as Alter;
  assert.strictEqual(ast.type, 'alter');
  assert.strictEqual(ast.expr.length, 1);
  return ast.expr[0];
}

test('ALTER TABLE ALTER col SET DEFAULT without COLUMN keyword has the same AST as the COLUMN form', () => {
  const withoutKeyword = alterExpr('ALTER TABLE orders ALTER status SET DEFAULT 1') as AlterSetColumnDefault;
  const withKeyword = alterExpr('ALTER TABLE orders ALTER COLUMN status SET DEFAULT 1') as AlterSetColumnDefault;
  assert.deepStrictEqual(withoutKeyword, withKeyword);
  assert.strictEqual(withoutKeyword.type, 'alter');
  assert.strictEqual(withoutKeyword.action, 'set default');
  assert.strictEqual(withoutKeyword.resource, 'column');
  assert.strictEqual(withoutKeyword.keyword, 'column');
  assert.strictEqual(withoutKeyword.column.column, 'status');
  assert.deepStrictEqual(withoutKeyword.default, { type: 'number', value: 1 });
});

test('ALTER COLUMN col SET DEFAULT with a parenthesized expression keeps the binary expression', () => {
  const expr = alterExpr('ALTER TABLE orders ALTER COLUMN qty SET DEFAULT (2 * 3)') as AlterSetColumnDefault;
  assert.strictEqual(expr.action, 'set default');
  assert.strictEqual(expr.column.column, 'qty');
  assert.strictEqual(expr.default.type, 'binary_expr');
  const bin = expr.default as Binary;
  assert.strictEqual(bin.operator, '*');
  assert.strictEqual(bin.parentheses, true);
  assert.deepStrictEqual(bin.left, { type: 'number', value: 2 });
  assert.deepStrictEqual(bin.right, { type: 'number', value: 3 });
});

test('ALTER [COLUMN] col DROP DEFAULT records action drop default and no default value', () => {
  const withKeyword = alterExpr('ALTER TABLE orders ALTER COLUMN status DROP DEFAULT') as AlterDropColumnDefault;
  const withoutKeyword = alterExpr('ALTER TABLE orders ALTER status DROP DEFAULT') as AlterDropColumnDefault;
  assert.deepStrictEqual(withoutKeyword, withKeyword);
  assert.strictEqual(withKeyword.type, 'alter');
  assert.strictEqual(withKeyword.action, 'drop default');
  assert.strictEqual(withKeyword.resource, 'column');
  assert.strictEqual(withKeyword.keyword, 'column');
  assert.strictEqual(withKeyword.column.column, 'status');
  assert.strictEqual('default' in withKeyword, false);
});
