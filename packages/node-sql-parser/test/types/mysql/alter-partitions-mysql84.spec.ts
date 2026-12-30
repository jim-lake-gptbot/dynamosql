import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';
import type { AST, CreateTable, Alter } from '../../../types/mysql.d.ts';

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

function createAst(sql: string): CreateTable {
  const ast = parseOne(sql) as CreateTable;
  assert.strictEqual(ast.type, 'create');
  return ast;
}

test('CREATE TABLE ... PARTITION BY HASH with PARTITIONS n sets the method, column and count', () => {
  const ast = createAst('CREATE TABLE t (a INT, c INT) PARTITION BY HASH(a) PARTITIONS 2');
  assert.ok(ast.partition_by);
  assert.strictEqual(ast.partition_by.type, 'partition by');
  assert.strictEqual(ast.partition_by.method, 'hash');
  assert.strictEqual(ast.partition_by.count, 2);
  assert.deepStrictEqual(ast.partition_by.columns.map(c => c.column), ['a']);
});

test('CREATE TABLE ... PARTITION BY HASH without PARTITIONS has a null count', () => {
  const ast = createAst('CREATE TABLE hn (a INT) PARTITION BY HASH(a)');
  assert.strictEqual(ast.partition_by?.method, 'hash');
  assert.strictEqual(ast.partition_by?.count, null);
});

test('CREATE TABLE ... PARTITION BY RANGE keeps each definition name and bound', () => {
  const ast = createAst('CREATE TABLE r (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (10), PARTITION pmax VALUES LESS THAN MAXVALUE)');
  const pb = ast.partition_by;
  assert.ok(pb);
  assert.strictEqual(pb.method, 'range');
  assert.ok('definitions' in pb);
  assert.deepStrictEqual(pb.columns.map(c => c.column), ['a']);
  assert.strictEqual(pb.definitions.length, 2);
  assert.strictEqual(pb.definitions[0].name, 'p0');
  assert.strictEqual(pb.definitions[0].value.type, 'less than');
  assert.deepStrictEqual(pb.definitions[0].value.expr, { type: 'number', value: 10 });
  assert.strictEqual(pb.definitions[0].value.parentheses, true);
  assert.strictEqual(pb.definitions[1].name, 'pmax');
  assert.deepStrictEqual(pb.definitions[1].value.expr, { type: 'origin', value: 'MAXVALUE' });
});

test('CREATE TABLE without a PARTITION BY clause has no partition_by field', () => {
  const ast = createAst('CREATE TABLE t (a INT, c INT)');
  assert.strictEqual('partition_by' in ast, false);
});

test('CREATE TABLE PARTITION BY sqlifies to the MySQL form', () => {
  const sql = parser.sqlify(parseOne('CREATE TABLE t (a INT, c INT) PARTITION BY HASH(a) PARTITIONS 2'), { database: 'mysql' });
  assert.strictEqual(sql, 'CREATE TABLE `t` (`a` INT, `c` INT) PARTITION BY HASH (`a`) PARTITIONS 2');
});

test('ALTER TABLE ... PARTITION BY HASH sets the partition_by action', () => {
  const expr = alterExpr('ALTER TABLE u PARTITION BY HASH(a) PARTITIONS 2');
  assert.strictEqual(expr.action, 'partition by');
  assert.strictEqual(expr.resource, 'partition');
  assert.strictEqual(expr.keyword, 'PARTITION');
  assert.ok('partition_by' in expr);
  assert.strictEqual(expr.partition_by.method, 'hash');
  assert.strictEqual(expr.partition_by.count, 2);
});

test('ALTER TABLE REMOVE PARTITIONING sets the remove partitioning action', () => {
  const expr = alterExpr('ALTER TABLE t REMOVE PARTITIONING');
  assert.strictEqual(expr.action, 'remove partitioning');
  assert.strictEqual(expr.resource, 'partition');
  assert.strictEqual(expr.keyword, 'PARTITIONING');
});

test('ALTER TABLE REORGANIZE PARTITION names the old partition and the new definitions', () => {
  const expr = alterExpr('ALTER TABLE r REORGANIZE PARTITION pmax INTO (PARTITION p1 VALUES LESS THAN (20), PARTITION pmax VALUES LESS THAN MAXVALUE)');
  assert.strictEqual(expr.action, 'reorganize');
  assert.deepStrictEqual(expr.names, ['pmax']);
  assert.deepStrictEqual(expr.partitions.map(p => p.name), ['p1', 'pmax']);
  assert.deepStrictEqual(expr.partitions[0].value.expr, { type: 'number', value: 20 });
  assert.deepStrictEqual(expr.partitions[1].value.expr, { type: 'origin', value: 'MAXVALUE' });
});

test('ALTER TABLE REORGANIZE PARTITION with two names keeps both names in order', () => {
  const expr = alterExpr('ALTER TABLE r REORGANIZE PARTITION p0, p1 INTO (PARTITION p2 VALUES LESS THAN (10))');
  assert.deepStrictEqual(expr.names, ['p0', 'p1']);
  assert.deepStrictEqual(expr.partitions.map(p => p.name), ['p2']);
});

test('ALTER TABLE EXCHANGE PARTITION records the partition and the target table', () => {
  const expr = alterExpr('ALTER TABLE ex EXCHANGE PARTITION p0 WITH TABLE ex2');
  assert.strictEqual(expr.action, 'exchange');
  assert.strictEqual(expr.keyword, 'PARTITION');
  assert.deepStrictEqual(expr.names, ['p0']);
  assert.deepStrictEqual(expr.table, { db: null, table: 'ex2' });
});

test('ALTER TABLE ADD PARTITION PARTITIONS n records the count', () => {
  const expr = alterExpr('ALTER TABLE h ADD PARTITION PARTITIONS 3');
  assert.strictEqual(expr.action, 'add');
  assert.strictEqual(expr.keyword, 'PARTITION');
  assert.strictEqual(expr.count, 3);
});

test('ALTER TABLE ADD PARTITION bare MAXVALUE has no parentheses', () => {
  const expr = alterExpr('ALTER TABLE u ADD PARTITION (PARTITION pmax VALUES LESS THAN MAXVALUE)');
  assert.strictEqual(expr.action, 'add');
  assert.strictEqual(expr.partitions.length, 1);
  const [part] = expr.partitions;
  assert.deepStrictEqual(part.name, { type: 'default', value: 'pmax' });
  assert.strictEqual(part.value.type, 'less than');
  assert.deepStrictEqual(part.value.expr, { type: 'origin', value: 'MAXVALUE' });
  assert.strictEqual(part.value.parentheses, false);
});

test('ALTER TABLE ADD PARTITION parenthesized MAXVALUE sets parentheses', () => {
  const expr = alterExpr('ALTER TABLE u ADD PARTITION (PARTITION pz VALUES LESS THAN (MAXVALUE))');
  const [part] = expr.partitions;
  assert.deepStrictEqual(part.name, { type: 'default', value: 'pz' });
  assert.deepStrictEqual(part.value.expr, { type: 'origin', value: 'MAXVALUE' });
  assert.strictEqual(part.value.parentheses, true);
});

test('ALTER TABLE ADD PARTITION MAXVALUE sqlifies with and without parentheses', () => {
  const cases: [string, string][] = [
    ['ALTER TABLE u ADD PARTITION (PARTITION pmax VALUES LESS THAN MAXVALUE)', 'ALTER TABLE `u` ADD PARTITION (PARTITION `pmax` VALUES LESS THAN MAXVALUE)'],
    ['ALTER TABLE u ADD PARTITION (PARTITION pz VALUES LESS THAN (MAXVALUE))', 'ALTER TABLE `u` ADD PARTITION (PARTITION `pz` VALUES LESS THAN (MAXVALUE))'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(parser.sqlify(parseOne(input), { database: 'mysql' }), expected, input);
  }
});

test('ALTER TABLE partition forms sqlify to MySQL text', () => {
  const cases: [string, string][] = [
    ['ALTER TABLE t REMOVE PARTITIONING', 'ALTER TABLE `t` REMOVE PARTITIONING'],
    ['ALTER TABLE ex EXCHANGE PARTITION p0 WITH TABLE ex2', 'ALTER TABLE `ex` EXCHANGE PARTITION `p0` WITH TABLE `ex2`'],
    ['ALTER TABLE h ADD PARTITION PARTITIONS 3', 'ALTER TABLE `h` ADD PARTITION PARTITIONS 3'],
    ['ALTER TABLE u PARTITION BY HASH(a) PARTITIONS 2', 'ALTER TABLE `u` PARTITION BY HASH (`a`) PARTITIONS 2'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(parser.sqlify(parseOne(input), { database: 'mysql' }), expected, input);
  }
});

test('Rejected partition forms throw', () => {
  // Forms MySQL 8.4 rejects with a syntax error (1064).
  assertRejected('ALTER TABLE t REMOVE PARTITION');
  assertRejected('ALTER TABLE h ADD PARTITION PARTITIONS');
  assertRejected('ALTER TABLE u ADD PARTITION (PARTITION pz VALUES LESS THAN MAXVALUE MAXVALUE)');
  assertRejected('ALTER TABLE u ADD PARTITION (PARTITION pz VALUES LESS THAN ())');
  assertRejected('ALTER TABLE u ADD PARTITION (PARTITION pz VALUES LESS THAN MAXVALUE,)');
  assertRejected('ALTER TABLE u ADD PARTITION (PARTITION pz VALUES LESS THAN ((MAXVALUE)))');
  assertRejected("ALTER TABLE u ADD PARTITION (PARTITION pz VALUES LESS THAN 'MAXVALUE')");
});

test('ALTER TABLE ADD PARTITION quoted names are default values, the same as unquoted names', () => {
  const quoted = alterExpr('ALTER TABLE t ADD PARTITION (PARTITION `p2` VALUES LESS THAN (30))');
  const unquoted = alterExpr('ALTER TABLE t ADD PARTITION (PARTITION p2 VALUES LESS THAN (30))');
  assert.strictEqual(quoted.action, 'add');
  assert.deepStrictEqual(quoted.partitions[0].name, { type: 'default', value: 'p2' });
  assert.deepStrictEqual(quoted.partitions, unquoted.partitions);
});

test('ALTER TABLE ADD PARTITION quoted name keeps spaces in the value', () => {
  const expr = alterExpr('ALTER TABLE t ADD PARTITION (PARTITION `my part` VALUES LESS THAN (30))');
  assert.deepStrictEqual(expr.partitions[0].name, { type: 'default', value: 'my part' });
});

test('ALTER TABLE ADD PARTITION quoted name sqlifies to the same text as the unquoted name', () => {
  assert.strictEqual(
    sqlOf('ALTER TABLE t ADD PARTITION (PARTITION `p2` VALUES LESS THAN (30))'),
    'ALTER TABLE `t` ADD PARTITION (PARTITION `p2` VALUES LESS THAN (30))',
  );
});
