import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';
import { isAST, isSelect } from './types.guard';

const parser = new Parser();

function firstSelect(sql: string) {
  const ast = parser.astify(sql);
  assert.ok(isAST(ast), `isAST: ${sql}`);
  assert.ok(isSelect(ast), `isSelect: ${sql}`);
  return ast as {
    having: Record<string, unknown> | null;
    where: Record<string, unknown> | null;
    columns: Array<{ expr: Record<string, unknown> }>;
  };
}

test('HAVING TRUE emits a bool value', () => {
  const sel = firstSelect('SELECT id FROM dt HAVING TRUE ORDER BY id');
  assert.deepStrictEqual(sel.having, { type: 'bool', value: true });
});

test('HAVING NOT COUNT(*) = 1 emits a unary NOT over a binary expression', () => {
  const sel = firstSelect('SELECT c, COUNT(*) AS cnt FROM t GROUP BY c HAVING NOT COUNT(*) = 1 ORDER BY c');
  assert.strictEqual(sel.having?.type, 'unary_expr');
  assert.strictEqual(sel.having?.operator, 'NOT');
  assert.strictEqual((sel.having?.expr as { type: string }).type, 'binary_expr');
  assert.strictEqual((sel.having?.expr as { operator: string }).operator, '=');
});

test('INTERVAL NULL keeps a null expr and the unit', () => {
  const sel = firstSelect('SELECT id, dd + INTERVAL NULL DAY AS a FROM dt ORDER BY id');
  const right = sel.columns[1].expr.right as { type: string; expr: { type: string }; unit: string };
  assert.strictEqual(right.type, 'interval');
  assert.strictEqual(right.expr.type, 'null');
  assert.strictEqual(right.unit, 'day');
});

test('INTERVAL with a function expr keeps the function node', () => {
  const sel = firstSelect('SELECT id, d + INTERVAL SLEEP(0) DAY AS a FROM dt ORDER BY id');
  const right = sel.columns[1].expr.right as { type: string; expr: { type: string } };
  assert.strictEqual(right.type, 'interval');
  assert.strictEqual(right.expr.type, 'function');
});

test('INTERVAL on the left of + keeps the interval node as the left operand', () => {
  const sel = firstSelect('SELECT id, INTERVAL 1 DAY + dd AS a FROM dt ORDER BY id');
  const expr = sel.columns[1].expr as { operator: string; left: { type: string; unit: string } };
  assert.strictEqual(expr.operator, '+');
  assert.strictEqual(expr.left.type, 'interval');
  assert.strictEqual(expr.left.unit, 'day');
});

test('INTERVAL with a quoted compound unit keeps the string expr and unit', () => {
  const sel = firstSelect("SELECT id, d - INTERVAL '1:30' MINUTE_SECOND AS b FROM dt ORDER BY id");
  const right = (sel.columns[1].expr as { right: { type: string; expr: { type: string; value: string }; unit: string } }).right;
  assert.strictEqual(right.type, 'interval');
  assert.strictEqual(right.expr.type, 'single_quote_string');
  assert.strictEqual(right.expr.value, '1:30');
  assert.strictEqual(right.unit, 'minute_second');
});

test('EXTRACT inside SUM keeps the extract node as the aggregate argument', () => {
  const sel = firstSelect('SELECT SUM(EXTRACT(MONTH FROM d)) AS total_month FROM probe');
  const expr = sel.columns[0].expr as { type: string; name: string; args: { expr: { type: string; args: { field: string } } } };
  assert.strictEqual(expr.type, 'aggr_func');
  assert.strictEqual(expr.name, 'SUM');
  assert.strictEqual(expr.args.expr.type, 'extract');
  assert.strictEqual(expr.args.expr.args.field, 'MONTH');
});

test('CASE in WHERE with no operand keeps expr null', () => {
  const sel = firstSelect('SELECT id FROM js WHERE CASE WHEN doc IS NULL THEN 0 ELSE doc = alt END ORDER BY id');
  assert.strictEqual(sel.where?.type, 'case');
  assert.strictEqual(sel.where?.expr, null);
});

test('LIKE ESCAPE attaches the escape to the right operand', () => {
  const sel = firstSelect("SELECT 'a' LIKE 'a' ESCAPE '!' AS like_escape_where FROM DUAL WHERE 0");
  const expr = sel.columns[0].expr as { operator: string; right: { escape: { type: string; value: { value: string } } } };
  assert.strictEqual(expr.operator, 'LIKE');
  assert.strictEqual(expr.right.escape.type, 'ESCAPE');
  assert.strictEqual(expr.right.escape.value.value, '!');
});
