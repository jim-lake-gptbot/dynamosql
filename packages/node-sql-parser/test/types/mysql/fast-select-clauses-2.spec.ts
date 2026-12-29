import { test } from 'node:test';
import assert from 'node:assert';
import { runChild } from './guarded-child.ts';

const FAST_BUILD = new URL('../../../build/mysql.js', import.meta.url).pathname;
import { BUNDLE_PATH as PEGGY_BUILD } from './peggy-oracle.mjs';

// Named WINDOW clauses. Each form is verified on MySQL 8.4 and stays on the fast path.
const WINDOW_FORMS = [
  'SELECT * FROM users WINDOW w AS (ORDER BY id)',
  'SELECT * FROM users WINDOW w AS (PARTITION BY status ORDER BY id)',
  'SELECT * FROM users WINDOW w1 AS (ORDER BY id), w2 AS (PARTITION BY status)',
  'SELECT ROW_NUMBER() OVER w1 FROM users WINDOW w1 AS (ORDER BY id), w2 AS (PARTITION BY status)',
  'SELECT id, ROW_NUMBER() OVER w FROM users WINDOW w AS (ORDER BY id)',
  'EXPLAIN SELECT * FROM users WINDOW w AS (PARTITION BY id ORDER BY id)',
  // An OVER reference the clause does not define: MySQL rejects it, Peggy keeps the name as
  // written, and the fast path matches Peggy (task 2.2-WP-B window).
  'SELECT ROW_NUMBER() OVER w2 FROM users WINDOW w1 AS (ORDER BY id)',
];

// Forms the fast build must decline to Peggy. The first has a WINDOW on a UNION branch, which
// is not verified against Peggy yet; the second repeats a window name.
const WINDOW_DECLINED = [
  'SELECT * FROM users WINDOW w AS (ORDER BY id) UNION SELECT * FROM users',
  'SELECT ROW_NUMBER() OVER w FROM users WINDOW w AS (ORDER BY id), w AS (ORDER BY id)',
];

test('named WINDOW forms stay on the fast path and match the Peggy output', () => {
  const fast = runChild(FAST_BUILD, WINDOW_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, WINDOW_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('WINDOW forms outside the verified set decline on the fast build', () => {
  for (const sql of WINDOW_DECLINED) {
    assert.throws(() => runChild(FAST_BUILD, [sql], true), undefined, sql);
  }
});

// Parenthesised select followed by a lock clause. Peggy keeps the lock text on the top node as
// `_locking_read`, as written, and leaves `locking_read` null. Each form is verified on MySQL 8.4.
const PAREN_LOCK_FORMS = [
  '(SELECT id FROM t) FOR UPDATE',
  '(SELECT id FROM t) FOR UPDATE NOWAIT',
  '(SELECT id FROM t) for update nowait',
  '(SELECT id FROM t) FOR SHARE SKIP LOCKED',
  '(SELECT id FROM t) LOCK IN SHARE MODE',
  '(SELECT id FROM t) FOR UPDATE OF t',
  '(SELECT id FROM t ORDER BY id LIMIT 1) FOR UPDATE',
  '(SELECT id FROM t) FOR UPDATE;',
];

// A LIMIT after the lock clause, or two lock clauses, are rejected by MySQL 8.4 and by Peggy. The
// fast build declines them.
const PAREN_LOCK_DECLINED = [
  '(SELECT id FROM t) FOR UPDATE LIMIT 1',
  '(SELECT id FROM t) FOR UPDATE NOWAIT SKIP LOCKED',
];

test('a parenthesised select with a lock clause stays on the fast path and matches Peggy', () => {
  const fast = runChild(FAST_BUILD, PAREN_LOCK_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, PAREN_LOCK_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('a lock clause followed by LIMIT or a second lock clause declines on the fast build', () => {
  for (const sql of PAREN_LOCK_DECLINED) {
    assert.throws(() => runChild(FAST_BUILD, [sql], true), undefined, sql);
  }
});

// LIKE with a non-literal pattern and an ESCAPE clause. Peggy attaches the ESCAPE node to the
// right operand. Each form is accepted by MySQL 8.4 against a scratch table.
const LIKE_ESCAPE_FORMS = [
  "SELECT b LIKE c ESCAPE '|' FROM t",
  "SELECT b LIKE -c ESCAPE '|' FROM t",
  "SELECT b LIKE @v ESCAPE '|' FROM t",
  "SELECT b LIKE CONCAT('p', '%') ESCAPE '|' FROM t",
  "SELECT b LIKE CAST('a' AS CHAR) ESCAPE '|' FROM t",
  "SELECT b LIKE CASE WHEN 1 THEN 'a' END ESCAPE '|' FROM t",
  "SELECT b NOT LIKE c ESCAPE NULL FROM t",
  "SELECT b LIKE c ESCAPE '' FROM t",
  "SELECT b LIKE c ESCAPE '|' AND id = 1 FROM t",
  // Step 2f conversions: parenthesized and function-call patterns, double-quoted patterns with an
  // escape, and the longer escape string that only MySQL (not Peggy) rejects.
  "SELECT b LIKE (c) ESCAPE '|' FROM t",
  "SELECT b LIKE MAX(c) ESCAPE '|' FROM t",
  "SELECT b LIKE (a, b) ESCAPE '|' FROM t",
  'SELECT b LIKE "p" ESCAPE "c" FROM t',
  "SELECT b LIKE 'p' ESCAPE \"c\" FROM t",
  "SELECT b LIKE c ESCAPE 'ab' FROM t",
  "SELECT b NOT LIKE 'p' ESCAPE '\\\\' FROM t",
  "SELECT b LIKE (c) = 1 FROM t",
  // Step 2h conversions: the FROM-less scalar subquery pattern now merges its lists, so the
  // LIKE operand (select.sql#956) and the plain parenthesized subquery pattern run here.
  "SELECT b LIKE (SELECT 'x') ESCAPE '|' FROM t",
  "SELECT b LIKE (SELECT 'x') FROM t",
  "SELECT b LIKE (SELECT 'x' FROM q) ESCAPE '|' FROM t",
];

// Escapes and operands that Peggy keeps outside the fast subset, or rejects outright: an ESCAPE
// operand that is a subquery is a syntax error in Peggy, and the fast path declines it at the
// ESCAPE clause (like-escape).
const LIKE_ESCAPE_DECLINED = [
  "SELECT b LIKE c ESCAPE (SELECT '|') FROM t",
];

test('LIKE with a non-literal pattern and ESCAPE stays on the fast path and matches Peggy', () => {
  const fast = runChild(FAST_BUILD, LIKE_ESCAPE_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, LIKE_ESCAPE_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('LIKE ESCAPE on an operand kind outside the verified set declines on the fast build', () => {
  for (const sql of LIKE_ESCAPE_DECLINED) {
    assert.throws(() => runChild(FAST_BUILD, [sql], true), undefined, sql);
  }
});
