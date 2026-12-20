import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Numeric, boolean-style and quoted table options after a CREATE TABLE body. The Peggy build is the
// reference for deep equality. The hand-written expectations come from the MySQL 8.4 syntax.

const opts = { database: 'MySQL' }

function tableOptions(sql: string): Record<string, unknown>[] {
  const ast = new Parser().astify(sql, opts) as unknown as { table_options: Record<string, unknown>[] }
  return ast.table_options
}

// Each form is accepted by MySQL 8.4 and must match Peggy exactly, including tableList and columnList.
const SAME_AS_PEGGY = [
  'CREATE TABLE users (id INT) AVG_ROW_LENGTH = 1000',
  'CREATE TABLE users (id INT) KEY_BLOCK_SIZE = 8',
  'CREATE TABLE users (id INT) MAX_ROWS = 1000000',
  'CREATE TABLE users (id INT) MIN_ROWS 10',
  'CREATE TABLE users (id INT) CHECKSUM = 1',
  'CREATE TABLE users (id INT) CHECKSUM = 0',
  'CREATE TABLE users (id INT) DELAY_KEY_WRITE = 1',
  'CREATE TABLE users (id INT) DELAY_KEY_WRITE = 0',
  "CREATE TABLE users (id INT) COMPRESSION = 'ZLIB'",
  "CREATE TABLE users (id INT) COMPRESSION = 'LZ4'",
  "CREATE TABLE users (id INT) COMPRESSION = 'NONE'",
  "CREATE TABLE users (id INT) CONNECTION = 'mysql://server'",
  'CREATE TABLE users (id INT) STATS_SAMPLE_PAGES = 10',
  "CREATE TABLE users (id INT) SECONDARY_ENGINE_ATTRIBUTE = '{}'",
  'CREATE TABLE t (id INT) MAX_ROWS = 1000 MIN_ROWS = 10 CHECKSUM = 1 DELAY_KEY_WRITE = 0',
  'CREATE TABLE t (id INT) KEY_BLOCK_SIZE = 8 CHECKSUM = 1 AUTO_INCREMENT = 5',
  'CREATE TABLE t (id INT) COMMENT = \'x\' STATS_SAMPLE_PAGES = 10',
  'CREATE TABLE t (id INT) CHARSET = utf8mb4 AVG_ROW_LENGTH = 1000',
  'Create Table T (Id Int) Avg_Row_Length = 1000 CHECKSUM = 1',
  'create table `Orders` (`Id` int) max_rows = 500',
  'ALTER TABLE t CHARACTER SET = "utf8mb4"',
  "ALTER TABLE t COLLATE = 'utf8mb4_bin'",
]

test('new table options match Peggy exactly', () => {
  for (const sql of SAME_AS_PEGGY) {
    const fast = new Parser().astify(sql, opts)
    const peggy = new PeggyParser().astify(sql, opts)
    assert.deepStrictEqual(fast, peggy, sql)
  }
})

test('new table options parse and columnList match Peggy', () => {
  for (const sql of SAME_AS_PEGGY) {
    const fast = new Parser().parse(sql, opts)
    const peggy = new PeggyParser().parse(sql, opts)
    assert.deepStrictEqual(fast.tableList, peggy.tableList, sql)
    assert.deepStrictEqual(fast.columnList, peggy.columnList, sql)
  }
})

test('numeric options keep their keyword, symbol and number value', () => {
  assert.deepStrictEqual(tableOptions('CREATE TABLE users (id INT) AVG_ROW_LENGTH = 1000'), [
    { keyword: 'avg_row_length', symbol: '=', value: 1000 },
  ])
  assert.deepStrictEqual(tableOptions('CREATE TABLE users (id INT) MIN_ROWS 10'), [
    { keyword: 'min_rows', symbol: null, value: 10 },
  ])
})

test('CHECKSUM and DELAY_KEY_WRITE keep the digit as a string', () => {
  assert.deepStrictEqual(tableOptions('CREATE TABLE users (id INT) CHECKSUM = 1'), [
    { keyword: 'checksum', symbol: '=', value: '1' },
  ])
  assert.deepStrictEqual(tableOptions('CREATE TABLE users (id INT) DELAY_KEY_WRITE = 0'), [
    { keyword: 'delay_key_write', symbol: '=', value: '0' },
  ])
})

test('quoted options keep their quotes in the value', () => {
  assert.deepStrictEqual(tableOptions("CREATE TABLE users (id INT) COMPRESSION = 'LZ4'"), [
    { keyword: 'compression', symbol: '=', value: "'LZ4'" },
  ])
  assert.deepStrictEqual(tableOptions("CREATE TABLE users (id INT) CONNECTION = 'mysql://server'"), [
    { keyword: 'connection', symbol: '=', value: "'mysql://server'" },
  ])
})

test('several options after the body keep their order', () => {
  const options = tableOptions('CREATE TABLE t (id INT) MAX_ROWS = 1000 MIN_ROWS = 10 CHECKSUM = 1 DELAY_KEY_WRITE = 0')
  assert.deepStrictEqual(
    options.map((o) => o.keyword),
    ['max_rows', 'min_rows', 'checksum', 'delay_key_write'],
  )
})

// The fast path declines these forms, so Peggy handles them. Peggy accepts them and MySQL 8.4 accepts
// them too, so the output must match Peggy exactly.
test('forms the fast path declines still match Peggy', () => {
  const sqls = [
    "CREATE TABLE t (id INT) COMPRESSION = 'lz4'",
    'CREATE TABLE t (id INT) AVG_ROW_LENGTH = 01',
  ]
  for (const sql of sqls) {
    assert.deepStrictEqual(new Parser().astify(sql, opts), new PeggyParser().astify(sql, opts), sql)
  }
})


// Each of these is rejected by MySQL 8.4 (ERROR 1064, or ERROR 1031 for an unknown storage option).
// Both parsers must reject them.
const MYSQL_REJECTED = [
  'CREATE TABLE t (id INT) AVG_ROW_LENGTH =',
  'CREATE TABLE t (id INT) CHECKSUM = 1,,',
  'CREATE TABLE t (id INT) MAX_ROWS = 1000 BOGUS = 1',
  'CREATE TABLE t (id INT) COMPRESSION = ZLIB',
  "CREATE TABLE t (id INT) CHECKSUM = 'x'",
]

test('new table option forms that MySQL 8.4 rejects are errors', () => {
  for (const sql of MYSQL_REJECTED) {
    assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
    assert.throws(() => new PeggyParser().astify(sql, opts), undefined, sql)
  }
})

test('trailing semicolon and reuse after a failure match Peggy', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('CREATE TABLE t (id INT) MAX_ROWS = 1000 BOGUS = 1', opts))
  const sql = 'CREATE TABLE t (id INT) MAX_ROWS = 1000;'
  assert.deepStrictEqual(parser.astify(sql, opts), new PeggyParser().astify(sql, opts))
})

test('sqlify output reparses to the same AST', () => {
  const parser = new Parser()
  const sql = "CREATE TABLE t (id INT) AVG_ROW_LENGTH = 1000 CHECKSUM = 1 COMPRESSION = 'ZLIB' CONNECTION = 'mysql://server'"
  const ast = parser.astify(sql, opts)
  const copy = parser.sqlify(ast, opts)
  assert.deepStrictEqual(parser.astify(copy, opts), ast, copy)
})

// These run with MYSQL_FAST_ONLY_TRAP=1 in a child process, so a Peggy fallback throws and fails.
test('new table options stay on the fast path', () => {
  const sqls = [
    'CREATE TABLE users (id INT) AVG_ROW_LENGTH = 1000',
    'CREATE TABLE users (id INT) MIN_ROWS 10',
    'CREATE TABLE users (id INT) CHECKSUM = 1',
    "CREATE TABLE users (id INT) COMPRESSION = 'ZLIB'",
    "CREATE TABLE users (id INT) CONNECTION = 'mysql://server'",
    'CREATE TABLE t (id INT) MAX_ROWS = 1000 MIN_ROWS = 10 CHECKSUM = 1 DELAY_KEY_WRITE = 0',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(sqls)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

// ALTER TABLE actions that MySQL 8.4 accepts (checked against the server). Each must match Peggy exactly.
const ALTER_SAME_AS_PEGGY = [
  'ALTER TABLE t AUTO_INCREMENT 1000',
  "ALTER TABLE t COMMENT 'x'",
  'ALTER TABLE tp ANALYZE PARTITION p0, p1',
  'ALTER TABLE tp CHECK PARTITION p0',
  'ALTER TABLE tp TRUNCATE PARTITION p0',
  'ALTER TABLE t ENABLE KEYS',
  'ALTER TABLE t DISABLE KEYS',
  'ALTER TABLE t FORCE',
  'ALTER TABLE t ALTER CHECK chk_age ENFORCED',
  'ALTER TABLE t ALTER CONSTRAINT chk_age NOT ENFORCED',
  'ALTER TABLE t ALTER COLUMN a DROP DEFAULT',
  'ALTER TABLE t ALTER COLUMN a SET VISIBLE',
  'ALTER TABLE t ALTER COLUMN a SET INVISIBLE',
  'ALTER TABLE t ALTER COLUMN a SET DEFAULT (5)',
  'ALTER TABLE t ALTER COLUMN a SET DEFAULT 5',
]

test('ALTER actions match Peggy exactly', () => {
  for (const sql of ALTER_SAME_AS_PEGGY) {
    assert.deepStrictEqual(new Parser().astify(sql, opts), new PeggyParser().astify(sql, opts), sql)
    assert.deepStrictEqual(new Parser().parse(sql, opts).tableList, new PeggyParser().parse(sql, opts).tableList, sql)
    assert.deepStrictEqual(new Parser().parse(sql, opts).columnList, new PeggyParser().parse(sql, opts).columnList, sql)
  }
})

function alterExpr(sql: string): Record<string, unknown>[] {
  const ast = new Parser().astify(sql, opts) as unknown as { expr: Record<string, unknown>[] }
  return ast.expr
}

test('ALTER action values match the MySQL syntax', () => {
  assert.deepStrictEqual(alterExpr('ALTER TABLE t ENABLE KEYS'), [{ action: 'enable', resource: 'keys', type: 'alter' }])
  assert.deepStrictEqual(alterExpr('ALTER TABLE t DISABLE KEYS'), [{ action: 'disable', resource: 'keys', type: 'alter' }])
  assert.deepStrictEqual(alterExpr('ALTER TABLE t FORCE'), [{ action: 'force', resource: 'force', type: 'alter' }])
  assert.deepStrictEqual(alterExpr('ALTER TABLE t ALTER CHECK chk_age ENFORCED'), [
    { action: 'alter', constraint: 'chk_age', keyword: 'check', enforced: 'enforced', resource: 'constraint', type: 'alter' },
  ])
  assert.deepStrictEqual(alterExpr('ALTER TABLE t ALTER COLUMN a SET INVISIBLE'), [
    {
      action: 'set visibility',
      column: { type: 'column_ref', table: null, column: 'a', collate: null },
      keyword: 'column',
      resource: 'column',
      type: 'alter',
      visibility: 'INVISIBLE',
    },
  ])
  assert.deepStrictEqual(alterExpr('ALTER TABLE tp ANALYZE PARTITION p0, p1')[0].partitions, [
    { expr: { type: 'column_ref', table: null, column: 'p0', collate: null }, as: null },
    { expr: { type: 'column_ref', table: null, column: 'p1', collate: null }, as: null },
  ])
})

// ALTER forms MySQL 8.4 rejects. Both parsers must throw.
const ALTER_MYSQL_REJECTED = [
  'ALTER TABLE t ENABLE',
  'ALTER TABLE t DISABLE',
  'ALTER TABLE tp ANALYZE PARTITION',
]

test('ALTER forms that MySQL 8.4 rejects are errors', () => {
  for (const sql of ALTER_MYSQL_REJECTED) {
    assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
    assert.throws(() => new PeggyParser().astify(sql, opts), undefined, sql)
  }
})

// ANALYZE PARTITION ALL is accepted by MySQL, but Peggy emits a `*` column for it. The fast path declines,
// so it must still match Peggy exactly.
test('ANALYZE PARTITION ALL still matches Peggy', () => {
  const sql = 'ALTER TABLE tp ANALYZE PARTITION ALL'
  assert.deepStrictEqual(new Parser().astify(sql, opts), new PeggyParser().astify(sql, opts), sql)
})

test('ALTER actions stay on the fast path', () => {
  const sqls = [
    'ALTER TABLE t AUTO_INCREMENT 1000',
    "ALTER TABLE t COMMENT 'x'",
    'ALTER TABLE tp ANALYZE PARTITION p0, p1',
    'ALTER TABLE tp CHECK PARTITION p0',
    'ALTER TABLE tp TRUNCATE PARTITION p0',
    'ALTER TABLE t ENABLE KEYS',
    'ALTER TABLE t DISABLE KEYS',
    'ALTER TABLE t FORCE',
    'ALTER TABLE t ALTER CHECK chk_age ENFORCED',
    'ALTER TABLE t ALTER CONSTRAINT chk_age NOT ENFORCED',
    'ALTER TABLE t ALTER COLUMN a DROP DEFAULT',
    'ALTER TABLE t ALTER COLUMN a SET VISIBLE',
    'ALTER TABLE t ALTER COLUMN a SET INVISIBLE',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(sqls)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

// Column options MySQL 8.4 accepts (checked against the server). Each must match Peggy exactly.
const COLUMN_SAME_AS_PEGGY = [
  'CREATE TABLE t (id INT KEY)',
  'CREATE TABLE t (id INT KEY KEY)',
  'CREATE TABLE t (id INT COLUMN_FORMAT FIXED)',
  'CREATE TABLE t (id INT COLUMN_FORMAT DYNAMIC)',
  'CREATE TABLE t (id INT COLUMN_FORMAT DEFAULT)',
  'CREATE TABLE t (id INT column_format dynamic)',
  'CREATE TABLE t (data VARCHAR(50) STORAGE MEMORY)',
  'CREATE TABLE t (id INT storage disk)',
]

test('column options match Peggy exactly', () => {
  for (const sql of COLUMN_SAME_AS_PEGGY) {
    assert.deepStrictEqual(new Parser().astify(sql, opts), new PeggyParser().astify(sql, opts), sql)
    assert.deepStrictEqual(new Parser().parse(sql, opts).columnList, new PeggyParser().parse(sql, opts).columnList, sql)
  }
})

test('column option values keep the lowercase keyword', () => {
  const ast = new Parser().astify('CREATE TABLE t (id INT COLUMN_FORMAT FIXED, data VARCHAR(50) STORAGE DISK)', opts) as unknown as {
    create_definitions: Record<string, unknown>[]
  }
  assert.deepStrictEqual(ast.create_definitions[0].column_format, { type: 'column_format', value: 'fixed' })
  assert.deepStrictEqual(ast.create_definitions[1].storage, { type: 'storage', value: 'disk' })
  const key = new Parser().astify('CREATE TABLE t (id INT KEY)', opts) as unknown as { create_definitions: Record<string, unknown>[] }
  assert.strictEqual(key.create_definitions[0].primary_key, 'key')
})

// Column option forms MySQL 8.4 rejects. Both parsers must throw.
const COLUMN_MYSQL_REJECTED = [
  'CREATE TABLE t (id INT COLUMN_FORMAT)',
  'CREATE TABLE t (id INT COLUMN_FORMAT BOGUS)',
  'CREATE TABLE t (id INT STORAGE)',
  'CREATE TABLE t (id INT STORAGE BOGUS)',
]

test('column option forms that MySQL 8.4 rejects are errors', () => {
  for (const sql of COLUMN_MYSQL_REJECTED) {
    assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
    assert.throws(() => new PeggyParser().astify(sql, opts), undefined, sql)
  }
})

test('column options stay on the fast path', () => {
  const sqls = [
    'CREATE TABLE t (id INT KEY)',
    'CREATE TABLE t (id INT COLUMN_FORMAT FIXED)',
    'CREATE TABLE t (id INT COLUMN_FORMAT DYNAMIC)',
    'CREATE TABLE t (data VARCHAR(50) STORAGE MEMORY)',
    'CREATE TABLE t (id INT storage disk)',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(sqls)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})
