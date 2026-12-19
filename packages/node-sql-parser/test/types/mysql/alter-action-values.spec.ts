import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';
import { isAlter, isAST } from './types.guard';

const parser = new Parser();

function firstAlterExpr(sql: string) {
  const ast = parser.astify(sql);
  assert.ok(isAST(ast), `isAST: ${sql}`);
  assert.ok(isAlter(ast), `isAlter: ${sql}`);
  return (ast as { expr: Array<Record<string, unknown>> }).expr[0];
}

test('ALTER COLUMN SET DEFAULT emits action, column and default value', () => {
  const expr = firstAlterExpr('ALTER TABLE dd ALTER COLUMN a SET DEFAULT 7');
  assert.strictEqual(expr.action, 'set default');
  assert.strictEqual(expr.resource, 'column');
  assert.strictEqual(expr.keyword, 'column');
  assert.deepStrictEqual((expr.column as { column: string }).column, 'a');
  assert.deepStrictEqual(expr.default, { type: 'number', value: 7 });
});

test('ALTER COLUMN SET DEFAULT with a parenthesized expression keeps the binary expression', () => {
  const expr = firstAlterExpr('ALTER TABLE de ALTER COLUMN a SET DEFAULT (10 * 2)');
  assert.strictEqual(expr.action, 'set default');
  assert.strictEqual((expr.default as { type: string }).type, 'binary_expr');
  assert.strictEqual((expr.default as { operator: string }).operator, '*');
});

test('ALTER COLUMN DROP DEFAULT has no default field', () => {
  const expr = firstAlterExpr('ALTER TABLE dd ALTER COLUMN a DROP DEFAULT');
  assert.strictEqual(expr.action, 'drop default');
  assert.strictEqual(expr.resource, 'column');
  assert.strictEqual('default' in expr, false);
});

test('ADD KEY without a name emits keyword key and index null', () => {
  const expr = firstAlterExpr('ALTER TABLE ix ADD KEY (b)');
  assert.strictEqual(expr.action, 'add');
  assert.strictEqual(expr.resource, 'index');
  assert.strictEqual(expr.keyword, 'key');
  assert.strictEqual(expr.index, null);
});

test('ADD INDEX with a name emits the index name', () => {
  const expr = firstAlterExpr('ALTER TABLE ix ADD INDEX named_i (a)');
  assert.strictEqual(expr.keyword, 'index');
  assert.strictEqual(expr.index, 'named_i');
});

test('ORDER BY emits the orderby list with direction', () => {
  const expr = firstAlterExpr('ALTER TABLE ob ORDER BY b DESC');
  assert.strictEqual(expr.action, 'order by');
  assert.strictEqual(expr.resource, 'order');
  const list = expr.orderby as Array<{ type: string }>;
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].type, 'DESC');
});

test('FORCE emits action force with resource force', () => {
  const expr = firstAlterExpr('ALTER TABLE ob FORCE');
  assert.strictEqual(expr.action, 'force');
  assert.strictEqual(expr.resource, 'force');
});

test('DISABLE KEYS and ENABLE KEYS emit disable and enable with resource keys', () => {
  assert.strictEqual(firstAlterExpr('ALTER TABLE ob DISABLE KEYS').action, 'disable');
  assert.strictEqual(firstAlterExpr('ALTER TABLE ob ENABLE KEYS').action, 'enable');
  assert.strictEqual(firstAlterExpr('ALTER TABLE ob DISABLE KEYS').resource, 'keys');
});
