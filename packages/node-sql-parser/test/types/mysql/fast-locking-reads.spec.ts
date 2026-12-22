import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Property checks for locking reads (FOR UPDATE, FOR SHARE, LOCK IN SHARE MODE, OF lists,
// NOWAIT and SKIP LOCKED). The statements that only need to parse are in select.sql. The
// Peggy build is the reference: its locking_read string is the expected value wherever it is
// checked against a fixed string here.

const opts = { database: 'MySQL' }

function astOf(sql: string): Record<string, unknown> {
  const ast = new Parser().astify(sql, opts) as Record<string, unknown>
  return ast
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

test('FOR UPDATE and FOR SHARE keep their keyword text and set locking_read', () => {
  assert.strictEqual(astOf('SELECT * FROM users FOR UPDATE').locking_read, 'FOR UPDATE')
  assert.strictEqual(astOf('SELECT * FROM users FOR SHARE').locking_read, 'FOR SHARE')
  assert.strictEqual(astOf('select * from users For Update').locking_read, 'For Update')
})

test('LOCK IN SHARE MODE is case-insensitive and keeps the source casing', () => {
  assert.strictEqual(astOf('SELECT * FROM users LOCK IN SHARE MODE').locking_read, 'LOCK IN SHARE MODE')
  assert.strictEqual(astOf('select * from users lock in share mode').locking_read, 'lock in share mode')
})

test('OF list with NOWAIT and SKIP LOCKED is one normalized string', () => {
  assert.strictEqual(
    astOf('SELECT * FROM users FOR UPDATE OF users NOWAIT').locking_read,
    'FOR UPDATE OF users NOWAIT',
  )
  assert.strictEqual(
    astOf('SELECT * FROM users, orders FOR UPDATE OF users, orders SKIP LOCKED').locking_read,
    'FOR UPDATE OF users, orders SKIP LOCKED',
  )
})

test('repeated clauses for different tables join with one space each', () => {
  assert.strictEqual(
    astOf('SELECT * FROM users, orders FOR UPDATE OF users FOR SHARE OF orders').locking_read,
    'FOR UPDATE OF users FOR SHARE OF orders',
  )
  assert.strictEqual(
    astOf('SELECT * FROM users, orders FOR UPDATE OF users SKIP LOCKED FOR SHARE OF orders NOWAIT').locking_read,
    'FOR UPDATE OF users SKIP LOCKED FOR SHARE OF orders NOWAIT',
  )
})

test('backtick-quoted OF names are stored without the backticks', () => {
  assert.strictEqual(
    astOf('SELECT * FROM `users` FOR UPDATE OF `users` NOWAIT').locking_read,
    'FOR UPDATE OF users NOWAIT',
  )
})

test('a comment between tokens of a locking clause is dropped from the string', () => {
  assert.strictEqual(
    astOf('SELECT * FROM users FOR UPDATE /* lock */ OF users').locking_read,
    'FOR UPDATE OF users',
  )
})

test('locking clause ownership: LIMIT comes before the lock, and the lock stays on the select', () => {
  const ast = astOf('SELECT id FROM users ORDER BY id LIMIT 5 FOR UPDATE')
  assert.strictEqual(ast.locking_read, 'FOR UPDATE')
  assert.deepStrictEqual(ast.limit, { seperator: '', value: [{ type: 'number', value: 5 }] })
})

test('a parameter marker before the lock clause parses', () => {
  const ast = astOf('SELECT * FROM users WHERE id = ? FOR UPDATE')
  assert.strictEqual(ast.locking_read, 'FOR UPDATE')
  assert.notStrictEqual(ast.where, null)
})

test('a trailing semicolon does not change the locking string', () => {
  // With a terminator, astify returns a one-item list, so the select is element 0.
  const list = new Parser().astify('SELECT * FROM users FOR UPDATE;', opts) as Record<string, unknown>[]
  assert.ok(Array.isArray(list))
  assert.strictEqual(list[0].locking_read, 'FOR UPDATE')
})

test('a select without a lock has locking_read null', () => {
  assert.strictEqual(astOf('SELECT * FROM users').locking_read, null)
})

test('sqlify output reparses to an equal AST', () => {
  const parser = new Parser()
  for (const sql of [
    'SELECT * FROM users, orders FOR UPDATE OF users FOR SHARE OF orders',
    'SELECT * FROM users LIMIT 1 LOCK IN SHARE MODE',
    'SELECT * FROM users WHERE id = 1 FOR UPDATE OF users NOWAIT',
    'SELECT id FROM users FOR SHARE OF users SKIP LOCKED',
  ]) {
    const ast = parser.astify(sql, opts)
    const again = parser.astify(parser.sqlify(ast, opts), opts)
    assert.deepStrictEqual(again, ast, sql)
  }
})

test('the parser is reusable after a rejected locking clause', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('SELECT * FROM users FOR UPDATE OF', opts))
  const ast = parser.astify('SELECT * FROM users FOR UPDATE', opts) as Record<string, unknown>
  assert.strictEqual(ast.locking_read, 'FOR UPDATE')
})

// These forms must reach the fast path with no Peggy fallback. The trap throws FastOnlyTrap
// whenever Peggy is entered, so a child process with MYSQL_FAST_ONLY_TRAP=1 shows the route.
const FAST_ONLY_SQL = [
  'SELECT * FROM users FOR UPDATE',
  'SELECT * FROM users LOCK IN SHARE MODE',
  'SELECT * FROM users LIMIT 1 LOCK IN SHARE MODE',
  'SELECT * FROM users FOR UPDATE OF users NOWAIT',
  'SELECT * FROM users, orders FOR UPDATE OF users FOR SHARE OF orders',
  'SELECT * FROM users WHERE id = ? FOR UPDATE',
]

test('locking forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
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

// Rejected forms. Each one is an error from Peggy, so the fast path must not accept it.
test('bad locking orderings and incomplete suffixes are rejected', () => {
  for (const sql of [
    'SELECT * FROM users FOR UPDATE NOWAIT SKIP LOCKED',
    'SELECT * FROM users FOR UPDATE OF users,',
    'SELECT * FROM users FOR UPDATE SKIP',
    'SELECT * FROM users FOR UPDATE OF users SKIP LOCKED NOWAIT',
    'SELECT * FROM users FOR UPDATE OF',
    'SELECT * FROM users FOR UPDATE OF "users"',
    'SELECT * FROM users FOR UPDATE OF db.users',
    'SELECT * FROM users LOCK IN SHARE MODE, id',
  ]) {
    assertRejected(sql)
  }
})

test('a locking clause before LIMIT is rejected', () => {
  assertRejected('SELECT * FROM users FOR UPDATE LIMIT 1')
})

// The seven forms that were fixtures in select.sql. Each one is checked three ways: it is a fast
// hit under the trap, its astify and parse results deep-equal the Peggy build, and its lock
// fields equal the values written here (not taken from Peggy).
const LOCK_CASES = [
  { sql: 'SELECT * FROM users AS x FOR UPDATE OF x SKIP LOCKED', locking_read: 'FOR UPDATE OF x SKIP LOCKED', limit: null },
  { sql: 'SELECT * FROM users, orders FOR UPDATE OF users FOR SHARE OF orders', locking_read: 'FOR UPDATE OF users FOR SHARE OF orders', limit: null },
  { sql: 'SELECT * FROM users LIMIT 1 LOCK IN SHARE MODE', locking_read: 'LOCK IN SHARE MODE', limit: 1 },
  { sql: 'SELECT * FROM users WHERE id = 1 FOR UPDATE OF users NOWAIT', locking_read: 'FOR UPDATE OF users NOWAIT', limit: null },
  { sql: 'SELECT id FROM users FOR SHARE OF users SKIP LOCKED', locking_read: 'FOR SHARE OF users SKIP LOCKED', limit: null },
  { sql: 'SELECT * FROM `users` FOR UPDATE OF `users` NOWAIT', locking_read: 'FOR UPDATE OF users NOWAIT', limit: null },
  { sql: 'SELECT id FROM users ORDER BY id LIMIT 5 FOR UPDATE', locking_read: 'FOR UPDATE', limit: 5 },
]

test('table-driven locking cases stay on the fast path', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(LOCK_CASES.map((c) => c.sql))}) p.parse(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

test('table-driven locking cases deep-equal Peggy for astify and parse', () => {
  const fast = new Parser()
  const peggy = new PeggyParser()
  for (const { sql } of LOCK_CASES) {
    assert.deepStrictEqual(fast.astify(sql, opts), peggy.astify(sql, opts), sql)
    assert.deepStrictEqual(fast.parse(sql, opts), peggy.parse(sql, opts), sql)
  }
})

test('table-driven locking cases have the expected lock fields', () => {
  for (const { sql, locking_read, limit } of LOCK_CASES) {
    const ast = astOf(sql)
    assert.strictEqual(ast.locking_read, locking_read, sql)
    if (limit === null) {
      assert.strictEqual(ast.limit, null, sql)
    } else {
      assert.deepStrictEqual(ast.limit, { seperator: '', value: [{ type: 'number', value: limit }] }, sql)
    }
  }
})
