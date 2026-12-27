import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Parser } from './parser-loader.mjs';
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs';

// Wave 2b node-shape pins for the INSERT/REPLACE family: PARTITION clauses (partition key
// contents, quoted-name rules), VALUE (singular), ROW(...) row prefixes (always lowercased), and
// the `AS alias` row alias after the SET list. Every expected value below is pinned against the
// reference Peggy build on both APIs, and every accepted form is proven native under
// MYSQL_FAST_ONLY_TRAP=1 in a subprocess.

const opts = { database: 'MySQL' };
const parser = new Parser();
const peggy = new PeggyParser();

type Node = Record<string, unknown>;

function bothAstify(label: string, sql: string): Node {
  const cand = parser.astify(sql, opts) as Node;
  const ref = peggy.astify(sql, opts) as Node;
  assert.deepStrictEqual(cand, ref, `${label}: ${sql}`);
  return cand;
}

function bothParse(label: string, sql: string): { tableList: string[], columnList: string[], ast: Node } {
  const cand = parser.parse(sql, opts) as { tableList: string[], columnList: string[], ast: Node };
  const ref = peggy.parse(sql, opts) as { tableList: string[], columnList: string[], ast: Node };
  assert.deepStrictEqual(cand, ref, `${label}: ${sql}`);
  return cand;
}

test('INSERT/REPLACE PARTITION fills the partition key exactly as Peggy does', () => {
  const rows: Array<[string, string[]]> = [
    ['INSERT INTO t PARTITION (p0) VALUES (1)', ['p0']],
    ['INSERT INTO t PARTITION (p0, p1) (id) VALUES (1)', ['p0', 'p1']],
    ['INSERT INTO t PARTITION (P0, `p1`) VALUES (1, 2)', ['P0', 'p1']],
    ['INSERT INTO t PARTITION (`p0``x`) VALUES (1)', ['p0``x']],
    ['INSERT INTO `t` PARTITION(`p0`) VALUES (1)', ['p0']],
    ['INSERT INTO t /*c*/ PARTITION /*c*/ ( /*c*/ p0 /*c*/ ) VALUES (1)', ['p0']],
    ['REPLACE INTO users PARTITION (p0, p1) VALUES (1, "John", 30)', ['p0', 'p1']],
    ['REPLACE INTO mydb.users PARTITION (p0) VALUES (1)', ['p0']],
  ];
  for (const [sql, expected] of rows) {
    assert.deepStrictEqual(bothAstify('partition', sql).partition, expected, sql);
    bothParse('partition', sql);
  }
  // Absent clause keeps null on every insert form.
  for (const sql of ['INSERT INTO t VALUES (1)', 'INSERT INTO t SET a = 1', 'REPLACE INTO t (a) VALUES (1)']) {
    assert.strictEqual(bothAstify('no partition', sql).partition, null, sql);
  }
  // The clause also flows to the SET and SELECT forms.
  assert.deepStrictEqual(bothAstify('partition-set', 'INSERT INTO users PARTITION (p0) SET name = "John"').partition, ['p0']);
  assert.deepStrictEqual(bothAstify('partition-select', 'INSERT INTO users PARTITION (p0) SELECT * FROM temp_users').partition, ['p0']);
  assert.deepStrictEqual(bothAstify('partition-replace-select', 'REPLACE INTO t PARTITION (p0) SELECT id FROM u').partition, ['p0']);
});

test('VALUE (singular) emits the identical values node as VALUES', () => {
  const same = (valueSql: string, valuesSql: string): void => {
    const viaValue = bothAstify('VALUE', valueSql) as { values: unknown };
    const viaValues = bothAstify('VALUES', valuesSql) as { values: unknown };
    assert.deepStrictEqual(viaValue.values, viaValues.values, `${valueSql} vs ${valuesSql}`);
    bothParse('VALUE', valueSql);
  };
  same('INSERT INTO t VALUE (1)', 'INSERT INTO t VALUES (1)');
  same('INSERT INTO t (a) VALUE (1)', 'INSERT INTO t (a) VALUES (1)');
  same('INSERT INTO t VALUE (1), (2)', 'INSERT INTO t VALUES (1), (2)');
  same('INSERT INTO t VALUE (1) ON DUPLICATE KEY UPDATE a = 2', 'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2');
  same('REPLACE INTO t VALUE (1)', 'REPLACE INTO t VALUES (1)');
  // VALUE is a whole word: VALUES never matches it and vice versa.
  bothAstify('VALUES-word', 'INSERT INTO t VALUES (1)');
});

test('ROW(...) rows keep the lowercased row prefix; plain rows keep null', () => {
  const ast = bothAstify('row', 'INSERT INTO users VALUES ROW(1, "John")') as {
    values: { values: Array<{ type: string, value: unknown[], prefix: unknown }> },
  };
  assert.strictEqual(ast.values.values[0].type, 'expr_list');
  assert.strictEqual(ast.values.values[0].prefix, 'row');
  // Every input spelling lowercases to `row`; a row without ROW keeps prefix null.
  for (const [sql, prefixes] of [
    ['INSERT INTO t VALUES row(1), RoW(2), ROW(3), (4)', ['row', 'row', 'row', null]],
    ['INSERT INTO t VALUES ROW(), ROW (), ()', ['row', 'row', null]],
  ] as Array<[string, Array<string | null>]>) {
    const rows = (bothAstify('row-prefix', sql) as { values: { values: Array<{ prefix: unknown, value: unknown[] }> } }).values.values;
    assert.deepStrictEqual(rows.map(r => r.prefix), prefixes, sql);
    bothParse('row-prefix', sql);
  }
  const empty = (bothAstify('row-empty', 'INSERT INTO t VALUES ROW()') as { values: { values: Array<{ value: unknown[] }> } }).values.values[0];
  assert.deepStrictEqual(empty.value, []);
  // ROW rides the combinations: partition, VALUE, aliases, ODKU, REPLACE.
  for (const sql of [
    'INSERT INTO t PARTITION (p0) VALUES ROW(1) AS new (c) ON DUPLICATE KEY UPDATE a = new.c',
    'INSERT INTO t VALUE ROW(1)',
    'INSERT INTO t VALUES ROW(1) ON DUPLICATE KEY UPDATE a = 2',
    'REPLACE INTO t VALUES ROW(1)',
    'REPLACE t VALUE ROW(1), ROW()',
  ]) bothParse('row-combined', sql);
});

test('the SET form takes AS alias + ODKU with the VALUES-path node shapes', () => {
  const sql = 'INSERT INTO t SET a = 1 AS new ON DUPLICATE KEY UPDATE a = new.a';
  const ast = bothAstify('set-alias', sql) as {
    set: unknown[];
    on_duplicate_update: { keyword: string, row_alias: { name: string, columns: string[] | null }, set: unknown[] };
  };
  assert.strictEqual(ast.on_duplicate_update.keyword, 'on duplicate key update');
  assert.deepStrictEqual(ast.on_duplicate_update.row_alias, { name: 'new', columns: null });
  const parsed = bothParse('set-alias', sql);
  assert.deepStrictEqual(parsed.tableList, ['insert::null::t']);
  assert.deepStrictEqual(parsed.columnList, ['select::new::a', 'insert::t::(.*)']);
  // Alias with a column list and refs through it.
  const withCols = 'INSERT INTO t SET a = 1 AS new (x) ON DUPLICATE KEY UPDATE a = new.x';
  const alias = (bothAstify('set-alias-cols', withCols) as {
    on_duplicate_update: { row_alias: { name: string, columns: string[] | null } },
  }).on_duplicate_update.row_alias;
  assert.deepStrictEqual(alias, { name: 'new', columns: ['x'] });
  assert.deepStrictEqual(bothParse('set-alias-cols', withCols).columnList, ['select::new::x', 'insert::t::(.*)']);
  // PARTITION + SET alias + qualified refs together.
  bothParse('set-alias-partition', 'INSERT INTO t PARTITION (p0) SET a = 1 AS new ON DUPLICATE KEY UPDATE a = new.a');
});

test('rejections: bad partitions, alias without ODKU, REPLACE ODKU/alias, width mismatches', () => {
  const rejected = [
    'INSERT INTO t PARTITION () VALUES (1)',
    'INSERT INTO t PARTITION (p0,) VALUES (1)',
    'INSERT INTO t PARTITION (p0 p1) VALUES (1)',
    'INSERT INTO t PARTITION (db.p0) VALUES (1)',
    'INSERT INTO t PARTITION ("p0") VALUES (1)',
    'INSERT INTO t (a) PARTITION (p0) VALUES (1)',
    'INSERT INTO t PARTITION (p0) PARTITION (p1) VALUES (1)',
    'REPLACE INTO t PARTITION (p0) (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2',
    'REPLACE INTO t PARTITION (p0) (a) VALUES (1) AS new ON DUPLICATE KEY UPDATE a = 2',
    'INSERT INTO t SET a = 1 AS new',
    'REPLACE INTO t SET a = 1 AS new ON DUPLICATE KEY UPDATE a = 1',
    'INSERT INTO t VALUE',
    'INSERT INTO t VALUE (1) SELECT 1',
    'VALUES ROW()',
    'VALUES ROW(1), ROW()',
    'INSERT INTO t VALUES ROW ROW(1)',
    'INSERT INTO t (a) VALUES ROW()',
    'INSERT INTO t PARTITION (p0) (a) VALUES ROW(1, 2)',
  ];
  for (const sql of rejected) {
    for (const api of ['astify', 'parse'] as const) {
      const run = (fn: () => unknown): { error?: unknown } => {
        try { fn(); return {} } catch (error) { return { error } }
      };
      const shape = (r: { error?: unknown }): { thrown: boolean, message: string | null, pos: number | null } => {
        const e = r.error as { message?: string, location?: { start?: { offset?: number } } } | undefined;
        return { thrown: e !== undefined, message: e?.message ?? null, pos: e?.location?.start?.offset ?? null };
      };
      assert.deepStrictEqual(
        shape(run(() => (parser as unknown as Record<string, (s: string, o: unknown) => unknown>)[api](sql, opts))),
        shape(run(() => (peggy as unknown as Record<string, (s: string, o: unknown) => unknown>)[api](sql, opts))),
        `${api}: ${sql}`,
      );
    }
  }
});

test('every wave 2b form stays native under MYSQL_FAST_ONLY_TRAP=1', () => {
  const native = [
    'INSERT INTO t PARTITION (p0) VALUES (1)',
    'INSERT INTO t PARTITION (`p0`, p1) (a, b) VALUES ROW(1, 2), (3, 4)',
    'INSERT INTO users PARTITION (p0) SET name = "John"',
    'INSERT INTO users PARTITION (p0) SELECT * FROM temp_users',
    'REPLACE INTO users PARTITION (p0) (id, name) VALUES (1, "John")',
    'REPLACE INTO t PARTITION (`p0`) VALUE ROW(1), ROW()',
    'INSERT INTO t VALUE (1), ROW(2)',
    'INSERT INTO t VALUES ROW(1),(2) AS r ON DUPLICATE KEY UPDATE a = r.a+1',
    'INSERT INTO t SET a = 1, b = 2 AS r ON DUPLICATE KEY UPDATE a = r.a + VALUES(b)',
    'INSERT INTO db.t PARTITION (p0) SET a = 1 AS n ON DUPLICATE KEY UPDATE a = n.a',
  ];
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(native)}) { p.astify(sql, { database: 'MySQL' }); p.parse(sql, { database: 'MySQL' }); }
    console.log('fast-ok');
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.match(out, /fast-ok/);
});
