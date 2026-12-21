import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';

const parser = new Parser();

// Statements checked against MySQL 8.4 (EXPLAIN in a scratch database, tables t(id, a) and u(id, a)).
// Each one must leave its input AST unchanged when sqlified, and must round trip to the same AST.
const STATEMENTS = [
  'SELECT 1 FROM t WHERE a > ALL (SELECT 1)',
  'SELECT 1 FROM t WHERE a <> SOME (SELECT 1)',
  'SELECT 1 FROM t WHERE a = ANY (SELECT 1 UNION SELECT 2)',
  'SELECT 1 FROM t WHERE a IN (SELECT 1)',
  'SELECT 1 FROM t WHERE EXISTS (SELECT 1)',
  'SELECT * FROM (SELECT 1) AS d',
  'SELECT (SELECT 1) AS x',
  'SELECT a FROM t WHERE a = (SELECT MAX(a) FROM t)',
  'WITH c AS (SELECT 1 AS x) SELECT x FROM c',
  'INSERT INTO t (a) SELECT a FROM u WHERE a IN (SELECT 1)',
  'UPDATE t SET a = 1 WHERE id IN (SELECT id FROM u)',
  'DELETE FROM t WHERE id IN (SELECT id FROM u)',
  'SELECT /*+ QB_NAME(x) */ 1 FROM t WHERE a IN (SELECT /*+ QB_NAME(y) */ 1)',
];

for (const sql of STATEMENTS) {
  test(`sqlify does not mutate its input: ${sql}`, () => {
    const ast = parser.astify(sql, { database: 'mysql' });
    const before = structuredClone(ast);
    const first = parser.sqlify(ast, { database: 'mysql' });
    assert.deepStrictEqual(ast, before, `sqlify changed the input AST for: ${sql}`);
    const second = parser.sqlify(ast, { database: 'mysql' });
    assert.strictEqual(second, first, `second sqlify differs for: ${sql}`);
  });

  test(`astify(sqlify(ast)) gives the same AST: ${sql}`, () => {
    const ast = parser.astify(sql, { database: 'mysql' });
    const before = structuredClone(ast);
    const out = parser.sqlify(ast, { database: 'mysql' });
    const reparsed = parser.astify(out, { database: 'mysql' });
    assert.deepStrictEqual(reparsed, before, `AST changed after round trip: ${out}`);
  });
}
