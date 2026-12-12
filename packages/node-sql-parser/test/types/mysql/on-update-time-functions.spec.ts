import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isCreate } from './types.guard.ts';

const parser = new Parser();

function onUpdateOf(sql: string) {
  const ast = parser.astify(sql);
  assertType(isCreate, ast);
  const def = ast.create_definitions?.[0];
  assert.ok(def);
  return { ast, on_update: def.on_update };
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

test('ON UPDATE NOW(n) keeps the precision as an expr_list', () => {
  const { ast, on_update } = onUpdateOf('CREATE TABLE t1 (c DATETIME(3) ON UPDATE NOW(3))');
  assert.deepStrictEqual(on_update, {
    type: 'on update',
    keyword: 'NOW',
    parentheses: true,
    expr: { type: 'expr_list', value: [{ type: 'number', value: 3 }] },
  });
  assert.strictEqual(
    parser.sqlify(ast),
    'CREATE TABLE `t1` (`c` DATETIME(3) ON UPDATE NOW(3))',
  );
});

test('ON UPDATE NOW() keeps parentheses with a null expr', () => {
  const { ast, on_update } = onUpdateOf('CREATE TABLE t2 (c DATETIME ON UPDATE NOW())');
  assert.deepStrictEqual(on_update, {
    type: 'on update',
    keyword: 'NOW',
    parentheses: true,
    expr: null,
  });
  assert.strictEqual(parser.sqlify(ast), 'CREATE TABLE `t2` (`c` DATETIME ON UPDATE NOW())');
});

test('ON UPDATE LOCALTIME forms keep the keyword and parentheses flag', () => {
  const bare = onUpdateOf('CREATE TABLE t4 (c DATETIME ON UPDATE LOCALTIME)');
  assert.deepStrictEqual(bare.on_update, {
    type: 'on update',
    keyword: 'LOCALTIME',
    parentheses: false,
    expr: null,
  });
  assert.strictEqual(parser.sqlify(bare.ast), 'CREATE TABLE `t4` (`c` DATETIME ON UPDATE LOCALTIME)');

  const empty = onUpdateOf('CREATE TABLE t5 (c DATETIME ON UPDATE LOCALTIME())');
  assert.deepStrictEqual(empty.on_update, {
    type: 'on update',
    keyword: 'LOCALTIME',
    parentheses: true,
    expr: null,
  });
  assert.strictEqual(parser.sqlify(empty.ast), 'CREATE TABLE `t5` (`c` DATETIME ON UPDATE LOCALTIME())');

  const withPrecision = onUpdateOf('CREATE TABLE t3 (c DATETIME(3) ON UPDATE LOCALTIME(3))');
  assert.deepStrictEqual(withPrecision.on_update, {
    type: 'on update',
    keyword: 'LOCALTIME',
    parentheses: true,
    expr: { type: 'expr_list', value: [{ type: 'number', value: 3 }] },
  });
  assert.strictEqual(
    parser.sqlify(withPrecision.ast),
    'CREATE TABLE `t3` (`c` DATETIME(3) ON UPDATE LOCALTIME(3))',
  );
});

test('ON UPDATE LOCALTIMESTAMP forms keep the keyword and parentheses flag', () => {
  const bare = onUpdateOf('CREATE TABLE t7 (c DATETIME ON UPDATE LOCALTIMESTAMP)');
  assert.deepStrictEqual(bare.on_update, {
    type: 'on update',
    keyword: 'LOCALTIMESTAMP',
    parentheses: false,
    expr: null,
  });
  assert.strictEqual(
    parser.sqlify(bare.ast),
    'CREATE TABLE `t7` (`c` DATETIME ON UPDATE LOCALTIMESTAMP)',
  );

  const empty = onUpdateOf('CREATE TABLE t8 (c DATETIME ON UPDATE LOCALTIMESTAMP())');
  assert.deepStrictEqual(empty.on_update, {
    type: 'on update',
    keyword: 'LOCALTIMESTAMP',
    parentheses: true,
    expr: null,
  });
  assert.strictEqual(
    parser.sqlify(empty.ast),
    'CREATE TABLE `t8` (`c` DATETIME ON UPDATE LOCALTIMESTAMP())',
  );

  const withPrecision = onUpdateOf('CREATE TABLE t6 (c DATETIME(3) ON UPDATE LOCALTIMESTAMP(3))');
  assert.deepStrictEqual(withPrecision.on_update, {
    type: 'on update',
    keyword: 'LOCALTIMESTAMP',
    parentheses: true,
    expr: { type: 'expr_list', value: [{ type: 'number', value: 3 }] },
  });
  assert.strictEqual(
    parser.sqlify(withPrecision.ast),
    'CREATE TABLE `t6` (`c` DATETIME(3) ON UPDATE LOCALTIMESTAMP(3))',
  );
});

test('ON UPDATE bare NOW is rejected, as MySQL 8.4 rejects it', () => {
  assertRejected('CREATE TABLE t9 (c DATETIME ON UPDATE NOW)');
});
