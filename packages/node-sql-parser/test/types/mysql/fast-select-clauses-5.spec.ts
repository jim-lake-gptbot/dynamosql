import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';

// NODE_SQL_PARSER_BUILD selects the build under test. The default is the fast build, and the second
// run points it at the Peggy build to check the same expectations against the reference.
// A relative NODE_SQL_PARSER_BUILD path resolves against this spec file.
const FAST_BUILD = process.env.NODE_SQL_PARSER_BUILD
  ? new URL(process.env.NODE_SQL_PARSER_BUILD, import.meta.url).pathname
  : new URL('../../../build/mysql.js', import.meta.url).pathname;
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

// PARTITION (names) after a table name, with and without an alias, index hints and a join. Each form
// is accepted by MySQL 8.4 and stays on the fast path.
const PARTITION_FORMS = [
  'SELECT * FROM users PARTITION (p0)',
  'SELECT id, name FROM users PARTITION (p0, p1) WHERE id > 0',
  'SELECT * FROM users PARTITION (p0) AS u WHERE u.id = 1',
  'SELECT * FROM users PARTITION (p0) u WHERE u.id = 1',
  'SELECT * FROM users PARTITION (p0) USE INDEX (PRIMARY) WHERE id = 1',
  'SELECT * FROM users PARTITION (p1) AS u IGNORE INDEX (PRIMARY) WHERE u.id = 12',
  'SELECT * FROM users PARTITION (p0) JOIN t2 ON users.id = t2.id',
];

// INTERVAL terms after a leading INTERVAL, joined by + and -. Each form is accepted by MySQL 8.4.
const INTERVAL_CHAIN_FORMS = [
  'SELECT INTERVAL 1 DAY + INTERVAL 1 DAY + NOW()',
  'SELECT INTERVAL 1 DAY + INTERVAL 2 HOUR + INTERVAL 3 MINUTE + NOW()',
  'SELECT INTERVAL 1 DAY + INTERVAL 2 HOUR + NOW()',
  'SELECT INTERVAL 1 DAY + NOW() + INTERVAL 2 HOUR * 2',
  'SELECT INTERVAL 1 DAY + NOW() + INTERVAL 2 HOUR - INTERVAL 3 MINUTE',
  'SELECT INTERVAL 1 DAY + INTERVAL 1 DAY + NOW() - INTERVAL 1 HOUR',
  'SELECT INTERVAL 1 DAY + NOW() - INTERVAL 1 DAY',
];

// Forms MySQL 8.4 rejects. The fast build must decline each one.
const PARTITION_AND_INTERVAL_REJECTED = [
  'SELECT * FROM users AS u PARTITION (p0) WHERE u.id = 1',
  'SELECT * FROM users PARTITION () WHERE id = 1',
  'SELECT * FROM users PARTITION (p0 p1) WHERE id = 1',
  'SELECT * FROM users PARTITION p0 WHERE id = 1',
  'SELECT INTERVAL 1 DAY + INTERVAL 1 DAY',
  'SELECT INTERVAL 1 DAY * INTERVAL 1 DAY',
  'SELECT INTERVAL 1 DAY + INTERVAL 2 HOUR',
  'SELECT INTERVAL 1 DAY + INTERVAL 2 HOUR - INTERVAL 3 MINUTE',
  'SELECT INTERVAL 1 DAY + INTERVAL 2 HOUR * 2 + NOW()',
];

function firstSelect(out: { ast: unknown }[], index: number) {
  return [out[index].ast].flat()[0] as {
    columns: Array<{ expr: unknown }>,
    from: Array<Record<string, unknown>>,
  };
}

test('PARTITION forms stay on the fast path and match Peggy', () => {
  const fast = runChild(FAST_BUILD, PARTITION_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, PARTITION_FORMS, false);
  assert.strictEqual(fast, peggy);
});

test('INTERVAL chain forms stay on the fast path and match Peggy', () => {
  const fast = runChild(FAST_BUILD, INTERVAL_CHAIN_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, INTERVAL_CHAIN_FORMS, false);
  assert.strictEqual(fast, peggy);
});

// Peggy accepts `INTERVAL 1 DAY + INTERVAL 2 HOUR * 2 + NOW()`, which MySQL rejects. So on the
// reference run (NODE_SQL_PARSER_BUILD set) this check is skipped, and it runs only on the fast build.
test('PARTITION and INTERVAL rejected neighbours decline on the fast build', { skip: process.env.NODE_SQL_PARSER_BUILD ? 'reference build over-accepts one form' : false }, () => {
  for (const sql of PARTITION_AND_INTERVAL_REJECTED) {
    assert.throws(() => runChild(FAST_BUILD, [sql], true), undefined, sql);
  }
});

test('PARTITION names are kept as bare strings in partition, before the alias', () => {
  const out = JSON.parse(runChild(FAST_BUILD, [
    'SELECT * FROM users PARTITION (p0) AS u WHERE u.id = 1',
    'SELECT id, name FROM users PARTITION (p0, p1) WHERE id > 0',
    'SELECT * FROM users PARTITION (p0) u WHERE u.id = 1',
  ], true));
  const single = firstSelect(out, 0).from[0];
  assert.deepStrictEqual(single.partition, ['p0']);
  assert.strictEqual(single.table, 'users');
  assert.strictEqual(single.as, 'u');
  const two = firstSelect(out, 1).from[0];
  assert.deepStrictEqual(two.partition, ['p0', 'p1']);
  assert.strictEqual(two.as, null);
  const bare = firstSelect(out, 2).from[0];
  assert.deepStrictEqual(bare.partition, ['p0']);
  assert.strictEqual(bare.as, 'u');
});

test('PARTITION with index hints keeps the partition list and the hint', () => {
  const out = JSON.parse(runChild(FAST_BUILD, [
    'SELECT * FROM users PARTITION (p1) AS u IGNORE INDEX (PRIMARY) WHERE u.id = 12',
  ], true));
  const table = firstSelect(out, 0).from[0];
  assert.deepStrictEqual(table.partition, ['p1']);
  assert.strictEqual(table.as, 'u');
  const hints = table.index_hints as Array<{ action: string, type: string, indexes: string[] }>;
  assert.strictEqual(hints[0].action, 'IGNORE');
  assert.strictEqual(hints[0].type, 'INDEX');
  assert.deepStrictEqual(hints[0].indexes, ['PRIMARY']);
});

test('a table without PARTITION has no partition key', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT * FROM users AS u WHERE u.id = 1'], true));
  const table = firstSelect(out, 0).from[0];
  assert.strictEqual('partition' in table, false);
});

test('PARTITION on a joined table keeps the join and its ON clause', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT * FROM users PARTITION (p0) JOIN t2 ON users.id = t2.id'], true));
  const from = firstSelect(out, 0).from;
  assert.deepStrictEqual(from[0].partition, ['p0']);
  assert.strictEqual(from[1].table, 't2');
  assert.strictEqual(from[1].join, 'INNER JOIN');
  const on = from[1].on as { type: string, operator: string };
  assert.strictEqual(on.type, 'binary_expr');
  assert.strictEqual(on.operator, '=');
});

test('INTERVAL after a leading INTERVAL chains left to right with + and -', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT INTERVAL 1 DAY + INTERVAL 2 HOUR + INTERVAL 3 MINUTE + NOW()'], true));
  // Peggy nests this as ((INTERVAL 1 DAY + INTERVAL 2 HOUR) + INTERVAL 3 MINUTE) + NOW().
  type Interval = { type: string, unit: string, expr: { value: number } }
  type Node = { type: string, operator: string, left: Node, right: Node } & Partial<Interval>
  const top = firstSelect(out, 0).columns[0].expr as unknown as Node & { right: { type: string, name: { name: Array<{ value: string }> } } }
  assert.strictEqual(top.type, 'binary_expr');
  assert.strictEqual(top.operator, '+');
  assert.strictEqual(top.right.type, 'function');
  assert.strictEqual(top.right.name.name[0].value, 'NOW');
  const minute = top.left.right as unknown as Interval;
  assert.strictEqual(minute.type, 'interval');
  assert.strictEqual(minute.unit, 'minute');
  assert.strictEqual(minute.expr.value, 3);
  const inner = top.left.left;
  assert.strictEqual(inner.operator, '+');
  assert.strictEqual(inner.left.type, 'interval');
  assert.strictEqual(inner.left.unit, 'day');
  assert.strictEqual(inner.left.expr.value, 1);
  assert.strictEqual(inner.right.unit, 'hour');
  assert.strictEqual(inner.right.expr.value, 2);
});

test('INTERVAL minus INTERVAL after a leading INTERVAL keeps the minus operator', () => {
  const out = JSON.parse(runChild(FAST_BUILD, ['SELECT INTERVAL 1 DAY + NOW() - INTERVAL 1 DAY'], true));
  const top = firstSelect(out, 0).columns[0].expr as {
    operator: string,
    left: { operator: string },
    right: { type: string, unit: string, expr: { value: number } },
  };
  assert.strictEqual(top.operator, '-');
  assert.strictEqual(top.left.operator, '+');
  assert.strictEqual(top.right.type, 'interval');
  assert.strictEqual(top.right.unit, 'day');
  assert.strictEqual(top.right.expr.value, 1);
});
