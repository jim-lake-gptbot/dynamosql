import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isCreate, isCreateColumnDefinition } from './types.guard.js';

const parser = new Parser();

function dataTypeOf(sql: string): string {
  const ast = parser.astify(sql, { database: 'mysql' });
  assertType(isCreate, ast);
  assertType(isCreateColumnDefinition, ast.create_definitions[0]);
  return ast.create_definitions[0].definition.dataType;
}

test('BLOB(M) maps to the smallest BLOB type that holds M', () => {
  const cases: [number, string][] = [
    [0, 'TINYBLOB'],
    [10, 'TINYBLOB'],
    [255, 'TINYBLOB'],
    [256, 'BLOB'],
    [65535, 'BLOB'],
    [65536, 'MEDIUMBLOB'],
    [16777215, 'MEDIUMBLOB'],
    [16777216, 'LONGBLOB'],
    [4294967295, 'LONGBLOB'],
  ];
  for (const [m, expected] of cases) {
    assert.strictEqual(dataTypeOf(`CREATE TABLE t (data BLOB(${m}))`), expected, `BLOB(${m})`);
  }
});

test('BLOB(M) emits the same dataType as the explicit keyword', () => {
  assert.strictEqual(dataTypeOf('CREATE TABLE t (data BLOB(10))'), dataTypeOf('CREATE TABLE t (data TINYBLOB)'));
  assert.strictEqual(dataTypeOf('CREATE TABLE t (data BLOB(70000))'), dataTypeOf('CREATE TABLE t (data MEDIUMBLOB)'));
});

test('BLOB(M) keeps other column options', () => {
  const ast = parser.astify('CREATE TABLE t (data BLOB(10) NOT NULL)', { database: 'mysql' });
  assertType(isCreate, ast);
  assertType(isCreateColumnDefinition, ast.create_definitions[0]);
  assert.strictEqual(ast.create_definitions[0].definition.dataType, 'TINYBLOB');
  assert.strictEqual(ast.create_definitions[0].nullable?.type, 'not null');
});

test('BLOB(M.F) truncates to the integer part', () => {
  const cases: [string, string][] = [
    ['1.5', 'TINYBLOB'],
    ['255.0', 'TINYBLOB'],
    ['255.9', 'TINYBLOB'],
    ['256.0', 'BLOB'],
    ['256.9', 'BLOB'],
    ['65535.5', 'BLOB'],
    ['1.', 'TINYBLOB'],
    ['.5', 'TINYBLOB'],
    ['4294967295.9', 'LONGBLOB'],
  ];
  for (const [m, expected] of cases) {
    assert.strictEqual(dataTypeOf(`CREATE TABLE t (data BLOB(${m}))`), expected, `BLOB(${m})`);
  }
});

test('MySQL-rejected BLOB length forms throw', () => {
  const rejected = [
    'CREATE TABLE t (data BLOB(-1))',
    'CREATE TABLE t (data BLOB(-1.5))',
    'CREATE TABLE t (data BLOB(+1.5))',
    'CREATE TABLE t (data BLOB(abc))',
    'CREATE TABLE t (data BLOB())',
    'CREATE TABLE t (data BLOB(.))',
    'CREATE TABLE t (data BLOB(1..5))',
    'CREATE TABLE t (data BLOB(1.5.5))',
    'CREATE TABLE t (data BLOB(0x10))',
    'CREATE TABLE t (data BLOB(1e3))',
    'CREATE TABLE t (data BLOB(1.5e3))',
    'CREATE TABLE t (data BLOB(4294967296))',
    'CREATE TABLE t (data BLOB(4294967296.5))',
    'CREATE TABLE t (data TINYBLOB(10))',
  ];
  for (const sql of rejected) {
    assert.throws(() => parser.astify(sql, { database: 'mysql' }), undefined, sql);
  }
});
