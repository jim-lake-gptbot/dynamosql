import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';
import type { Alter, AlterAddColumnList, AlterKeysSwitch, AlterOrderBy, AlterForce } from '../../../types/mysql.d.ts';

const parser = new Parser();

function alterExpr(sql: string) {
  const ast = parser.astify(sql, { database: 'mysql' }) as Alter;
  assert.strictEqual(ast.type, 'alter');
  assert.strictEqual(ast.expr.length, 1);
  return ast.expr[0];
}

test('ALTER TABLE ADD (col_def, ...) emits a columns list of column definitions', () => {
  const expr = alterExpr('ALTER TABLE orders ADD (d1 INT, d2 VARCHAR(5))') as AlterAddColumnList;
  assert.strictEqual(expr.type, 'alter');
  assert.strictEqual(expr.action, 'add');
  assert.strictEqual(expr.resource, 'column');
  assert.strictEqual(expr.keyword, undefined);
  assert.strictEqual(expr.columns.length, 2);
  assert.deepStrictEqual(expr.columns.map((c) => c.column.column), ['d1', 'd2']);
  assert.deepStrictEqual(expr.columns.map((c) => c.definition.dataType), ['INT', 'VARCHAR']);
  assert.strictEqual(expr.columns[0].resource, 'column');
});

test('ALTER TABLE ADD COLUMN (col_def, ...) keeps the column keyword', () => {
  const expr = alterExpr('ALTER TABLE orders ADD COLUMN (d1 INT, d2 INT)') as AlterAddColumnList;
  assert.strictEqual(expr.keyword, 'column');
  assert.strictEqual(expr.columns.length, 2);
});

test('ALTER TABLE DISABLE KEYS and ENABLE KEYS', () => {
  const disable = alterExpr('ALTER TABLE orders DISABLE KEYS') as AlterKeysSwitch;
  assert.strictEqual(disable.type, 'alter');
  assert.strictEqual(disable.resource, 'keys');
  assert.strictEqual(disable.action, 'disable');
  const enable = alterExpr('ALTER TABLE orders ENABLE KEYS') as AlterKeysSwitch;
  assert.strictEqual(enable.resource, 'keys');
  assert.strictEqual(enable.action, 'enable');
});

test('ALTER TABLE ORDER BY lists the sort columns in order', () => {
  const expr = alterExpr('ALTER TABLE orders ORDER BY b, id') as AlterOrderBy;
  assert.strictEqual(expr.type, 'alter');
  assert.strictEqual(expr.resource, 'order');
  assert.strictEqual(expr.action, 'order by');
  assert.strictEqual(expr.orderby.length, 2);
  assert.strictEqual(expr.orderby[0].expr.type, 'column_ref');
  assert.strictEqual(expr.orderby[0].expr.column, 'b');
  assert.strictEqual(expr.orderby[1].expr.column, 'id');
});

test('ALTER TABLE FORCE', () => {
  const expr = alterExpr('ALTER TABLE orders FORCE') as AlterForce;
  assert.strictEqual(expr.type, 'alter');
  assert.strictEqual(expr.resource, 'force');
  assert.strictEqual(expr.action, 'force');
});
