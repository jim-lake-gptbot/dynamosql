import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { isAST, isDelete } from './types.guard.ts'

// Delete.table holds the delete targets. The grammar sets it for DELETE FROM t (one entry with
// addition: true), for a target list before FROM, and for DELETE FROM ... USING with one target.
// It is null for DELETE FROM a, b USING ..., where the FROM list holds the targets. Each positive
// case checks the guards. Each mutation then changes the table field to a value the grammar never
// produces, and both isDelete and isAST must reject the node.

const opts = { database: 'MySQL' }
const parser = new Parser()

type Node = Record<string, unknown>

function clone<T>(value: T): T {
  return structuredClone(value)
}

function deleteOf(sql: string): Node {
  return parser.astify(sql, opts) as Node
}

const CASES: Array<[string, string, 'array' | 'null']> = [
  ['single-table DELETE FROM', 'DELETE FROM a', 'array'],
  ['single-table DELETE with WHERE', 'DELETE FROM a WHERE a.id = 1', 'array'],
  ['target list DELETE a FROM', 'DELETE a FROM a', 'array'],
  ['multi-target DELETE a, b FROM join', 'DELETE a, b FROM a JOIN b ON a.id=b.id', 'array'],
  ['USING with one target', 'DELETE FROM a USING a JOIN b ON a.id=b.id', 'array'],
  ['USING with a comma target list', 'DELETE FROM a, b USING a JOIN b ON a.id=b.id', 'null'],
  ['single-table DELETE with QB_NAME hint', 'DELETE /*+ QB_NAME(x) */ FROM a', 'array'],
  ['multi-target DELETE with QB_NAME hint', 'DELETE /*+ QB_NAME(x) */ a, b FROM a JOIN b ON a.id=b.id', 'array'],
  ['USING DELETE with QB_NAME hint', 'DELETE /*+ QB_NAME(x) */ FROM a USING a JOIN b ON a.id=b.id', 'array'],
  ['USING comma target list with QB_NAME hint', 'DELETE /*+ QB_NAME(x) */ FROM a, b USING a JOIN b ON a.id=b.id', 'null'],
]

for (const [label, sql, shape] of CASES) {
  test(`${label} passes isDelete and isAST`, () => {
    const ast = deleteOf(sql)
    assert.ok(isAST(ast), sql)
    assert.ok(isDelete(ast), sql)
    if (shape === 'null') {
      assert.strictEqual(ast.table, null, sql)
    } else {
      assert.ok(Array.isArray(ast.table), sql)
      assert.ok((ast.table as unknown[]).length > 0, sql)
    }
  })

  test(`${label} rejects a mutated table field`, () => {
    const original = deleteOf(sql)

    const missing = clone(original)
    delete missing.table
    assert.equal(isDelete(missing), false, `${sql}: missing table`)
    assert.equal(isAST(missing), false, `${sql}: missing table`)

    const numeric = clone(original)
    numeric.table = 42
    assert.equal(isDelete(numeric), false, `${sql}: table 42`)
    assert.equal(isAST(numeric), false, `${sql}: table 42`)

    if (Array.isArray(original.table) && original.table.length > 0) {
      const badAddition = clone(original)
      const target = (badAddition.table as Node[])[0]
      target.addition = 'x'
      assert.equal(isDelete(badAddition), false, `${sql}: addition 'x'`)
      assert.equal(isAST(badAddition), false, `${sql}: addition 'x'`)
    }
  })
}

test('the parsed target list keeps the table name', () => {
  const ast = deleteOf('DELETE /*+ QB_NAME(x) */ a, b FROM a JOIN b ON a.id=b.id')
  assert.deepStrictEqual(ast.table, [
    { db: null, table: 'a', as: null },
    { db: null, table: 'b', as: null },
  ])
})
