import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Parser } from './parser-loader.mjs'

// sqlify must not write to its input. Each AST is cloned, deep-frozen, printed twice, and compared
// with the clone using strict deep equality. Statements are picked by 1-based number from the
// fixtures, split on ";\n" the same way all-sql-test.spec.ts splits them.

const parser = new Parser()
const opts = { database: 'MySQL' }

type Node = Record<string, unknown>

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function fixtureStatement(file: string, n: number): string {
  const content = readFileSync(join(__dirname, file), 'utf8')
  const statements = content.split(';\n').filter(s => s.trim().length > 0)
  const sql = statements[n - 1]
  assert.ok(sql !== undefined, `${file} #${n} exists`)
  return sql
}

function checkNoMutation(sql: string): void {
  const ast = parser.astify(sql, opts) as Node
  const clone = structuredClone(ast)
  deepFreeze(ast)
  let first: string
  let second: string
  assert.doesNotThrow(() => { first = parser.sqlify(ast as never, opts) }, sql)
  assert.doesNotThrow(() => { second = parser.sqlify(ast as never, opts) }, sql)
  assert.deepStrictEqual(ast, clone, `input changed after sqlify: ${sql}`)
  assert.equal(second!, first!, sql)
}

const FIXTURE_CASES: Array<[string, number]> = [
  ['select.sql', 62],
  ['select.sql', 694],
  ['select.sql', 695],
  ['explain.sql', 56],
  ['explain.sql', 73],
  ['set.sql', 2],
  ['quoted-names-and-numeric-vars.sql', 14],
]

for (const [file, n] of FIXTURE_CASES) {
  test(`sqlify leaves the input untouched: ${file} #${n}`, () => {
    checkNoMutation(fixtureStatement(file, n))
  })
}

test('sqlify leaves a plain SELECT FROM DUAL untouched', () => {
  checkNoMutation('SELECT 1 FROM DUAL')
})

test('sqlify leaves a hinted SELECT FROM DUAL untouched', () => {
  checkNoMutation('SELECT /*+ QB_NAME( q ) */ 1 FROM DUAL')
})
