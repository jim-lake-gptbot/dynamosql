import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Parser } from './parser-loader.mjs';
import type { Alter, AlterTableOption, Create, TableOption } from '../../../types/mysql.d.ts';

const parser = new Parser();

function alterOption(sql: string): AlterTableOption {
  const ast = parser.astify(sql) as Alter;
  assert.equal(ast.type, 'alter');
  return ast.expr[0] as AlterTableOption;
}

function createOption(sql: string): TableOption {
  const ast = parser.astify(sql) as Create;
  assert.ok(ast.table_options, `no table_options in: ${sql}`);
  return ast.table_options[0];
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql));
}

test('ALTER TABLE PACK_KEYS=1 records value 1 with = symbol', () => {
  const o = alterOption('ALTER TABLE t PACK_KEYS=1');
  assert.equal(o.type, 'alter');
  assert.equal(o.resource, 'pack_keys');
  assert.equal(o.keyword, 'pack_keys');
  assert.equal(o.symbol, '=');
  assert.equal((o as { pack_keys: string }).pack_keys, '1');
});

test('ALTER TABLE PACK_KEYS 0 has no symbol and value 0', () => {
  const o = alterOption('ALTER TABLE t PACK_KEYS 0') as { symbol: string | null; pack_keys: string };
  assert.equal(o.symbol, null);
  assert.equal(o.pack_keys, '0');
});

test('ALTER TABLE PACK_KEYS DEFAULT records value default', () => {
  const o = alterOption('ALTER TABLE t PACK_KEYS DEFAULT') as { symbol: string | null; pack_keys: string };
  assert.equal(o.symbol, null);
  assert.equal(o.pack_keys, 'default');
});

test('ALTER TABLE PACK_KEYS=DEFAULT records value default with = symbol', () => {
  const o = alterOption('ALTER TABLE t PACK_KEYS=DEFAULT') as { symbol: string | null; pack_keys: string };
  assert.equal(o.symbol, '=');
  assert.equal(o.pack_keys, 'default');
});

test('CREATE TABLE PACK_KEYS=1 records keyword and value', () => {
  const o = createOption('CREATE TABLE users (id INT) PACK_KEYS=1') as { keyword: string; symbol: string | null; value: string };
  assert.equal(o.keyword, 'pack_keys');
  assert.equal(o.symbol, '=');
  assert.equal(o.value, '1');
});

test('CREATE TABLE PACK_KEYS 0 has no symbol and value 0', () => {
  const o = createOption('CREATE TABLE users (id INT) PACK_KEYS 0') as { symbol: string | null; value: string };
  assert.equal(o.symbol, null);
  assert.equal(o.value, '0');
});

test('CREATE TABLE PACK_KEYS=DEFAULT records value default', () => {
  const o = createOption('CREATE TABLE users (id INT) PACK_KEYS=DEFAULT') as { value: string };
  assert.equal(o.value, 'default');
});

test('PACK_KEYS=2 is rejected in ALTER TABLE (MySQL 8.4.11 rejects it)', () => {
  assertRejected('ALTER TABLE t PACK_KEYS=2');
});

test('PACK_KEYS=3 is rejected in CREATE TABLE (MySQL 8.4.11 rejects it)', () => {
  assertRejected('CREATE TABLE users (id INT) PACK_KEYS=3');
});

test('PACK_KEYS=TRUE is rejected in CREATE TABLE (MySQL 8.4.11 rejects it)', () => {
  assertRejected('CREATE TABLE users (id INT) PACK_KEYS=TRUE');
});
