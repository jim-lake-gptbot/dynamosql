import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isUpdate, isDelete, isInsert_Replace, isExplain } from './types.guard.ts';

const parser = new Parser();

function parseFirst(sql: string) {
  const { ast } = parser.parse(sql);
  return Array.isArray(ast) ? ast[0] : ast;
}

test('hints on SELECT keep their order and uppercased names as structured fields', () => {
  const ast = parseFirst(`SELECT /*+ JOIN_PREFIX(a,b) MAX_EXECUTION_TIME(500) */ DISTINCT a.id FROM a JOIN b ON a.id=b.id`);
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.optimizer_hints, [
    { name: 'JOIN_PREFIX', tables: [{ table: 'a' }, { table: 'b' }] },
    { name: 'MAX_EXECUTION_TIME', value: 500 },
  ]);
});

test('lowercase hint names are uppercased and the query block keeps its spelling', () => {
  const ast = parseFirst(`select /*+ qb_name(Q1) */ 1`);
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'Q1' }]);
});

test('inner spacing, backticks, quoted strings and @qb references are read into fields', () => {
  const sql = `SELECT /*+ MAX_EXECUTION_TIME(500) JOIN_PREFIX( a , b ) */ 1 FROM a JOIN b ON a.id=b.id`;
  const ast = parseFirst(sql);
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.optimizer_hints, [
    { name: 'MAX_EXECUTION_TIME', value: 500 },
    { name: 'JOIN_PREFIX', tables: [{ table: 'a' }, { table: 'b' }] },
  ]);
  const quoted = parseFirst("SELECT /*+ SET_VAR(sql_mode='a,b (c') */ 1");
  assertType(isSelect, quoted);
  assert.deepStrictEqual(quoted.optimizer_hints, [
    { name: 'SET_VAR', variable: 'sql_mode', value: { type: 'string', value: 'a,b (c' } },
  ]);
  const backtick = parseFirst('SELECT /*+ NO_RANGE_OPTIMIZATION(`t` PRIMARY) */ 1 FROM t');
  assertType(isSelect, backtick);
  assert.deepStrictEqual(backtick.optimizer_hints, [
    { name: 'NO_RANGE_OPTIMIZATION', table: { table: 't' }, indexes: ['PRIMARY'] },
  ]);
  const qb = parseFirst('SELECT /*+ JOIN_ORDER(@qb a,b) */ 1 FROM a JOIN b ON a.id=b.id');
  assertType(isSelect, qb);
  assert.deepStrictEqual(qb.optimizer_hints, [
    { name: 'JOIN_ORDER', queryBlock: 'qb', tables: [{ table: 'a' }, { table: 'b' }] },
  ]);
});

test('an empty argument list gives an empty tables array', () => {
  const ast = parseFirst('SELECT /*+ NO_MERGE() */ 1');
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.optimizer_hints, [{ name: 'NO_MERGE', tables: [] }]);
});

test('hints attach to the owning block in UNION, derived tables and CTEs', () => {
  const union = parseFirst('SELECT /*+ QB_NAME(x) */ 1 UNION SELECT /*+ QB_NAME(y) */ 2');
  assertType(isSelect, union);
  assert.deepStrictEqual(union.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'x' }]);
  assert.deepStrictEqual(union._next?.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'y' }]);

  const derived = parseFirst('SELECT 1 FROM (SELECT /*+ QB_NAME(i) */ 1) d');
  assertType(isSelect, derived);
  assert.strictEqual(derived.optimizer_hints, undefined);
  assertType(isSelect, derived.from[0].expr.ast);
  assert.deepStrictEqual(derived.from[0].expr.ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'i' }]);

  const cte = parseFirst('WITH c AS (SELECT /*+ QB_NAME(cq) */ id FROM t) SELECT /*+ NO_MERGE(c) */ * FROM c');
  assertType(isSelect, cte);
  assert.deepStrictEqual(cte.optimizer_hints, [{ name: 'NO_MERGE', tables: [{ table: 'c' }] }]);
  assert.deepStrictEqual(cte.with[0].stmt.ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'cq' }]);
});

test('hints attach to INSERT, REPLACE, UPDATE and DELETE and their nested SELECT', () => {
  const insert = parseFirst('INSERT /*+ SET_VAR(sort_buffer_size=16384) */ INTO t SELECT /*+ QB_NAME(src) */ id, a FROM u');
  assertType(isInsert_Replace, insert);
  assert.deepStrictEqual(insert.optimizer_hints, [
    { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16384 } },
  ]);
  assertType(isSelect, insert.values);
  assert.deepStrictEqual(insert.values.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'src' }]);

  const replace = parseFirst('REPLACE /*+ SET_VAR(sort_buffer_size=16384) */ INTO t VALUES (?, ?)');
  assertType(isInsert_Replace, replace);
  assert.deepStrictEqual(replace.optimizer_hints, [
    { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16384 } },
  ]);

  const update = parseFirst('UPDATE /*+ NO_RANGE_OPTIMIZATION(t PRIMARY) */ t SET a=? WHERE id=?');
  assertType(isUpdate, update);
  assert.deepStrictEqual(update.optimizer_hints, [
    { name: 'NO_RANGE_OPTIMIZATION', table: { table: 't' }, indexes: ['PRIMARY'] },
  ]);

  const del = parseFirst('DELETE /*+ MAX_EXECUTION_TIME(1000) */ FROM t WHERE id=?');
  assertType(isDelete, del);
  assert.deepStrictEqual(del.optimizer_hints, [{ name: 'MAX_EXECUTION_TIME', value: 1000 }]);
});

test('a hint on the EXPLAIN child belongs to the child statement', () => {
  const ast = parseFirst('EXPLAIN FORMAT=JSON SELECT /*+ QB_NAME(outer_q) */ * FROM (SELECT /*+ QB_NAME(inner_q) */ id FROM t) AS d');
  assertType(isExplain, ast);
  assertType(isSelect, ast.expr);
  assert.deepStrictEqual(ast.expr.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'outer_q' }]);
  assertType(isSelect, ast.expr.from[0].expr.ast);
  assert.deepStrictEqual(ast.expr.from[0].expr.ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'inner_q' }]);
});

test('placements other than the first token after the verb are ignored and add no field', () => {
  const ignored = [
    '/*+ QB_NAME(x) */ SELECT 1',
    'EXPLAIN /*+ QB_NAME(x) */ SELECT 1',
    'SELECT DISTINCT /*+ QB_NAME(x) */ id FROM t',
    'SELECT id FROM /*+ QB_NAME(x) */ t',
    'SELECT /* ordinary */ /*+ QB_NAME(x) */ 1',
    'SELECT * FROM t FOR UPDATE /*+ QB_NAME(x) */',
    'INSERT INTO t VALUES (1, 1) ON DUPLICATE KEY UPDATE /*+ QB_NAME(x) */ id=2',
    'SELECT 1 /*+ broken( */',
  ];
  for (const sql of ignored) {
    const ast = parseFirst(sql);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(ast, 'optimizer_hints'), false, sql);
  }
});

test('only the first hint comment after the verb is read', () => {
  const ast = parseFirst('SELECT /*+ QB_NAME(a) */ /*+ QB_NAME(b) */ 1');
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'a' }]);
});

test('an ordinary comment between the verb and the hint closes the window', () => {
  const ast = parseFirst('SELECT /* ordinary */ /*+ QB_NAME(x) */ 1');
  assertType(isSelect, ast);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(ast, 'optimizer_hints'), false);
});

test('a hint after EXPLAIN on a non-hinted SELECT does not leak to the SELECT', () => {
  const ast = parseFirst('EXPLAIN /*+ QB_NAME(x) */ SELECT /*+ QB_NAME(y) */ 1');
  assertType(isExplain, ast);
  assertType(isSelect, ast.expr);
  assert.deepStrictEqual(ast.expr.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'y' }]);
});

test('an unhinted statement has no optimizer_hints key', () => {
  const ast = parseFirst('SELECT 1');
  assertType(isSelect, ast);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(ast, 'optimizer_hints'), false);
});

test('parse, sqlify and reparse keep the same hints', () => {
  const sqls = [
    'SELECT /*+ JOIN_PREFIX(a,b) MAX_EXECUTION_TIME(500) */ DISTINCT a.id FROM a JOIN b ON a.id=b.id',
    'INSERT /*+ SET_VAR(sort_buffer_size=16384) */ INTO t SELECT /*+ QB_NAME(src) */ id, a FROM u',
    'UPDATE /*+ NO_RANGE_OPTIMIZATION(t PRIMARY) */ t SET a=1 WHERE id=1',
    'DELETE /*+ MAX_EXECUTION_TIME(1000) */ FROM t WHERE id=1',
  ];
  for (const sql of sqls) {
    const first = parseFirst(sql);
    const out = parser.sqlify(first);
    const again = parseFirst(out);
    assert.deepStrictEqual(again.optimizer_hints, first.optimizer_hints, sql);
  }
});

test('sqlify puts the hint comment right after the keyword and before modifiers', () => {
  const sql = parser.sqlify(parseFirst('SELECT /*+ QB_NAME(x) */ DISTINCT id FROM t'));
  assert.strictEqual(sql, 'SELECT /*+ QB_NAME(`x`) */ DISTINCT `id` FROM `t`');
  const del = parser.sqlify(parseFirst('DELETE /*+ MAX_EXECUTION_TIME(1000) */ LOW_PRIORITY FROM t WHERE id=1'));
  assert.ok(del.startsWith('DELETE /*+ MAX_EXECUTION_TIME(1000) */ LOW_PRIORITY'), del);
});

test('sqlify rejects a hint whose query block name contains a comment terminator', () => {
  const ast = parseFirst('SELECT /*+ QB_NAME(x) */ 1');
  assertType(isSelect, ast);
  ast.optimizer_hints = [{ name: 'QB_NAME', queryBlock: 'x */ DROP TABLE t' }];
  assert.throws(() => parser.sqlify(ast), /comment terminator/);
});
