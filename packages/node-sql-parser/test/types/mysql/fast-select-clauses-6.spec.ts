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

interface ChildResult {
  ast?: unknown;
  tableList?: unknown;
  columnList?: unknown;
  error?: string;
}

// Runs astify and parse for each SQL string in one child process. A statement that throws is
// reported by error name instead of stopping the run, so later statements still reuse the parser.
function runChild(build: string, sqls: string[], fastOnly: boolean): ChildResult[] {
  const script = `
    const { Parser } = require(process.env.BUILD_PATH);
    const p = new Parser();
    const out = [];
    for (const sql of ${JSON.stringify(sqls)}) {
      try {
        const ast = p.astify(sql, { database: 'MySQL' });
        const parsed = p.parse(sql, { database: 'MySQL' });
        out.push({ ast, tableList: parsed.tableList, columnList: parsed.columnList });
      } catch (e) {
        out.push({ error: e.name });
      }
    }
    console.log(JSON.stringify(out));
  `;
  const stdout = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, BUILD_PATH: build, MYSQL_FAST_ONLY_TRAP: fastOnly ? '1' : '' },
    encoding: 'utf8',
    timeout: 120000,
  });
  return JSON.parse(stdout) as ChildResult[];
}

// Set operators with a plain DISTINCT-free operand. Each form is accepted by MySQL 8.4 and stays on
// the fast path. The chains mix INTERSECT, EXCEPT and UNION, and some carry an outer ORDER BY or LIMIT.
const SET_OP_FORMS = [
  'SELECT id FROM users INTERSECT SELECT id FROM customers',
  'SELECT id FROM users EXCEPT SELECT id FROM banned_users',
  'SELECT * FROM users INTERSECT SELECT * FROM customers',
  'SELECT * FROM users EXCEPT SELECT * FROM customers',
  'select id from users intersect select id from customers',
  'SELECT id FROM a UNION SELECT id FROM b INTERSECT SELECT id FROM c',
  'SELECT id FROM a INTERSECT SELECT id FROM b UNION SELECT id FROM c',
  'SELECT id FROM a INTERSECT SELECT id FROM b EXCEPT SELECT id FROM c',
  'SELECT id FROM a EXCEPT SELECT id FROM b ORDER BY id LIMIT 2',
  'SELECT id FROM a INTERSECT SELECT id FROM b ORDER BY id',
  "SELECT id FROM users WHERE name COLLATE utf8mb4_bin = 'test' INTERSECT SELECT id FROM customers WHERE name COLLATE utf8mb4_bin = 'test'",
  "SELECT id FROM users WHERE name COLLATE utf8mb4_bin = 'test' EXCEPT SELECT id FROM customers WHERE name COLLATE utf8mb4_bin = 'test'",
];

// Accepted by MySQL 8.4 and by Peggy's grammar, but the fast build declines them. Peggy rejects the
// ALL and DISTINCT quantifiers on INTERSECT and EXCEPT, so those two are rejected by Peggy too. The
// parenthesized operands are parsed by Peggy, and the fast build routes them to Peggy.
const SET_OP_DECLINED = [
  'SELECT id FROM users INTERSECT ALL SELECT id FROM customers',
  'SELECT id FROM users EXCEPT DISTINCT SELECT id FROM customers',
  '(SELECT id FROM a) INTERSECT (SELECT id FROM b)',
  'SELECT id FROM a EXCEPT (SELECT id FROM b)',
];

test('set-op forms the fast build declines are routed to Peggy', () => {
  // The trap exists only in the fast build. The Peggy build parses the declined forms itself.
  if (process.env.NODE_SQL_PARSER_BUILD) return;
  const trapped = runChild(FAST_BUILD, SET_OP_DECLINED, true);
  for (const result of trapped) assert.strictEqual(result.error, 'FastOnlyTrap');
});

// Rejected by MySQL 8.4 as well as by Peggy. Both builds must fail on each one.
const SET_OP_REJECTED = [
  'SELECT id FROM a INTERSECT',
  'INTERSECT SELECT id FROM b',
  'SELECT id FROM a EXCEPT',
  'SELECT id FROM a INTERSECT INTERSECT SELECT id FROM b',
  'SELECT id FROM a INTERSECT ALL ALL SELECT id FROM b',
];

test('set-op neighbours MySQL rejects also fail on both builds', () => {
  const peggy = runChild(PEGGY_BUILD, SET_OP_REJECTED, false);
  for (const result of peggy) assert.ok(result.error !== undefined);
  const fast = runChild(FAST_BUILD, SET_OP_REJECTED, true);
  for (const result of fast) assert.ok(result.error !== undefined);
});


test('set-op forms keep the operator and branch order', () => {
  const [intersect, except, , , , union, mixed, chain, orderLimit] = runChild(FAST_BUILD, SET_OP_FORMS, true);
  const top = intersect.ast as { set_op?: string; _next?: { from: { table: string }[]; set_op?: string } };
  assert.strictEqual(top.set_op, 'intersect');
  assert.strictEqual(top._next?.from[0].table, 'customers');
  assert.strictEqual((except.ast as { set_op?: string }).set_op, 'except');
  // A UNION branch followed by INTERSECT: the operator of each link is kept in order.
  const unionTop = union.ast as { set_op?: string; _next?: { set_op?: string; from: { table: string }[]; _next?: { from: { table: string }[] } } };
  assert.strictEqual(unionTop.set_op, 'union');
  assert.strictEqual(unionTop._next?.set_op, 'intersect');
  assert.strictEqual(unionTop._next?._next?.from[0].table, 'c');
  // INTERSECT then UNION: the first link is intersect and the second is union.
  const mixedTop = mixed.ast as { set_op?: string; _next?: { set_op?: string } };
  assert.strictEqual(mixedTop.set_op, 'intersect');
  assert.strictEqual(mixedTop._next?.set_op, 'union');
  // Left to right: the first link is intersect and the second is except.
  const chainTop = chain.ast as { set_op?: string; _next?: { set_op?: string } };
  assert.strictEqual(chainTop.set_op, 'intersect');
  assert.strictEqual(chainTop._next?.set_op, 'except');
  // The outer ORDER BY and LIMIT belong to the last branch in Peggy's output.
  const orderTop = orderLimit.ast as { orderby?: unknown; limit?: unknown; _next?: { orderby?: unknown; limit?: unknown } };
  assert.strictEqual(orderTop.orderby, null);
  assert.strictEqual(orderTop.limit, null);
  assert.notStrictEqual(orderTop._next?.limit, null);
});

// SELECT ... INTO forms MySQL 8.4 accepts. The file forms are a syntax check here: MySQL returns
// error 1290 (secure_file_priv) at execution, not a syntax error.
const INTO_FORMS = [
  "SELECT id FROM users INTO OUTFILE '/tmp/data.txt'",
  "SELECT id FROM users INTO DUMPFILE '/tmp/data.txt'",
  "SELECT id INTO OUTFILE '/tmp/data.txt' FROM users",
  'SELECT id INTO DUMPFILE "/tmp/data.txt" FROM users',
  "SELECT * FROM users INTO OUTFILE '/tmp/users.txt'",
  "SELECT id FROM users LIMIT 1 INTO OUTFILE '/tmp/a'",
  "SELECT id FROM users WHERE id = 1 INTO OUTFILE '/tmp/a'",
  'SELECT id FROM users INTO @v',
  'SELECT id INTO @v FROM users',
  'SELECT id, name INTO @a, @b FROM users',
  'SELECT id FROM users WHERE id = 1 INTO @v',
  'SELECT id FROM users LIMIT 1 INTO @v',
];

// INTO forms the fast build declines. Peggy parses them, so the trap is the route.
const INTO_DECLINED = [
  "SELECT id FROM users INTO OUTFILE '/tmp/a' FIELDS TERMINATED BY ','",
  'SELECT id FROM users INTO x',
];

test('INTO forms match the Peggy AST and table and column lists', () => {
  const fast = runChild(FAST_BUILD, INTO_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, INTO_FORMS, false);
  assert.deepStrictEqual(fast, peggy);
  for (const result of fast) assert.ok(result.error === undefined);
});

test('INTO nodes carry the keyword, expr and position', () => {
  const [outfile, dumpfile, column, dq, , , , var1, varColumn, varList] = runChild(FAST_BUILD, INTO_FORMS, true);
  const into = (r: ChildResult) => (r.ast as { into?: unknown }).into;
  assert.deepStrictEqual(into(outfile), { keyword: 'OUTFILE', type: 'into', expr: { type: 'single_quote_string', value: '/tmp/data.txt' }, position: 'from' });
  assert.deepStrictEqual(into(dumpfile), { keyword: 'DUMPFILE', type: 'into', expr: { type: 'single_quote_string', value: '/tmp/data.txt' }, position: 'from' });
  assert.deepStrictEqual(into(column), { keyword: 'OUTFILE', type: 'into', expr: { type: 'single_quote_string', value: '/tmp/data.txt' }, position: 'column' });
  assert.deepStrictEqual(into(dq), { keyword: 'DUMPFILE', type: 'into', expr: { type: 'double_quote_string', value: '/tmp/data.txt' }, position: 'column' });
  assert.strictEqual((into(var1) as { keyword: string; position: string }).keyword, 'var');
  assert.strictEqual((into(var1) as { position: string }).position, 'from');
  assert.strictEqual((into(varColumn) as { position: string }).position, 'column');
  const names = (into(varList) as { expr: { name: string }[] }).expr.map((e) => e.name);
  assert.deepStrictEqual(names, ['a', 'b']);
});

test('INTO forms the fast build declines are routed to Peggy', () => {
  // The trap exists only in the fast build. The Peggy build parses the declined forms itself.
  if (process.env.NODE_SQL_PARSER_BUILD) return;
  const trapped = runChild(FAST_BUILD, INTO_DECLINED, true);
  for (const result of trapped) assert.strictEqual(result.error, 'FastOnlyTrap');
});

// INTO neighbours MySQL 8.4 rejects with a syntax error (1064). Both builds must fail on each.
const INTO_REJECTED = [
  'SELECT id FROM users INTO @v INTO @w',
  'SELECT id INTO OUTFILE',
  'SELECT id FROM users INTO OUTFILE',
];

test('INTO neighbours MySQL rejects also fail on both builds', () => {
  const peggy = runChild(PEGGY_BUILD, INTO_REJECTED, false);
  for (const result of peggy) assert.ok(result.error !== undefined);
  const fast = runChild(FAST_BUILD, INTO_REJECTED, true);
  for (const result of fast) assert.ok(result.error !== undefined);
});


// WITH and EXPLAIN WITH forms MySQL 8.4 accepts, including a UNION or UNION ALL CTE body.
const WITH_FORMS = [
  'EXPLAIN WITH cte AS (SELECT * FROM users) SELECT * FROM cte',
  'EXPLAIN WITH cte AS (SELECT id FROM users) SELECT id FROM cte WHERE id > 1',
  'WITH RECURSIVE r AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r',
  'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r',
  'EXPLAIN WITH RECURSIVE r AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r',
  'WITH t AS (SELECT 1 UNION SELECT 2) SELECT * FROM t',
];

test('WITH forms match the Peggy AST and table and column lists', () => {
  const fast = runChild(FAST_BUILD, WITH_FORMS, true);
  const peggy = runChild(PEGGY_BUILD, WITH_FORMS, false);
  assert.deepStrictEqual(fast, peggy);
  for (const result of fast) assert.ok(result.error === undefined);
});

test('WITH recursive UNION ALL body keeps its set operator and branch order', () => {
  const [recursive] = runChild(FAST_BUILD, [WITH_FORMS[2]], true);
  const body = (recursive.ast as { with: { stmt: { ast: { set_op: string; _next: { from: { table: string }[] } } } }[] }).with[0].stmt.ast;
  assert.strictEqual(body.set_op, 'union all');
  assert.strictEqual(body._next.from[0].table, 'r');
});
