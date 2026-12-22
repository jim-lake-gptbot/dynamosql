import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Table options that CREATE TABLE and ALTER TABLE share: ROW_FORMAT, ENGINE, CHARSET or CHARACTER SET,
// and COLLATE, each with an optional DEFAULT prefix and optional `=`. The Peggy build is the
// reference for deep equality. The expected fields below are written by hand from the MySQL 8.4 syntax,
// not copied from Peggy.

const opts = { database: 'MySQL' }

function astOf(sql: string): Record<string, unknown> {
  return new Parser().astify(sql, opts) as Record<string, unknown>
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

test('CREATE TABLE options keep their order, symbols and value casing', () => {
  const ast = astOf('CREATE TABLE t (a INT) ENGINE=InnoDB, ROW_FORMAT dynamic')
  assert.deepStrictEqual(ast.table_options, [
    { keyword: 'engine', symbol: '=', value: 'INNODB' },
    { keyword: 'row_format', symbol: null, value: 'DYNAMIC' },
  ])
})

test('CREATE TABLE charset and collate keep the input casing of their names', () => {
  const ast = astOf('CREATE TABLE t (a INT) Charset=UTF8MB4 engine=innodb')
  assert.deepStrictEqual(ast.table_options, [
    { keyword: 'charset', symbol: '=', value: { type: 'default', value: 'UTF8MB4' } },
    { keyword: 'engine', symbol: '=', value: 'INNODB' },
  ])
})

test('DEFAULT prefix is kept in the keyword for charset and collate, and needs the name to follow', () => {
  const ast = astOf('CREATE TABLE t (a INT) DEFAULT CHARACTER SET utf8mb4 DEFAULT COLLATE=utf8mb4_bin')
  assert.deepStrictEqual(ast.table_options, [
    { keyword: 'default character set', symbol: null, value: { type: 'default', value: 'utf8mb4' } },
    { keyword: 'default collate', symbol: '=', value: { type: 'default', value: 'utf8mb4_bin' } },
  ])
  assertRejected('CREATE TABLE t (a INT) DEFAULT ENGINE=InnoDB')
})

test('ALTER TABLE options set their resource and the keyed value', () => {
  const ast = astOf('ALTER TABLE t ROW_FORMAT=COMPACT') as { expr: Record<string, unknown>[] }
  assert.deepStrictEqual(ast.expr, [
    { type: 'alter', keyword: 'row_format', symbol: '=', resource: 'row_format', row_format: 'COMPACT' },
  ])
})

test('ALTER TABLE ENGINE and CHARSET/COLLATE keep the value and optional equals', () => {
  const ast = astOf('ALTER TABLE t ENGINE InnoDB, CHARSET=utf8mb4, COLLATE utf8mb4_bin') as {
    expr: Record<string, unknown>[],
  }
  assert.deepStrictEqual(ast.expr, [
    { type: 'alter', keyword: 'engine', symbol: null, resource: 'engine', engine: 'INNODB' },
    {
      type: 'alter',
      keyword: 'charset',
      symbol: '=',
      resource: 'charset',
      charset: { type: 'default', value: 'utf8mb4' },
    },
    {
      type: 'alter',
      keyword: 'collate',
      symbol: null,
      resource: 'collate',
      collate: { type: 'default', value: 'utf8mb4_bin' },
    },
  ])
})

test('ALTER options alongside ADD COLUMN keep the action order', () => {
  const ast = astOf('ALTER TABLE t ROW_FORMAT=DYNAMIC, ADD COLUMN c INT') as { expr: Record<string, unknown>[] }
  assert.strictEqual(ast.expr.length, 2)
  assert.strictEqual(ast.expr[0].keyword, 'row_format')
  assert.strictEqual(ast.expr[1].action, 'add')
  assert.strictEqual(ast.expr[1].keyword, 'COLUMN')
})

test('a space-separated run of leading ALTER options needs no comma', () => {
  const ast = astOf('ALTER TABLE t CHARSET=utf8mb4 COLLATE utf8mb4_bin') as { expr: Record<string, unknown>[] }
  assert.deepStrictEqual(
    ast.expr.map((e) => e.keyword),
    ['charset', 'collate'],
  )
})

// These forms must reach the fast path with no Peggy fallback. The trap throws FastOnlyTrap
// whenever Peggy is entered, so a child process with MYSQL_FAST_ONLY_TRAP=1 shows the route.
const FAST_ONLY_SQL = [
  'CREATE TABLE t (a INT) ROW_FORMAT=DYNAMIC',
  'CREATE TABLE t (a INT) row_format dynamic, DEFAULT CHARSET=utf8mb4 COLLATE utf8mb4_bin',
  'CREATE TABLE t (a INT) ENGINE=InnoDB COMMENT=\'x\' ROW_FORMAT=COMPRESSED',
  'CREATE TABLE t (a INT) ENGINE InnoDB',
  'CREATE TABLE t (a INT) CHARACTER SET utf8mb4 COLLATE=utf8mb4_bin',
  'CREATE TABLE t (a INT) DEFAULT CHARACTER SET=utf8mb4',
  'ALTER TABLE t ROW_FORMAT=COMPACT',
  'ALTER TABLE t ENGINE InnoDB, ADD COLUMN b INT',
  'ALTER TABLE t DEFAULT CHARACTER SET utf8mb4',
  'ALTER TABLE t CHARSET=utf8mb4 COLLATE utf8mb4_bin',
  'ALTER TABLE t COLLATE=utf8mb4_bin',
  'ALTER TABLE t ROW_FORMAT DYNAMIC',
  'ALTER TABLE t CHARACTER SET=utf8mb4',
  'ALTER TABLE t ENGINE=InnoDB, ROW_FORMAT=DYNAMIC',
  'ALTER TABLE t ROW_FORMAT=dynamic, ADD COLUMN c INT',
]

test('shared option forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(FAST_ONLY_SQL)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

test('accepted option forms deep-equal Peggy for astify and parse', () => {
  const fast = new Parser()
  const peggy = new PeggyParser()
  for (const sql of FAST_ONLY_SQL) {
    assert.deepStrictEqual(fast.astify(sql, opts), peggy.astify(sql, opts), sql)
    assert.deepStrictEqual(fast.parse(sql, opts), peggy.parse(sql, opts), sql)
  }
})

// MySQL 8.4 rejects each of these (checked on a local server). Peggy rejects them too.
test('rejected option forms are errors', () => {
  for (const sql of [
    'CREATE TABLE t (a INT) ROW_FORMAT=',
    'CREATE TABLE t (a INT) ROW_FORMAT=FOO',
    'CREATE TABLE t (a INT) ENGINE=InnoDB junk',
    'CREATE TABLE t (a INT) ENGINE=InnoDB ROW_FORMAT=DYNAMIC,',
    'CREATE TABLE t (a INT) ROW_FORMAT=DYNAMIC,, ENGINE=InnoDB',
    'CREATE TABLE t (a INT) CHARSET utf8mb4 utf8mb4',
    'ALTER TABLE t ROW_FORMAT="DYNAMIC"',
    'ALTER TABLE t ENGINE=',
    'ALTER TABLE t COLLATE',
    'ALTER TABLE t ROW_FORMAT=DYNAMIC,, ADD COLUMN b INT',
  ]) {
    assertRejected(sql)
  }
})

// Rejected by Peggy but accepted by MySQL 8.4 (`ENGINE = \`InnoDB\`` is valid MySQL). Neither build
// is asserted here. The fast path declines these, so Peggy decides.

test('the parser is reusable after a rejected option', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('CREATE TABLE t (a INT) ROW_FORMAT=', opts))
  const ast = parser.astify('CREATE TABLE t (a INT) ROW_FORMAT=COMPACT', opts) as Record<string, unknown>
  assert.deepStrictEqual(ast.table_options, [{ keyword: 'row_format', symbol: '=', value: 'COMPACT' }])
})

test('a trailing semicolon keeps the option list on the first statement', () => {
  const list = new Parser().astify('ALTER TABLE t ENGINE=InnoDB;', opts) as Record<string, unknown>[]
  assert.ok(Array.isArray(list))
  const expr = list[0].expr as Record<string, unknown>[]
  assert.strictEqual(expr[0].engine, 'INNODB')
})

test('sqlify of a copy reparses to an equal AST and matches Peggy text', () => {
  const parser = new Parser()
  const peggy = new PeggyParser()
  for (const sql of [
    'CREATE TABLE t (a INT) ENGINE=InnoDB, ROW_FORMAT=DYNAMIC',
    'ALTER TABLE t CHARSET=utf8mb4 COLLATE utf8mb4_bin',
  ]) {
    const ast = parser.astify(sql, opts)
    const text = parser.sqlify(ast, opts)
    assert.strictEqual(text, peggy.sqlify(peggy.astify(sql, opts), opts), sql)
    assert.deepStrictEqual(parser.astify(text, opts), ast, sql)
  }
})
