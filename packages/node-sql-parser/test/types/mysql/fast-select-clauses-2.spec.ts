import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';

const FAST_BUILD = new URL('../../../build/mysql.js', import.meta.url).pathname;
const PEGGY_BUILD = new URL('../../../bench-results/peggy-build/mysql.js', import.meta.url).pathname;

// Named WINDOW clauses. Each form is verified on MySQL 8.4 and stays on the fast path.
const WINDOW_FORMS = [
  'SELECT * FROM users WINDOW w AS (ORDER BY id)',
  'SELECT * FROM users WINDOW w AS (PARTITION BY status ORDER BY id)',
  'SELECT * FROM users WINDOW w1 AS (ORDER BY id), w2 AS (PARTITION BY status)',
  'SELECT ROW_NUMBER() OVER w1 FROM users WINDOW w1 AS (ORDER BY id), w2 AS (PARTITION BY status)',
  'SELECT id, ROW_NUMBER() OVER w FROM users WINDOW w AS (ORDER BY id)',
  'EXPLAIN SELECT * FROM users WINDOW w AS (PARTITION BY id ORDER BY id)',
];

// Forms the fast build must decline to Peggy. MySQL rejects the first one, and Peggy accepts it
// anyway, so the fast path keeps declining it. The second has a WINDOW on a UNION branch, which
// is not verified against Peggy yet.
const WINDOW_DECLINED = [
  'SELECT ROW_NUMBER() OVER w2 FROM users WINDOW w1 AS (ORDER BY id)',
  'SELECT * FROM users WINDOW w AS (ORDER BY id) UNION SELECT * FROM users',
];

// Runs astify and parse in a child process and prints the JSON for each SQL string.
function runChild(build: string, sqls: string[], fastOnly: boolean): string {
  const script = `
    const { Parser } = require(process.env.BUILD_PATH);
    const p = new Parser();
    const out = [];
    for (const sql of ${JSON.stringify(sqls)}) {
      const ast = p.astify(sql, { database: 'MySQL' });
      const parsed = p.parse(sql, { database: 'MySQL' });
      out.push({ ast, tableList: parsed.tableList, columnList: parsed.columnList });
    }
    console.log(JSON.stringify(out));
  `;
  return execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, BUILD_PATH: build, MYSQL_FAST_ONLY_TRAP: fastOnly ? '1' : '' },
    encoding: 'utf8',
    timeout: 120000,
  });
}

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
];

// Operands that Peggy also accepts, but the fast path keeps declining, and a longer ESCAPE that
// MySQL 8.4 rejects with ERROR 1210.
const LIKE_ESCAPE_DECLINED = [
  "SELECT b LIKE (c) ESCAPE '|' FROM t",
  "SELECT b LIKE (SELECT 'x') ESCAPE '|' FROM t",
  "SELECT b LIKE MAX(c) ESCAPE '|' FROM t",
  "SELECT b LIKE c ESCAPE 'ab' FROM t",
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
