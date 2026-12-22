import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';

const FAST_BUILD = new URL('../../../build/mysql.js', import.meta.url).pathname;
const PEGGY_BUILD = new URL('../../../bench-results/peggy-build/mysql.js', import.meta.url).pathname;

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

// CAST and CONVERT targets added in round 3. Each form is verified on MySQL 8.4 and stays on the fast path.
const CAST_TARGET_FORMS = [
  'SELECT CAST(c AS CHAR ASCII) FROM t',
  'SELECT CAST(c AS CHAR UNICODE) FROM t',
  'SELECT CAST(c AS CHAR BINARY) FROM t',
  'SELECT CAST(c AS CHAR(10) UNICODE) FROM t',
  'SELECT CAST(c AS char ascii) FROM t',
  'SELECT CAST(c AS NCHAR) FROM t',
  'SELECT CAST(c AS NCHAR(10)) FROM t',
  'SELECT CAST(c AS DEC(10,2)) FROM t',
  'SELECT CAST(c AS DEC) FROM t',
  'SELECT CAST(c AS POINT) FROM t',
  'SELECT CAST(c AS LINESTRING) FROM t',
  'SELECT CAST(c AS MULTIPOLYGON) FROM t',
  'SELECT CAST(c AS GEOMETRYCOLLECTION) FROM t',
  'SELECT CAST(c AS BINARY(255)) FROM t',
  'SELECT CAST(c AS CHAR(10) CHARACTER SET utf8mb4) FROM t',
  'SELECT CONVERT(c, BINARY(10)) FROM t',
  'SELECT CONVERT(c, BINARY(256)) FROM t',
];

// Forms MySQL 8.4 rejects. The fast build must decline them, and Peggy must also reject them.
const CAST_TARGET_REJECTED = [
  'SELECT CAST(c AS DEC(66)) FROM t',
  'SELECT CAST(c AS DEC(10,11)) FROM t',
  'SELECT CAST(c AS BINARY(4294967296)) FROM t',
  'SELECT CAST(col AS CHAR(12) ARRAY) FROM t',
];

test('CAST and CONVERT targets stay on the fast path and match the Peggy output', () => {
  const fast = runChild(FAST_BUILD, CAST_TARGET_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, CAST_TARGET_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('CAST targets MySQL rejects decline on the fast build', () => {
  for (const sql of CAST_TARGET_REJECTED) {
    assert.throws(() => runChild(FAST_BUILD, [sql], true), undefined, sql);
  }
});

test('CAST to ASCII keeps the suffix as an origin token', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT CAST(c AS CHAR ASCII) FROM t'], true));
  const target = [out[0].ast].flat()[0].columns[0].expr.target[0];
  assert.strictEqual(target.dataType, 'CHAR');
  assert.deepStrictEqual(target.suffix, [{ type: 'origin', value: 'ASCII' }]);
});

test('CAST to DEC(10,2) keeps length and scale', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT CAST(c AS DEC(10,2)) FROM t'], true));
  const target = [out[0].ast].flat()[0].columns[0].expr.target[0];
  assert.strictEqual(target.dataType, 'DEC');
  assert.strictEqual(target.length, 10);
  assert.strictEqual(target.scale, 2);
});

// Query options before the column list. Each form is accepted by MySQL 8.4 and stays on the fast path.
const SELECT_OPTION_FORMS = [
  'SELECT SQL_NO_CACHE id FROM t',
  'SELECT SQL_CALC_FOUND_ROWS * FROM t',
  'SELECT HIGH_PRIORITY STRAIGHT_JOIN a FROM t',
  'SELECT SQL_NO_CACHE SQL_NO_CACHE id FROM t',
  'SELECT SQL_NO_CACHE DISTINCT id FROM t',
  'SELECT SQL_NO_CACHE ALL id FROM t',
  'SELECT SQL_BIG_RESULT SQL_SMALL_RESULT SQL_BUFFER_RESULT id FROM t',
];

// Option forms the fast build declines. Peggy parses each one, so the fast build must not take them.
const SELECT_OPTION_DECLINED = [
  'SELECT DISTINCT SQL_NO_CACHE id FROM t',
  'SELECT SQL_NO_CACHEx id FROM t',
  'SELECT id FROM t UNION SELECT SQL_NO_CACHE id FROM t',
];

test('query options before the column list stay on the fast path and match the Peggy output', () => {
  const fast = runChild(FAST_BUILD, SELECT_OPTION_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, SELECT_OPTION_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('query option forms the fast build does not model decline', () => {
  for (const sql of SELECT_OPTION_DECLINED) {
    assert.throws(() => runChild(FAST_BUILD, [sql], true), undefined, sql);
  }
});

test('query options keep their source order and duplicates', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT SQL_NO_CACHE SQL_NO_CACHE id FROM t'], true));
  assert.deepStrictEqual([out[0].ast].flat()[0].options, ['SQL_NO_CACHE', 'SQL_NO_CACHE']);
});

test('query options are null when none are written', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT id FROM t'], true));
  assert.strictEqual([out[0].ast].flat()[0].options, null);
});
