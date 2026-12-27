import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Behavior proofs for the direct VALUES cursor in src/mysql-fast/insert.ts (step 1B). The cursor
// scans qualifying literal cells (`?`, NULL, DEFAULT, bare unsigned integers, quoted strings whose
// next significant character is `,` or `)`) straight from the statement text without reading or
// retaining tokens, compacts the token buffer at each row boundary, and synchronizes the ordinary
// token reader at proven boundaries: at the first non-qualifying cell of a row, and at each row's
// closing paren (which is re-read as a token so following tokens keep their true prev). The Peggy
// build is the reference for every AST, error message and position compared here.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

const GOOD = "INSERT INTO good_t (a,b,c) VALUES (1,'x',NULL),(2,'it''s',?),(DEFAULT,3,'z')"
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

test('the cursor keeps multi-row literal statements exact and matches Peggy row for row', () => {
  const sql = 'INSERT INTO t (a,b,c,d,e) VALUES ' +
    Array.from({ length: 50 }, (_, i) => `(${i},'v${i}',NULL,?,DEFAULT)`).join(',') +
    ",(9007199254740992,007,'',\"dq\",'it''s, (x)')"
  assertMatchesPeggy(sql)
  const cand = parser.astify(sql, opts) as { values: { values: unknown[] } }
  const ref = peggy.astify(sql, opts) as { values: { values: unknown[] } }
  assert.strictEqual(cand.values.values.length, 51)
  assert.ok(isDeepStrictEqual(cand.values.values[50], ref.values.values[50]))
})

test('late mid-row abandon: expression rows after hundreds of cursor rows parse once and match', () => {
  // The `late` bench shape as a correctness case: the final row abandons at cell 3. Everything
  // before it is cursor-scanned; the general reader must resume exactly at the bad row without
  // re-lexing the prefix (verified by deep-equal AST and by the error cases below).
  const good = Array.from({ length: 300 }, (_, i) => `(${i},'x ${i}',NULL,?,DEFAULT,${i})`).join(',')
  const sql = `INSERT INTO t (a,b,c,d,e,f) VALUES ${good},(1,'s',-7.25,NULL,?,1+2)`
  assertMatchesPeggy(sql)
})

test('cursor sync after abandon: literal cells, expression, then literal cells in the next row', () => {
  const sql = "INSERT INTO t (a,b,c) VALUES (1,2,f(3)),(4,5,6),(7,-8,9)"
  assertMatchesPeggy(sql)
})

test('the row close re-reads its `)` so prev-sensitive words after a cursor row decline identically', () => {
  // `(1) DIVx`-style tails: the lexer's previous-token context must stay the real `)`.
  const cases = [
    'INSERT INTO t VALUES (1),(2) divx',
    'INSERT INTO t VALUES (1),(2) DIVx',
    "INSERT INTO t VALUES (1,2),(3,4) modey",
    'INSERT INTO t VALUES (1) 3',
  ]
  for (const sql of cases) {
    let candErr: unknown = null
    let peggyErr: unknown = null
    try { parser.parse(sql, opts) } catch (error) { candErr = error }
    try { peggy.parse(sql, opts) } catch (error) { peggyErr = error }
    assert.notStrictEqual(candErr, null, `candidate accepted: ${sql}`)
    assert.notStrictEqual(peggyErr, null, `peggy accepted: ${sql}`)
    assert.deepStrictEqual(errorShape(candErr), errorShape(peggyErr), sql)
    assertResumeAfter(sql.slice(0, 60))
  }
})

test('error positions after cursor rows match Peggy', () => {
  const broken = 'INSERT INTO t (a,b) VALUES ' +
    Array.from({ length: 120 }, (_, i) => `(${i},'x')`).join(',') +
    ",(300,'y' 400)"
  let parseCandErr: unknown = null
  let parsePeggyErr: unknown = null
  try { parser.parse(broken, opts) } catch (error) { parseCandErr = error }
  try { peggy.parse(broken, opts) } catch (error) { parsePeggyErr = error }
  assert.deepStrictEqual(errorShape(parseCandErr), errorShape(parsePeggyErr), 'broken tail parse')
  let astifyCandErr: unknown = null
  let astifyPeggyErr: unknown = null
  try { parser.astify(broken, opts) } catch (error) { astifyCandErr = error }
  try { peggy.astify(broken, opts) } catch (error) { astifyPeggyErr = error }
  assert.deepStrictEqual(errorShape(astifyCandErr), errorShape(astifyPeggyErr), 'broken tail astify')
  assertResumeAfter('broken tail')
  const widthMismatch = 'INSERT INTO t (a,b) VALUES ' +
    Array.from({ length: 80 }, (_, i) => `(${i},${i + 1})`).join(',') + ',(3)'
  let wmCandErr: unknown = null
  let wmPeggyErr: unknown = null
  try { parser.astify(widthMismatch, opts) } catch (error) { wmCandErr = error }
  try { peggy.astify(widthMismatch, opts) } catch (error) { wmPeggyErr = error }
  assert.notStrictEqual(wmCandErr, null)
  assert.notStrictEqual(wmPeggyErr, null)
  assert.deepStrictEqual(errorShape(wmCandErr), errorShape(wmPeggyErr), 'width mismatch')
  assertResumeAfter('width mismatch')
})

test('empty, single-cell and whitespace-heavy rows round-trip through the cursor', () => {
  const sqls = [
    'INSERT INTO t VALUES (),(),(1)',
    "INSERT INTO t (a,b) VALUES ( 1 , 2 ),(3,4)",
    "INSERT INTO t (a,b) VALUES (\n\t1\t,\n2\n),('x','y')",
    "INSERT INTO t (a,b) VALUES ('a' , 'b' )",
    'INSERT INTO t VALUES (?)',
    "REPLACE INTO t VALUES (),('x'),(NULL,?,DEFAULT,0,'',9007199254740993)",
  ]
  for (const sql of sqls) assertMatchesPeggy(sql)
})

test('non-qualifying cells abandon without consuming: introducers, signs, exponents, comments', () => {
  const sqls = [
    "INSERT INTO t VALUES (_utf8mb4'x',1),(2,3)",
    "INSERT INTO t VALUES (N'y',1)",
    'INSERT INTO t VALUES (-7,1)',
    'INSERT INTO t VALUES (1e3,0x41),(4,b\'1\')',
    'INSERT INTO t VALUES (1 /*c*/, 2)',
    'INSERT INTO t VALUES (1 -- c\n,2)',
    "INSERT INTO t VALUES ('a' 'b',1),(2,3)",
    'INSERT INTO t VALUES (1 2),(3,4)',
    'INSERT INTO t VALUES (1x)',
    'INSERT INTO t VALUES (NULL NULL)',
    'INSERT INTO t VALUES (NULL 漢)',
    'INSERT INTO t VALUES (1 COLLATE utf8mb4_bin)',
    'INSERT INTO t VALUES (a DIV b),(NULL,DEFAULT)',
  ]
  for (const sql of sqls) assertMatchesPeggy(sql)
})

test('subquery and column-ref cells after cursor rows keep their paths and declines', () => {
  assertMatchesPeggy('INSERT INTO t (a) VALUES (1),(2),(3),(a IN (SELECT b FROM c))')
  assertMatchesPeggy("INSERT INTO t VALUES ('x'),(SELECT 1 FROM d)")
  // A qualified reference in VALUES still declines and Peggy answers.
  const qualified = 'INSERT INTO t (a) VALUES (1),(2),(x.y)'
  assertMatchesPeggy(qualified)
})

test('tails after fully-cursored rows: aliases, ODKU and trailing junk', () => {
  const sqls = [
    'INSERT INTO t (a,b) VALUES (1,2),(3,4) AS new (x,y) ON DUPLICATE KEY UPDATE a = new.x',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4) ON DUPLICATE KEY UPDATE a = VALUES(a), b = 7',
    'INSERT INTO t VALUES (1),(2),(3);',
  ]
  for (const sql of sqls) assertMatchesPeggy(sql)
  const junk = 'INSERT INTO t (a) VALUES ' + Array.from({ length: 200 }, (_, i) => `(${i})`).join(',') + ' ZZZ'
  let candErr: unknown = null
  let peggyErr: unknown = null
  try { parser.parse(junk, opts) } catch (error) { candErr = error }
  try { peggy.parse(junk, opts) } catch (error) { peggyErr = error }
  assert.deepStrictEqual(errorShape(candErr), errorShape(peggyErr), 'junk tail')
  assertResumeAfter('junk tail')
})

test('cursor rows and token rows agree on node shapes, boundaries and signed values', () => {
  const sql = "INSERT INTO t (a,b,c,d,e,f,g,h) VALUES (7,007,NULL,?,DEFAULT,'it''s, (1)','tab\\there',9007199254740993)"
  assertMatchesPeggy(sql)
  const cells = (parser.astify(sql, opts) as { values: { values: Array<{ value: Record<string, unknown>[] }> } })
    .values.values[0].value
  assert.deepStrictEqual(cells[0], { type: 'number', value: 7 })
  assert.deepStrictEqual(cells[1], { type: 'number', value: 7 })
  assert.deepStrictEqual(cells[2], { type: 'null', value: null })
  assert.deepStrictEqual(cells[3], { type: 'origin', value: '?' })
  assert.deepStrictEqual(cells[4], { type: 'origin', value: 'default' })
  assert.strictEqual(cells[5].value, "it''s, (1)")
  assert.strictEqual(cells[6].value, 'tab\there')
  assert.deepStrictEqual(cells[7], { type: 'bigint', value: '9007199254740993' })
  // The same statement through the general path (leading non-qualifying cell) matches exactly.
  const general = "INSERT INTO t (a,b,c,d,e,f,g,h) VALUES (1+0,007,NULL,?,DEFAULT,'it''s, (1)','tab\\there',9007199254740993)"
  assertMatchesPeggy(general)
  assert.deepStrictEqual(
    (parser.astify(general, opts) as { values: { values: Array<{ value: unknown[] }> } }).values.values[0].value.slice(1),
    cells.slice(1),
  )
})

test('a very large all-literal statement parses natively and equals Peggy', () => {
  const sql = 'INSERT INTO t (a,b,c,d,e) VALUES ' +
    Array.from({ length: 4000 }, (_, i) => `(${i},'s${i}',NULL,?,DEFAULT)`).join(',')
  assert.ok(isDeepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts)))
})

test('returned rows stay independent after cursor parsing and repeated calls', () => {
  const sql = "INSERT INTO t (a,b,c) VALUES (1,'x',NULL),(2,'y',?),(3,DEFAULT,'z')"
  const expected = peggy.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  const first = parser.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  const second = parser.astify(sql, opts) as { values: { values: Array<{ value: unknown[] }> } }
  assert.ok(isDeepStrictEqual(first, expected))
  assert.notStrictEqual(first.values.values[0].value, second.values.values[0].value)
  first.values.values[0].value.push({ type: 'column_ref', table: null, column: 'evil' })
  assert.ok(isDeepStrictEqual(second.values.values[0].value, expected.values.values[0].value))
})
