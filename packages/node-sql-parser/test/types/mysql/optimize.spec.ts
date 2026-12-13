import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isOptimize } from './types.guard';

const parser = new Parser();

test('optimize.sql statements', () => {
  const content = readFileSync(join(__dirname, 'optimize.sql'), 'utf8');
  const statements = content.split(';\n').filter(s => s.trim().length > 0);
  assert.ok(statements.length > 0);
  for (const sql of statements) {
    const ast = parser.astify(sql);
    assertType(isOptimize, ast, `isOptimize: ${sql}`);
  }
});

test('optimize rejects a missing table list', () => {
  assert.throws(() => parser.astify('OPTIMIZE TABLE'));
});
