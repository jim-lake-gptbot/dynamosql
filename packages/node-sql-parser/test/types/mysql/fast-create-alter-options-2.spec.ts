import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Inline column REFERENCES clauses in CREATE TABLE and ALTER TABLE ADD COLUMN. The Peggy build is
// the reference for deep equality. The hand-written expectations come from the MySQL 8.4 syntax.

const opts = { database: 'MySQL' }

function columnDefinition(sql: string): Record<string, unknown> {
  const ast = new Parser().astify(sql, opts) as { create_definitions: Record<string, unknown>[] }
  return ast.create_definitions[0]
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

// Each form is accepted by MySQL 8.4 and must match Peggy exactly, including tableList and columnList.
const SAME_AS_PEGGY = [
  'CREATE TABLE orders (user_id INT REFERENCES users(id))',
  'CREATE TABLE orders (user_id INT REFERENCES users(id) ON UPDATE RESTRICT)',
  'CREATE TABLE t (c INT REFERENCES u(id) ON DELETE CASCADE)',
  'CREATE TABLE orders (user_id INT REFERENCES users(id) ON UPDATE CASCADE)',
  'CREATE TABLE t (c INT REFERENCES db1.u(id, x) MATCH FULL ON DELETE SET NULL ON UPDATE NO ACTION)',
  'CREATE TABLE t (c INT REFERENCES u(id) ON UPDATE CASCADE ON DELETE SET DEFAULT)',
  'CREATE TABLE t (c INT REFERENCES u(id) MATCH simple)',
  'CREATE TABLE t (c INT NOT NULL REFERENCES u(id))',
  'CREATE TABLE q1 (c INT REFERENCES u (id) ON DELETE CASCADE)',
  'CREATE TABLE t (c INT REFERENCES u(id) ON DELETE CASCADE, d INT)',
  'ALTER TABLE users ADD COLUMN user_id INT REFERENCES users(id)',
  'ALTER TABLE orders ADD COLUMN user_id INT REFERENCES users(id) ON DELETE RESTRICT',
]

test('inline REFERENCES matches Peggy exactly', () => {
  for (const sql of SAME_AS_PEGGY) {
    const fast = new Parser().astify(sql, opts)
    const peggy = new PeggyParser().astify(sql, opts)
    assert.deepStrictEqual(fast, peggy, sql)
  }
})

test('inline REFERENCES parse and columnList match Peggy', () => {
  for (const sql of SAME_AS_PEGGY) {
    const fast = new Parser().parse(sql, opts)
    const peggy = new PeggyParser().parse(sql, opts)
    assert.deepStrictEqual(fast.tableList, peggy.tableList, sql)
    assert.deepStrictEqual(fast.columnList, peggy.columnList, sql)
  }
})

test('REFERENCES fields keep the referenced table, columns, match and actions', () => {
  const def = columnDefinition('CREATE TABLE t (c INT REFERENCES db1.u(id, x) MATCH FULL ON DELETE SET NULL ON UPDATE NO ACTION)')
  assert.deepStrictEqual(def.reference_definition, {
    definition: [
      { type: 'column_ref', table: null, column: 'id', collate: null },
      { type: 'column_ref', table: null, column: 'x', collate: null },
    ],
    table: [{ db: 'db1', table: 'u', as: null }],
    keyword: 'references',
    match: 'match full',
    on_action: [
      { type: 'on delete', value: { type: 'origin', value: 'set null' } },
      { type: 'on update', value: { type: 'origin', value: 'no action' } },
    ],
  })
})

test('REFERENCES with no ON or MATCH has null match and no actions', () => {
  const def = columnDefinition('CREATE TABLE orders (user_id INT REFERENCES users(id))')
  assert.deepStrictEqual(def.reference_definition, {
    definition: [{ type: 'column_ref', table: null, column: 'id', collate: null }],
    table: [{ db: null, table: 'users', as: null }],
    keyword: 'references',
    match: null,
    on_action: [],
  })
})

test('ON action words map to their lowercase values', () => {
  const pairs: [string, string][] = [
    ['RESTRICT', 'restrict'],
    ['CASCADE', 'cascade'],
    ['SET NULL', 'set null'],
    ['NO ACTION', 'no action'],
    ['SET DEFAULT', 'set default'],
  ]
  for (const [word, value] of pairs) {
    const def = columnDefinition(`CREATE TABLE t (c INT REFERENCES u(id) ON DELETE ${word})`)
    const ref = def.reference_definition as { on_action: unknown[] }
    assert.deepStrictEqual(ref.on_action, [{ type: 'on delete', value: { type: 'origin', value } }], word)
  }
})

test('mixed case and quoted names match Peggy', () => {
  const sqls = [
    'create table `Orders` (`User_Id` int references `Users` (`Id`) on delete cascade)',
    'Create Table t (C Int References U(Id) Match Full On Update Restrict)',
  ]
  for (const sql of sqls) {
    assert.deepStrictEqual(new Parser().astify(sql, opts), new PeggyParser().astify(sql, opts), sql)
  }
})

test('trailing semicolon and reuse after a failure match Peggy', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('CREATE TABLE t (c INT REFERENCES u(id) ON DELETE CASCADE ON DELETE RESTRICT)', opts))
  const sql = 'CREATE TABLE t (c INT REFERENCES u(id) ON DELETE CASCADE);'
  assert.deepStrictEqual(parser.astify(sql, opts), new PeggyParser().astify(sql, opts))
})

test('sqlify output reparses to the same AST', () => {
  const parser = new Parser()
  const sql = 'CREATE TABLE t (c INT REFERENCES db1.u(id) MATCH SIMPLE ON DELETE SET NULL ON UPDATE CASCADE)'
  const ast = parser.astify(sql, opts)
  const copy = parser.sqlify(ast, opts)
  assert.deepStrictEqual(parser.astify(copy, opts), ast, copy)
})

// Each of these is rejected by MySQL 8.4 (ERROR 1064). Both parsers must reject them.
const MYSQL_REJECTED = [
  'CREATE TABLE t (c INT REFERENCES u(id) MATCH BOGUS)',
  'CREATE TABLE t (c INT REFERENCES u(id) ON UPDATE SET)',
  'CREATE TABLE t (c INT REFERENCES u(id) FIRST)',
  'CREATE TABLE t (c INT REFERENCES u(id) NOT NULL)',
  'CREATE TABLE t (c INT REFERENCES u(id) ON DELETE CASCADE ON DELETE RESTRICT)',
  'CREATE TABLE t (c INT REFERENCES u(id) ON DELETE CASCADE COMMENT \'x\')',
  'ALTER TABLE orders ADD COLUMN c INT REFERENCES u(id) ON DELETE CASCADE ON DELETE RESTRICT',
]

test('REFERENCES forms that MySQL 8.4 rejects are errors', () => {
  for (const sql of MYSQL_REJECTED) assertRejected(sql)
})

// These run with MYSQL_FAST_ONLY_TRAP=1 in a child process, so a Peggy fallback throws and fails.
test('inline REFERENCES stays on the fast path', () => {
  const sqls = [
    'CREATE TABLE orders (user_id INT REFERENCES users(id))',
    'CREATE TABLE t (c INT REFERENCES db1.u(id, x) MATCH FULL ON DELETE SET NULL ON UPDATE NO ACTION)',
    'ALTER TABLE orders ADD COLUMN user_id INT REFERENCES users(id) ON DELETE RESTRICT',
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
