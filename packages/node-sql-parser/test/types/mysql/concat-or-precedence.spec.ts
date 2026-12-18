// `||` is OR in MySQL 8.4's default sql_mode (no PIPES_AS_CONCAT), at the same level as OR, below
// XOR and AND. Checked on MySQL 8.4.11: `1 + 2 || 0` is 1 while `1 + (2 OR 0)` is 2, `0 = 1 || 1`
// is 1 while `0 = (1 OR 1)` is 0, and `1 || 0 AND 0` is 1 while `(1 || 0) AND 0` is 0.
// The default astify runs the fast path; a located parse runs Peggy. Both must group the same way.
import { describe, test } from 'node:test'
import assert from 'node:assert'
import { Parser } from './parser-loader.mjs'

const parser = new Parser()
const opt = { database: 'MySQL' }

type Node = { type: string, operator?: string, left?: Node, right?: Node, expr?: Node, column?: string, value?: unknown }

// Nested operator form of an expression, for example `((1 + 2) || 0)`.
function shape(e: Node): string {
  if (e.type === 'binary_expr') return `(${shape(e.left as Node)} ${e.operator} ${shape(e.right as Node)})`
  if (e.type === 'unary_expr') return `${e.operator}${shape(e.expr as Node)}`
  if (e.type === 'column_ref') return String(e.column)
  return String(e.value)
}

function firstColumn(ast: unknown): Node {
  const select = ast as { columns: Array<{ expr: Node }> }
  return select.columns[0].expr
}

const CASES: Array<[string, string]> = [
  ['SELECT 1 + 2 || 0', '((1 + 2) || 0)'],
  ['SELECT 0 = 1 || 1', '((0 = 1) || 1)'],
  ['SELECT 1 || 0 AND 0', '(1 || (0 AND 0))'],
  ['SELECT 1 XOR 1 || 1', '((1 XOR 1) || 1)'],
  ['SELECT 1 && 0 || 1', '((1 && 0) || 1)'],
  ['SELECT a LIKE b || 0 FROM t', '((a LIKE b) || 0)'],
  ['SELECT a LIKE -0b11 || 0 FROM t', '((a LIKE -11) || 0)'],
  ["SELECT 'a' || 'b'", '(a || b)'],
]

describe('|| at the OR level', () => {
  for (const [sql, want] of CASES) {
    test(`${sql} groups as ${want}`, () => {
      assert.strictEqual(shape(firstColumn(parser.astify(sql, opt))), want)
    })
  }

  test('SELECT 1 + 2 || 0 has || at the root with a + operand', () => {
    const root = firstColumn(parser.astify('SELECT 1 + 2 || 0', opt))
    assert.strictEqual(root.operator, '||')
    assert.strictEqual(root.left?.operator, '+')
  })

  // `a LIKE -0b11 || 0` is rejected by the Peggy grammar (a 0b literal there reads as 0 with an
  // alias), so only the fast path checks it; the other statements must agree across both paths.
  for (const [sql] of CASES.filter(([s]) => !s.includes('0b11'))) {
    test(`${sql}: located Peggy parse groups like the fast path`, () => {
      const located = parser.parse(sql, { ...opt, parseOptions: { includeLocations: true } }).ast
      assert.strictEqual(shape(firstColumn(located)), shape(firstColumn(parser.astify(sql, opt))))
    })
  }
})
