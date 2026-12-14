import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Parser } from './parser-loader.mjs';
import type {
  Alter,
  AlterAddColumn,
  AlterRenameTable,
  AlterTablespace,
} from '../../../types/mysql.d.ts';

const parser = new Parser();

function firstExpr(sql: string) {
  const ast = parser.astify(sql) as Alter;
  assert.equal(ast.type, 'alter');
  return ast.expr[0];
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql));
}

test('ADD COLUMN with comma WITH VALIDATION records validation', () => {
  const e = firstExpr('ALTER TABLE t ADD COLUMN c2 INT, WITH VALIDATION') as AlterAddColumn;
  assert.equal(e.action, 'add');
  assert.equal(e.column.column, 'c2');
  assert.equal(e.validation, 'WITH VALIDATION');
});

test('ADD COLUMN with comma WITHOUT VALIDATION records validation', () => {
  const e = firstExpr('ALTER TABLE t ADD COLUMN c2 INT, WITHOUT VALIDATION') as AlterAddColumn;
  assert.equal(e.validation, 'WITHOUT VALIDATION');
});

test('ADD COLUMN without validation clause has no validation field', () => {
  const e = firstExpr('ALTER TABLE t ADD COLUMN c2 INT') as AlterAddColumn;
  assert.equal(e.validation, undefined);
});

test('WITH VALIDATION without a comma is rejected', () => {
  assertRejected('ALTER TABLE t ADD c3 INT WITH VALIDATION');
});

test('standalone WITH VALIDATION is rejected', () => {
  assertRejected('ALTER TABLE t WITH VALIDATION');
});

test('DISCARD TABLESPACE records discard action', () => {
  const e = firstExpr('ALTER TABLE t DISCARD TABLESPACE') as AlterTablespace;
  assert.equal(e.action, 'discard');
  assert.equal(e.resource, 'tablespace');
  assert.equal(e.keyword, 'tablespace');
});

test('IMPORT TABLESPACE records import action', () => {
  const e = firstExpr('ALTER TABLE t IMPORT TABLESPACE') as AlterTablespace;
  assert.equal(e.action, 'import');
  assert.equal(e.resource, 'tablespace');
});

test('DISCARD PARTITION with TABLESPACE option still parses as partition operation', () => {
  const e = firstExpr('ALTER TABLE users DISCARD PARTITION p0 TABLESPACE');
  assert.notEqual(e.resource, 'tablespace');
});

test('RENAME TO with database qualifier records database and table', () => {
  const e = firstExpr('ALTER TABLE zz_parser_chk.t RENAME TO zz_parser_chk.t2') as AlterRenameTable;
  assert.equal(e.action, 'rename');
  assert.equal(e.resource, 'table');
  assert.equal(e.table, 't2');
  assert.equal(e.database, 'zz_parser_chk');
});

test('RENAME TO without qualifier has no database field', () => {
  const e = firstExpr('ALTER TABLE t RENAME TO t2') as AlterRenameTable;
  assert.equal(e.table, 't2');
  assert.equal(e.database, undefined);
});

test('ADD spatial column with SRID records srid value', () => {
  const e = firstExpr('ALTER TABLE t ADD g GEOMETRY SRID 4326') as AlterAddColumn;
  assert.equal(e.column.column, 'g');
  assert.equal(e.definition.dataType, 'GEOMETRY');
  assert.equal(e.srid, 4326);
});

test('ADD non-spatial column with SRID is rejected', () => {
  assertRejected('ALTER TABLE t ADD c2 INT SRID 4326');
});

test('ADD column with COLLATE binary records collate name', () => {
  const e = firstExpr('ALTER TABLE t ADD c2 INT COLLATE binary') as AlterAddColumn;
  assert.equal(e.collate?.collate.name, 'binary');
});
