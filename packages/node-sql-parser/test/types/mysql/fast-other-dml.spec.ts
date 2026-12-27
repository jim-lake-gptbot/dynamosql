import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Step 2e proofs for the other top-level DML families on the fast path: CALL (the grammar's
// proc_func_call shapes), TABLE (the select-without-FROM node), standalone VALUES (the shared
// insert row reader, empty rows declining), and LOAD DATA (fixed clause sequence, file names as
// data only). The Peggy build is the reference for every AST compared here; rejections keep the
// same message and position, and the fast path never accepts what Peggy rejects.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

// Accept-vs-accept and throw-vs-throw with the same message and position, for both APIs.
function assertMatchesPeggy(sql: string): void {
  type Outcome = { value?: unknown, error?: unknown }
  const run = (fn: () => unknown): Outcome => {
    try { return { value: fn() } } catch (error) { return { error } }
  }
  for (const [cand, ref] of [
    [run(() => parser.astify(sql, opts)), run(() => peggy.astify(sql, opts))],
    [run(() => parser.parse(sql, opts)), run(() => peggy.parse(sql, opts))],
  ] as const) {
    if (cand.error !== undefined || ref.error !== undefined) {
      assert.deepStrictEqual(errorShape(cand.error), errorShape(ref.error), sql)
    } else {
      assert.deepStrictEqual(cand.value, ref.value, sql)
    }
  }
}

function callAst(sql: string): Record<string, unknown> {
  const ast = parser.astify(sql, opts) as Record<string, unknown>
  assert.equal(ast.type, 'call', sql)
  return ast
}

function loadAst(sql: string): Record<string, unknown> {
  const ast = parser.astify(sql, opts) as Record<string, unknown>
  assert.equal(ast.type, 'load_data', sql)
  return ast
}

test('CALL builds proc_func_call nodes: parens, dotted names, and args:null', () => {
  const named = (value: string, schema?: unknown) =>
    schema === undefined ? { name: [{ type: 'default', value }] } : { name: [{ type: 'default', value }], schema }
  const exprOf = (sql: string): Record<string, unknown> => callAst(sql).expr as Record<string, unknown>
  assert.deepStrictEqual(exprOf('CALL my_procedure()'), { type: 'function', name: named('my_procedure'), args: { type: 'expr_list', value: null } })
  assert.deepStrictEqual(exprOf('CALL my_procedure'), { type: 'function', name: named('my_procedure'), args: null })
  assert.deepStrictEqual(exprOf('CALL mydb.my_procedure()'), { type: 'function', name: named('my_procedure', { type: 'default', value: 'mydb' }), args: { type: 'expr_list', value: null } })
  assert.deepStrictEqual(exprOf('CALL schema . proc ( )'), { type: 'function', name: named('proc', { type: 'default', value: 'schema' }), args: { type: 'expr_list', value: null } })
  assert.deepStrictEqual(exprOf('CALL `quoted_proc`()'), { type: 'function', name: { name: [{ type: 'backticks_quote_string', value: 'quoted_proc' }] }, args: { type: 'expr_list', value: null } })
  assert.deepStrictEqual(exprOf('CALL `schema`.`proc`'), { type: 'function', name: { name: [{ type: 'backticks_quote_string', value: 'proc' }], schema: { type: 'backticks_quote_string', value: 'schema' } }, args: null })
  assertMatchesPeggy('CALL `a``b`()')
  assertMatchesPeggy('CALL schema.proc_name')
})

test('CALL args cover the proc_primary alternatives with identical nodes and lists', () => {
  const args = (sql: string): unknown[] =>
    ((callAst(sql).expr as Record<string, unknown>).args as Record<string, unknown>).value as unknown[]
  assertMatchesPeggy("CALL my_proc(123, -456, 3.14)")
  assertMatchesPeggy('CALL my_proc(.5, +7, 1e3, 1.0e2)')
  assertMatchesPeggy('CALL my_proc(9999999999999999999)')
  assertMatchesPeggy("CALL my_proc(NULL, TRUE, FALSE)")
  assertMatchesPeggy("CALL my_proc('string', \"double\", 'a' 'b')")
  assertMatchesPeggy("CALL my_proc(DATE '2023-01-01', TIME '12:30:00', TIMESTAMP '2023-01-01 12:30:00')")
  assertMatchesPeggy("CALL my_proc(_utf8mb4'x', _UTF8MB4'y', N'z')")
  assertMatchesPeggy("CALL my_proc(binary 'x', BINARY 'y', _binary 'z')")
  assertMatchesPeggy("CALL my_proc(0x41, X'41', b'101')")
  assertMatchesPeggy('CALL my_proc(@var1, @var2, @@session_var)')
  assertMatchesPeggy('CALL my_proc(@@global.x, @1, @\'q v\', @`bq`)')
  assertMatchesPeggy('CALL my_proc(?, ?)')
  assertMatchesPeggy('CALL my_proc(col_name, table.col_name, db.table.col_name)')
  assertMatchesPeggy('CALL my_proc(func())')
  assertMatchesPeggy('CALL my_proc(func(arg1, arg2))')
  assertMatchesPeggy('CALL my_proc(nested_func(inner_func()))')
  assertMatchesPeggy('CALL my_proc(select.x())')
  assertMatchesPeggy('CALL my_proc(select)')
  assertMatchesPeggy('CALL my_proc(IF(1,2,3), VALUES(x), GROUP_CONCAT(y))')
  assertMatchesPeggy('CALL my_proc((1 + 2), (3 * 4), (1 + 2 * 3), (4 - 5 / 6))')
  assertMatchesPeggy('CALL my_proc(((1)))')
  assertMatchesPeggy('CALL my_proc((1 || 2), (1 DIV 2), (1 MOD 2), (1 & 2), (1 ^ 2))')
  assert.deepStrictEqual(args('CALL my_proc(x COLLATE utf8_bin)'), [
    { type: 'column_ref', table: null, column: 'x', collate: { type: 'collate', keyword: 'collate', collate: { name: 'utf8_bin', symbol: null } } },
  ])
  // An empty argument list keeps value:null, not an empty array.
  assert.deepStrictEqual(((callAst('CALL f()').expr as Record<string, unknown>).args), { type: 'expr_list', value: null })
})

test('CALL keeps tableList empty and columnList to the arg column references', () => {
  const p = parser.parse('CALL my_proc(a, b.c, d.e.f)', opts) as { tableList: string[], columnList: string[] }
  assert.deepStrictEqual(p.tableList, [])
  assert.deepStrictEqual(p.columnList, ['select::null::a', 'select::b::c', 'select::d::e::f'])
})

test('CALL rejections match Peggy', () => {
  for (const sql of [
    'CALL',
    'CALL db..f()',
    'CALL f(1 > 2)',
    'CALL f(!1)',
    'CALL f(- 456)',
    'CALL f(@v COLLATE x)',
    'CALL f(? COLLATE x)',
    'CALL f((SELECT 1))',
    'CALL f(1,)',
    'CALL f(,1)',
    'CALL f(1 2)',
    'CALL f(1',
    'CALL f(1) junk',
    'CALL (1)',
    'CALL f(0b101)',
    'CALL "dq"()',
  ]) assertMatchesPeggy(sql)
})

test('TABLE is the select-without-FROM node with the select tableList', () => {
  const ast = parser.astify('TABLE mydb.users', opts) as Record<string, unknown>
  assert.deepStrictEqual(ast, {
    with: null,
    type: 'select',
    options: null,
    distinct: null,
    columns: [{ expr: { type: 'star', value: '*' }, as: null }],
    from: [{ db: 'mydb', table: 'users', as: null }],
    where: null,
    groupby: null,
    having: null,
    orderby: null,
    limit: null,
    into: { position: null },
    window: null,
    collate: null,
    locking_read: null,
  })
  const p = parser.parse('TABLE t', opts) as { tableList: string[], columnList: string[] }
  assert.deepStrictEqual(p.tableList, ['select::null::t'])
  assert.deepStrictEqual(p.columnList, [])
  assertMatchesPeggy('TABLE t')
  assertMatchesPeggy('TABLE `t`')
  assertMatchesPeggy('TABLE `d`.`t`')
})

test('TABLE rejections match Peggy', () => {
  for (const sql of [
    'TABLE',
    'TABLE t junk',
    'TABLE t ORDER BY x',
    'TABLE t LIMIT 1',
    'TABLE t, u',
    'TABLE (t)',
    'TABLE select',
    'TABLE t FOR UPDATE',
  ]) assertMatchesPeggy(sql)
})

test('standalone VALUES rows reuse the insert row reader with ROW prefix semantics', () => {
  const ast = parser.astify("VALUES ROW(1, 'a'), ROW(2, NULL)", opts) as Record<string, unknown>
  assert.deepStrictEqual(ast, {
    type: 'values',
    values: [
      { type: 'expr_list', value: [{ type: 'number', value: 1 }, { type: 'single_quote_string', value: 'a' }], prefix: 'row' },
      { type: 'expr_list', value: [{ type: 'number', value: 2 }, { type: 'null', value: null }], prefix: 'row' },
    ],
  })
  const bare = parser.astify('VALUES (1, 2)', opts) as { values: Array<{ prefix: string | null }> }
  assert.equal(bare.values[0].prefix, null)
  assert.deepStrictEqual(parser.astify('VALUE ROW(1)', opts), { type: 'values', values: [{ type: 'expr_list', value: [{ type: 'number', value: 1 }], prefix: 'row' }] })
  assertMatchesPeggy("VALUES ROW(1, 'a'), ROW(2, NULL)")
  assertMatchesPeggy('VALUES (1), (2)')
  assertMatchesPeggy('VALUE (1)')
  assertMatchesPeggy('VALUES ROW(col_a, tbl_b.col_c)')
  assertMatchesPeggy('VALUES ROW(t.a, b)')
  assertMatchesPeggy('VALUES ROW((SELECT c FROM t))')
  assertMatchesPeggy("VALUES ROW(1, DEFAULT, ?, X'41')")
  const p = parser.parse('VALUES ROW(t.a)', opts) as { tableList: string[], columnList: string[] }
  assert.deepStrictEqual(p.tableList, [])
  assert.deepStrictEqual(p.columnList, ['select::t::a'])
})

test('standalone VALUES rejects empty rows and junk; Peggy throws the same', () => {
  for (const sql of [
    'VALUES ROW()',
    'VALUES ROW(1), ROW()',
    'VALUES ()',
    'VALUES',
    'VALUES ROW(1) junk',
    'VALUES ROW(1) ,',
    'VALUES ROW(1,)',
    'VALUES (1) (2)',
    'VALUES ROW(a := 1)',
  ]) assertMatchesPeggy(sql)
})

test('LOAD DATA core clause nodes match the grammar action', () => {
  const ast = loadAst("LOAD DATA INFILE '/tmp/data.csv' INTO TABLE users")
  assert.deepStrictEqual(ast, {
    type: 'load_data',
    mode: null,
    local: null,
    file: { type: 'single_quote_string', value: '/tmp/data.csv' },
    replace_ignore: null,
    table: { db: null, table: 'users' },
    partition: null,
    character_set: null,
    fields: null,
    lines: null,
    ignore: null,
    column: null,
    set: null,
  })
  const p = parser.parse("LOAD DATA INFILE '/tmp/x' INTO TABLE mydb.users", opts) as { tableList: string[] }
  assert.deepStrictEqual(p.tableList, [])
  assertMatchesPeggy("LOAD DATA INFILE '/tmp/data.csv' INTO TABLE users")
  assertMatchesPeggy("LOAD DATA INFILE '/tmp/data.csv' INTO TABLE mydb.users")
  assertMatchesPeggy('LOAD DATA INFILE `a.csv` INTO TABLE t')
  assertMatchesPeggy('LOAD DATA INFILE "a b.csv" INTO TABLE t')
  assertMatchesPeggy('LOAD DATA INFILE rawname INTO TABLE t')
  assertMatchesPeggy("LOAD DATA INFILE '/tmp/x' REPLACE INTO TABLE t")
  assertMatchesPeggy("LOAD DATA INFILE '/tmp/x' INSERT INTO TABLE t")
  assertMatchesPeggy("LOAD DATA INFILE '/tmp/x' INTO TABLE `users`")
})

test('LOAD DATA mode, local and partition keep the typed keyword text', () => {
  assert.equal(loadAst("LOAD DATA LOW_PRIORITY INFILE 'x' INTO TABLE t").mode, 'LOW_PRIORITY')
  assert.equal(loadAst("LOAD DATA low_priority INFILE 'x' INTO TABLE t").mode, 'low_priority')
  assert.equal(loadAst("LOAD DATA CONCURRENT INFILE 'x' INTO TABLE t").mode, 'CONCURRENT')
  assert.equal(loadAst("LOAD DATA LOCAL INFILE 'x' INTO TABLE t").local, 'LOCAL')
  assertMatchesPeggy("LOAD DATA LOW_PRIORITY LOCAL INFILE 'x' INTO TABLE t")
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE users PARTITION (p0, p1)").partition, ['p0', 'p1'])
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE users PARTITION (`p0`, p1)")
})

test('LOAD DATA file text is raw data: escapes and quotes are never decoded', () => {
  const single = loadAst("LOAD DATA INFILE '/tmp/\\n.csv' INTO TABLE t")
  assert.deepStrictEqual(single.file, { type: 'single_quote_string', value: '/tmp/\\n.csv' })
  // A doubled quote inside the path is not a raw single_quoted_ident: Peggy rejects it and the
  // fast path falls back with the same error.
  assertMatchesPeggy("LOAD DATA INFILE 'a''b' INTO TABLE t")
})

test('LOAD DATA CHARACTER SET is the grammar keyword array with per-character whitespace', () => {
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t CHARACTER SET utf8mb4").character_set,
    ['CHARACTER SET', [' '], { type: 'default', value: 'utf8mb4' }])
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t CHARACTER SET  utf8").character_set,
    ['CHARACTER SET', [' ', ' '], { type: 'default', value: 'utf8' }])
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t CHARACTER SET 'utf8mb4'")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t CHARACTER SET `utf8`")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t CHARACTER SET BINARY")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t CHARACTER SET DEFAULT")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t CHARACTER  SET utf8")
})

test('LOAD DATA FIELDS/COLUMNS clause mirrors the grammar shapes', () => {
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t FIELDS TERMINATED BY ','").fields, {
    keyword: 'FIELDS',
    terminated: { type: 'single_quote_string', value: ',', prefix: 'TERMINATED BY' },
    enclosed: null,
    escaped: null,
  })
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t COLUMNS").fields, {
    keyword: 'COLUMNS', terminated: null, enclosed: null, escaped: null,
  })
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FIELDS TERMINATED BY ',' ENCLOSED BY '\"' ESCAPED BY '\\\\'")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FIELDS OPTIONALLY ENCLOSED BY '\"'")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FIELDS ENCLOSED BY '\"'")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FIELDS ESCAPED BY '\\\\'")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t COLUMNS TERMINATED BY x")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FIELDS TERMINATED BY ''")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FIELDS TERMINATED BY `|`")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FIELDS TERMINATED BY SELECT")
})

test('LOAD DATA LINES clause and the twice-specified decline', () => {
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t LINES").lines, { keyword: 'LINES' })
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t LINES TERMINATED BY '\\n'").lines, {
    keyword: 'LINES',
    terminated: { type: 'single_quote_string', value: '\\n', prefix: 'TERMINATED BY' },
  })
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t LINES STARTING BY 'xxx' TERMINATED BY '\\\\n'").lines, {
    keyword: 'LINES',
    starting: { type: 'single_quote_string', value: 'xxx', prefix: 'STARTING BY' },
    terminated: { type: 'single_quote_string', value: '\\\\n', prefix: 'TERMINATED BY' },
  })
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t LINES TERMINATED BY 'a' STARTING BY 'b'")
  // Both repeat forms (Peggy's thrown error and the plain clause failure) match.
  for (const sql of [
    "LOAD DATA INFILE 'x' INTO TABLE t LINES TERMINATED BY 'a' TERMINATED BY 'b'",
    "LOAD DATA INFILE 'x' INTO TABLE t LINES STARTING BY 'a' STARTING BY 'b'",
  ]) assertMatchesPeggy(sql)
})

test('LOAD DATA IGNORE keeps the count node and the typed suffix keyword', () => {
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t IGNORE 1 LINES").ignore,
    { count: { type: 'number', value: 1 }, suffix: 'LINES' })
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t IGNORE 2 ROWS").ignore,
    { count: { type: 'number', value: 2 }, suffix: 'ROWS' })
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t ignore 1 lines")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t IGNORE 1.5 LINES")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t IGNORE 1")
})

test('LOAD DATA column clause: parenthesized list, bare items, wildcards', () => {
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t (id, name)").column, [{
    expr: {
      type: 'expr_list',
      value: [
        { type: 'column_ref', table: null, column: 'id', collate: null },
        { type: 'column_ref', table: null, column: 'name', collate: null },
      ],
      parentheses: true,
    },
    as: null,
  }])
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t *").column,
    [{ expr: { type: 'column_ref', table: null, column: '*' }, as: null }])
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t ALL").column,
    [{ expr: { type: 'column_ref', table: null, column: '*' }, as: null }])
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (id, name, @tmp, col2 = 3)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (@a, @b)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (@a := 1)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t a := 1")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t id, name")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t id name")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t FORMAT JSON")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t t.*")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE db.t db.t.*")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (a OR b)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (a, 1 > 2)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (id COLLATE x)")
  const p = parser.parse("LOAD DATA INFILE 'x' INTO TABLE t (id, name, @tmp)", opts) as { columnList: string[] }
  assert.deepStrictEqual(p.columnList, ['select::null::id', 'select::null::name'])
})

test('LOAD DATA SET items carry the grammar column/value/table shape', () => {
  assert.deepStrictEqual(loadAst("LOAD DATA INFILE 'x' INTO TABLE t SET status = 'active'").set,
    [{ column: 'status', value: { type: 'single_quote_string', value: 'active' }, table: null }])
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (id) SET t.col = 1")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (id) SET d.t.col = 1")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (id) SET x = VALUES(y)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (id) SET x = a + 1, y = b")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t (id, name) SET col1 = col1 + 2, col2 = IF(col2 IS NULL, 0, col2)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t SET a = (SELECT c FROM t2 AS x)")
  assertMatchesPeggy("LOAD DATA INFILE 'x' INTO TABLE t SET x = CASE WHEN a THEN 1 ELSE 2 END")
})

test('LOAD DATA full clause stack matches Peggy', () => {
  const sql = "LOAD DATA LOCAL INFILE '/tmp/full.csv' REPLACE INTO TABLE `db`.`users` PARTITION (p0, p1) " +
    "CHARACTER SET utf8mb4 FIELDS TERMINATED BY ',' OPTIONALLY ENCLOSED BY '\"' ESCAPED BY '\\\\' " +
    "LINES STARTING BY 'row:' TERMINATED BY '\\n' IGNORE 2 LINES (id, name, email) SET status = 'active', updated = NOW()"
  assertMatchesPeggy(sql)
  const full = loadAst(sql)
  assert.equal(full.local, 'LOCAL')
  assert.equal(full.replace_ignore, 'replace')
  assert.deepStrictEqual(full.table, { db: 'db', table: 'users' })
})

test('LOAD DATA rejections match Peggy', () => {
  for (const sql of [
    'LOAD DATA INFILE INTO TABLE users',
    'LOAD DATA users',
    "LOAD DATA INFILE 'x' IGNORE INTO TABLE users",
    "LOAD DATA INFILE 'x' LOCAL INTO TABLE users",
    "LOAD DATA INFILE 'x' REPLACE IGNORE INTO TABLE users",
    "LOAD DATA INFILE 'x' INTO users",
    "LOAD DATA INFILE 'x' INTO TABLE",
    "LOAD DATA INFILE 'x' INTO TABLE users INTO TABLE y",
    "LOAD DATA INFILE 'x INTO TABLE users",
    "LOAD DATA INFILE 'x' INTO TABLE users SET",
    "LOAD DATA INFILE 'x' INTO TABLE users SET = 1",
    "LOAD DATA INFILE 'x' INTO TABLE users PARTITION ()",
    "LOAD DATA INFILE 'x' INTO TABLE users (ALL)",
    "LOAD DATA INFILE 'x' INTO TABLE users (*)",
    "LOAD DATA INFILE 'x' INTO TABLE users (id, t.*)",
    "LOAD DATA INFILE 'x' INTO TABLE users CHARACTER VARYING SET utf8",
    "LOAD DATA INFILE 'x' INTO TABLE users LINES TERMINATED BY 'a' IGNORE 1 LINES FIELDS TERMINATED BY ','",
    "LOAD DATA INFILE 'x' INTO TABLE users (id, name) IGNORE 1 LINES",
    "LOAD DATA INFILE 'x' INTO TABLE users FIELDS TERMINATED x",
    "LOAD DATA INFILE 'x' INTO TABLE users FIELDS OPTIONALLY ESCAPED BY 'a'",
    "LOAD DATA INFILE '/tmp/''x' INTO TABLE t",
  ]) assertMatchesPeggy(sql)
})

test('terminated statements wrap the ast in an array like every other family', () => {
  assertMatchesPeggy('CALL my_proc();')
  assertMatchesPeggy('TABLE t;')
  assertMatchesPeggy("VALUES ROW(1, 'a'), ROW(2, NULL);")
  assertMatchesPeggy("LOAD DATA INFILE '/tmp/data.csv' INTO TABLE users;")
})
