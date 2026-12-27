import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Behavior proofs for the literal-only VALUES fast loop in src/mysql-fast/insert.ts (step 1A).
// The loop emits final value nodes directly for `?`, NULL, DEFAULT, simple unsigned integers and
// simple quoted strings when the next token is the row comma or closing paren; the first cell in
// a row that does not qualify abandons the loop for that row, and the existing expression path
// continues from that cell unchanged. The Peggy build is the reference for every AST, error
// message and position compared here.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string, pos: number | null } {
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

// A correct 3-row AST that must come back unchanged after any earlier decline on the same parser.
const GOOD = "INSERT INTO good_t (a,b,c) VALUES (1,'x',NULL),(2,'it''s',?),(DEFAULT,3,'z')"
const goodAst = peggy.astify(GOOD, opts)

function assertResumeAfter(label: string): void {
  assert.deepStrictEqual(parser.astify(GOOD, opts), goodAst, `resume after ${label}`)
}

function assertMatchesPeggy(sql: string): void {
  assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts), sql)
  assert.deepStrictEqual(parser.parse(sql, opts), peggy.parse(sql, opts), sql)
}

const POSITIVES = [
  // Fully literal rows: every cell qualifies through the closing paren.
  'INSERT INTO t (a,b,c,d,e,f) VALUES (1,2,3,4,5,6)',
  "INSERT INTO t (a,b,c,d,e,f) VALUES (1,'x',NULL,?,DEFAULT,2),(0,'',-0,DEFAULT,NULL,9007199254740993)",
  'INSERT INTO t VALUES (?,?,?,?,?,?)',
  'INSERT INTO t VALUES (9007199254740991,9007199254740992,9223372036854775807,0009007199254740993)',
  // First cell non-qualifying, rest still parsed: expression, decimal, sign, adjacent strings.
  'INSERT INTO t VALUES (f(1),1,2)',
  'INSERT INTO t VALUES (1,f(2),3)',
  'INSERT INTO t VALUES (1,2,f(3))',
  'INSERT INTO t VALUES (1+2,3,4)',
  "INSERT INTO t VALUES ('a' 'b','c',1)",
  'INSERT INTO t VALUES (-7.25,1,2)',
  'INSERT INTO t VALUES (+7,1,NULL)',
  'INSERT INTO t VALUES (1e3,0x41,b\'101\',X\'41\')',
  'INSERT INTO t VALUES (.5,1.,007)',
  // Empty rows, single-cell rows, mixed case literals and spacing.
  'INSERT INTO t VALUES (),(),(1)',
  'INSERT INTO t (a) VALUES (NULL),(default),(?),(1),(\'s\')',
  "insert into t values ( 1 , 'x' , default )",
  // Abandon then close in the same row; tail cells keep the general path.
  "INSERT INTO t (a,b,c,d,e,f) VALUES (1,'x',-7.25,NULL,?,DEFAULT),(1,'y',3,NULL,?,DEFAULT)",
  // Row aliases and ODKU after literal rows; REPLACE shares the loop.
  'INSERT INTO t (a,b) VALUES (1,2),(3,4) AS new ON DUPLICATE KEY UPDATE a = new.b',
  "REPLACE INTO t (a,b,c) VALUES (1,'x',NULL),(?,DEFAULT,2)",
  "REPLACE INTO t VALUES (-0),(9007199254740993),('it''s, (1)')",
  "INSERT INTO t VALUES ('ünïcödé 漢字😀','a\\b','\\t\\q\\\\','')",
  "INSERT INTO t VALUES (_utf8mb4'x',N'y',_binary'z',1)",
  // Forms the fast path declines so Peggy answers: singular VALUE, a comment, ROW rows.
  'INSERT INTO t VALUE (1)',
  'INSERT INTO t VALUES (1 /* c */, 2)',
  'INSERT INTO t VALUES ROW(1,2)',
  'INSERT INTO t VALUES (1x)',
]

test('literal VALUES cells parse natively and match Peggy', () => {
  for (const sql of POSITIVES) assertMatchesPeggy(sql)
})

function rowValues(sql: string, rowIndex: number): Array<Record<string, unknown>> {
  const ast = parser.astify(sql, opts) as { values: { values: Array<{ value: Array<Record<string, unknown>> }> } }
  return ast.values.values[rowIndex].value
}

test('the literal loop emits the exact node shapes and keeps signed-zero and bigint texts', () => {
  const cells = rowValues('INSERT INTO t (a,b,c,d,e,f,g,h) VALUES (7,007,NULL,?,DEFAULT,\'it\'\'s, (1)\',\'tab\\there\',\'a\\\\b\')', 0)
  assert.deepStrictEqual(cells[0], { type: 'number', value: 7 })
  assert.deepStrictEqual(cells[1], { type: 'number', value: 7 })
  assert.deepStrictEqual(cells[2], { type: 'null', value: null })
  assert.deepStrictEqual(cells[3], { type: 'origin', value: '?' })
  assert.deepStrictEqual(cells[4], { type: 'origin', value: 'default' })
  // Peggy keeps a doubled quote as two characters in the value, and the loop emits token.value
  // unchanged, so the fidelity is the scanner's, verified against Peggy.
  assert.strictEqual(cells[5].value, "it''s, (1)")
  assert.deepStrictEqual(parser.astify('INSERT INTO t (a,b,c) VALUES (1,\'it\'\'s, (1)\',2)', opts),
    peggy.astify('INSERT INTO t (a,b,c) VALUES (1,\'it\'\'s, (1)\',2)', opts))
  assert.strictEqual(cells[6].value, 'tab\there')
  assert.strictEqual(cells[7].value, 'a\\\\b')

  const bounds = rowValues('INSERT INTO t (a,b,c,d,e) VALUES (9007199254740991,9007199254740992,9007199254740993,9223372036854775807,0009007199254740993)', 0)
  assert.deepStrictEqual(bounds[0], { type: 'number', value: 9007199254740991 })
  assert.deepStrictEqual(bounds[1], { type: 'bigint', value: '9007199254740992' })
  assert.deepStrictEqual(bounds[2], { type: 'bigint', value: '9007199254740993' })
  assert.deepStrictEqual(bounds[3], { type: 'bigint', value: '9223372036854775807' })
  assert.deepStrictEqual(bounds[4], { type: 'bigint', value: '0009007199254740993' })

  const zeros = rowValues('INSERT INTO t (a,b,c) VALUES (-0,00,+0)', 0)
  assert.ok(Object.is(zeros[0].value, -0), 'signed zero keeps -0')
  assert.strictEqual(zeros[1].value, 0)
  assert.strictEqual(zeros[2].value, 0)

  // The same statement through the general path (one non-qualifying leading cell) matches.
  assert.deepStrictEqual(rowValues('INSERT INTO t (a,b,c,d,e) VALUES (1+0,9007199254740991,9007199254740992,007,-0)', 0),
    (peggy.astify('INSERT INTO t (a,b,c,d,e) VALUES (1+0,9007199254740991,9007199254740992,007,-0)', opts) as { values: { values: Array<{ value: unknown[] }> } }).values.values[0].value)
})

test('rows after a non-qualifying cell keep both paths in one statement identically', () => {
  const sql = "INSERT INTO t (a,b,c) VALUES (1,'x',2),(3,-7.25,'y'),(NULL,?,DEFAULT),(4,'a' 'b',5),(6,7e1,8)"
  assertMatchesPeggy(sql)
  const ast = parser.astify(sql, opts) as { values: { values: Array<{ value: Array<Record<string, unknown>> }> } }
  assert.strictEqual(ast.values.values[2].value[0].type, 'null')
  assert.strictEqual(ast.values.values[2].value[1].type, 'origin')
  assert.strictEqual(ast.values.values[2].value[2].type, 'origin')
  // Adjacent strings still concatenate into one node, not two literal cells.
  assert.strictEqual(ast.values.values[3].value[1].type, 'single_quote_string')
  assert.strictEqual(ast.values.values[3].value[1].value, 'ab')
  // Exponent cells keep the number-node text form of the old path.
  assert.strictEqual(ast.values.values[4].value[1].type, 'number')
})

const REJECTED = [
  'INSERT INTO t (a,b) VALUES (1,2',
  'INSERT INTO t (a,b) VALUES (1,2),(3,4',
  "INSERT INTO t VALUES ('abc",
  'INSERT INTO t VALUES (1,,2)',
  'INSERT INTO t VALUES (1) garbage',
  'INSERT INTO t VALUES (1))',
  'INSERT INTO t (a,b) VALUES (1)',
  'INSERT INTO t (a,b,c) VALUES (1,2)',
  'INSERT INTO t (a) VALUES (1,2,3)',
  'INSERT INTO t (a,b) VALUES (1,2),(3)',
  'INSERT INTO t VALUES (NULL NULL)',
  'INSERT INTO t VALUES (1 2)',
  'INSERT INTO t VALUES (1,)',
  "INSERT INTO t VALUES ('a')('b')",
  'INSERT INTO t (a) VALUES (1) AS new',
  'REPLACE INTO t (a) VALUES (1) AS new ON DUPLICATE KEY UPDATE a = 1',
  'REPLACE INTO t VALUES (1,2)(3,4)',
  "INSERT INTO t VALUES ('a\\",
  'INSERT INTO t VALUES ' + Array.from({ length: 300 }, (_, i) => `(${i},'x',NULL,?,DEFAULT)`).join(',') + ",(900,'y' 400)",
]

test('malformed VALUES rows decline to Peggy with the same message and position', () => {
  for (const sql of REJECTED) {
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

test('a width mismatch after many fast rows still throws from Peggy', () => {
  const sql = 'INSERT INTO t (a,b) VALUES ' + Array.from({ length: 200 }, (_, i) => `(${i},${i + 1})`).join(',') + ',(3)'
  assert.throws(() => parser.astify(sql, opts))
  assert.throws(() => peggy.astify(sql, opts))
  assertResumeAfter('width mismatch tail')
})

test('returned rows are independent and later calls are unaffected', () => {
  const sql = "INSERT INTO t (a,b,c) VALUES (1,'x',NULL),(2,'y',?),(3,DEFAULT,'z')"
  const expected = peggy.astify(sql, opts) as { values: { values: Array<{ value: Array<Record<string, unknown>> }> } }
  const ast = parser.astify(sql, opts) as { values: { values: Array<{ value: Array<Record<string, unknown>> }> } }
  assert.ok(isDeepStrictEqual(ast, expected))
  // Mutating row 0's value array and one node leaves rows 1 and 2 and the shared arrays distinct.
  ast.values.values[0].value.push({ type: 'column_ref', table: null, column: 'evil' })
  delete ast.values.values[0].value[1].value
  assert.ok(isDeepStrictEqual(ast.values.values[1].value, expected.values.values[1].value))
  assert.ok(isDeepStrictEqual(ast.values.values[2].value, expected.values.values[2].value))
  // A later call on the same parser is exact again, and rows never share node identity.
  const again = parser.astify(sql, opts) as typeof ast
  assert.ok(isDeepStrictEqual(again, expected))
  assert.notStrictEqual(again.values.values[0].value, again.values.values[1].value)
  assert.notStrictEqual(again.values.values[0].value[2], again.values.values[2].value[0])
  const viaParse = parser.parse(sql, opts) as { ast: typeof ast }
  assert.ok(isDeepStrictEqual(viaParse.ast, expected))
  assert.notStrictEqual(viaParse.ast.values.values[0].value, again.values.values[0].value)
})

test('the literal loop keeps statements native under MYSQL_FAST_ONLY_TRAP=1', () => {
  const native = [
    'INSERT INTO t (a,b,c,d,e,f) VALUES (1,\'x\',-7.25,NULL,?,DEFAULT),(2,\'y\',3,NULL,?,DEFAULT)',
    'INSERT INTO t VALUES (?,?,?,?,?,?)',
    'INSERT INTO t VALUES (1,2,3),(4,5,6),(7,8,9)',
    "REPLACE INTO t (a,b,c,d,e,f) VALUES (1,'x',-7.25,NULL,?,DEFAULT)",
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(native)}) { p.astify(sql, { database: 'MySQL' }); p.parse(sql, { database: 'MySQL' }); }
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})
