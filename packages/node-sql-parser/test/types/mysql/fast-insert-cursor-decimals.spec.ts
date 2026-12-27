import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Behavior proofs for the step-1C widening of the direct VALUES cursor: signed fixed-point
// decimals, leading-dot decimals and exponent forms now scan straight from the statement text.
// Nodes are built by the same scanNumber/numericLiteral/unaryNode calls the general path makes,
// so every accepted form is pinned against the standalone Peggy build, and every rejected form
// (space after a sign, two signs, `1e`-style scan failures, dot tails) keeps abandoning with the
// general path's existing behavior.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

const GOOD = "INSERT INTO good_t (a,b,c) VALUES (1,'x',NULL),(2,'it''s',?)"
const goodAst = peggy.astify(GOOD, opts)

function assertResumeAfter(label: string): void {
  assert.deepStrictEqual(parser.astify(GOOD, opts), goodAst, `resume after ${label}`)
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

function firstRowCells(sql: string): unknown[] {
  const ast = parser.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  return ast.values.values[0].value
}

// Cell 1 of `INSERT INTO t (a,b) VALUES (<form>,1),(1,2)` scanned by the cursor; the same form
// forced through the general path (leading `1+0,` cell) must produce the identical node.
function assertCursorNode(form: string, expected: unknown): void {
  const cursor = `INSERT INTO t (a,b) VALUES (${form},1),(1,2)`
  const general = `INSERT INTO t (a,b) VALUES (1+0,${form}),(1,2)`
  assertMatchesPeggy(cursor)
  assertMatchesPeggy(general)
  assert.deepStrictEqual(firstRowCells(cursor)[0], expected, `cursor node for ${form}`)
  assert.deepStrictEqual(firstRowCells(general)[1], expected, `general node for ${form}`)
}

test('every accepted signed/decimal/exponent form emits the exact Peggy node, cursor and general', () => {
  assertCursorNode('7.25', { type: 'number', value: 7.25 })
  assertCursorNode('-7.25', { type: 'number', value: -7.25 })
  assertCursorNode('+7.25', { type: 'number', value: '+7.25' }) // round-trip keeps the text
  assertCursorNode('7.', { type: 'number', value: 7 })
  assertCursorNode('-7.', { type: 'number', value: -7 })
  assertCursorNode('0.0', { type: 'number', value: '0.0' })
  assertCursorNode('-0.0', { type: 'number', value: '-0.0' })
  assertCursorNode('-0', { type: 'number', value: -0 })
  assertCursorNode('+0', { type: 'number', value: 0 })
  assertCursorNode('.5', { type: 'number', value: 0.5 })
  assertCursorNode('1.234567890123456789', { type: 'number', value: '1.234567890123456789' })
  assertCursorNode('007.50', { type: 'number', value: '007.50' })
  assertCursorNode('1e5', { type: 'number', value: '1e5' })
  assertCursorNode('-1e5', { type: 'number', value: '-1e5' })
  assertCursorNode('1.5e-3', { type: 'number', value: '1.5e-3' })
  assertCursorNode('1E+5', { type: 'number', value: '1E+5' })
  assertCursorNode('.5e1', { type: 'number', value: '0.5e1' })
  assertCursorNode('1.e5', { type: 'number', value: '1e5' })
  assertCursorNode('-9007199254740993', { type: 'bigint', value: '-9007199254740993' })
  assertCursorNode('9223372036854775807.25', { type: 'number', value: '9223372036854775807.25' })
  // The -0 value survives deep equality (Object.is), not just JSON.
  assert.ok(Object.is((firstRowCells('INSERT INTO t (a,b) VALUES (-0,1)') as Array<{ value: unknown }>)[0].value, -0))
  // Signed leading-dot forms are the unary wrapper parseUnary builds, key order included.
  assertCursorNode('-.5', { type: 'unary_expr', operator: '-', expr: { type: 'number', value: 0.5 } })
  assertCursorNode('+.5', { type: 'unary_expr', operator: '+', expr: { type: 'number', value: 0.5 } })
  assertCursorNode('-.5e1', { type: 'unary_expr', operator: '-', expr: { type: 'number', value: '0.5e1' } })
})

test('rejected numeric forms keep abandoning to the general path with Peggy behavior', () => {
  const cases = [
    'INSERT INTO t VALUES (- 7.25,1)',   // space after sign: wrapper of a positive literal
    'INSERT INTO t VALUES (-  .5,1)',
    'INSERT INTO t VALUES (--7.25,1)',   // two signs
    'INSERT INTO t VALUES (-NULL,1)',
    'INSERT INTO t VALUES (-1,1e5x,1x,1e,7..1,.-1,1.e,.e1,.5.,5..5,1.2.3,1)',
    'INSERT INTO t VALUES (+ +7,1)',
    'INSERT INTO t VALUES (-0x41,1)',
    'INSERT INTO t VALUES (-f(1),1)',
    'INSERT INTO t VALUES (1e,2),(1x,2)',
    'INSERT INTO t VALUES (1.e,2)',
    'INSERT INTO t VALUES (.x,1)',
    'INSERT INTO t VALUES (..5,1)',
    'INSERT INTO t VALUES (7.25 COLLATE utf8mb4_bin,1)',
  ]
  for (const sql of cases) assertMatchesPeggy(sql)
})

test('the bench mixed row is fully cursor-eligible and equals Peggy row for row', () => {
  const sql = 'INSERT INTO t (a,b,c,d,e,f) VALUES ' +
    Array.from({ length: 120 }, (_, i) => `(${i},'it''s, (${i})',-7.25,NULL,?,DEFAULT)`).join(',')
  const ref = peggy.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  const cand = parser.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  assert.ok(isDeepStrictEqual(cand, ref))
  for (const row of cand.values.values) {
    assert.deepStrictEqual(row.value[2], { type: 'number', value: -7.25 })
  }
  // Decimal variants across the row keep matching: signed spaces abandon but land on the same AST.
  const variants = 'INSERT INTO t (a,b,c,d,e,f) VALUES ' +
    Array.from({ length: 60 }, (_, i) => `(${i},'x',-${i}.5,NULL,?,DEFAULT)`).join(',') +
    ',(1,\'y\',- 7.25,NULL,?,1+2),(2,\'z\',.5e1,NULL,?,+7)'
  assertMatchesPeggy(variants)
})

test('error positions after decimal cursor rows match Peggy', () => {
  const broken = 'INSERT INTO t (a,b) VALUES ' +
    Array.from({ length: 150 }, (_, i) => `(${i},-7.25)`).join(',') +
    ",(300,'y' 400)"
  let candErr: unknown = null
  let peggyErr: unknown = null
  try { parser.parse(broken, opts) } catch (error) { candErr = error }
  try { peggy.parse(broken, opts) } catch (error) { peggyErr = error }
  assert.deepStrictEqual(errorShape(candErr), errorShape(peggyErr), 'broken tail after decimals')
  assertResumeAfter('broken tail after decimals')
  const unclosed = 'INSERT INTO t (a,b) VALUES ' +
    Array.from({ length: 90 }, (_, i) => `(-${i}.5,7.25e1)`).join(',') + ',(1,2'
  let candErr2: unknown = null
  let peggyErr2: unknown = null
  try { parser.parse(unclosed, opts) } catch (error) { candErr2 = error }
  try { peggy.parse(unclosed, opts) } catch (error) { peggyErr2 = error }
  assert.deepStrictEqual(errorShape(candErr2), errorShape(peggyErr2), 'unclosed after decimals')
  assertResumeAfter('unclosed after decimals')
})

test('late row abandonment with decimals after hundreds of cursor decimal rows', () => {
  const good = Array.from({ length: 300 }, (_, i) => `(${i},'x ${i}',-${i}.25,NULL,?,DEFAULT)`).join(',')
  assertMatchesPeggy(`INSERT INTO t (a,b,c,d,e,f) VALUES ${good},(1,'s',- -7.25,NULL,?,1+2)`)
  assertMatchesPeggy(`INSERT INTO t (a,b,c,d,e,f) VALUES ${good},(1,'s',7..1,NULL,?,DEFAULT)`)
  assertMatchesPeggy(`INSERT INTO t (a,b,c,d,e,f) VALUES ${good},(1e5,?)`)
})

test('width mismatch with decimal cursor rows matches Peggy, both APIs', () => {
  const sql = 'INSERT INTO t (a,b,c) VALUES ' +
    Array.from({ length: 80 }, (_, i) => `(${i},-7.25,7.25e-1)`).join(',') + ',(1,-2.5)'
  let candErr: unknown = null
  let peggyErr: unknown = null
  try { parser.astify(sql, opts) } catch (error) { candErr = error }
  try { peggy.astify(sql, opts) } catch (error) { peggyErr = error }
  assert.notStrictEqual(candErr, null)
  assert.deepStrictEqual(errorShape(candErr), errorShape(peggyErr), 'decimal width mismatch')
  assertResumeAfter('decimal width mismatch')
  const extra = 'INSERT INTO t (a) VALUES (1.5),(2.5),(3.5,4)'
  assertMatchesPeggy(extra)
})

test('resume-after-error on the same parser: decimal declines then a good decimal insert parses', () => {
  const broken = 'INSERT INTO t VALUES (1.e,2),(3,4)'
  assert.throws(() => parser.parse(broken, opts))
  assertResumeAfter('scan-fail decimal')
  const decimal = 'INSERT INTO t (a,b,c) VALUES (-7.25,1.5e3,.25),(3,4,5)'
  assert.deepStrictEqual(parser.astify(decimal, opts), peggy.astify(decimal, opts))
})

test('decimal cursor rows stay independent across parses and mutations', () => {
  const sql = 'INSERT INTO t (a,b,c) VALUES (1,-7.25,2.5e-1),(DEFAULT,.5,-0)'
  const expected = peggy.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  const first = parser.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  const second = parser.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  assert.ok(isDeepStrictEqual(first, expected))
  assert.notStrictEqual(first.values.values[0].value, second.values.values[0].value)
  first.values.values[0].value.push({ type: 'column_ref', table: null, column: 'evil' })
  first.values.values[1].value[2] = { type: 'origin', value: 'poison' }
  assert.ok(isDeepStrictEqual(second, expected))
})

test('fully-cursored decimal rows keep prev-sensitive tails and ODKU behavior', () => {
  const cases = [
    'INSERT INTO t VALUES (-7.25),(-7.25) divx',
    'INSERT INTO t VALUES (7.25),(0.0) DIVx',
    'INSERT INTO t VALUES (-.5),(1.5e3) modey',
    'INSERT INTO t (a,b) VALUES (1,-2.5),(3,4.5) ON DUPLICATE KEY UPDATE a = VALUES(a) * -2.5',
    'INSERT INTO t (a,b) VALUES (1.5,2.5),(3.5,4.5) AS new (x,y) ON DUPLICATE KEY UPDATE a = new.x',
    'REPLACE INTO t VALUES (1,-7.25,DEFAULT),(2,+.5,NULL)',
  ]
  for (const sql of cases) assertMatchesPeggy(sql)
})
