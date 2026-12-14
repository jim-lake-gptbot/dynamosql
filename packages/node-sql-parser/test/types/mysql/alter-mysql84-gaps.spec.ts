import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Parser } from './parser-loader.mjs';
import type {
  Alter,
  AlterColumnVisibility,
  AlterRenameIndex,
  AlterAddConstraint,
  AlterTableOption,
} from '../../../types/mysql.d.ts';

const parser = new Parser();

function firstExpr(sql: string) {
  const ast = parser.astify(sql) as Alter;
  assert.equal(ast.type, 'alter');
  return ast.expr[0];
}

test('ALTER COLUMN SET VISIBLE sets visibility VISIBLE', () => {
  const e = firstExpr('ALTER TABLE t ALTER COLUMN a SET VISIBLE') as AlterColumnVisibility;
  assert.equal(e.action, 'set visibility');
  assert.equal(e.resource, 'column');
  assert.equal(e.visibility, 'VISIBLE');
  assert.equal(e.column.column, 'a');
});

test('ALTER COLUMN SET INVISIBLE sets visibility INVISIBLE', () => {
  const e = firstExpr('ALTER TABLE t ALTER COLUMN a SET INVISIBLE') as AlterColumnVisibility;
  assert.equal(e.action, 'set visibility');
  assert.equal(e.visibility, 'INVISIBLE');
  assert.equal(e.column.column, 'a');
});

test('RENAME INDEX records old and new index names', () => {
  const e = firstExpr('ALTER TABLE t RENAME INDEX a TO b') as AlterRenameIndex;
  assert.equal(e.action, 'rename');
  assert.equal(e.resource, 'index');
  assert.equal(e.keyword, 'index');
  assert.equal(e.old_index, 'a');
  assert.equal(e.prefix, 'to');
  assert.equal(e.index, 'b');
});

test('RENAME KEY keeps the key keyword', () => {
  const e = firstExpr('ALTER TABLE t RENAME KEY a TO b') as AlterRenameIndex;
  assert.equal(e.keyword, 'key');
  assert.equal(e.old_index, 'a');
  assert.equal(e.index, 'b');
});

test('ADD CONSTRAINT CHECK NOT ENFORCED sets enforced to not enforced', () => {
  const e = firstExpr('ALTER TABLE t ADD CONSTRAINT ck CHECK (a > 0) NOT ENFORCED') as AlterAddConstraint;
  assert.equal(e.action, 'add');
  assert.equal(e.resource, 'constraint');
  assert.equal(e.create_definitions.constraint_type, 'check');
  assert.equal(e.create_definitions.constraint, 'ck');
  assert.equal(e.create_definitions.enforced, 'not enforced');
});

test('ADD CONSTRAINT CHECK ENFORCED sets enforced to enforced', () => {
  const e = firstExpr('ALTER TABLE t ADD CONSTRAINT ck CHECK (a > 0) ENFORCED') as AlterAddConstraint;
  assert.equal(e.create_definitions.constraint, 'ck');
  assert.equal(e.create_definitions.enforced, 'enforced');
});

test('ENCRYPTION sets keyword and value as a quoted string', () => {
  const e = firstExpr("ALTER TABLE t ENCRYPTION = 'Y'") as AlterTableOption;
  assert.equal(e.type, 'alter');
  assert.equal(e.resource, 'encryption');
  assert.equal(e.keyword, 'encryption');
  assert.equal(e.symbol, '=');
  assert.equal(e.encryption, "'Y'");
});
