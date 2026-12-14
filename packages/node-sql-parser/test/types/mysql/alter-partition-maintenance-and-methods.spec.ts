import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';
import type { AST, Alter, AlterOperatePartition, AlterPartitionBy, TablePartitionByKey, TablePartitionByList } from '../../../types/mysql.d.ts';

const parser = new Parser();

function parseOne(sql: string): AST {
  return parser.astify(sql, { database: 'mysql' }) as AST;
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql, { database: 'mysql' }), undefined, sql);
}

function alterExpr(sql: string) {
  const ast = parseOne(sql) as Alter;
  assert.strictEqual(ast.type, 'alter');
  assert.strictEqual(ast.expr.length, 1);
  return ast.expr[0];
}

function sqlOf(sql: string): string {
  return parser.sqlify(parseOne(sql), { database: 'mysql' });
}

test('ALTER TABLE OPTIMIZE PARTITION with one name records a default item', () => {
  const expr = alterExpr('ALTER TABLE x OPTIMIZE PARTITION p0') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'optimize');
  assert.strictEqual(expr.keyword, 'PARTITION');
  assert.strictEqual(expr.resource, 'partition');
  assert.deepStrictEqual(expr.partitions, [{ type: 'default', value: 'p0' }]);
  assert.strictEqual('suffix' in expr, false);
});

test('ALTER TABLE OPTIMIZE PARTITION ALL records ALL as the only item', () => {
  const expr = alterExpr('ALTER TABLE x OPTIMIZE PARTITION ALL') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'optimize');
  assert.deepStrictEqual(expr.partitions, [{ type: 'all', value: 'ALL' }]);
});

test('ALTER TABLE REBUILD PARTITION with one name records a default item', () => {
  const expr = alterExpr('ALTER TABLE x REBUILD PARTITION p0') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'rebuild');
  assert.deepStrictEqual(expr.partitions, [{ type: 'default', value: 'p0' }]);
});

test('ALTER TABLE REBUILD PARTITION ALL records ALL as the only item', () => {
  const expr = alterExpr('ALTER TABLE x REBUILD PARTITION ALL') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'rebuild');
  assert.deepStrictEqual(expr.partitions, [{ type: 'all', value: 'ALL' }]);
});

test('ALTER TABLE REPAIR PARTITION with one name records a default item', () => {
  const expr = alterExpr('ALTER TABLE x REPAIR PARTITION p0') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'repair');
  assert.deepStrictEqual(expr.partitions, [{ type: 'default', value: 'p0' }]);
});

test('ALTER TABLE REPAIR PARTITION ALL records ALL as the only item', () => {
  const expr = alterExpr('ALTER TABLE x REPAIR PARTITION ALL') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'repair');
  assert.deepStrictEqual(expr.partitions, [{ type: 'all', value: 'ALL' }]);
});

test('ALTER TABLE PARTITION BY LINEAR HASH uses the linear hash method and a count', () => {
  const expr = alterExpr('ALTER TABLE x PARTITION BY LINEAR HASH (id) PARTITIONS 4') as AlterPartitionBy;
  assert.strictEqual(expr.action, 'partition by');
  assert.strictEqual(expr.partition_by.type, 'partition by');
  assert.strictEqual(expr.partition_by.method, 'linear hash');
  assert.strictEqual(expr.partition_by.count, 4);
  assert.strictEqual(expr.partition_by.columns[0].column, 'id');
});

test('ALTER TABLE PARTITION BY KEY uses the key method and a count', () => {
  const expr = alterExpr('ALTER TABLE x PARTITION BY KEY (id) PARTITIONS 4') as AlterPartitionBy;
  const pb = expr.partition_by as TablePartitionByKey;
  assert.strictEqual(pb.method, 'key');
  assert.strictEqual(pb.count, 4);
  assert.strictEqual(pb.columns[0].column, 'id');
});

test('ALTER TABLE PARTITION BY LINEAR KEY uses the linear key method and a count', () => {
  const expr = alterExpr('ALTER TABLE x PARTITION BY LINEAR KEY (id) PARTITIONS 4') as AlterPartitionBy;
  const pb = expr.partition_by as TablePartitionByKey;
  assert.strictEqual(pb.method, 'linear key');
  assert.strictEqual(pb.count, 4);
});

test('ALTER TABLE PARTITION BY KEY without PARTITIONS has a null count', () => {
  const expr = alterExpr('ALTER TABLE x PARTITION BY KEY (id)') as AlterPartitionBy;
  const pb = expr.partition_by as TablePartitionByKey;
  assert.strictEqual(pb.method, 'key');
  assert.strictEqual(pb.count, null);
});

test('ALTER TABLE PARTITION BY LIST records each definition with its IN value list', () => {
  const expr = alterExpr('ALTER TABLE x PARTITION BY LIST (id) (PARTITION p0 VALUES IN (1, 2), PARTITION p1 VALUES IN (3, 4))') as AlterPartitionBy;
  assert.strictEqual(expr.action, 'partition by');
  const pb = expr.partition_by as TablePartitionByList;
  assert.strictEqual(pb.method, 'list');
  assert.strictEqual(pb.columns[0].column, 'id');
  assert.deepStrictEqual(pb.definitions, [
    {
      name: 'p0',
      value: {
        type: 'in',
        expr: {
          type: 'expr_list',
          value: [
            { type: 'number', value: 1 },
            { type: 'number', value: 2 },
          ],
          parentheses: true,
        },
      },
    },
    {
      name: 'p1',
      value: {
        type: 'in',
        expr: {
          type: 'expr_list',
          value: [
            { type: 'number', value: 3 },
            { type: 'number', value: 4 },
          ],
          parentheses: true,
        },
      },
    },
  ]);
});

test('ALTER TABLE PARTITION BY LIST keeps quoted string values as single_quote_string', () => {
  const expr = alterExpr("ALTER TABLE x PARTITION BY LIST (id) (PARTITION p0 VALUES IN ('a', 'b'))") as AlterPartitionBy;
  const pb = expr.partition_by as TablePartitionByList;
  assert.deepStrictEqual(pb.definitions[0].value.expr.value, [
    { type: 'single_quote_string', value: 'a' },
    { type: 'single_quote_string', value: 'b' },
  ]);
});

test('ALTER TABLE partition maintenance and method forms sqlify to MySQL text', () => {
  const cases: [string, string][] = [
    ['ALTER TABLE x OPTIMIZE PARTITION p0', 'ALTER TABLE `x` OPTIMIZE PARTITION `p0`'],
    ['ALTER TABLE x OPTIMIZE PARTITION ALL', 'ALTER TABLE `x` OPTIMIZE PARTITION ALL'],
    ['ALTER TABLE x REBUILD PARTITION p0', 'ALTER TABLE `x` REBUILD PARTITION `p0`'],
    ['ALTER TABLE x REBUILD PARTITION ALL', 'ALTER TABLE `x` REBUILD PARTITION ALL'],
    ['ALTER TABLE x REPAIR PARTITION p0', 'ALTER TABLE `x` REPAIR PARTITION `p0`'],
    ['ALTER TABLE x REPAIR PARTITION ALL', 'ALTER TABLE `x` REPAIR PARTITION ALL'],
    ['ALTER TABLE x PARTITION BY LINEAR HASH (id) PARTITIONS 4', 'ALTER TABLE `x` PARTITION BY LINEAR HASH (`id`) PARTITIONS 4'],
    ['ALTER TABLE x PARTITION BY KEY (id) PARTITIONS 4', 'ALTER TABLE `x` PARTITION BY KEY (`id`) PARTITIONS 4'],
    ['ALTER TABLE x PARTITION BY LINEAR KEY (id) PARTITIONS 4', 'ALTER TABLE `x` PARTITION BY LINEAR KEY (`id`) PARTITIONS 4'],
    [
      'ALTER TABLE x PARTITION BY LIST (id) (PARTITION p0 VALUES IN (1, 2), PARTITION p1 VALUES IN (3, 4))',
      'ALTER TABLE `x` PARTITION BY LIST (`id`) (PARTITION `p0` VALUES IN (1, 2), PARTITION `p1` VALUES IN (3, 4))',
    ],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(sqlOf(input), expected, input);
  }
});

test('Rejected maintenance and partition forms throw', () => {
  // MySQL 8.4 rejects each of these with ERROR 1064 (syntax).
  assertRejected('ALTER TABLE t OPTIMIZE PARTITION p0 TABLESPACE');
  assertRejected('ALTER TABLE t REBUILD PARTITION p0 p1');
});
