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

test('bare CHARACTER is CHAR, as MySQL reads it (char(1))', () => {
  const def = columnDefinitionOf('CREATE TABLE t (a CHARACTER)');
  assert.deepStrictEqual(def, { dataType: 'CHAR' });
});

test('CHARACTER CHARACTER SET latin1 is CHAR with the character set', () => {
  const def = columnDefinitionOf('CREATE TABLE t (a CHARACTER CHARACTER SET latin1)');
  assert.strictEqual(def.dataType, 'CHAR');
  assert.strictEqual(def.length, undefined);
});

test('CHARACTER VARYING(4) stays a CHARACTER VARYING with length 4', () => {
  const def = columnDefinitionOf('CREATE TABLE t (a CHARACTER VARYING(4))');
  assert.deepStrictEqual(def, { dataType: 'CHARACTER VARYING', length: 4, parentheses: true, suffix: null });
});

test('CHARACTER(3) stays CHAR with length 3', () => {
  const def = columnDefinitionOf('CREATE TABLE t (a CHARACTER(3))');
  assert.deepStrictEqual(def, { dataType: 'CHAR', length: 3, parentheses: true });
});

test('CHARACTER VARYING without a length is a syntax error, with its location', () => {
  assert.throws(
    () => parser.astify('CREATE TABLE t (a CHARACTER VARYING)', { database: 'mysql' }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      const loc = (err as Error & { location?: { start: { line: number; column: number } } }).location;
      assert.ok(loc, 'error carries a location');
      assert.strictEqual(loc.start.line, 1);
      assert.strictEqual(loc.start.column, 36);
      return true;
    },
  );
});

test('CAST and CHAR(3) with CHARACTER SET are unaffected', () => {
  const cast = parser.astify('SELECT CAST(x AS CHAR CHARACTER SET utf8mb4) FROM t', { database: 'mysql' });
  assert.ok(JSON.stringify(cast).includes('"dataType":"CHAR"'));
  const sized = columnDefinitionOf('CREATE TABLE t (a CHAR(3) CHARACTER SET latin1)');
  assert.strictEqual(sized.dataType, 'CHAR');
  assert.strictEqual(sized.length, 3);
});
