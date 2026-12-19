import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isCreate, isCreateColumnDefinition } from './types.guard.ts';

const parser = new Parser();

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql, { database: 'mysql' }), undefined, sql);
}

function selectOf(sql: string) {
  const ast = parser.astify(sql, { database: 'mysql' });
  assertType(isSelect, ast);
  return ast;
}

function columnDefinitionOf(sql: string) {
  const ast = parser.astify(sql, { database: 'mysql' });
  assertType(isCreate, ast);
  assertType(isCreateColumnDefinition, ast.create_definitions[0]);
  return ast.create_definitions[0].definition;
}

// A union of (SELECT 2) and SELECT 1 with a trailing LIMIT 1 applies the limit to the whole union.
// MySQL 8.4 returns one row for this statement. The trailing clause belongs on the first node as
// _limit, and the bare last branch has no limit of its own.
test('(SELECT 2) UNION ALL SELECT 1 LIMIT 1 puts the union limit on the first branch', () => {
  const head = selectOf('(SELECT 2) UNION ALL SELECT 1 LIMIT 1');
  assert.strictEqual(head.parentheses_symbol, true);
  assert.strictEqual(head.set_op, 'union all');
  assert.strictEqual(head.limit, null);
  assert.strictEqual(head._limit?.value[0]?.value, 1);
  assert.strictEqual(head._orderby, undefined);
  assert.ok(head._next);
  assert.strictEqual(head._next.limit, null);
  assert.strictEqual(head._next.orderby, null);
});

test('(SELECT 2) UNION ALL SELECT 1 ORDER BY 1 LIMIT 1 puts ORDER BY and LIMIT on the first branch', () => {
  const head = selectOf('(SELECT 2) UNION ALL SELECT 1 ORDER BY 1 LIMIT 1');
  assert.strictEqual(head.limit, null);
  assert.strictEqual(head._limit?.value[0]?.value, 1);
  assert.strictEqual(head._orderby?.length, 1);
  assert.strictEqual(head._orderby?.[0]?.expr.type, 'number');
  assert.strictEqual(head._orderby?.[0]?.expr.value, 1);
  assert.ok(head._next);
  assert.strictEqual(head._next.orderby, null);
  assert.strictEqual(head._next.limit, null);
});

// The first branch keeps its own LIMIT 5 in limit. The union LIMIT 1 is in _limit.
test('(SELECT 2 LIMIT 5) UNION ALL SELECT 1 LIMIT 1 keeps the branch limit separate', () => {
  const head = selectOf('(SELECT 2 LIMIT 5) UNION ALL SELECT 1 LIMIT 1');
  assert.strictEqual(head.limit?.value[0]?.value, 5);
  assert.strictEqual(head._limit?.value[0]?.value, 1);
  assert.ok(head._next);
  assert.strictEqual(head._next.limit, null);
});

test('(SELECT 2) UNION ALL (SELECT 1) LIMIT 1 puts the limit on the first branch', () => {
  const head = selectOf('(SELECT 2) UNION ALL (SELECT 1) LIMIT 1');
  assert.strictEqual(head.limit, null);
  assert.strictEqual(head._limit?.value[0]?.value, 1);
  assert.ok(head._next);
  assert.strictEqual(head._next.limit, null);
});

// Without a parenthesized first branch, the trailing clauses stay on the last branch as before.
test('SELECT 2 UNION ALL SELECT 1 ORDER BY 1 LIMIT 1 keeps the clauses on the last branch', () => {
  const head = selectOf('SELECT 2 UNION ALL SELECT 1 ORDER BY 1 LIMIT 1');
  assert.strictEqual(head.limit, null);
  assert.strictEqual(head.orderby, null);
  assert.strictEqual(head._limit, undefined);
  assert.ok(head._next);
  assert.strictEqual(head._next.orderby?.length, 1);
  assert.strictEqual(head._next.limit?.value[0]?.value, 1);
});

// CHARACTER followed by a comment that contains the word varying is still a plain CHARACTER, which
// MySQL reads as CHAR.
test('CHARACTER /* varying */ has the same dataType as a plain CHARACTER', () => {
  const plain = columnDefinitionOf('CREATE TABLE t (c CHARACTER)');
  const commented = columnDefinitionOf('CREATE TABLE t (c CHARACTER /* varying */)');
  assert.deepStrictEqual(commented, plain);
  assert.strictEqual(commented.dataType, 'CHAR');
});

test('CHARACTER VARYING(10) is a CHARACTER VARYING with length 10', () => {
  const def = columnDefinitionOf('CREATE TABLE t (c CHARACTER VARYING(10))');
  assert.strictEqual(def.dataType, 'CHARACTER VARYING');
  assert.strictEqual(def.length, 10);
});

// MySQL 8.4 rejects CHARACTER VARYING without a length with ERROR 1064.
test('CHARACTER VARYING without a length is rejected', () => {
  assertRejected('CREATE TABLE t (c CHARACTER VARYING)');
});
