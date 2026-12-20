import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect } from './types.guard.ts';

const FAST_BUILD = new URL('../../../build/mysql.js', import.meta.url).pathname;
const PEGGY_BUILD = new URL('../../../bench-results/peggy-build/mysql.js', import.meta.url).pathname;

// Simple non-recursive CTEs. Each one must stay on the fast path and match the Peggy output.
const CTE_FORMS = [
  'WITH cte AS (SELECT id FROM users) SELECT * FROM cte',
  'WITH cte (id, name) AS (SELECT id, name FROM users) SELECT * FROM cte',
  'WITH c AS (SELECT a FROM t), d AS (SELECT b FROM u) SELECT a FROM c JOIN d ON c.a = d.b',
  'WITH c AS (SELECT a FROM t) SELECT * FROM c WHERE c.a = 1',
  'WITH c AS (SELECT a FROM t) SELECT * FROM c, t',
  'WITH c AS (SELECT a FROM t), d (z) AS (SELECT b FROM u) SELECT a FROM c, d',
  'WITH c AS (SELECT a FROM t WHERE a = ?) SELECT * FROM c WHERE c.a = ?',
  'WITH c AS (SELECT a FROM t) SELECT * FROM c UNION SELECT a FROM c',
  'WITH c AS (SELECT a FROM t) SELECT (SELECT a FROM c LIMIT 1) FROM c',
];

const RECURSIVE_FORM = 'WITH RECURSIVE cte AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM cte WHERE n < 5) SELECT * FROM cte';

// Runs astify and parse for each SQL string in a child process and prints the JSON result.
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

test('simple CTE forms stay on the fast path and match the Peggy output', () => {
  const fast = runChild(FAST_BUILD, CTE_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, CTE_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('WITH RECURSIVE UNION ALL body parses on the fast build and matches Peggy', () => {
  const fast = runChild(FAST_BUILD, [RECURSIVE_FORM], true);
  const peggy = runChild(PEGGY_BUILD, [RECURSIVE_FORM], false);
  assert.strictEqual(fast, peggy);
});

test('CTE AST carries the name type, body select, and explicit column list', () => {
  const parser = new Parser();
  const ast = parser.astify('WITH c (x) AS (SELECT a FROM t) SELECT * FROM c', { database: 'MySQL' });
  assertType(isSelect, ast);
  assert.ok(ast.with);
  assert.strictEqual(ast.with.length, 1);
  const [cte] = ast.with;
  assert.strictEqual(cte.name.type, 'default');
  assert.strictEqual(cte.name.value, 'c');
  assert.strictEqual(cte.stmt.ast.type, 'select');
  assert.strictEqual(cte.columns?.length, 1);
  assert.strictEqual(cte.columns?.[0].column, 'x');
  assert.strictEqual(cte.recursive, undefined);
});
