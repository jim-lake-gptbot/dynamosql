import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isUpdate, isDelete, isExpressionValue, isBinary, isUnary, isFunction, isColumnRef, isJoin } from './types.guard.ts';

const parser = new Parser();

// The 20 expressions from BENCH_TODO_STATUS.md "Expression regressions".
const expressions: { sql: string; type: string }[] = [
  { sql: '1', type: 'number' },
  { sql: 'FALSE', type: 'bool' },
  { sql: 'NULL', type: 'null' },
  { sql: '@x', type: 'var' },
  { sql: '?', type: 'origin' },
  { sql: 'CASE WHEN a THEN 1 ELSE 0 END', type: 'case' },
  { sql: "'hi'", type: 'single_quote_string' },
  { sql: '1.5', type: 'number' },
  { sql: 'TRUE', type: 'bool' },
  { sql: '0', type: 'number' },
  { sql: 'a', type: 'column_ref' },
  { sql: 'a = 2', type: 'binary_expr' },
  { sql: 'a IS NULL', type: 'binary_expr' },
  { sql: 'a > 2 AND b < 4', type: 'binary_expr' },
  { sql: 'NOT a', type: 'unary_expr' },
  { sql: 'a BETWEEN 2 AND 4', type: 'binary_expr' },
  { sql: 'a IN (2,3)', type: 'binary_expr' },
  { sql: "a LIKE 'foo'", type: 'binary_expr' },
  { sql: 'ABS(a)', type: 'function' },
  { sql: 'a + 1', type: 'binary_expr' },
];

const prefixes = [
  { prefix: 'SELECT * FROM t WHERE', guard: isSelect, onJoin: false },
  { prefix: 'SELECT * FROM t JOIN u ON', guard: isSelect, onJoin: true },
  { prefix: 'UPDATE t SET b = 2 WHERE', guard: isUpdate, onJoin: false },
  { prefix: 'DELETE FROM t WHERE', guard: isDelete, onJoin: false },
];

// Returns the expression node a probe produced: the WHERE clause, or the ON
// condition of the join for the JOIN prefix.
function conditionOf(stmt: { where?: unknown; from?: unknown }, onJoin: boolean): unknown {
  if (onJoin) {
    const from = stmt.from;
    assert.ok(Array.isArray(from), 'JOIN select has a from list');
    const join = from[1] as { on?: unknown };
    return join.on;
  }
  return stmt.where;
}

test('all 80 predicate probes pass the statement and expression guards, with both APIs', () => {
  let checked = 0;
  for (const { prefix, guard, onJoin } of prefixes) {
    for (const { sql: expr, type } of expressions) {
      const sql = `${prefix} ${expr}`;
      const viaAstify = parser.astify(sql, { database: 'MySQL' });
      const viaParse = parser.parse(sql, { database: 'MySQL' }).ast;
      for (const ast of [viaAstify, viaParse]) {
        const stmt = Array.isArray(ast) ? ast[0] : ast;
        assertType(guard, stmt, sql);
        const cond = conditionOf(stmt, onJoin);
        assertType(isExpressionValue, cond, sql);
        assert.strictEqual((cond as { type: string }).type, type, sql);
        checked++;
      }
    }
  }
  assert.strictEqual(checked, 160);
});

test('WHERE and ON value shapes are narrowed to the expected node', () => {
  const sel = parser.astify('SELECT * FROM t WHERE a = 2', { database: 'MySQL' });
  assertType(isSelect, sel);
  assertType(isBinary, sel.where);
  assert.strictEqual(sel.where.operator, '=');

  const upd = parser.astify('UPDATE t SET b = 2 WHERE NOT a', { database: 'MySQL' });
  assertType(isUpdate, upd);
  assertType(isUnary, upd.where);
  assert.strictEqual(upd.where.operator, 'NOT');
  assertType(isColumnRef, upd.where.expr);
  assert.strictEqual(upd.where.expr.column, 'a');

  const del = parser.astify('DELETE FROM t WHERE ABS(a)', { database: 'MySQL' });
  assertType(isDelete, del);
  assertType(isFunction, del.where);

  const join = parser.astify('SELECT * FROM t JOIN u ON 1', { database: 'MySQL' });
  assertType(isSelect, join);
  const on = (join.from[1] as { on: unknown }).on;
  assert.deepStrictEqual(on, { type: 'number', value: 1 });
});

test('malformed AST mutations are rejected by the statement guards', () => {
  const selectBase = parser.astify('SELECT * FROM t WHERE a = 2', { database: 'MySQL' });
  const updateBase = parser.astify('UPDATE t SET b = 2 WHERE a = 2', { database: 'MySQL' });
  const deleteBase = parser.astify('DELETE FROM t WHERE a = 2', { database: 'MySQL' });
  assertType(isSelect, selectBase);
  assertType(isUpdate, updateBase);
  assertType(isDelete, deleteBase);

  const mutations: { name: string; value: unknown }[] = [
    { name: 'number in place of node', value: 42 },
    { name: 'string in place of node', value: 'a = 2' },
    { name: 'node missing type', value: { operator: '=', left: { type: 'column_ref', table: null, column: 'a', collate: null }, right: { type: 'number', value: 2 } } },
    { name: 'unknown type discriminator', value: { type: 'mystery', value: 1 } },
    { name: 'binary_expr with numeric operator', value: { type: 'binary_expr', operator: 5, left: { type: 'number', value: 1 }, right: { type: 'number', value: 2 } } },
    { name: 'bool with string value', value: { type: 'bool', value: 'yes' } },
    { name: 'unary_expr missing expr', value: { type: 'unary_expr', operator: 'NOT' } },
  ];

  for (const { name, value } of mutations) {
    const sel = { ...selectBase, where: value };
    const upd = { ...updateBase, where: value };
    const del = { ...deleteBase, where: value };
    assert.strictEqual(isSelect(sel), false, `Select: ${name}`);
    assert.strictEqual(isUpdate(upd), false, `Update: ${name}`);
    assert.strictEqual(isDelete(del), false, `Delete: ${name}`);
  }
});

test('malformed ON mutations are rejected by the join guard', () => {
  const base = parser.astify('SELECT * FROM t JOIN u ON a = 2', { database: 'MySQL' });
  assertType(isSelect, base);
  const join = base.from[1] as Record<string, unknown>;
  assertType(isJoin, join);
  const numberOn = { ...join, on: 42 };
  assert.strictEqual(isJoin(numberOn), false, 'ON: number in place of node');
  const missingType = { ...join, on: { operator: '=', left: {}, right: {} } };
  assert.strictEqual(isJoin(missingType), false, 'ON: node missing type');
});
