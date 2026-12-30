import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Parser } from './parser-loader.mjs';

// Pinned regressions for the fast-parser join-group / first-seen-order / insert-alias fixes
// (bench/regressions/join-group-alias.json):
// 1. `SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)` used to escape a
//    TypeError from the fast parser (empty trailing-join list fed to isGroup). It must now parse
//    natively and return the documented Peggy from shape.
// 2. parse() tableList keeps first-seen order when a column-clause scalar subquery precedes a
//    derived JOIN operand (`e, c, a`, not the derived-first `c, e, a`).
// 3. INSERT ... SELECT ... UNION with an earlier branch alias colliding with the target falls
//    back to Peggy, whose columnList resolves the target through that alias.

const parser = new Parser();

// Captured from the reference Peggy parser (bench-results/peggy-build) for the first statement.
// The JSON text comparison keeps the key order the grammar emits: the group is
// expr, parentheses, joins; the derived operand is expr, as, join, using.
const GROUP_JOIN_DERIVED_FROM = '{"expr":[{"db":null,"table":"a","as":null},{"db":null,"table":"b","as":null,"join":"INNER JOIN","using":[{"type":"default","value":"id"}]}],"parentheses":{"length":1},"joins":[{"expr":{"ast":{"with":null,"type":"select","options":null,"distinct":null,"columns":[{"expr":{"type":"number","value":1},"as":"id"}],"into":{"position":null},"from":null,"where":null,"groupby":null,"having":null,"orderby":null,"limit":null,"locking_read":null,"window":null,"collate":null},"parentheses":true},"as":"y","join":"INNER JOIN","using":[{"type":"default","value":"id"}]}]}';

test('join group with a trailing derived USING operand keeps the Peggy from shape', () => {
  const ast = parser.astify('SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)') as unknown as { from: unknown };
  assert.equal(JSON.stringify(ast.from), GROUP_JOIN_DERIVED_FROM);
});

test('group with a trailing derived ON operand keeps the Peggy tableList order', () => {
  const result = parser.parse('SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT id FROM c) y ON y.id = a.id') as { tableList: string[] };
  assert.deepStrictEqual(result.tableList, ['select::null::c', 'select::null::a', 'select::null::b']);
});

test('tableList keeps first-seen order with a column-clause scalar before a derived JOIN operand', () => {
  const result = parser.parse('SELECT (SELECT id FROM e) FROM a JOIN (SELECT id FROM c) y USING(id)') as { tableList: string[] };
  assert.deepStrictEqual(result.tableList, ['select::null::e', 'select::null::c', 'select::null::a']);
});

test('INSERT ... SELECT UNION alias colliding with the target answers with the Peggy lists', () => {
  const sql = 'INSERT INTO x (id) SELECT x.id FROM a x UNION ALL SELECT 1';
  assert.doesNotThrow(() => parser.astify(sql));
  const result = parser.parse(sql) as { tableList: string[], columnList: string[] };
  assert.deepStrictEqual(result.columnList, ['select::a::id', 'insert::a::id']);
  assert.deepStrictEqual(result.tableList, ['select::null::a', 'insert::null::x']);
});

// Bugs 1 and 2 must stay on the fast path (no Peggy fallback): a shape that only works because
// Peggy answers would hide a fast-path regression that still breaks the error-free contract.
test('group-derived and first-seen cases route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const sqls = [
    'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)',
    'SELECT (SELECT id FROM e) FROM a JOIN (SELECT id FROM c) y USING(id)',
  ];
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify(sqls)}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); }
        catch (e) { bad.push(api + ' ' + sql + ' (' + e.name + ' ' + (e.reason ?? '') + ')'); }
      }
    }
    if (bad.length) { console.log('NOT-NATIVE\\n' + bad.join('\\n')); process.exit(3); }
    console.log('fast-ok');
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.match(out, /fast-ok/);
});
