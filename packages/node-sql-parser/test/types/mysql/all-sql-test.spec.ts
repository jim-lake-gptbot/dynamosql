import { test } from 'node:test';
import assert from 'node:assert';
import { assertType } from './assert-type';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Parser } from './parser-loader.mjs';
import {
  isSelect, isInsert_Replace, isUpdate, isDelete, isCreate, isDrop, isAlter, isTruncate,
  isRename, isGrant, isDesc, isShow, isUse, isSetStatement, isSetNames, isLock, isUnlock, isCall, isLoadData, isExplain,
  isTransaction, isAlterUser, isSetPassword
} from './types.guard';

const parser = new Parser();

function astify(sql: string) {
  try {
    return parser.astify(sql);
  } catch (e) {
    console.log("astify failed:", sql, e);
  }
  assert.ok(false, sql);
}

function readSqlFile(filename: string): string[] {
  const content = readFileSync(join(__dirname, filename), 'utf8');
  const statements = content.split(';\n').filter(s => s.trim().length > 0);

  const bad_list = [];
  for(const sql of statements) {
    try {
      parser.astify(sql);
    } catch (e) {
      bad_list.push(sql);
    }
  }
  if (bad_list.length > 0) {
    for( const sql of bad_list) {
      console.log("parse failed:", sql);
    }
    assert.ok(false, `${bad_list.length} statements failed to parse`);
  }
  return statements;
}

test('alter-column-keyword-prefix.sql statements', () => {
  const statements = readSqlFile('alter-column-keyword-prefix.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isAlter, ast, `isAlter: ${sql}`);
  }
});

test('alter.sql statements', () => {
  const statements = readSqlFile('alter.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isAlter, ast, `isAlter: ${sql}`);
  }
});

test('alter-partition-ops.sql statements', () => {
  const statements = readSqlFile('alter-partition-ops.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isAlter, ast, `isAlter: ${sql}`);
  }
});

test('call.sql statements', () => {
  const statements = readSqlFile('call.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isCall, ast, `isCall: ${sql}`);
  }
});

test('create.sql statements', () => {
  const statements = readSqlFile('create.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    const checkAst = Array.isArray(ast) ? ast[0] : ast;
    if (checkAst.type === 'alter') {
      assertType(isAlterUser, checkAst, `isAlterUser: ${sql}`);
    } else {
      assertType(isCreate, checkAst, `isCreate: ${sql}`);
    }
  }
});

test('decimal-literal.sql statements', () => {
  const statements = readSqlFile('decimal-literal.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isSelect, ast, `isSelect: ${sql}`);
  }
});

test('delete.sql statements', () => {
  const statements = readSqlFile('delete.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isDelete, ast, `isDelete: ${sql}`);
  }
});

test('desc.sql statements', () => {
  const statements = readSqlFile('desc.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isDesc, ast, `isDesc: ${sql}`);
  }
});

test('describe.sql statements', () => {
  const statements = readSqlFile('describe.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isDesc, ast, `isDesc: ${sql}`);
  }
});

test('start.sql statements', () => {
  const statements = readSqlFile('start.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isTransaction, ast, `isTransaction: ${sql}`);
  }
});

test('commit.sql statements', () => {
  const statements = readSqlFile('commit.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isTransaction, ast, `isTransaction: ${sql}`);
  }
});

test('rollback.sql statements', () => {
  const statements = readSqlFile('rollback.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isTransaction, ast, `isTransaction: ${sql}`);
  }
});

test('dml-priority-and-where.sql statements', () => {
  const statements = readSqlFile('dml-priority-and-where.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    const word = sql.split(' ')[0];
    if (word === 'SELECT') assertType(isSelect, ast, `isSelect: ${sql}`);
    else if (word === 'UPDATE') assertType(isUpdate, ast, `isUpdate: ${sql}`);
    else if (word === 'DELETE') assertType(isDelete, ast, `isDelete: ${sql}`);
    else if (word === 'SET') assertType(isSetStatement, ast, `isSetStatement: ${sql}`);
    else assertType(isInsert_Replace, ast, `isInsert_Replace: ${sql}`);
  }
});

test('drop.sql statements', () => {
  const statements = readSqlFile('drop.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isDrop, ast, `isDrop: ${sql}`);
  }
});

test('explain.sql statements', () => {
  const statements = readSqlFile('explain.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isExplain, ast, `isExplain: ${sql}`);
  }
});

test('grant.sql statements', () => {
  const statements = readSqlFile('grant.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isGrant, ast, `isGrant: ${sql}`);
  }
});

test('insert.sql statements', () => {
  const statements = readSqlFile('insert.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isInsert_Replace, ast, `isInsert_Replace: ${sql}`);
  }
});

test('join-operators.sql statements', () => {
  const statements = readSqlFile('join-operators.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isSelect, ast, `isSelect: ${sql}`);
  }
});

test('limit-max-value.sql statements', () => {
  const statements = readSqlFile('limit-max-value.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isSelect, ast, `isSelect: ${sql}`);
  }
});

test('limit-placeholder-and-where-column.sql statements', () => {
  const statements = readSqlFile('limit-placeholder-and-where-column.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    const word = sql.split(' ')[0];
    if (word === 'SELECT') assertType(isSelect, ast, `isSelect: ${sql}`);
    else if (word === 'UPDATE') assertType(isUpdate, ast, `isUpdate: ${sql}`);
    else assertType(isDelete, ast, `isDelete: ${sql}`);
  }
});

test('load.sql statements', () => {
  const statements = readSqlFile('load.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isLoadData, ast, `isLoadData: ${sql}`);
  }
});

test('lock.sql statements', () => {
  const statements = readSqlFile('lock.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isLock, ast, `isLock: ${sql}`);
  }
});

test('member-of.sql statements', () => {
  const statements = readSqlFile('member-of.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isSelect, ast, `isSelect: ${sql}`);
  }
});

test('natural-join.sql statements', () => {
  const statements = readSqlFile('natural-join.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isSelect, ast, `isSelect: ${sql}`);
  }
});

test('optimizer-hints.sql statements', () => {
  const statements = readSqlFile('optimizer-hints.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    // Skip a leading comment (a hint placed before the verb is ignored), then read the verb.
    const verb = sql.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '').split(/\s/)[0].toUpperCase();
    if (verb === 'SELECT') assertType(isSelect, ast, `isSelect: ${sql}`);
    else if (verb === 'UPDATE') assertType(isUpdate, ast, `isUpdate: ${sql}`);
    else if (verb === 'DELETE') assertType(isDelete, ast, `isDelete: ${sql}`);
    else if (verb === 'EXPLAIN') assertType(isExplain, ast, `isExplain: ${sql}`);
    else if (verb === 'WITH') assertType(isSelect, ast, `isSelect: ${sql}`);
    else assertType(isInsert_Replace, ast, `isInsert_Replace: ${sql}`);
  }
});

test('quoted-names-and-numeric-vars.sql statements', () => {
  const statements = readSqlFile('quoted-names-and-numeric-vars.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    const word = sql.split(' ')[0];
    if (word === 'SELECT') assertType(isSelect, ast, `isSelect: ${sql}`);
    else if (word === 'UPDATE') assertType(isUpdate, ast, `isUpdate: ${sql}`);
    else if (word === 'SET') assertType(isSetStatement, ast, `isSetStatement: ${sql}`);
    else if (word === 'CREATE') assertType(isCreate, ast, `isCreate: ${sql}`);
    else assertType(isInsert_Replace, ast, `isInsert_Replace: ${sql}`);
  }
});

test('rename.sql statements', () => {
  const statements = readSqlFile('rename.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isRename, ast, `isRename: ${sql}`);
  }
});

test('replace.sql statements', () => {
  const statements = readSqlFile('replace.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isInsert_Replace, ast, `isInsert_Replace: ${sql}`);
  }
});

test('select.sql statements', () => {
  const statements = readSqlFile('select.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isSelect, ast, `isSelect: ${sql}`);
  }
});

test('select-options-insert-priority.sql statements', () => {
  const statements = readSqlFile('select-options-insert-priority.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    if (sql.startsWith('SELECT')) assertType(isSelect, ast, `isSelect: ${sql}`);
    else assertType(isInsert_Replace, ast, `isInsert_Replace: ${sql}`);
  }
});

test('set-names.sql statements', () => {
  const statements = readSqlFile('set-names.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isSetNames, ast, `isSetNames: ${sql}`);
  }
});

test('set.sql statements', () => {
  const statements = readSqlFile('set.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    if (ast.keyword === 'password') {
      assertType(isSetPassword, ast, `isSetPassword: ${sql}`);
    } else {
      assertType(isSetStatement, ast, `isSetStatement: ${sql}`);
    }
  }
});

test('show.sql statements', () => {
  const statements = readSqlFile('show.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isShow, ast, `isShow: ${sql}`);
  }
});

test('show-columns-keys.sql statements', () => {
  const statements = readSqlFile('show-columns-keys.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isShow, ast, `isShow: ${sql}`);
  }
});

test('show-profile.sql statements', () => {
  const statements = readSqlFile('show-profile.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isShow, ast, `isShow: ${sql}`);
  }
});

test('show-profiles-errors.sql statements', () => {
  const statements = readSqlFile('show-profiles-errors.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isShow, ast, `isShow: ${sql}`);
  }
});

test('show-status.sql statements', () => {
  const statements = readSqlFile('show-status.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isShow, ast, `isShow: ${sql}`);
  }
});

test('truncate.sql statements', () => {
  const statements = readSqlFile('truncate.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isTruncate, ast, `isTruncate: ${sql}`);
  }
});

test('unlock.sql statements', () => {
  const statements = readSqlFile('unlock.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isUnlock, ast, `isUnlock: ${sql}`);
  }
});

test('update-ignore.sql statements', () => {
  const statements = readSqlFile('update-ignore.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isUpdate, ast, `isUpdate: ${sql}`);
  }
});

test('update.sql statements', () => {
  const statements = readSqlFile('update.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isUpdate, ast, `isUpdate: ${sql}`);
  }
});

test('use.sql statements', () => {
  const statements = readSqlFile('use.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    assertType(isUse, ast, `isUse: ${sql}`);
  }
});

test('version-comments.sql statements', () => {
  const statements = readSqlFile('version-comments.sql');
  for (const sql of statements) {
    const ast = astify(sql);
    const verb = sql.trim().split(/\s/)[0].toUpperCase();
    if (verb === 'SELECT') assertType(isSelect, ast, `isSelect: ${sql}`);
    else if (verb === 'CREATE') assertType(isCreate, ast, `isCreate: ${sql}`);
    else assert.fail(`unexpected verb in ${sql}`);
  }
});
