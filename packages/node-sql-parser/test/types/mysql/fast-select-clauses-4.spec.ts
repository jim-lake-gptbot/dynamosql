import { test } from 'node:test';
import assert from 'node:assert';
import { runChild } from './guarded-child.ts';

const FAST_BUILD = new URL('../../../build/mysql.js', import.meta.url).pathname;
import { BUNDLE_PATH as PEGGY_BUILD } from './peggy-oracle.mjs';

// Introducer strings and COLLATE after a function or subquery. Each form stays on the fast path
// and matches Peggy. Every one is MySQL-accepted except the charset-mismatch introducer pairs
// noted below (MySQL 1253 at execution; Peggy parses them, so the fast path keeps the node).
const COLLATE_AND_INTRODUCER_FORMS = [
  "SELECT _binary'test' COLLATE utf8mb4_bin",
  "SELECT N'x'",
  "SELECT n'abc'",
  "SELECT _binary'x'",
  "SELECT _BINARY'x'",
  'SELECT _binary"x"',
  "SELECT _utf8mb4'x'",
  "SELECT _latin1'x'",
  "SELECT _utf8'x'",
  "SELECT _utf8mb3'x'",
  "SELECT _ascii'x'",
  "SELECT _utf8mb4'x' COLLATE utf8mb4_bin",
  "SELECT _latin1'x' COLLATE latin1_bin",
  "SELECT _utf8'x' COLLATE utf8mb3_bin",
  "SELECT _ascii'x' COLLATE ascii_bin",
  "SELECT _utf8mb4'x' COLLATE utf8mb4_0900_ai_ci",
  "SELECT _utf8mb4'x' COLLATE utf8mb3_bin",
  "SELECT _utf8'x' COLLATE utf8mb4_bin",
  "SELECT _latin1'x' COLLATE utf8mb4_bin",
  "SELECT _ascii'x' COLLATE utf8mb4_bin",
  'SELECT TRIM(name) COLLATE utf8mb4_bin FROM t',
  'SELECT LOWER(name) COLLATE utf8mb4_bin FROM t',
  'SELECT TRIM(BOTH \'x\' FROM name) COLLATE utf8mb4_bin FROM t',
  'SELECT (SELECT name FROM t) COLLATE utf8mb4_bin',
  "SELECT (SELECT 'a' FROM t) COLLATE utf8mb4_bin",
];

// Peggy's literal_basic has no charset/collation cross-check (MySQL rejects the pair only at
// 1253, so these pairs are spec strings, never fixtures), and the fast parser now builds the
// node: the four introducer-charset mismatch pairs moved to the equality list above. The N'x'
// COLLATE form still declines: MySQL rejects utf8mb3 there and Peggy's natural_string keeps the
// suffix through a different node path, unpinned.
const COLLATE_REJECTED = [
  "SELECT N'x' COLLATE utf8mb4_bin",
];

test('introducers and COLLATE after a function or subquery stay on the fast path and match Peggy', () => {
  const fast = runChild(FAST_BUILD, COLLATE_AND_INTRODUCER_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, COLLATE_AND_INTRODUCER_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('introducer and COLLATE forms MySQL rejects decline on the fast build', () => {
  for (const sql of COLLATE_REJECTED) {
    assert.throws(() => runChild(FAST_BUILD, [sql], true), undefined, sql);
  }
});

test('N string is a natural_string node with its value', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ["SELECT N'x'"], true));
  const expr = [out[0].ast].flat()[0].columns[0].expr;
  assert.strictEqual(expr.type, 'natural_string');
  assert.strictEqual(expr.value, 'x');
  assert.strictEqual(expr.prefix, undefined);
});

test('charset introducer keeps the prefix spelling as typed', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ["SELECT _BINARY'x'", "SELECT _utf8mb4'x'"], true));
  const first = [out[0].ast].flat()[0].columns[0].expr;
  assert.strictEqual(first.type, 'single_quote_string');
  assert.strictEqual(first.value, 'x');
  assert.strictEqual(first.prefix, '_BINARY');
  const second = [out[1].ast].flat()[0].columns[0].expr;
  assert.strictEqual(second.type, 'single_quote_string');
  assert.strictEqual(second.value, 'x');
  assert.strictEqual(second.prefix, '_utf8mb4');
});

// Peggy lowercases the prefix of a double-quoted _binary. Peggy reads a double-quoted charset
// introducer other than _binary as a column alias, so the fast build declines those.
test('double-quoted _binary prefix is lowercased as Peggy does', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT _BINARY"x"'], true));
  const expr = [out[0].ast].flat()[0].columns[0].expr;
  assert.strictEqual(expr.type, 'double_quote_string');
  assert.strictEqual(expr.prefix, '_binary');
});

test('double-quoted charset introducer other than _binary declines on the fast build', () => {
  assert.throws(() => runChild(FAST_BUILD, ['SELECT _utf8mb4"x"'], true));
});


test('introducer with a matching COLLATE puts the collate name on the literal suffix', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ["SELECT _latin1'x' COLLATE latin1_bin"], true));
  const expr = [out[0].ast].flat()[0].columns[0].expr;
  assert.strictEqual(expr.prefix, '_latin1');
  assert.strictEqual(expr.suffix.collate.collate.name, 'latin1_bin');
  assert.strictEqual(expr.suffix.collate.keyword, 'collate');
});

test('TRIM with COLLATE puts collate on the function node', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT TRIM(name) COLLATE utf8mb4_bin FROM t'], true));
  const expr = [out[0].ast].flat()[0].columns[0].expr;
  assert.strictEqual(expr.type, 'function');
  assert.strictEqual(expr.name.name[0].value, 'trim');
  assert.strictEqual(expr.collate.type, 'collate');
  assert.strictEqual(expr.collate.collate.name, 'utf8mb4_bin');
});

test('parenthesised scalar subquery with COLLATE puts collate on the subquery node', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ["SELECT (SELECT 'a' FROM t) COLLATE utf8mb4_bin"], true));
  const expr = [out[0].ast].flat()[0].columns[0].expr;
  assert.strictEqual(expr.parentheses, true);
  assert.strictEqual(expr.ast.type, 'select');
  assert.strictEqual(expr.collate.collate.name, 'utf8mb4_bin');
});
