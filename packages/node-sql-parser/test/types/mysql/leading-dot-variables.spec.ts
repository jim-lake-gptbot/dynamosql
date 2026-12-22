import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { assertType } from './assert-type'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'
import { isAST, isBinary, isSelect, isSetAssign, isTableColumnAst, isVar } from './types.guard.ts'

// User variable names that MySQL 8.4 accepts with a leading dot or a digit after a dot, and the
// neighbors it rejects. MySQL reads a single-@ name as one run of name characters and dots, so
// `@.1` is the variable named ".1". Each positive case checks the statement guard, the var guard
// and the field values on the fast build and the Peggy build. The negative cases must throw on both.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function exprOf(sql: string, p: { astify: (s: string, o: object) => unknown } = parser): Record<string, unknown> {
  const ast = p.astify(sql, opts) as { columns: Array<{ expr: Record<string, unknown> }> }
  return ast.columns[0].expr
}

test('@.1 is the user variable ".1" on both builds', () => {
  for (const p of [parser, peggy]) {
    const ast = p.astify('SELECT @.1', opts) as Record<string, unknown>
    assertType(isSelect, ast)
    const expr = exprOf('SELECT @.1', p)
    assertType(isVar, expr)
    assert.strictEqual(expr.name, '.1')
    assert.deepStrictEqual(expr.members, [])
    assert.strictEqual(expr.prefix, '@')
  }
})

test('leading-dot names keep the source text, with no members', () => {
  const cases: Array<[string, string]> = [
    ['SELECT @.x', '.x'],
    ['SELECT @.', '.'],
    ['SELECT @..x', '..x'],
    ['SELECT @.1.2', '.1.2'],
    ['SELECT @.1e3', '.1e3'],
  ]
  for (const [sql, name] of cases) {
    for (const p of [parser, peggy]) {
      const expr = exprOf(sql, p)
      assertType(isVar, expr, sql)
      assert.strictEqual(expr.name, name, sql)
      assert.deepStrictEqual(expr.members, [], sql)
      assert.strictEqual(expr.prefix, '@', sql)
    }
  }
})

test('digit-led members after an identifier are members, not numbers', () => {
  const cases: Array<[string, string, string[]]> = [
    ['SELECT @a.1', 'a', ['1']],
    ['SELECT @x.1', 'x', ['1']],
    ['SELECT @a.b', 'a', ['b']],
    ['SELECT @a..b', 'a', ['', 'b']],
    ['SELECT @a.', 'a', ['']],
    ['SELECT @a.$b', 'a', ['$b']],
  ]
  for (const [sql, name, members] of cases) {
    for (const p of [parser, peggy]) {
      const expr = exprOf(sql, p)
      assertType(isVar, expr, sql)
      assert.strictEqual(expr.name, name, sql)
      assert.deepStrictEqual(expr.members, members, sql)
    }
  }
})

test('a decimal literal stays a number, with or without a leading @ variable', () => {
  for (const p of [parser, peggy]) {
    const one = exprOf('SELECT 1.5', p)
    assert.strictEqual(one.type, 'number')
    assert.strictEqual(one.value, 1.5)
    const half = exprOf('SELECT .5', p)
    assert.strictEqual(half.type, 'number')
    assert.strictEqual(half.value, 0.5)
  }
})

test('@x+.5 is addition of a variable and a decimal, not a dotted name', () => {
  for (const p of [parser, peggy]) {
    const expr = exprOf('SELECT @x+.5', p)
    assertType(isBinary, expr)
    assert.strictEqual(expr.operator, '+')
    const left = expr.left as Record<string, unknown>
    const right = expr.right as Record<string, unknown>
    assert.strictEqual(left.name, 'x')
    assert.deepStrictEqual(left.members, [])
    assert.strictEqual(right.type, 'number')
    assert.strictEqual(right.value, 0.5)
  }
})

test('leading-dot variables in SET, assignment and WHERE contexts', () => {
  for (const p of [parser, peggy]) {
    const set = p.astify('SET @.1 = 2', opts) as Record<string, unknown>
    assert.strictEqual(set.type, 'set')
    const assign = (set.expr as Array<Record<string, unknown>>)[0]
    assertType(isSetAssign, assign)
    const left = assign.left as Record<string, unknown>
    assertType(isVar, left)
    assert.strictEqual(left.name, '.1')
    assert.strictEqual(left.prefix, '@')

    const where = p.astify('SELECT a FROM t WHERE @.x = 1', opts) as Record<string, unknown>
    assertType(isSelect, where)
    const cond = where.where as Record<string, unknown>
    assertType(isBinary, cond)
    const lv = cond.left as Record<string, unknown>
    assertType(isVar, lv)
    assert.strictEqual(lv.name, '.x')
  }
})

test('leading-dot variables in UPDATE SET and ORDER BY', () => {
  for (const p of [parser, peggy]) {
    const upd = p.astify('UPDATE t SET a = @.1 WHERE id = 1', opts) as Record<string, unknown>
    assert.strictEqual(upd.type, 'update')
    const setList = upd.set as Array<Record<string, unknown>>
    const rhs = setList[0].value as Record<string, unknown>
    assertType(isVar, rhs)
    assert.strictEqual(rhs.name, '.1')

    const ord = p.astify('SELECT a FROM t ORDER BY @.x', opts) as Record<string, unknown>
    assertType(isSelect, ord)
    const orderBy = ord.orderby as Array<Record<string, unknown>>
    const key = orderBy[0].expr as Record<string, unknown>
    assertType(isVar, key)
    assert.strictEqual(key.name, '.x')
  }
})

test('leading-dot variables work next to ? parameters', () => {
  for (const p of [parser, peggy]) {
    const ast = p.astify('SELECT a FROM t WHERE id = ? AND @.1 = ?', opts) as Record<string, unknown>
    assertType(isSelect, ast)
    const and = (ast.where as Record<string, unknown>)
    assertType(isBinary, and)
    const rhs = and.right as Record<string, unknown>
    assertType(isBinary, rhs)
    const v = rhs.left as Record<string, unknown>
    assertType(isVar, v)
    assert.strictEqual(v.name, '.1')
  }
})

test('quoted names, comments and trailing semicolons do not change the name', () => {
  for (const p of [parser, peggy]) {
    const quoted = exprOf('SELECT @`.1`', p)
    assertType(isVar, quoted)
    assert.strictEqual(quoted.name, '.1')
    assert.strictEqual(quoted.quoted, '`')

    const commented = exprOf('SELECT @.1 /* c */', p)
    assertType(isVar, commented)
    assert.strictEqual(commented.name, '.1')

    const semi = p.astify('SELECT @.1;', opts) as unknown as Array<Record<string, unknown>>
    assert.strictEqual(Array.isArray(semi), true)
    assertType(isSelect, semi[0])
    const cols = (semi[0] as { columns: Array<{ expr: Record<string, unknown> }> }).columns
    assertType(isVar, cols[0].expr)
    assert.strictEqual(cols[0].expr.name, '.1')
  }
})

test('neighbors MySQL rejects throw on both builds', () => {
  const rejected = [
    'SELECT @`a`.b',
    'SELECT @a . 1',
    'SELECT @a .1',
    'SELECT @@.1',
    'SELECT @@a..b',
    'SET a. = 1',
    'SET a..b = 1',
  ]
  for (const sql of rejected) {
    assert.throws(() => parser.astify(sql, opts), undefined, sql)
    assert.throws(() => peggy.astify(sql, opts), undefined, sql)
  }
})

test('the parser is reusable after a rejected leading-dot form', () => {
  const p = new Parser()
  assert.throws(() => p.astify('SELECT @a .1', opts))
  const ast = p.astify('SELECT @.1', opts) as Record<string, unknown>
  assertType(isSelect, ast)
  assert.strictEqual(exprOf('SELECT @.1', p).name, '.1')
})

test('sqlify of a leading-dot variable reparses to an equal AST', () => {
  for (const sql of ['SELECT @.1', 'SELECT @.x', 'SELECT @a.1', 'SELECT @a..b', 'SET @.1 = 2']) {
    const ast = parser.astify(sql, opts)
    const text = parser.sqlify(ast as never, opts)
    const again = parser.astify(text, opts)
    // JSON drops keys whose value is undefined, so an optional field the parser leaves unset
    // compares equal to a missing key.
    assert.deepStrictEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(ast)), `${sql} -> ${text}`)
  }
})

test('the fast and Peggy builds produce deep-equal ASTs', () => {
  for (const sql of [
    'SELECT @.1',
    'SELECT @.x, @..y, @.1.2, @.1e3',
    'SELECT @a.1, @a..b, @a.',
    'SET @.1 = 2',
    'SELECT @x+.5',
    'SELECT 1.5, .5',
    'SELECT a FROM t WHERE @.x = 1 ORDER BY @.y',
  ]) {
    assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts), sql)
  }
})

test('parse() wrapper reports the same columnList and tableList on both builds', () => {
  const sql = 'SELECT @.1, @a.1 FROM t WHERE @.x = 1'
  const fast = parser.parse(sql)
  const slow = peggy.parse(sql)
  assert.deepStrictEqual(fast.tableList, slow.tableList)
  assert.deepStrictEqual(fast.columnList, slow.columnList)
  assert.ok(isAST(fast.ast))
})

test('isTableColumnAst guard: a leading-dot variable is not a table column', () => {
  const expr = exprOf('SELECT @.1')
  assert.strictEqual(isTableColumnAst(expr), false)
})

// These forms must reach the fast path with no Peggy fallback. The trap throws whenever Peggy is
// entered, so a child process with MYSQL_FAST_ONLY_TRAP=1 shows the route.
const FAST_ONLY_SQL = [
  'SELECT @.1',
  'SELECT @.x, @..y, @.1.2, @.1e3',
  'SELECT @a.1, @a..b, @a.',
  'SET @.1 = 2',
  'SELECT @x+.5',
  'SELECT a FROM t WHERE @.x = 1 ORDER BY @.y',
]

test('leading-dot forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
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
  assert.strictEqual(out.trim(), 'fast-ok')
})
