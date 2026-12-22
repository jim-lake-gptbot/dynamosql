import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';

const parser = new Parser();

function firstAlterExpr(sql: string) {
  const ast = parser.astify(sql) as { expr: Record<string, unknown>[] };
  return ast.expr[0];
}

test('CHANGE column1 keeps the full column name and no COLUMN keyword', () => {
  const expr = firstAlterExpr('ALTER TABLE t CHANGE column1 y INT');
  assert.strictEqual(expr.action, 'change');
  assert.strictEqual((expr.old_column as { column: string }).column, 'column1');
  assert.strictEqual((expr.column as { column: string }).column, 'y');
  assert.strictEqual(expr.keyword, null);
});

test('CHANGE COLUMN column1 sets keyword to COLUMN and keeps column1 whole', () => {
  const expr = firstAlterExpr('ALTER TABLE t CHANGE COLUMN column1 y INT DEFAULT 5');
  assert.strictEqual(expr.keyword, 'COLUMN');
  assert.strictEqual((expr.old_column as { column: string }).column, 'column1');
  assert.strictEqual((expr.column as { column: string }).column, 'y');
});

test('CHANGE column01 and column123 keep the digits in the column name', () => {
  const a = firstAlterExpr('ALTER TABLE t CHANGE column01 y INT');
  assert.strictEqual((a.old_column as { column: string }).column, 'column01');
  const b = firstAlterExpr('ALTER TABLE t CHANGE column123 y VARCHAR(10) NOT NULL');
  assert.strictEqual((b.old_column as { column: string }).column, 'column123');
});

test('CHANGE a column2 FIRST reads column2 as the new name', () => {
  const expr = firstAlterExpr('ALTER TABLE t CHANGE a column2 INT FIRST');
  assert.strictEqual((expr.old_column as { column: string }).column, 'a');
  assert.strictEqual((expr.column as { column: string }).column, 'column2');
});

test('MODIFY columnx, ADD column9 and DROP columns keep whole names', () => {
  const m = firstAlterExpr('ALTER TABLE t MODIFY columnx BIGINT');
  assert.strictEqual(m.action, 'modify');
  assert.strictEqual((m.column as { column: string }).column, 'columnx');
  const add = firstAlterExpr('ALTER TABLE t ADD column9 INT');
  assert.strictEqual(add.action, 'add');
  assert.strictEqual((add.column as { column: string }).column, 'column9');
  const drop = firstAlterExpr('ALTER TABLE t DROP columns');
  assert.strictEqual(drop.action, 'drop');
  assert.strictEqual((drop.column as { column: string }).column, 'columns');
});
