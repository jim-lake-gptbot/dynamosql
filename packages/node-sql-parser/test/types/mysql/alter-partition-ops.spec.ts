import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';
import type { AST, CreateTable, Alter, AlterOperatePartition, AlterDropPartition, AlterCoalescePartition, AlterExchangePartition } from '../../../types/mysql.d.ts';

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

function createAst(sql: string): CreateTable {
  const ast = parseOne(sql) as CreateTable;
  assert.strictEqual(ast.type, 'create');
  return ast;
}

function sqlOf(sql: string): string {
  return parser.sqlify(parseOne(sql), { database: 'mysql' });
}

test('ALTER TABLE DROP PARTITION with a name list records each name as a default item', () => {
  const expr = alterExpr('ALTER TABLE x DROP PARTITION p3, p4') as AlterDropPartition;
  assert.strictEqual(expr.action, 'drop');
  assert.strictEqual(expr.keyword, 'PARTITION');
  assert.strictEqual(expr.resource, 'partition');
  assert.deepStrictEqual(expr.partitions, [
    { type: 'default', value: 'p3' },
    { type: 'default', value: 'p4' },
  ]);
  assert.strictEqual('suffix' in expr, false);
});

test('ALTER TABLE ANALYZE PARTITION ALL records ALL as the only item', () => {
  const expr = alterExpr('ALTER TABLE x ANALYZE PARTITION ALL') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'analyze');
  assert.strictEqual(expr.keyword, 'PARTITION');
  assert.deepStrictEqual(expr.partitions, [{ type: 'all', value: 'ALL' }]);
});

test('ALTER TABLE CHECK PARTITION with one name records a default item', () => {
  const expr = alterExpr('ALTER TABLE x CHECK PARTITION p3') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'check');
  assert.deepStrictEqual(expr.partitions, [{ type: 'default', value: 'p3' }]);
});

test('ALTER TABLE TRUNCATE PARTITION with a name list keeps both names in order', () => {
  const expr = alterExpr('ALTER TABLE x TRUNCATE PARTITION p3, p4') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'truncate');
  assert.deepStrictEqual(expr.partitions, [
    { type: 'default', value: 'p3' },
    { type: 'default', value: 'p4' },
  ]);
});

test('ALTER TABLE DISCARD PARTITION ALL TABLESPACE sets the TABLESPACE suffix', () => {
  const expr = alterExpr('ALTER TABLE x DISCARD PARTITION ALL TABLESPACE') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'discard');
  assert.deepStrictEqual(expr.partitions, [{ type: 'all', value: 'ALL' }]);
  assert.deepStrictEqual(expr.suffix, { keyword: 'TABLESPACE' });
});

test('ALTER TABLE DISCARD PARTITION with one name sets the TABLESPACE suffix', () => {
  const expr = alterExpr('ALTER TABLE x DISCARD PARTITION p3 TABLESPACE') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'discard');
  assert.deepStrictEqual(expr.partitions, [{ type: 'default', value: 'p3' }]);
  assert.deepStrictEqual(expr.suffix, { keyword: 'TABLESPACE' });
});

test('ALTER TABLE IMPORT PARTITION with a name list sets the TABLESPACE suffix', () => {
  const expr = alterExpr('ALTER TABLE x IMPORT PARTITION p3, p4 TABLESPACE') as AlterOperatePartition;
  assert.strictEqual(expr.action, 'import');
  assert.deepStrictEqual(expr.partitions, [
    { type: 'default', value: 'p3' },
    { type: 'default', value: 'p4' },
  ]);
  assert.deepStrictEqual(expr.suffix, { keyword: 'TABLESPACE' });
});

test('ALTER TABLE COALESCE PARTITION n records the integer count', () => {
  const expr = alterExpr('ALTER TABLE y COALESCE PARTITION 2') as AlterCoalescePartition;
  assert.strictEqual(expr.action, 'coalesce');
  assert.strictEqual(expr.keyword, 'PARTITION');
  assert.strictEqual(expr.resource, 'partition');
  assert.strictEqual(expr.count, 2);
  assert.strictEqual('partitions' in expr, false);
});

test('ALTER TABLE EXCHANGE PARTITION WITHOUT VALIDATION records the validation field', () => {
  const expr = alterExpr('ALTER TABLE x EXCHANGE PARTITION p3 WITH TABLE y WITHOUT VALIDATION') as AlterExchangePartition;
  assert.strictEqual(expr.action, 'exchange');
  assert.deepStrictEqual(expr.names, ['p3']);
  assert.deepStrictEqual(expr.table, { db: null, table: 'y' });
  assert.strictEqual(expr.validation, 'WITHOUT VALIDATION');
});

test('ALTER TABLE EXCHANGE PARTITION WITH VALIDATION records the validation field', () => {
  const expr = alterExpr('ALTER TABLE x EXCHANGE PARTITION p3 WITH TABLE y WITH VALIDATION') as AlterExchangePartition;
  assert.strictEqual(expr.validation, 'WITH VALIDATION');
});

test('ALTER TABLE EXCHANGE PARTITION without a validation clause has no validation field', () => {
  const expr = alterExpr('ALTER TABLE x EXCHANGE PARTITION p3 WITH TABLE y') as AlterExchangePartition;
  assert.strictEqual('validation' in expr, false);
});

test('ALTER TABLE partition forms sqlify to MySQL text', () => {
  const cases: [string, string][] = [
    ['ALTER TABLE x DROP PARTITION p3, p4', 'ALTER TABLE `x` DROP PARTITION `p3`, `p4`'],
    ['ALTER TABLE x ANALYZE PARTITION ALL', 'ALTER TABLE `x` ANALYZE PARTITION ALL'],
    ['ALTER TABLE x CHECK PARTITION p3', 'ALTER TABLE `x` CHECK PARTITION `p3`'],
    ['ALTER TABLE x TRUNCATE PARTITION p3, p4', 'ALTER TABLE `x` TRUNCATE PARTITION `p3`, `p4`'],
    ['ALTER TABLE x DISCARD PARTITION ALL TABLESPACE', 'ALTER TABLE `x` DISCARD PARTITION ALL TABLESPACE'],
    ['ALTER TABLE x DISCARD PARTITION p3 TABLESPACE', 'ALTER TABLE `x` DISCARD PARTITION `p3` TABLESPACE'],
    ['ALTER TABLE x IMPORT PARTITION p3, p4 TABLESPACE', 'ALTER TABLE `x` IMPORT PARTITION `p3`, `p4` TABLESPACE'],
    ['ALTER TABLE y COALESCE PARTITION 2', 'ALTER TABLE `y` COALESCE PARTITION 2'],
    ['ALTER TABLE x EXCHANGE PARTITION p3 WITH TABLE y WITHOUT VALIDATION', 'ALTER TABLE `x` EXCHANGE PARTITION `p3` WITH TABLE `y` WITHOUT VALIDATION'],
    ['ALTER TABLE x EXCHANGE PARTITION p3 WITH TABLE y WITH VALIDATION', 'ALTER TABLE `x` EXCHANGE PARTITION `p3` WITH TABLE `y` WITH VALIDATION'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(sqlOf(input), expected, input);
  }
});

test('CREATE TABLE PARTITION BY RANGE definitions have the less than type', () => {
  const ast = createAst('CREATE TABLE r3 (a INT) PARTITION BY RANGE (a) (PARTITION q0 VALUES LESS THAN (5), PARTITION qmax VALUES LESS THAN MAXVALUE)');
  assert.ok(ast.partition_by);
  assert.strictEqual(ast.partition_by.type, 'partition by');
  assert.ok('definitions' in ast.partition_by);
  assert.deepStrictEqual(ast.partition_by.definitions.map(d => d.value.type), ['less than', 'less than']);
  assert.strictEqual(ast.partition_by.definitions[0].value.type, 'less than');
});

test('ALTER TABLE PARTITION BY RANGE definitions have the less than type and the partition by action', () => {
  const expr = alterExpr('ALTER TABLE r3 PARTITION BY RANGE (a) (PARTITION q0 VALUES LESS THAN (5))');
  assert.strictEqual(expr.action, 'partition by');
  assert.ok('partition_by' in expr);
  assert.strictEqual(expr.partition_by.type, 'partition by');
  assert.ok('definitions' in expr.partition_by);
  assert.deepStrictEqual(expr.partition_by.definitions.map(d => d.value.type), ['less than']);
});

test('Rejected ALTER partition forms throw', () => {
  // MySQL 8.4 rejects each of these with ERROR 1064 (syntax).
  assertRejected('ALTER TABLE t DROP PARTITION ALL');
  assertRejected('ALTER TABLE t DROP PARTITION p0 TABLESPACE');
  assertRejected('ALTER TABLE h COALESCE PARTITION ALL');
  assertRejected('ALTER TABLE t DISCARD PARTITION p0');
  assertRejected('ALTER TABLE t TRUNCATE PARTITION p0 TABLESPACE');
  assertRejected('ALTER TABLE t ANALYZE PARTITION p0 TABLESPACE');
  assertRejected('ALTER TABLE t DROP PARTITION');
  assertRejected('ALTER TABLE t EXCHANGE PARTITION p0 WITHOUT VALIDATION WITH TABLE t2');
});
