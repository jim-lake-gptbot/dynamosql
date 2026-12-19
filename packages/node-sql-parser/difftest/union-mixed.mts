// Checks for a parenthesized first UNION branch followed by a bare last branch:
// `(SELECT ...) UNION [ALL|DISTINCT] SELECT ...`, with the trailing ORDER BY and LIMIT on the last branch.
// Run from the package dir: node --import tsx difftest/union-mixed.mts
//
// Each input runs on the candidate build (build/mysql.mjs) and on the frozen Peggy reference
// (bench/baseline/mysql.mjs), through astify() and parse(). Every result is compared with
// deepStrictEqual, including tableList and columnList on parse().
// - If Peggy throws, the candidate must throw the same error name and message (first 200 chars).
// - Moved cases must take the fast route with the trap on (assertFastOnly).
// - Neighbor cases that are still declined must reach Peggy (trap on).
import assert from 'node:assert/strict'
import { CANDIDATE_BUILD, BASELINE_BUILD } from './build-candidate.mts'
import { assertFastOnly, run } from './fast-only.mts'
import { pathToFileURL } from 'node:url'
import { projectReference } from './nested-projection.mts'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}
type ParserCtor = new () => ParserLike
const Candidate = ((await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: ParserCtor }).Parser
const Reference = ((await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: ParserCtor }).Parser

const OPTIONS: Array<{ label: string, opt: unknown }> = [
  { label: 'default', opt: { database: 'MySQL' } },
  { label: 'locations', opt: { database: 'MySQL', includeLocations: true } },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, name: string, message: string } {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as Error
    return { ok: false, name: e.name, message: String(e.message).slice(0, 200) }
  }
}

let checks = 0

// Moved cases: candidate must equal Peggy on both APIs, with and without locations.
function compareMoved(sql: string): void {
  const reference = new Reference()
  const candidate = new Candidate()
  for (const { label, opt } of OPTIONS) {
    for (const api of ['astify', 'parse'] as const) {
      const where = `${api} ${label}: ${sql}`
      const expected = outcome(() => reference[api](sql, opt))
      const actual = outcome(() => candidate[api](sql, opt))
      assert.equal(expected.ok, true, `Peggy must accept moved case: ${where}`)
      assert.equal(actual.ok, true, `candidate must accept moved case: ${where}`)
      if (expected.ok && actual.ok) assert.deepStrictEqual(actual.value, expected.value, `result differs from Peggy: ${where}`)
      checks += 1
    }
  }
}

// Rejected or unmoved cases: candidate must match Peggy's error name and message, or both must parse.
// With `projected`, a successful Peggy result is compared after removing the nested subquery
// tableList/columnList wrappers (the approved nested-lists difference). Errors are never projected.
function compareAny(sql: string, projected = false): void {
  const reference = new Reference()
  const candidate = new Candidate()
  for (const { label, opt } of OPTIONS) {
    for (const api of ['astify', 'parse'] as const) {
      const where = `${api} ${label}: ${sql}`
      const expected = outcome(() => reference[api](sql, opt))
      const actual = outcome(() => candidate[api](sql, opt))
      if (!expected.ok) {
        assert.equal(actual.ok, false, `candidate must reject, Peggy throws: ${where}`)
        if (!actual.ok) {
          assert.equal(actual.name, expected.name, `error name differs: ${where}`)
          assert.equal(actual.message, expected.message, `error message differs: ${where}`)
        }
      } else {
        assert.equal(actual.ok, true, `candidate threw, Peggy parses: ${where}`)
        const want = projected ? projectReference(api, expected.value) : expected.value
        if (actual.ok) assert.deepStrictEqual(actual.value, want, `result differs from Peggy: ${where}`)
      }
      checks += 1
    }
  }
}

const MOVED_SQL = [
  // memory_union.sql#59 and the variants probed against Peggy.
  '(SELECT id FROM ua WHERE v IS NOT NULL ORDER BY id LIMIT 2) UNION SELECT id FROM ub ORDER BY id',
  '(SELECT id FROM ua WHERE v IS NOT NULL ORDER BY id LIMIT 2) UNION SELECT id FROM ub ORDER BY id LIMIT 1',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT id FROM ub',
  '(SELECT id FROM ua) UNION SELECT id FROM ub ORDER BY id',
  '(SELECT id FROM ua WHERE v IS NOT NULL ORDER BY id LIMIT 2) UNION ALL SELECT id FROM ub ORDER BY id',
  '(SELECT id FROM ua) UNION ALL SELECT id FROM ub',
  '(SELECT id FROM ua) UNION DISTINCT SELECT id FROM ub LIMIT 1',
  '(SELECT id FROM ua LIMIT 2) UNION SELECT id FROM ub',
  '(SELECT id FROM ua) UNION SELECT id FROM ub',
  '(SELECT id FROM ua ORDER BY id) UNION SELECT id FROM ub ORDER BY id',
  '(SELECT id FROM ua WHERE id = 1 ORDER BY id) UNION SELECT id FROM ub WHERE id = 2 ORDER BY id LIMIT 3',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT id FROM ub ORDER BY id LIMIT 1, 2',
]
// Every moved case must take the fast route with the trap on.
for (const api of ['astify', 'parse'] as const) checks += assertFastOnly(MOVED_SQL, { api })
for (const sql of MOVED_SQL) compareMoved(sql)

// Neighbors that stay declined. Each must reach Peggy and must still match it.
const NEIGHBOR_SQL = [
  // Three branches: the chain form is not modeled for a paren first branch.
  '(SELECT id FROM ua) UNION SELECT id FROM ub UNION SELECT id FROM uc',
  // Alias-qualified column in the bare branch: a later increment.
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT a.id FROM ub a',
]
// Coverage of the parseParenBareUnion declines (union-subquery, union-derived, union-odbc,
// union-qualifier, union-json-table). MySQL 8.4 accepts each. Two contain a nested select, so they
// are compared through the nested-lists projection.
const COVERAGE_NEIGHBOR_SQL = [
  '(SELECT a FROM t) UNION SELECT b FROM u WHERE b IN (SELECT c FROM w)',
  '(SELECT a FROM t) UNION SELECT b FROM (SELECT 1 AS b) AS d',
  '(SELECT a FROM t) UNION SELECT b FROM {oj u LEFT JOIN w ON 1=1}',
  '(SELECT a FROM t) UNION SELECT u.b FROM u',
  "(SELECT a FROM t) UNION SELECT v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) AS jt",
]
for (const sql of [...NEIGHBOR_SQL, ...COVERAGE_NEIGHBOR_SQL]) {
  for (const api of ['astify', 'parse'] as const) {
    const outcome = run(api, sql, true)
    assert.equal(outcome.kind, 'trap', `neighbor must still decline to Peggy: ${api} ${sql}`)
    checks += 1
  }
  compareAny(sql, COVERAGE_NEIGHBOR_SQL.includes(sql))
}

// Malformed and edge inputs around the moved shape. Errors must equal Peggy's.
const MALFORMED_SQL = [
  '(SELECT id FROM ua ORDER BY id LIMIT 2 UNION SELECT id FROM ub',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION ALL',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT id FROM ub ORDER BY id garbage',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT id FROM ub ORDER BY id LIMIT 1 garbage',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT id FROM ub WHERE',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT id FROM ub ORDER BY id) x',
  '(SELECT id FROM ua) UNION SELECT FROM ub',
  '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION SELECT id, FROM ub',
  '(SELECT id FROM ua UNION SELECT id FROM ub',
  '((SELECT id FROM ua)) UNION SELECT id FROM ub',
  // Coverage: a scan failure inside the bare branch (unterminated string).
  "(SELECT a FROM t) UNION SELECT 'abc FROM u",
  // Coverage (select.ts stream.failed after the bare branch): the scanner declines a comment, the
  // branch ends at the failed token as if at end of input, and the stream failure is reported.
  '(SELECT a FROM t) UNION SELECT b FROM u -- c',
  '(SELECT a FROM t) UNION SELECT b FROM u /* c */',
]
for (const sql of MALFORMED_SQL) compareAny(sql)

console.log(`union-mixed checks passed: ${checks}`)
