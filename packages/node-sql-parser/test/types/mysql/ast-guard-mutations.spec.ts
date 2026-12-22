import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'
import { isAST, isBaseFrom, isFrom, isJoin, isSelect, isSetAssign, isVar } from './types.guard.ts'

// Negative guard checks made by mutating a parsed AST. Each positive case parses a real statement
// and checks the guards accept it. Each mutation then changes one field to a value the grammar never
// produces, and the guards that describe that field must reject the mutated node. The Peggy build is
// the reference for every AST compared directly.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

type Node = Record<string, unknown>

function clone<T>(value: T): T {
  return structuredClone(value)
}

function fromOf(sql: string): Node[] {
  const ast = parser.astify(sql, opts) as { from: Node[] }
  return ast.from
}

function joinOf(sql: string): Node {
  const from = fromOf(sql)
  return from[from.length - 1]
}

// Join positives. Each statement is checked with the join, select and statement guards.
const JOIN_CASES: Array<[string, string]> = [
  ['INNER JOIN with ON', 'SELECT * FROM a JOIN b ON a.id = b.id'],
  ['LEFT JOIN with USING', 'SELECT * FROM a LEFT JOIN b USING (id)'],
  ['RIGHT JOIN with ON', 'SELECT * FROM a RIGHT JOIN b ON a.id = b.id'],
  ['explicit INNER JOIN with ON', 'SELECT * FROM a INNER JOIN b ON a.id = b.id'],
  ['CROSS JOIN with no condition', 'SELECT * FROM a CROSS JOIN b'],
  ['comma join', 'SELECT * FROM a, b'],
  ['derived table join with ON', 'SELECT * FROM a INNER JOIN (SELECT 1 AS x) AS d ON a.x = d.x'],
]

for (const [label, sql] of JOIN_CASES) {
  test(`${label} passes the join, from, select and statement guards`, () => {
    const ast = parser.astify(sql, opts)
    assert.ok(isAST(ast), sql)
    assert.ok(isSelect(ast), sql)
    const from = fromOf(sql)
    for (const item of from) {
      if (item.join !== undefined && item.expr === undefined) {
        assert.ok(isJoin(item), sql)
      }
      assert.ok(isFrom(item), sql)
    }
    assert.deepStrictEqual(ast, peggy.astify(sql, opts), sql)
  })
}

test('LEFT JOIN USING keeps the column list and join keyword', () => {
  const join = joinOf('SELECT * FROM a LEFT JOIN b USING (id)')
  assert.equal(join.join, 'LEFT JOIN')
  assert.deepStrictEqual(join.using, [{ type: 'default', value: 'id' }])
  assert.ok(isJoin(join))
})

test('CROSS JOIN keeps the keyword and a null on', () => {
  const join = joinOf('SELECT * FROM a CROSS JOIN b')
  assert.equal(join.join, 'CROSS JOIN')
  assert.equal(join.on, null)
  assert.ok(isJoin(join))
})

test('comma join has no join keyword and passes the from guard', () => {
  const from = fromOf('SELECT * FROM a, b')
  assert.equal(from.length, 2)
  assert.equal(from[1].join, undefined)
  assert.ok(isBaseFrom(from[1]))
  assert.ok(isFrom(from[1]))
})

// The main mutation: a join's `on` replaced with a number. Every guard that describes the join must
// reject the mutated statement.
test('replacing the ON of a join with 42 is rejected by isJoin, isFrom, isSelect and isAST', () => {
  const sql = 'SELECT * FROM a JOIN b ON a.id = b.id'
  const original = parser.astify(sql, opts) as Node
  assert.ok(isAST(original), sql)
  assert.ok(isSelect(original), sql)

  const mutated = clone(original) as { from: Node[] }
  const join = mutated.from[1]
  assert.ok(isJoin(join), sql)
  join.on = 42

  assert.equal(isJoin(join), false, 'isJoin must reject on: 42')
  assert.equal(isFrom(join), false, 'isFrom must reject on: 42')
  assert.equal(isSelect(mutated), false, 'isSelect must reject on: 42')
  assert.equal(isAST(mutated), false, 'isAST must reject on: 42')
})

test('replacing the USING of a join with a number is rejected by isJoin, isFrom and isAST', () => {
  const sql = 'SELECT * FROM a LEFT JOIN b USING (id)'
  const original = parser.astify(sql, opts) as Node
  const mutated = clone(original) as { from: Node[] }
  mutated.from[1].using = 42
  assert.equal(isJoin(mutated.from[1]), false)
  assert.equal(isFrom(mutated.from[1]), false)
  assert.equal(isAST(mutated), false)
})

test('a plain table passes isBaseFrom and isFrom, and the statement guard', () => {
  const plainSql = 'SELECT * FROM a'
  const plain = fromOf(plainSql)[0]
  assert.ok(isBaseFrom(plain), plainSql)
  assert.ok(isFrom(plain), plainSql)
  assert.ok(isSelect(parser.astify(plainSql, opts)), plainSql)
})

// A derived table is a TableExpr in types/mysql.d.ts, not a BaseFrom, so isBaseFrom rejects it by
// design. The test asserts that, and checks isFrom and the statement guard for the derived form.
test('a derived table passes isFrom and the statement guard, and isBaseFrom rejects it by design', () => {
  const derivedSql = 'SELECT * FROM (SELECT 1) AS d'
  const derived = fromOf(derivedSql)[0]
  assert.equal(isBaseFrom(derived), false, derivedSql)
  assert.ok(isFrom(derived), derivedSql)
  assert.ok(isSelect(parser.astify(derivedSql, opts)), derivedSql)
  assert.deepStrictEqual(parser.astify(derivedSql, opts), peggy.astify(derivedSql, opts), derivedSql)
})

// SET assignments. MySQL 8.4 accepts each statement in SET_FORMS. Forms that MySQL rejects at parse
// time are not listed here.
const SET_FORMS = [
  'SET @01 = 1',
  "SET @'x' = 1",
  'SET @`a b` = 1',
  'SET GLOBAL max_connections = 1',
  'SET SESSION sql_mode = \'\'',
]

// Accepted by the parser but rejected by MySQL 8.4 at run time (ER 1193, unknown system variable).
// Kept separate so the syntax result is not confused with the runtime error.
const SET_SYNTAX_ONLY = [
  'SET @@global.x = 1',
  'SET @@session.x = 1',
  'SET x = 1',
]

function setLeft(sql: string): Node {
  const ast = parser.astify(sql, opts) as { expr: Array<{ left: Node }> }
  return ast.expr[0].left
}

test('SET @01 = 1 keeps the name as source text "01" and passes the var and assign guards', () => {
  const sql = 'SET @01 = 1'
  const ast = parser.astify(sql, opts) as { expr: Node[] }
  assert.ok(isAST(ast), sql)
  assert.ok(isSetAssign(ast.expr[0]), sql)
  const left = setLeft(sql)
  assert.ok(isVar(left), sql)
  assert.equal(left.name, '01', sql)
  assert.equal(left.prefix, '@', sql)
  assert.deepStrictEqual(ast, peggy.astify(sql, opts), sql)
})

test('SET statements the parser accepts pass the assign guard and match Peggy', () => {
  for (const sql of [...SET_FORMS, ...SET_SYNTAX_ONLY]) {
    const ast = parser.astify(sql, opts) as { expr: Node[] }
    assert.ok(isAST(ast), sql)
    assert.ok(isSetAssign(ast.expr[0]), sql)
    assert.deepStrictEqual(ast, peggy.astify(sql, opts), sql)
  }
})

test('system variables and bare names keep their name and members', () => {
  assert.deepStrictEqual(
    { name: setLeft('SET @@global.x = 1').name, members: setLeft('SET @@global.x = 1').members },
    { name: 'global', members: ['x'] },
  )
  assert.deepStrictEqual(
    { name: setLeft('SET @@session.x = 1').name, members: setLeft('SET @@session.x = 1').members },
    { name: 'session', members: ['x'] },
  )
  assert.equal(setLeft('SET x = 1').name, 'x')
  assert.equal(setLeft('SET x = 1').prefix, null)
  assert.equal(setLeft('SET GLOBAL max_connections = 1').name, 'max_connections')
})

test('quoted user variable names keep the name and the quote style', () => {
  const backtick = setLeft('SET @`a b` = 1')
  assert.equal(backtick.name, 'a b')
  assert.equal(backtick.quoted, '`')
  const single = setLeft("SET @'x' = 1")
  assert.equal(single.name, 'x')
  assert.equal(single.quoted, "'")
})

// Mutations: the left name changed to the number 1. isVar already rejects this, so isSetAssign and
// isAST must reject it too.
for (const sql of [...SET_FORMS, 'SET @01 = 1', ...SET_SYNTAX_ONLY]) {
  test(`changing the left name of "${sql}" to the number 1 is rejected by isVar, isSetAssign and isAST`, () => {
    const original = parser.astify(sql, opts) as { expr: Node[] }
    assert.ok(isAST(original), sql)
    const mutated = clone(original) as { expr: Array<{ left: Node }> }
    mutated.expr[0].left.name = 1

    assert.equal(isVar(mutated.expr[0].left), false, `isVar must reject name 1 for ${sql}`)
    assert.equal(isSetAssign(mutated.expr[0]), false, `isSetAssign must reject name 1 for ${sql}`)
    assert.equal(isAST(mutated), false, `isAST must reject name 1 for ${sql}`)
  })
}
