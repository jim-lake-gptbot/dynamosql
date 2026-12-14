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

function alterPartitionBy(sql: string) {
  const ast = parseOne(sql) as Alter;
  assert.strictEqual(ast.type, 'alter');
  assert.strictEqual(ast.expr.length, 1);
  const pb = ast.expr[0].partition_by;
  assert.ok(pb);
  return pb;
}

function createPartitionBy(sql: string) {
  const ast = parseOne(sql) as CreateTable;
  assert.strictEqual(ast.type, 'create');
  assert.ok(ast.partition_by);
  return ast.partition_by;
}

function sqlOf(sql: string): string {
  return parser.sqlify(parseOne(sql), { database: 'mysql' });
}

test('ALTER TABLE PARTITION BY RANGE COLUMNS records the COLUMNS keyword and the range definitions', () => {
  const pb = alterPartitionBy('ALTER TABLE `orders` PARTITION BY RANGE COLUMNS (`x`) (PARTITION `q0` VALUES LESS THAN (20), PARTITION `q1` VALUES LESS THAN MAXVALUE)');
  assert.strictEqual(pb.type, 'partition by');
  assert.strictEqual(pb.method, 'range');
  assert.strictEqual(pb.columns_keyword, true);
  assert.deepStrictEqual(pb.columns.map(c => c.column), ['x']);
  assert.ok('definitions' in pb);
  assert.strictEqual(pb.definitions.length, 2);
  assert.strictEqual(pb.definitions[0].name, 'q0');
  assert.strictEqual(pb.definitions[0].value.type, 'less than');
  assert.deepStrictEqual(pb.definitions[0].value.expr, { type: 'number', value: 20 });
  assert.strictEqual(pb.definitions[1].name, 'q1');
});

test('ALTER TABLE PARTITION BY RANGE COLUMNS keeps every column in a multi-column list', () => {
  const pb = alterPartitionBy('ALTER TABLE `orders` PARTITION BY RANGE COLUMNS (`x`, `y`) (PARTITION `q0` VALUES LESS THAN (20, 30), PARTITION `q1` VALUES LESS THAN (MAXVALUE, MAXVALUE))');
  assert.strictEqual(pb.method, 'range');
  assert.strictEqual(pb.columns_keyword, true);
  assert.deepStrictEqual(pb.columns.map(c => c.column), ['x', 'y']);
});

test('ALTER TABLE PARTITION BY LIST COLUMNS records the COLUMNS keyword and the list values', () => {
  const pb = alterPartitionBy('ALTER TABLE `orders` PARTITION BY LIST COLUMNS (`x`, `y`) (PARTITION `q0` VALUES IN ((5, 6)), PARTITION `q1` VALUES IN ((7, 8)))');
  assert.strictEqual(pb.method, 'list');
  assert.strictEqual(pb.columns_keyword, true);
  assert.deepStrictEqual(pb.columns.map(c => c.column), ['x', 'y']);
  assert.strictEqual(pb.definitions.length, 2);
  assert.strictEqual(pb.definitions[0].name, 'q0');
});

test('plain ALTER TABLE PARTITION BY RANGE and LIST leave columns_keyword false', () => {
  const range = alterPartitionBy('ALTER TABLE `orders` PARTITION BY RANGE (`x`) (PARTITION `q0` VALUES LESS THAN (20))');
  assert.strictEqual(range.method, 'range');
  assert.strictEqual(range.columns_keyword, false);
  const list = alterPartitionBy('ALTER TABLE `orders` PARTITION BY LIST (`x`) (PARTITION `q0` VALUES IN (5, 6))');
  assert.strictEqual(list.method, 'list');
  assert.strictEqual(list.columns_keyword, false);
});

test('CREATE TABLE PARTITION BY RANGE COLUMNS records the COLUMNS keyword', () => {
  const pb = createPartitionBy('CREATE TABLE `sales` (`x` INT, `y` INT) PARTITION BY RANGE COLUMNS (`x`, `y`) (PARTITION `q0` VALUES LESS THAN (20, 30), PARTITION `q1` VALUES LESS THAN (MAXVALUE, MAXVALUE))');
  assert.strictEqual(pb.method, 'range');
  assert.strictEqual(pb.columns_keyword, true);
  assert.deepStrictEqual(pb.columns.map(c => c.column), ['x', 'y']);
});

test('CREATE TABLE PARTITION BY LIST COLUMNS records the COLUMNS keyword', () => {
  const pb = createPartitionBy('CREATE TABLE `stock` (`x` INT) PARTITION BY LIST COLUMNS (`x`) (PARTITION `q0` VALUES IN (5, 6), PARTITION `q1` VALUES IN (7))');
  assert.strictEqual(pb.method, 'list');
  assert.strictEqual(pb.columns_keyword, true);
});

test('sqlify writes COLUMNS back for RANGE COLUMNS', () => {
  assert.strictEqual(
    sqlOf('ALTER TABLE `orders` PARTITION BY RANGE COLUMNS (`x`, `y`) (PARTITION `q0` VALUES LESS THAN (20, 30), PARTITION `q1` VALUES LESS THAN (MAXVALUE, MAXVALUE))'),
    'ALTER TABLE `orders` PARTITION BY RANGE COLUMNS (`x`, `y`) (PARTITION `q0` VALUES LESS THAN (20, 30), PARTITION `q1` VALUES LESS THAN (MAXVALUE, MAXVALUE))',
  );
});

test('sqlify keeps plain RANGE without COLUMNS', () => {
  assert.strictEqual(
    sqlOf('ALTER TABLE `orders` PARTITION BY RANGE (`x`) (PARTITION `q0` VALUES LESS THAN (20))'),
    'ALTER TABLE `orders` PARTITION BY RANGE (`x`) (PARTITION `q0` VALUES LESS THAN (20))',
  );
});

test('RANGE COLUMNS without a definition list parses with no definitions', () => {
  const pb = alterPartitionBy('ALTER TABLE `orders` PARTITION BY RANGE COLUMNS (`x`)');
  assert.strictEqual(pb.method, 'range');
  assert.strictEqual(pb.columns_keyword, true);
  assert.deepStrictEqual(pb.definitions, []);
  const create = createPartitionBy('CREATE TABLE `stock` (`x` INT) PARTITION BY RANGE COLUMNS (`x`)');
  assert.deepStrictEqual(create.definitions, []);
});

test('RANGE COLUMNS without a definition list sqlifies without empty parentheses', () => {
  const sql = sqlOf('ALTER TABLE `orders` PARTITION BY RANGE COLUMNS (`x`)');
  assert.ok(!/\(\)\s*$/.test(sql), sql);
  assert.strictEqual(sqlOf(sql), sql);
});

test('RANGE COLUMNS with an empty definition list is rejected', () => {
  assertRejected('CREATE TABLE `stock` (`x` INT) PARTITION BY RANGE COLUMNS (`x`) ()');
});

test('RANGE COLUMNS parses a bound whose length differs from the column count', () => {
  const short = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN (10))');
  assert.deepStrictEqual(short.definitions[0].value.expr, { type: 'number', value: 10 });
  const long = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN (10, 10, 10))');
  assert.strictEqual(long.definitions[0].value.expr.type, 'expr_list');
  assert.strictEqual(long.definitions[0].value.expr.value.length, 3);
  const wide = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN (10, 10))');
  assert.strictEqual(wide.definitions[0].value.expr.value.length, 2);
  const mixed = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN (10, 10), PARTITION `p1` VALUES LESS THAN (10))');
  assert.strictEqual(mixed.definitions.length, 2);
  assert.deepStrictEqual(mixed.definitions[1].value.expr, { type: 'number', value: 10 });
  const bare = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN MAXVALUE)');
  assert.deepStrictEqual(bare.definitions[0].value.expr, { type: 'origin', value: 'MAXVALUE' });
  assert.strictEqual(bare.definitions[0].value.parentheses, false);
  const paren = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN (MAXVALUE))');
  assert.deepStrictEqual(paren.definitions[0].value.expr, { type: 'origin', value: 'MAXVALUE' });
  assert.strictEqual(paren.definitions[0].value.parentheses, true);
});

test('LIST COLUMNS parses entries whose length differs from the column count', () => {
  const bare = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`, `b`) (PARTITION `p0` VALUES IN (1))');
  assert.deepStrictEqual(bare.definitions[0].value.expr.value, [{ type: 'number', value: 1 }]);
  const triple = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`, `b`) (PARTITION `p0` VALUES IN ((1, 2, 3)))');
  assert.strictEqual(triple.definitions[0].value.expr.value[0].type, 'expr_list');
  assert.strictEqual(triple.definitions[0].value.expr.value[0].value.length, 3);
  const mixed = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`, `b`) (PARTITION `p0` VALUES IN ((1, 2), (3)))');
  const entries = mixed.definitions[0].value.expr.value;
  assert.strictEqual(entries.length, 2);
  assert.strictEqual(entries[0].value.length, 2);
  assert.strictEqual(entries[1].type, 'expr_list');
  assert.deepStrictEqual(entries[1].value, [{ type: 'number', value: 3 }]);
  const bareEntry = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`, `b`) (PARTITION `p0` VALUES IN ((1, 2)), PARTITION `p1` VALUES IN (3))');
  assert.deepStrictEqual(bareEntry.definitions[1].value.expr.value, [{ type: 'number', value: 3 }]);
  const triples = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`, `b`) (PARTITION `p0` VALUES IN ((1, 2, 3), (4, 5, 6)))');
  assert.strictEqual(triples.definitions[0].value.expr.value.length, 2);
  assert.strictEqual(triples.definitions[0].value.expr.value[1].value.length, 3);
});

test('LIST COLUMNS parses tuples with a single column', () => {
  const one = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`) (PARTITION `p0` VALUES IN ((1)))');
  assert.strictEqual(one.definitions[0].value.expr.value[0].type, 'expr_list');
  assert.deepStrictEqual(one.definitions[0].value.expr.value[0].value, [{ type: 'number', value: 1 }]);
  const two = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`) (PARTITION `p0` VALUES IN ((1, 2)))');
  assert.strictEqual(two.definitions[0].value.expr.value[0].value.length, 2);
});

test('RANGE COLUMNS and ADD PARTITION keep true syntax errors rejected', () => {
  assertRejected('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN ((20),))');
  assertRejected('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN ())');
  assertRejected('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ((20),))');
  assertRejected('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ())');
  assertRejected('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`) ()');
});

test('LIST VALUES IN rejects MAXVALUE, which MySQL refuses at parse time', () => {
  assertRejected('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`) (PARTITION `p0` VALUES IN (MAXVALUE))');
  assertRejected('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`) (PARTITION `p0` VALUES IN ((MAXVALUE)))');
  assertRejected('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`, `b`) (PARTITION `p0` VALUES IN ((MAXVALUE, 1)))');
  assertRejected('ALTER TABLE `t` PARTITION BY LIST (`a`) (PARTITION `p0` VALUES IN (MAXVALUE))');
});

test('plain RANGE and LIST parse tuples and missing definition lists', () => {
  const range = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE (`a`) (PARTITION `p0` VALUES LESS THAN (10, 10))');
  assert.strictEqual(range.columns_keyword, false);
  assert.strictEqual(range.definitions[0].value.expr.value.length, 2);
  const noRange = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE (`a`)');
  assert.deepStrictEqual(noRange.definitions, []);
  const list = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST (`a`) (PARTITION `p0` VALUES IN ((1, 2)))');
  assert.strictEqual(list.columns_keyword, false);
  assert.strictEqual(list.definitions[0].value.expr.value[0].type, 'expr_list');
  const noList = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST (`a`)');
  assert.deepStrictEqual(noList.definitions, []);
});

test('RANGE COLUMNS extra parentheses around a single value parse to the same bound as the plain form', () => {
  const plain = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN (10))');
  const nested = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN ((10)))');
  const deep = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN (((10))))');
  assert.deepStrictEqual(plain.definitions[0].value.expr, { type: 'number', value: 10 });
  assert.deepStrictEqual(nested.definitions[0].value.expr, { type: 'number', value: 10 });
  assert.deepStrictEqual(deep.definitions[0].value.expr, { type: 'number', value: 10 });
  assert.strictEqual(nested.definitions[0].value.parentheses, true);
});

test('RANGE COLUMNS extra parentheses inside a multi-column tuple keep one value per column', () => {
  const pb = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN ((10), (20)))');
  assert.strictEqual(pb.definitions[0].value.expr.type, 'expr_list');
  assert.deepStrictEqual(pb.definitions[0].value.expr.value, [
    { type: 'number', value: 10 },
    { type: 'number', value: 20 },
  ]);
});

test('RANGE COLUMNS rejects MAXVALUE inside extra parentheses', () => {
  assertRejected('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN ((MAXVALUE)))');
  assertRejected('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN (((MAXVALUE))))');
  assertRejected('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN (10, (MAXVALUE)))');
});

test('RANGE COLUMNS parses a tuple nested inside a tuple, flattened to one value per column', () => {
  const nested = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN (((10), 10)))');
  assert.strictEqual(nested.definitions[0].value.expr.type, 'expr_list');
  assert.deepStrictEqual(nested.definitions[0].value.expr.value, [
    { type: 'number', value: 10 },
    { type: 'number', value: 10 },
  ]);
  const pair = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN ((10, 10)))');
  assert.deepStrictEqual(pair.definitions[0].value.expr.value, [
    { type: 'number', value: 10 },
    { type: 'number', value: 10 },
  ]);
});

test('RANGE COLUMNS parses nested bound entries whose count differs from the column count', () => {
  const two = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`) (PARTITION `p0` VALUES LESS THAN ((10), (10)))');
  assert.strictEqual(two.definitions[0].value.expr.value.length, 2);
  const three = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN ((10), (10), (10)))');
  assert.strictEqual(three.definitions[0].value.expr.value.length, 3);
  const single = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN ((10)))');
  assert.deepStrictEqual(single.definitions[0].value.expr, { type: 'number', value: 10 });
});

test('LIST COLUMNS parses extra parentheses around a single-column value as a one-entry tuple', () => {
  const pb = alterPartitionBy('ALTER TABLE `t` PARTITION BY LIST COLUMNS (`a`) (PARTITION `p0` VALUES IN (((1))))');
  const entry = pb.definitions[0].value.expr.value[0];
  assert.strictEqual(entry.type, 'expr_list');
  assert.deepStrictEqual(entry.value, [{ type: 'number', value: 1 }]);
});

test('RANGE COLUMNS MAXVALUE in a matching tuple keeps the MAXVALUE origin in the bound', () => {
  const pb = alterPartitionBy('ALTER TABLE `t` PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN (10, MAXVALUE))');
  assert.strictEqual(pb.definitions[0].value.expr.type, 'expr_list');
  assert.strictEqual(pb.definitions[0].value.expr.value.length, 2);
  assert.deepStrictEqual(pb.definitions[0].value.expr.value[1], { type: 'origin', value: 'MAXVALUE' });
});

function alterAddPartitions(sql: string) {
  const ast = parseOne(sql) as Alter;
  assert.strictEqual(ast.type, 'alter');
  assert.strictEqual(ast.expr.length, 1);
  assert.strictEqual(ast.expr[0].action, 'add');
  return ast.expr[0].partitions;
}

test('ALTER TABLE ADD PARTITION with extra parentheses around a value keeps the same bound as the plain form', () => {
  const plain = alterAddPartitions('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN (20))');
  const nested = alterAddPartitions('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ((20)))');
  const deep = alterAddPartitions('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN (((20))))');
  assert.deepStrictEqual(plain[0].value.expr, { type: 'number', value: 20 });
  assert.deepStrictEqual(nested[0].value.expr, { type: 'number', value: 20 });
  assert.deepStrictEqual(deep[0].value.expr, { type: 'number', value: 20 });
  assert.strictEqual(nested[0].value.parentheses, true);
  assert.deepStrictEqual(nested[0].name, { type: 'default', value: 'p1' });
});

test('ALTER TABLE ADD PARTITION rejects MAXVALUE inside extra parentheses', () => {
  assertRejected('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ((MAXVALUE)))');
  assertRejected('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN (((MAXVALUE))))');
});

test('ALTER TABLE ADD PARTITION tuple bound keeps one entry per column in an expr_list', () => {
  const parts = alterAddPartitions('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ((10), (30)))');
  assert.strictEqual(parts[0].name.value, 'p1');
  assert.strictEqual(parts[0].value.type, 'less than');
  assert.strictEqual(parts[0].value.parentheses, true);
  assert.strictEqual(parts[0].value.expr.type, 'expr_list');
  assert.strictEqual(parts[0].value.expr.value.length, 2);
  assert.deepStrictEqual(parts[0].value.expr.value, [
    { type: 'number', value: 10 },
    { type: 'number', value: 30 },
  ]);
});

test('ALTER TABLE ADD PARTITION parses a tuple with extra parentheses around a value', () => {
  const parts = alterAddPartitions('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ((20, 20)))');
  assert.strictEqual(parts[0].value.expr.type, 'expr_list');
  assert.strictEqual(parts[0].value.parentheses, true);
  assert.deepStrictEqual(parts[0].value.expr.value, [
    { type: 'number', value: 20 },
    { type: 'number', value: 20 },
  ]);
});

test('ALTER TABLE ADD PARTITION bare tuple of plain values is an expr_list of two numbers', () => {
  const parts = alterAddPartitions('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN (10, 30))');
  assert.strictEqual(parts[0].value.expr.type, 'expr_list');
  assert.deepStrictEqual(parts[0].value.expr.value, [
    { type: 'number', value: 10 },
    { type: 'number', value: 30 },
  ]);
});
