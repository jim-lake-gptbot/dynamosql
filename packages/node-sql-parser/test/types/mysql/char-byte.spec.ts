import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isCreate, isCreateColumnDefinition } from './types.guard.js';

const parser = new Parser();

function columnDefinitionOf(sql: string) {
  const ast = parser.astify(sql, { database: 'mysql' });
  assertType(isCreate, ast);
  assertType(isCreateColumnDefinition, ast.create_definitions[0]);
  return ast.create_definitions[0].definition;
}

function castTargetOf(sql: string) {
  const ast = parser.astify(sql, { database: 'mysql' }) as {
    columns: { expr: { target: { dataType: string; length?: number }[] } }[];
  };
  return ast.columns[0].expr.target[0];
}

test('CHAR BYTE column is BINARY(1)', () => {
  const def = columnDefinitionOf('CREATE TABLE t (c CHAR BYTE)');
  assert.strictEqual(def.dataType, 'BINARY');
  assert.strictEqual(def.length, 1);
  assert.strictEqual(def.parentheses, true);
});

test('CHAR(n) BYTE column is BINARY(n)', () => {
  const def = columnDefinitionOf('CREATE TABLE t (c CHAR(2) BYTE)');
  assert.strictEqual(def.dataType, 'BINARY');
  assert.strictEqual(def.length, 2);
  assert.strictEqual(def.parentheses, true);
});

test('CHAR(0) and CHAR(255) BYTE columns keep their lengths', () => {
  assert.strictEqual(columnDefinitionOf('CREATE TABLE t (c CHAR(0) BYTE)').length, 0);
  assert.strictEqual(columnDefinitionOf('CREATE TABLE t (c CHAR(255) BYTE)').length, 255);
});

test('CHAR BYTE column keeps other column options', () => {
  const ast = parser.astify('CREATE TABLE t (c CHAR(2) BYTE NOT NULL)', { database: 'mysql' });
  assertType(isCreate, ast);
  assertType(isCreateColumnDefinition, ast.create_definitions[0]);
  assert.strictEqual(ast.create_definitions[0].definition.dataType, 'BINARY');
  assert.strictEqual(ast.create_definitions[0].definition.length, 2);
  assert.strictEqual(ast.create_definitions[0].nullable?.type, 'not null');
});

test('CHAR BYTE column matches the equivalent BINARY column', () => {
  assert.deepStrictEqual(
    columnDefinitionOf('CREATE TABLE t (c CHAR BYTE)'),
    columnDefinitionOf('CREATE TABLE t (c BINARY(1))'),
  );
  assert.deepStrictEqual(
    columnDefinitionOf('CREATE TABLE t (c CHAR(2) BYTE)'),
    columnDefinitionOf('CREATE TABLE t (c BINARY(2))'),
  );
});

test('CAST and CONVERT accept CHAR BYTE as BINARY', () => {
  const cast = castTargetOf('SELECT CAST(1 AS CHAR BYTE) AS c');
  assert.strictEqual(cast.dataType, 'BINARY');
  assert.strictEqual(cast.length, 1);

  const castN = castTargetOf('SELECT CAST(1 AS CHAR(2) BYTE) AS c');
  assert.strictEqual(castN.dataType, 'BINARY');
  assert.strictEqual(castN.length, 2);

  // CAST has no 255 limit (MySQL accepts CHAR(256) BYTE in a cast).
  const castLong = castTargetOf('SELECT CAST(1 AS CHAR(256) BYTE) AS c');
  assert.strictEqual(castLong.dataType, 'BINARY');
  assert.strictEqual(castLong.length, 256);

  const convert = parser.astify('SELECT CONVERT(1, CHAR(2) BYTE) AS c', { database: 'mysql' }) as {
    columns: { expr: { args: { value: { dataType: string; length?: number }[] } } }[];
  };
  const target = convert.columns[0].expr.args.value[1];
  assert.strictEqual(target.dataType, 'BINARY');
  assert.strictEqual(target.length, 2);
});

test('MySQL-rejected CHAR BYTE forms throw', () => {
  const rejected = [
    // MySQL error 1074: column length too big (max 255).
    'CREATE TABLE t (c CHAR(256) BYTE)',
    // BYTE takes no charset clause in MySQL.
    'SELECT CAST(1 AS CHAR BYTE CHARSET utf8mb4) AS c',
    // BYTE must be a whole word.
    'CREATE TABLE t (c CHAR BYTEX)',
  ];
  for (const sql of rejected) {
    assert.throws(() => parser.astify(sql, { database: 'mysql' }), undefined, sql);
  }
});
