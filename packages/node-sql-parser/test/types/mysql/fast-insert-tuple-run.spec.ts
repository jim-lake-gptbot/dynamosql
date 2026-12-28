import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Behavior proofs for the literal tuple run in src/mysql-fast/insert.ts (Task 2): once a VALUES
// row closes entirely through the direct cursor, following plain literal rows are consumed
// directly across `), (` with no per-row compaction, seek or delimiter tokenization. Each
// completed row is committed once; the first non-plain delimiter pair or nonliteral cell resumes
// the ordinary reader at exactly that row/cell. The Peggy build is the reference for every AST,
// error message and position compared here, and the fast-only trap proves native acceptance.
// Every statement in the accepted classes was verified on a local MySQL 8.4 server (scratch db
// zz_t2chk, table t with six VARCHAR columns); the malformed entries are 1064 rejections there
// too. `a` and `b` name table columns in expression-row cases.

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

test('a long literal run matches Peggy row for row and stays native', () => {
  const sql = 'INSERT INTO t (a,b,c,d,e,f) VALUES ' +
    Array.from({ length: 500 }, (_, i) => `(${i},'it''s, (${i})',-7.25,NULL,?,DEFAULT)`).join(',')
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('run rows emit the exact node shapes: signed zero, huge bigint, escapes, unicode', () => {
  const sql = "INSERT INTO t (a) VALUES (-0),(+0),(-0.0),(9007199254740993),(18446744073709551618)," +
    "('a\\n\\t\\b\\f\\r\\q'),(N'x'),('\x00nul'),('héllo 世界 😀'),(007),(1.e5),(+.5e1),(-.5)"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const ast = parser.astify(sql, opts) as { values: { values: { value: { type: string, value: unknown }[] }[] } }
  const rows = ast.values.values.map((row) => row.value[0])
  // Signed zero keeps the signed double; the -0.0 text does not round-trip and stays as typed.
  assert.ok(Object.is(rows[0].value, -0))
  assert.ok(Object.is(rows[1].value, 0))
  assert.deepStrictEqual(rows[2].value, '-0.0')
  assert.deepStrictEqual(rows.slice(3, 5).map((v) => [v.type, v.value]),
    [['bigint', '9007199254740993'], ['bigint', '18446744073709551618']])
  assert.deepStrictEqual(rows[5].value, 'a\n\t\b\f\r\\q')
  assert.deepStrictEqual(rows[6].type, 'natural_string')
  assert.deepStrictEqual(rows.slice(7, 10).map((v) => [v.type, v.value]),
    [['single_quote_string', '\0nul'], ['single_quote_string', 'héllo 世界 😀'], ['number', 7]])
  assert.deepStrictEqual(rows[10].value, '1e5')
  assert.deepStrictEqual(rows.slice(11, 13).map((v) => v.type), ['unary_expr', 'unary_expr'])
  // a multi-cell row in the same run position decodes escapes exactly
  const multi = "INSERT INTO t (a,b,c) VALUES (1,'\\u0041','it''s'),(2,'a\\u00e9b','x\\y'),(3,'','') "
  assertMatchesPeggy(multi)
  assertNative(multi)
  const multiRows = (parser.astify(multi, opts) as { values: { values: { value: { value: unknown }[] }[] } })
    .values.values
  assert.deepStrictEqual(multiRows.map((r) => r.value[1].value), ['A', 'aéb', ''])
  // the scanner keeps a doubled quote as two characters, matching Peggy's value_item text
  assert.deepStrictEqual(multiRows[0].value[2].value, 'it\'\'s')
})

test('a comment between rows ends the run and parses identically', () => {
  const body = Array.from({ length: 300 }, (_, i) => `(${i},${i})`).join(',')
  const sql = `INSERT INTO t (a,b) VALUES ${body},(9,9),(10,10),(11,11)`
  assertMatchesPeggy(sql)
  assertNative(sql)
  for (const comment of [
    'INSERT INTO t (a,b) VALUES (1,2),( -- c\n3,4),(5,6)',
    'INSERT INTO t (a,b) VALUES (1,2),-- c\n(3,4),(5,6)',
    'INSERT INTO t (a,b) VALUES (1,2),(# c\n3,4),(5,6)',
    'INSERT INTO t (a,b) VALUES (1,2),/*c*/(3,4),(5,6)',
    'INSERT INTO t (a,b) VALUES (1,2),(/*c*/3,4),(5,6)',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4),/*!x*/(5,6)',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4),/*unterminated(5,6)',
  ]) assertMatchesPeggy(comment)
})

test('ROW prefixes after a run end it and keep per-row prefixes', () => {
  // MySQL 8.4 requires all-or-nothing ROW prefixes, so the run-ending case it accepts is a
  // ROW row after plain rows only as a syntax rejection; the accepted form mixes none.
  const sql = 'INSERT INTO t (a,b) VALUES ROW(1,2),ROW(3,4),ROW(5,6),ROW (7,8)'
  assertMatchesPeggy(sql)
  assertNative(sql)
  const ast = parser.astify(sql, opts) as { values: { values: { prefix: string | null }[] } }
  assert.deepStrictEqual(ast.values.values.map((r) => r.prefix), ['row', 'row', 'row', 'row'])
  // MySQL 8.4 rejects ROW-mixed-with-paren lists, so the mixed spelling (fast == Peggy, both
  // accept) lives in bench-results/t2-probe.mjs parity, not in this server-accepted spec. The
  // all-ROW list above still proves the run stops on a non-`(` token after the row comma.
})

test('a trailing comma after the last run row is invalid exactly as Peggy', () => {
  for (const sql of [
    'INSERT INTO t (a,b) VALUES (1,2),(3,4),',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4), ',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4),,',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4),(5',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,)',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4),(1,)',
    'INSERT INTO t (a,b) VALUES (1,2),()',
    'INSERT INTO t (a,b) VALUES (), (1,2)',
    'INSERT INTO t (a,b) VALUES (1,2),(3,4)(5,6)',
  ]) assertMatchesPeggy(sql)
})

test('mid-run nonliteral cells resume the reader on that row, not an earlier one', () => {
  for (const tail of [
    ',(9,CONCAT(9,1))', ',(9,(SELECT 1))', ',(9,a)', ',(a,9)', ',(9,1x)', ',(9,NULL1)', ',(9,1e)',
    ',(9,-)', ',(9,--2)', ',(9,DEFAULT a)', ',(9,9) divz',
  ]) {
    const body = Array.from({ length: 250 }, (_, i) => `(${i},${i})`).join(',')
    const sql = `INSERT INTO t (a,b) VALUES ${body}${tail}`
    assertMatchesPeggy(sql)
  }
  // function-call and subquery cells keep Peggy parity (some shapes are declined to Peggy by
  // design; parity is the contract there, not nativeness)
  assertMatchesPeggy('INSERT INTO t (a,b) VALUES (1,CONCAT(a,1)),(4,5),(6,7),(8,9)')
  assertMatchesPeggy('INSERT INTO t (a,b) VALUES (1,2),(3,(SELECT 1)),(4,5),(6,7)')
  assertMatchesPeggy('INSERT INTO t (a,b) VALUES (1,2),(3,(SELECT 1 UNION SELECT 2)),(4,5)')
  // an arithmetic cell inside the first row declines the run frame but later rows re-enter it
  assertMatchesPeggy('INSERT INTO t (a,b) VALUES (1,2+3),(4,5),(6,7)')
})

test('the width mismatch after a long run still throws from Peggy at the same place', () => {
  const body = Array.from({ length: 300 }, (_, i) => `(${i},${i})`).join(',')
  assertMatchesPeggy(`INSERT INTO t (a,b) VALUES ${body},(9,9,9)`)
  assertMatchesPeggy(`INSERT INTO t (a,b) VALUES ${body},(9)`)
})

test('tails after a run: ODKU, AS alias, REPLACE, semicolons and trailing junk', () => {
  for (const tail of [
    ' ON DUPLICATE KEY UPDATE b = VALUES(b) + 1',
    ' ON DUPLICATE KEY UPDATE b = 2, a = a',
    ' AS new ON DUPLICATE KEY UPDATE a = new.b',
    '',
    ';',
    ' ;',
    ' -- tail',
    ' # tail',
    ' /* tail */',
    ' ON',
    ' AS new ON DUPLICATE KEY UPDATE a = 1',
    ' SELECT 1',
  ]) {
    const body = Array.from({ length: 60 }, (_, i) => `(${i},?)`).join(',')
    assertMatchesPeggy(`INSERT INTO t (a,b) VALUES ${body}${tail}`)
    assertMatchesPeggy(`REPLACE INTO t (a,b) VALUES ${body}${tail}`)
  }
})

test('standalone VALUE/VALUES and the singular synonym keep their semantics', () => {
  for (const sql of [
    'VALUES ROW(1,2),ROW(3,4),ROW(5,6)',
    'VALUES (1,2),()',
    'SELECT * FROM (VALUES ROW(1),ROW(2)) AS v',
    'INSERT INTO t (a,b) VALUE (1,2)',
    'INSERT INTO t (a,b) VALUES ROW(1,2),ROW(3,4)',
  ]) assertMatchesPeggy(sql)
})

test('optimizer hints and version comments at the verb still work with a run behind them', () => {
  assertMatchesPeggy('INSERT /*+ QB_NAME(q) */ INTO t (a,b) VALUES (1,2),(3,4),(5,6)')
  assertMatchesPeggy('INSERT /*!90000 x */ INTO t (a,b) VALUES (1,2),(3,4)')
  assertNative('INSERT /*+ QB_NAME(q) */ INTO t (a,b) VALUES (1,2),(3,4),(5,6)')
})

test('a failed mid-run parse leaves the parser reusable and matches Peggy later', () => {
  const bad = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),(f(x'
  const good = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,6)'
  assert.throws(() => parser.astify(bad, opts))
  assert.deepStrictEqual(parser.astify(good, opts), peggy.astify(good, opts))
  assert.throws(() => parser.astify('INSERT INTO t (a,b) VALUES (1,2),(3,4),,', opts))
  assert.deepStrictEqual(parser.parse(good, opts), peggy.parse(good, opts))
})

test('returned rows are independent and mutating the AST does not affect later parses', () => {
  const sql = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,6)'
  const before = parser.astify(sql, opts)
  const snapshot = structuredClone(before)
  const ast = before as { values: { values: unknown[] } }
  ast.values.values.length = 1
  ;(ast.values.values[0] as { value: unknown[] }).value.length = 0
  delete (ast as unknown as { values: unknown }).values
  assert.deepStrictEqual(parser.astify(sql, opts), snapshot)
})
