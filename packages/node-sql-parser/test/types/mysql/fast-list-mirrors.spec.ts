import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Behavior proofs for the Task 3 shared-path changes:
//  - escData/unescData/publicColumnList keep identical output on the no-escape fast paths and the
//    escaped-NUL paths (a NUL in a select-list string literal is the only way data NULs enter an
//    internal entry, and it must survive both the QSEP encoding and the public `::` join).
//  - the wide columnList membership mirror (>= 12 entries) reproduces the first-seen dedup order,
//    across projections, CREATE column lists, alias rewrites and the speculative-group rollback.
//  - rewriteEntryQualifier (finishColumnList/refreshEntries) keeps exact rewrites, declines and
//    prototype-name behavior, including qualifiers that need no rewrite.
//  - the scanner's single-pass word facts (digit/$ and the D/M prefix gate) decline exactly what
//    the previous two-scan code declined.
//  - numericLiteral's BigInt-free width test agrees with the old BigInt compare at the
//    MAX_SAFE_INTEGER boundary, with leading zeros and with bigint-scale digits.
// The standalone Peggy build is the reference for every AST, list and error compared here.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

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

test('NUL and :: inside string literals survive the public columnList join', () => {
  const nul = "SELECT 'a\u0000b' AS c, 'plain' AS d FROM t"
  assertMatchesPeggy(nul)
  const colon = "SELECT 'a::b' AS c, t.x FROM t"
  assertMatchesPeggy(colon)
  assertNative(colon)
  const both = "SELECT 'k\u0000v::w' AS e FROM t WHERE q = 'p\u0000q'"
  assertMatchesPeggy(both)
})

test('wide projections deduplicate first-seen with mirror semantics', () => {
  const cols = Array.from({ length: 20 }, (_, i) => `c${i % 13}`).join(', ')
  const sql = `SELECT ${cols} FROM big`
  assertMatchesPeggy(sql)
  assertNative(sql)
  const res = parser.parse(sql, opts) as { columnList: string[] }
  const firstSeen: string[] = []
  for (let i = 0; i < 20; i += 1) {
    const name = `c${i % 13}`
    if (!firstSeen.includes(name)) firstSeen.push(name)
  }
  assert.deepStrictEqual(res.columnList, firstSeen.map((c) => `select::null::${c}`))
})

test('wide CREATE column lists match Peggy through the membership mirror', () => {
  const defs = Array.from({ length: 30 }, (_, i) => `c${i} INT`).join(', ')
  const sql = `CREATE TABLE wide (${defs}, KEY idx_c7 (c7), KEY idx_c7b (c7, c8))`
  assertMatchesPeggy(sql)
  assertNative(sql)
})

test('alias rewrites keep order, duplicates and prototype-name declines', () => {
  assertMatchesPeggy('SELECT x.a, t.b, x.a FROM t AS x')
  assertMatchesPeggy('SELECT constructor.a FROM t AS constructor')
  assertMatchesPeggy('SELECT a FROM t AS __proto__')
  assertMatchesPeggy("SELECT 'k' AS s, s.k FROM t AS s")
})

test('the speculative group rollback keeps a wide list intact', () => {
  const cols = Array.from({ length: 14 }, (_, i) => `a${i}`).join(', ')
  const sql = `SELECT ${cols} FROM (t1 JOIN t2 ON t1.j = t2.j), t3`
  assertMatchesPeggy(sql)
})

test('single-pass word facts decline exactly what the two-scan code declined', () => {
  assertMatchesPeggy('SELECT divx FROM t')
  assertMatchesPeggy('SELECT a MODx FROM t')
  assertMatchesPeggy('SELECT true1 FROM t')
  assertMatchesPeggy('SELECT 1 DIVb FROM t')
  assertMatchesPeggy('SELECT as1, b$2, c3 FROM t1')
  assertMatchesPeggy('SELECT div, mod FROM t')
  assertMatchesPeggy("SELECT 'x' divx FROM t")
})

test('numeric widths decide bigint at the MAX_SAFE boundary without BigInt', () => {
  const sql = 'SELECT 9007199254740991 AS safe, 9007199254740992 AS above, ' +
    '00000000000000000123 AS zeros, 18446744073709551615 AS max1, -9007199254740993 AS neg ' +
    'FROM t LIMIT 9223372036854775807'
  assertMatchesPeggy(sql)
  assertNative(sql)
  const ast = parser.astify(sql, opts) as {
    columns: Array<{ expr: { type: string, value: unknown } }>
  }
  assert.equal(ast.columns[0].expr.type, 'number')
  assert.equal(ast.columns[1].expr.type, 'bigint')
  assert.equal(ast.columns[2].expr.type, 'number')
  assert.equal(ast.columns[3].expr.type, 'bigint')
  assert.equal(ast.columns[4].expr.type, 'bigint')
})
