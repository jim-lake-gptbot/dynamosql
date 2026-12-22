import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Parser } from './parser-loader.mjs';
import * as g from './types.guard.ts';

const parser = new Parser();
type Guard = (node: unknown) => boolean;

// Each file must exercise every listed statement variant at least once. Keep the narrower
// guards here so that a missing variant cannot hide behind another member of the same union.
const fixtures: Record<string, Guard[]> = {
  'alter-column-keyword-prefix.sql': [g.isAlter],
  'alter-partition-ops.sql': [g.isAlter],
  'alter.sql': [g.isAlter],
  'call.sql': [g.isCall],
  'commit.sql': [g.isTransaction],
  'create.sql': [
    g.isCreateTable, g.isCreateDatabase, g.isCreateSchema, g.isCreateIndex,
    g.isCreateView, g.isCreateTrigger, g.isCreateUser, g.isAlterUser,
  ],
  'decimal-literal.sql': [g.isSelect],
  'delete.sql': [
    g.isDeleteSingleTableNoUsing, g.isDeleteSingleTableAliased, g.isDeleteSingleTableUsing,
    g.isDeleteTargets, g.isDeleteFromTargets,
  ],
  'desc.sql': [g.isDesc],
  'describe.sql': [g.isDesc],
  'dml-priority-and-where.sql': [g.isSelect, g.isInsert_Replace, g.isUpdate, g.isDelete],
  'drop.sql': [g.isDropTable, g.isDropDatabase, g.isDropView, g.isDropIndex, g.isDropTrigger],
  'explain.sql': [g.isExplain],
  'grant.sql': [g.isGrant],
  'insert.sql': [g.isInsert_Replace],
  'join-operators.sql': [g.isSelect],
  'limit-max-value.sql': [g.isSelect],
  'limit-placeholder-and-where-column.sql': [g.isSelect, g.isUpdate, g.isDelete],
  'load.sql': [g.isLoadData],
  'lock.sql': [g.isLock],
  'member-of.sql': [g.isSelect],
  'natural-join.sql': [g.isSelect],
  'optimize.sql': [g.isOptimize],
  'optimizer-hints.sql': [g.isSelect, g.isExplain, g.isInsert_Replace, g.isUpdate, g.isDelete],
  'quoted-names-and-numeric-vars.sql': [g.isSelect, g.isUpdate, g.isSetStatement, g.isCreate, g.isInsert_Replace],
  'rename.sql': [g.isRename],
  'replace.sql': [g.isInsert_Replace],
  'rollback.sql': [g.isTransaction],
  'select-options-insert-priority.sql': [g.isSelect, g.isInsert_Replace],
  'select.sql': [g.isSelect],
  'set-names.sql': [g.isSetNames],
  'set.sql': [g.isSetStatement, g.isSetPassword, g.isSetCharset, g.isSetTransaction],
  'show-columns-keys.sql': [g.isShowColumnsIndexes],
  'show-profile.sql': [g.isShowProfile],
  'show-profiles-errors.sql': [g.isShowSimple, g.isShowWarningsErrors],
  'show-status.sql': [g.isShowStatus],
  'show.sql': [
    g.isShowLogs, g.isShowStatus, g.isShowTables, g.isShowVariables, g.isShowSimple,
    g.isShowProcedureFunctionStatus, g.isShowBinlogEvents, g.isShowCharacterSet,
    g.isShowCollationDatabases, g.isShowColumnsIndexes, g.isShowCreateTable, g.isShowCreateView,
    g.isShowCreateEvent, g.isShowCreateTrigger, g.isShowCreateProcedure, g.isShowCreateDatabase,
    g.isShowGrants,
  ],
  'start.sql': [g.isTransaction],
  'table.sql': [g.isSelect],
  'truncate.sql': [g.isTruncate],
  'unlock.sql': [g.isUnlock],
  'update-ignore.sql': [g.isUpdate],
  'update.sql': [g.isUpdate],
  'use.sql': [g.isUse],
  'values.sql': [g.isValues],
  'version-comments.sql': [g.isSelect, g.isCreate],
};

test('every MySQL SQL fixture is registered', () => {
  const files = readdirSync(__dirname).filter(file => file.endsWith('.sql'));
  assert.deepEqual(Object.keys(fixtures).sort(), files.sort());
});

function readSqlFile(file: string) {
  const content = readFileSync(join(__dirname, file), 'utf8');
  assert.ok(content.endsWith(';\n'), `${file} must end with a semicolon and newline`);
  return new Set(content.split(';\n').filter(sql => sql.trim()));
}

// A mixed fixture must still match the guard for each SQL verb. The WITH and leading
// hint examples in these files introduce SELECTs. Files dedicated to one verb can also
// start with a CTE, so those use the file's guards directly.
const byVerb: Record<string, Guard> = {
  SELECT: g.isSelect, WITH: g.isSelect, '/*+': g.isSelect, EXPLAIN: g.isExplain,
  INSERT: g.isInsert_Replace, REPLACE: g.isInsert_Replace, UPDATE: g.isUpdate,
  DELETE: g.isDelete, CREATE: g.isCreate, SET: g.isSetStatement,
};

function expectedGuard(file: string, guards: Guard[], sql: string): Guard | undefined {
  if (guards.length > 1 && guards.includes(g.isSelect)) return byVerb[sql.trimStart().split(/\s/, 1)[0].toUpperCase()];
  if (file === 'create.sql') return /^ALTER\s/i.test(sql) ? g.isAlterUser : g.isCreate;
  if (file === 'delete.sql') return g.isDelete;
  if (file === 'drop.sql') return g.isDrop;
  if (file.startsWith('show')) return g.isShow;
  return undefined;
}

for (const [file, guards] of Object.entries(fixtures)) {
  test(`${file} statements`, () => {
    const failures: string[] = [];
    const statements = readSqlFile(file);
    // astify uses the AST-only fast path. parse can independently take a different route.
    for (const api of ['astify', 'parse'] as const) {
      const missing = new Set(guards);
      for (const sql of statements) {
        try {
          const expected = expectedGuard(file, guards, sql);
          const ast = api === 'astify' ? parser.astify(sql) : parser.parse(sql).ast;
          for (const stmt of Array.isArray(ast) ? ast : [ast]) {
            const match = guards.find(guard => guard(stmt));
            if (match) missing.delete(match);
            if (!match || (expected && !expected(stmt))) {
              const names = expected?.name ?? guards.map(g => g.name).join(' | ');
              failures.push(`${api} expected ${names}: ${sql}`);
            }
          }
        } catch (error) {
          failures.push(`${api} parse failed: ${sql} (${error})`);
        }
      }
      for (const guard of missing) failures.push(`${api} missing coverage for ${guard.name}`);
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  });
}
