import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs'

// Paired proofs for the E3 hot-cell fold in src/mysql-fast/insert.ts literalTupleRun: the same
// literal cells parsed twice — once through a pure-literal run (hot fold / cursorCell) and once
// after a general head cell hands the row back to the cursor (hybridCell → GEN.resume) — must
// produce IDENTICAL nodes, and both must equal Peggy's. The general cell exercises the resume
// path (delimiter position, prev-token context, token buffer) that the pure rows never take.
// All accepted shapes were checked on MySQL 8.4 (scratch db, TEXT columns a..h); `?` cells are
// the parser's prepared-statement extension (the grammar accepts them; the server text protocol
// does not). `a` and `b` name table columns in expression cells.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

function outcome(fn: () => unknown): { value?: unknown, error?: unknown } {
  try { return { value: fn() } } catch (error) { return { error } }
}

// Accept-vs-accept and throw-vs-throw with the same message and position, for both APIs.
function assertMatchesPeggy(sql: string): void {
  for (const [cand, ref] of [
    [outcome(() => parser.astify(sql, opts)), outcome(() => peggy.astify(sql, opts))],
    [outcome(() => parser.parse(sql, opts)), outcome(() => peggy.parse(sql, opts))],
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

type Cell = { type: string, value?: unknown, prefix?: string | null, collate?: unknown }
type Row = { type: string, value: Cell[], prefix: string | null }
function rowsOf(sql: string): Row[] {
  return (parser.astify(sql, opts) as { values: { values: Row[] } }).values.values
}
function peggyCell(sql: string, row: number, col: number): Cell {
  return (peggy.astify(sql, opts) as { values: { values: Row[] } }).values.values[row].value[col]
}

// The battery: every cell kind the hot fold claims inline (int, unsigned/signed decimal, quote)
// plus the forms that deliberately fall through to cursorCell or hybridCell.
const CELLS: Array<[string, string]> = [
  ['1', 'small int (hot)'], ['007', 'leading zeros (hot)'],
  ['1234567890123456', '16 significant digits (cursor bigint boundary)'],
  ['9007199254740993', '17 digits (cursor bigint)'],
  ['1.5000000000000000000001', 'long decimal (hot, text kept)'],
  ['-7.25', 'signed decimal (hot sign branch)'], ['+5.25', 'signed decimal plus'],
  ['1.e5', 'dot-tail exponent (cursor)'], ['.5', 'leading dot (cursor)'], ['-.5', 'signed leading dot (cursor)'],
  ['1e3', 'exponent (cursor)'], ['2.5E-8', 'exponent upper (cursor)'],
  ['NULL', 'null keyword (hot)'], ['DEFAULT', 'default keyword (hot)'], ['?', 'placeholder (hot)'],
  ["'it''s'", 'doubled quote (hot)'], ["'a\\n\\t\\b\\f\\r\\Z\\q'", 'escapes (hot)'],
  ["'héllo 世界 😀'", 'utf-8 (hot)'], ['"dq \\u0041"', 'double quote (hot)'],
  ["N'nat'", 'national literal (general)'], ['0x1f', 'hex (general)'],
  ['12345678901234567890', '20-digit bigint (cursor)'],
]

for (const [cell, note] of CELLS) {
  test(`paired(${note}): pure-literal run and general-head resume emit the same node`, () => {
    // pure route: the cell is scanned inline right after the row's `(`, inside a 3-row run
    const pure = `INSERT INTO t (a,b) VALUES (1,2),(3,${cell}),(5,6)`
    // paired route: a general cell occupies the first position; the cursor resumes at the
    // delimiter the expression parser itself saw, then scans this cell
    const paired = `INSERT INTO t (a,b,c) VALUES (CONCAT('h'),1,2),(CONCAT('g'),${cell},3),(f(a),4,5)`
    assertMatchesPeggy(pure)
    assertMatchesPeggy(paired)
    assertNative(pure)
    assertNative(paired)
    const fromPure = rowsOf(pure)[1].value[1]
    const fromPaired = rowsOf(paired)[1].value[1]
    const fromPeggy = peggyCell(paired, 1, 1)
    assert.deepStrictEqual(fromPure, fromPaired, `route divergence for ${cell}`)
    assert.deepStrictEqual(fromPaired, fromPeggy, `peggy divergence for ${cell}`)
    // key order too: same insertion order on both routes
    assert.equal(JSON.stringify(fromPure), JSON.stringify(fromPaired), `key order for ${cell}`)
    // the two statements must not share the node objects
    assert.notEqual(fromPure, fromPaired)
  })
}

test('paired: alternation across rows keeps every shared cell identical', () => {
  const pure = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,6),(7,8),(9,10)'
  const alt = "INSERT INTO t (a,b) VALUES (1,2),(CONCAT('c'),4),(5,6),(7,CONCAT('d')),(9,10)"
  const sub = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,(SELECT 6)),(7,8),(9,10)'
  assertMatchesPeggy(pure)
  assertMatchesPeggy(alt)
  assertMatchesPeggy(sub)
  assertNative(alt)
  assertNative(sub)
  const p = rowsOf(pure)
  assert.deepStrictEqual(rowsOf(alt)[2].value[0], p[2].value[0], 'cell after a resumed general row')
  assert.deepStrictEqual(rowsOf(alt)[4].value, p[4].value, 'row after a general-closed row')
  assert.deepStrictEqual(rowsOf(sub)[3].value[0], p[3].value[0], 'cell after a subquery-closed row')
})

test('paired: a mid-row general cell resumes hot scanning for the rest of the row', () => {
  const sql = "INSERT INTO t (a,b,c,d,e) VALUES (1,CONCAT('x',2),-3.25,'it''s',NULL),(4,CONCAT(5),6.5,'z',?)"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const rows = rowsOf(sql)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].value[2].type, 'number')
  assert.deepStrictEqual(rows[1].value[3], { type: 'single_quote_string', value: 'z' })
  assert.deepStrictEqual(rows[1].value[4], { type: 'origin', value: '?' })
  // the same cells placed after a pure-literal head differ only by route, not by node
  const swapped = "INSERT INTO t (a,b,c,d,e) VALUES (-3.25,'it''s',NULL,1,CONCAT('x',2)),(6.5,'z',?,4,CONCAT(5))"
  assertMatchesPeggy(swapped)
  assertNative(swapped)
  // the same three cells (-3.25 / 'it''s' / NULL) sit after a general head cell in one
  // statement and at the row head in the other: nodes must be identical across routes
  const s = rowsOf(swapped)
  assert.deepStrictEqual(s[0].value.slice(0, 3), rows[0].value.slice(2, 5))
  assert.deepStrictEqual(s[1].value.slice(0, 3), rows[1].value.slice(2, 5))
})

test('paired: empty-row anchor then general then literal run keeps the hand-back exact', () => {
  const sql = "INSERT INTO t VALUES (),(),(CONCAT('a'),1),(2,'b'),(3),(NULL,4)"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const rows = rowsOf(sql)
  assert.equal(rows.length, 6)
  assert.deepStrictEqual(rows[3].value[0], { type: 'number', value: 2 })
  assert.deepStrictEqual(rows[3].value[1], { type: 'single_quote_string', value: 'b' })
  assert.deepStrictEqual(rows[5].value, [
    { type: 'null', value: null },
    { type: 'number', value: 4 },
  ])
})

test('paired: comments at the general→literal seam land on the same nodes', () => {
  const sql = "INSERT INTO t (a,b,c) VALUES (CONCAT('a') /*s*/, 1, 'x'),(f(b) /*t*/, 2, 'y'),(3, 4, 'z')"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const rows = rowsOf(sql)
  assert.deepStrictEqual(rows[0].value[1], { type: 'number', value: 1 })
  assert.deepStrictEqual(rows[2].value[0], { type: 'number', value: 3 })
})

test('paired: REPLACE and VALUE singular take the same paired routes', () => {
  const sql = "REPLACE INTO t (a,b,c) VALUES (CONCAT('h'),1,2),(CONCAT('g'),1.50,'x'),(3,4,5)"
  assertMatchesPeggy(sql)
  assertNative(sql)
  const rows = rowsOf(sql)
  assert.deepStrictEqual(rows[1].value[1], { type: 'number', value: '1.50' })
  const value = "INSERT INTO t (a,b) VALUE (CONCAT('h'),1),(2,3)"
  assertMatchesPeggy(value)
  assertNative(value)
})

test('paired: a general tail cell ends the literal scanning without touching earlier nodes', () => {
  const pure = 'INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,6)'
  const tail = "INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,CONCAT('t'))"
  assertMatchesPeggy(pure)
  assertMatchesPeggy(tail)
  assertNative(tail)
  const p = rowsOf(pure)
  const t = rowsOf(tail)
  assert.deepStrictEqual(t[0].value, p[0].value)
  assert.deepStrictEqual(t[1].value, p[1].value)
})

test('paired: declines stay declines — a bad general cell after hot cells throws like Peggy', () => {
  for (const tail of ['(1,2),(CONCAT(,3)', '(1,2),(3,4+),(5,6)', "(1,2),(3,'unterminated)"]) {
    const sql = `INSERT INTO t (a,b) VALUES ${tail}`
    assertMatchesPeggy(sql)
  }
})
