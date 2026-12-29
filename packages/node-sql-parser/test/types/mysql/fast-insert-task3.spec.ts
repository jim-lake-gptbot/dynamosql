import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs'

// Behavior proofs for the Task 3 changes in src/mysql-fast/insert.ts: rows commit directly into
// the statement's final rows array (E1), the `,`/`)` gate reads the delimiter character before
// any whitespace skip (E2a), and quoted cells may take a no-escape fast scan that falls back to
// the general reader on doubled quotes or backslashes (E2b). Every accepted statement keeps
// byte-identical ASTs and stays native; every rejected one keeps the exact Peggy error, route
// and position. `a` and `b` name table columns.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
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

function assertNative(sql: string): void {
  process.env.MYSQL_FAST_ONLY_TRAP = '1'
  try {
    assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts))
    assert.deepStrictEqual(parser.parse(sql, opts), peggy.parse(sql, opts))
  } finally {
    delete process.env.MYSQL_FAST_ONLY_TRAP
  }
}

function rowsOf(sql: string): { value: unknown[], prefix: string | null }[] {
  const ast = parser.astify(sql, opts) as { values: { values: { value: unknown[], prefix: string | null }[] } }
  return ast.values.values
}

test('E1: a long run commits rows in place and stays native', () => {
  const sql = 'INSERT INTO t (a,b) VALUES ' +
    Array.from({ length: 400 }, (_, i) => `(${i},'x${i}')`).join(',')
  assertMatchesPeggy(sql)
  assertNative(sql)
  assert.equal(rowsOf(sql).length, 400)
})

test('E1: the ROW prefix lands on the frame row already committed in the array', () => {
  const sql = 'INSERT INTO t (a,b) VALUES ROW(1,2),(3,4),(5,6)'
  assertMatchesPeggy(sql)
  assertNative(sql)
  const rows = rowsOf(sql)
  assert.deepStrictEqual(rows.map((r) => r.prefix), ['row', null, null])
})

test('E1: a ROW-prefixed row mid-statement starts a fresh frame with prefix order intact', () => {
  const sql = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),ROW(5,6),(7,8),ROW(9,10),(11,12)'
  assertMatchesPeggy(sql)
  assertNative(sql)
  assert.deepStrictEqual(rowsOf(sql).map((r) => r.prefix), [null, null, 'row', null, 'row', null])
})

test('E1: a mid-run decline discards committed rows and reproduces the Peggy error exactly', () => {
  // Column count mismatch on the last row of a long run: width check must see every row and the
  // error must come from Peggy at the original position.
  const sql = 'INSERT INTO t (a,b) VALUES ' +
    Array.from({ length: 200 }, (_, i) => `(${i},${i})`).join(',') + ',(1)'
  assertMatchesPeggy(sql)
})

test('E1: a failed run leaves the parser reusable and a later statement matches', () => {
  const bad = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),(@x,5)'
  assertMatchesPeggy(bad)
  const good = 'INSERT INTO t (a,b) VALUES (7,8),(9,10),(11,12)'
  assertNative(good)
})

test('E2: comments between rows end the run and the reader continues at the right place', () => {
  const sql = 'INSERT INTO t (a,b) VALUES (1,2),(3,4) /* c */ ,(5,6) -- tail\n,(7,8),(9,10)'
  assertMatchesPeggy(sql)
  assertNative(sql)
  assert.equal(rowsOf(sql).length, 5)
})

test('E2: comments between cells sit inside the whitespace gate', () => {
  const sql = 'INSERT INTO t (a,b) VALUES (1 /*x*/, 2),(3,# y\n4),(5, /*z*/ 6)'
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E2: whitespace around every cell boundary keeps positions exact', () => {
  const sql = "INSERT INTO t (a,b) VALUES ( 1 , 'it''s' ) , ( -0.5 , NULL ) , ( 2 , ? )"
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E2: a late arithmetic cell after long literal runs', () => {
  const sql = 'INSERT INTO t (a,b) VALUES ' +
    Array.from({ length: 150 }, (_, i) => `(${i},${i + 1})`).join(',') + ',(1+2,3)'
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E2: escaped strings through the same cell gate', () => {
  const sql = "INSERT INTO t (a,b) VALUES ('a\\'b',2),('c\\\\d',3),('\\0nul',4)," +
    "('e\\qf',5),('g\\bh',6),('i''j',7),('k''''l',8)"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const rows = parser.astify(sql, opts) as { values: { values: { value: { value: unknown }[] }[] } }
  // Only \b \f \n \r \t decode; every other escape keeps both characters, and a doubled quote is
  // kept as two quote characters (the scanner decodes nothing else from the typed text).
  assert.deepStrictEqual(rows.values.values.map((r) => r.value[0].value),
    ["a\\'b", 'c\\\\d', '\\0nul', 'e\\qf', 'g\bh', "i''j", "k''''l"])
})

test('E2: backslash before a quote-ending run and after the closing quote', () => {
  assertMatchesPeggy("INSERT INTO t (a) VALUES ('x\\'),(2)")   // unterminated-ish: the escape eats the quote
  assertMatchesPeggy("INSERT INTO t (a,b) VALUES ('a\\'',1),('b\\',2)")
  assertMatchesPeggy("INSERT INTO t (a,b) VALUES ('c''',1),('d',2)")
})

test('E2: plain no-escape strings keep exact text, including unicode and doubling nearby', () => {
  const sql = "INSERT INTO t (a,b,c,d,e) VALUES ('plain', 'héllo 世界 😀', 'O''Neil', '', 'it''s, (1)')"
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E2: introducer and double-quoted cells keep the general reader route', () => {
  const sql = 'INSERT INTO t (a,b,c) VALUES (_utf8\'x\', N\'y\', "d\\"q"),(1,2,3)'
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E2: REPLACE INTO takes the same run path, including escapes and trailing tails', () => {
  const sql = "REPLACE INTO t (a,b) VALUES (1,'a\\'b'),(2,'it''s'),(-0.0,'z')"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const ast = parser.astify(sql, opts) as { type: string, values: { values: unknown[] } }
  assert.equal(ast.type, 'replace')
  assert.equal(ast.values.values.length, 3)
})

test('E2: ON DUPLICATE KEY UPDATE after a multi-row run', () => {
  const sql = "INSERT INTO t (a,b) VALUES (1,'x'),(2,'y''z') ON DUPLICATE KEY UPDATE b = VALUES(b)"
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E2: last-row width mismatch after a run throws at the Peggy position', () => {
  const sql = "INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,6),(7)"
  assertMatchesPeggy(sql)
})

test('E3: empty rows inside and after a run keep the stream anchors consistent', () => {
  // The dml-routes fixture `INSERT INTO users () VALUES (), ()` regression: the run enters after
  // a token-closed empty row and must re-anchor the next row's `(` through the stream.
  assertMatchesPeggy('INSERT INTO users () VALUES (), ()')
  const sql = 'INSERT INTO users () VALUES (), (), (), ()'
  assertMatchesPeggy(sql)
  assertNative(sql)
  assert.equal(rowsOf(sql).length, 4)
  const mixed = 'INSERT INTO users () VALUES (), (), (1,2), ()'
  assertMatchesPeggy(mixed)
  const width = 'INSERT INTO t (a,b) VALUES (1,2),(),(3,4)'
  assertMatchesPeggy(width)
})

test('E3: a general cell mid-run resumes the cursor at the proven top-level delimiter', () => {
  const sql = 'INSERT INTO t (a,b,c) VALUES (1,2+3,\'x\'),(4,5*6,\'y\'\'z\'),(7,8,9),(CONCAT(\'a\',\'b\'),-1.5,?)'
  assertMatchesPeggy(sql)
  assertNative(sql)
  const ast = parser.astify(sql, opts) as { values: { values: { value: { type: string }[] }[] } }
  assert.deepStrictEqual(ast.values.values.map((r) => r.value.map((e) => e.type)), [
    ['number', 'binary_expr', 'single_quote_string'],
    ['number', 'binary_expr', 'single_quote_string'],
    ['number', 'number', 'number'],
    ['function', 'number', 'origin'],
  ])
})

test('E3: nested commas and parens never end a cell early', () => {
  const sql = "INSERT INTO t (a,b) VALUES (1,FLOOR(2.5,3)),(4,(SELECT 5,6)),(7,8)"
  assertMatchesPeggy(sql)
})

test('E3: general cells with params, subqueries and defaults mixed across a run', () => {
  const sql = "INSERT INTO t (a,b) VALUES (1,?),('a''b',3+4),(DEFAULT,5),(6,7+8),(?,9)"
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E3: a decline inside a hybrid row declines the statement at the same place', () => {
  const sql = 'INSERT INTO t (a,b) VALUES (1,2),(3,4+5),(6,7),(@bad,8),(9,10)'
  assertMatchesPeggy(sql)
})

test('E3: width mismatch where the mismatched row holds a general cell', () => {
  const sql = 'INSERT INTO t (a,b) VALUES (1,2),(3,4+5),(6,7,8)'
  assertMatchesPeggy(sql)
})

test('E3: ODKU and AS alias after a hybrid run', () => {
  const sql = 'INSERT INTO t (a,b) VALUES (1,2),(3,4+5) AS new ON DUPLICATE KEY UPDATE b = new.b + 1'
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('E3: REPLACE through the hybrid run and ODKU decline keep their routes', () => {
  assertMatchesPeggy("REPLACE INTO t (a,b) VALUES (1,2),(3,4+5),('x''y',6)")
  assertMatchesPeggy('INSERT INTO t (a,b) VALUES (1,2),(3,4+5) ON DUPLICATE KEY UPDATE a = b')
})

test('E2: decimals keep their exact text through the changed gate', () => {
  const sql = "INSERT INTO t (a) VALUES (1.50),(007),(-0.0),(9007199254740993)," +
    "(18446744073709551618),(1.e5),(.5),(-.5e1),(1e5)"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const rows = parser.astify(sql, opts) as { values: { values: { value: { type: string, value?: unknown }[] }[] } }
  // Non-round-tripping texts stay as typed; the unary form keeps its wrapper node (compared with
  // Peggy above and shaped in the tuple-run spec), so only its type is asserted here.
  const cells = rows.values.values.map((r) => r.value[0])
  assert.deepStrictEqual(cells[0], { type: 'number', value: '1.50' })
  assert.deepStrictEqual(cells[1], { type: 'number', value: 7 })
  assert.deepStrictEqual(cells[2], { type: 'number', value: '-0.0' })
  assert.deepStrictEqual(cells[3], { type: 'bigint', value: '9007199254740993' })
  assert.deepStrictEqual(cells[4], { type: 'bigint', value: '18446744073709551618' })
  assert.deepStrictEqual(cells[5], { type: 'number', value: '1e5' })
  assert.deepStrictEqual(cells[6], { type: 'number', value: 0.5 })
  assert.equal(cells[7].type, 'unary_expr')
  assert.deepStrictEqual(cells[8], { type: 'number', value: '1e5' })
})

test('standalone VALUE/VALUES statements keep their semantics after E1', () => {
  const sql = "VALUES ROW(1,'a'),ROW(2,'b''c')"
  assertMatchesPeggy(sql)
  assertNative(sql)
})
