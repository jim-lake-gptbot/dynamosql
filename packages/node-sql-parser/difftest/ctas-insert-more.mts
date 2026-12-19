// CREATE TABLE ... AS SELECT forms with table options, and INSERT/REPLACE VALUES with unqualified
// column references, that now take the fast path. Run from the package dir:
//   node --import tsx difftest/ctas-insert-more.mts
//
// - Moved statements: the candidate build must match the frozen Peggy reference through astify and
//   parse, with and without locations, including tableList and columnList, and must take the fast
//   route with the trap set (fast-only.mts assertFastOnly).
// - Neighbours that still decline must reach Peggy and match it.
// - Malformed forms must throw the same error name, message, line and column as Peggy.
// The reference is wrapped with referenceParser, which removes the nested wrapper tableList and
// columnList keys (the approved nested-lists difference). The candidate is never projected.
import assert from 'node:assert/strict'
import { CANDIDATE_BUILD, BASELINE_BUILD } from './build-candidate.mts'
import { assertFastOnly } from './fast-only.mts'
import { referenceParser } from './nested-projection.mts'
import { pathToFileURL } from 'node:url'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}
const candidate = new ((await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }).Parser()
const reference = referenceParser(new ((await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }).Parser())

const OPTIONS: unknown[] = [
  { database: 'mysql' },
  { database: 'mysql', parseOptions: { includeLocations: true } },
]

// CTAS with table options before the select, and INSERT/REPLACE VALUES with unqualified references.
const MOVED_SQL: readonly string[] = [
  'CREATE TEMPORARY TABLE c1 ENGINE=MEMORY AS SELECT * FROM src',
  'CREATE TEMPORARY TABLE c7 ENGINE=MEMORY AS SELECT * FROM src WHERE id > 100',
  'CREATE TEMPORARY TABLE IF NOT EXISTS c1 ENGINE=MEMORY AS SELECT * FROM src',
  'CREATE TABLE p2 ENGINE=MEMORY SELECT id, n FROM p1 JOIN src USING (id) WHERE id < 3',
  "CREATE TEMPORARY TABLE st_ctas_ignore IGNORE AS SELECT '1a' + 1 AS c",
  'CREATE TABLE t9 ENGINE=MEMORY IGNORE AS SELECT 1',
  'CREATE TABLE t9 AUTO_INCREMENT=5 AS SELECT 1',
  "CREATE TABLE t9 COMMENT='x' AS SELECT 1",
  'CREATE TABLE t9 ENGINE=MEMORY, AUTO_INCREMENT=5 AS SELECT 1',
  'CREATE TABLE t9 ENGINE=MEMORY AS SELECT * FROM src ORDER BY 1',
  'INSERT INTO colref (a, b) VALUES (1, a)',
  'INSERT INTO colref (a, b) VALUES (a, 2)',
  'INSERT INTO colref (a, b) VALUES (b, 2)',
  'INSERT INTO colref (a, b) VALUES (1, a + 10), (2, a + 10)',
  'INSERT INTO colref_nn (b) VALUES (a)',
  'INSERT INTO colref_pk (id, a, b) VALUES (1, 7, a * 2) ON DUPLICATE KEY UPDATE b = VALUES(b) + a',
  'REPLACE INTO colref_pk (id, a, b) VALUES (3, 4, a + id)',
]

// Neighbours that stay on Peggy. Each is valid MySQL and each must reach Peggy and match it.
const DECLINED_SQL: readonly string[] = [
  // Derived table in the select (nested wrapper; compared through the projection).
  'CREATE TABLE t9 ENGINE=MEMORY AS SELECT id FROM (SELECT id FROM src) s',
  // Parenthesized select with a subquery.
  'CREATE TABLE t9 ENGINE=MEMORY AS (SELECT 1)',
  // Qualified column reference in VALUES, which Peggy rewrites by alias.
  'INSERT INTO colref (a, b) VALUES (1, colref.a)',
  // DEFAULT() call in VALUES.
  'INSERT INTO colref (a, b) VALUES (1, DEFAULT(a))',
  // Coverage (create.ts create-tail): a table option with no columns and no query. MySQL 8.4 gives
  // 4028 (no visible column), which is not a syntax error, so both parsers accept it.
  'CREATE TABLE x ENGINE=InnoDB',
]

// Malformed forms. Each must throw the same error name, message, line and column as Peggy.
// AS, IGNORE or REPLACE with no query is a syntax error (1064) on MySQL 8.4, checked on the local
// server. The candidate must throw. The frozen Peggy baseline still accepts these forms; that is the
// approved correction, so the baseline is asserted to accept them rather than to match the candidate.
const REJECTED_BY_BOTH_SQL: readonly string[] = [
  'CREATE TABLE t9 ENGINE=MEMORY AS',
  'CREATE TABLE t1 AS',
  'CREATE TABLE t2 IGNORE',
  'CREATE TABLE t3 REPLACE',
  'CREATE TABLE t4 (a INT) AS',
  'CREATE TABLE t5 (a INT) IGNORE',
  'CREATE TABLE t8 IGNORE AS',
  // Coverage (create.ts create-tail after a column list). MySQL 8.4 gives 1064.
  'CREATE TABLE x (a INT) REPLACE',
  'CREATE TABLE x (a INT) IGNORE',
]

// The IGNORE REPLACE AS form is checked exactly in the block below, so it is not in this list.
const MALFORMED_SQL: readonly string[] = [
  'CREATE TABLE t9 ENGINE=MEMORY AS SELECT 1 AS',
  'INSERT INTO colref (a, b) VALUES (1, a',
  'INSERT INTO colref (a, b) VALUES (1, a) AS',
  'REPLACE INTO colref (a, b) VALUES (1, a) AS r',
]

function errorShape(fn: () => unknown): unknown {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const { name, message, location, found, expected } = err as Record<string, unknown>
    return { ok: false, name, message, location, found, expected }
  }
}

function canonical(value: unknown): string {
  return JSON.stringify(value)
}

let checks = 0
function compare(sql: string, parser: ParserLike, label: string): void {
  for (const opt of OPTIONS) {
    const a = canonical(errorShape(() => candidate.astify(sql, opt)))
    const b = canonical(errorShape(() => reference.astify(sql, opt)))
    assert.equal(a, b, `${label} astify ${sql}`)
    checks += 1
    const c = canonical(errorShape(() => candidate.parse(sql, opt)))
    const d = canonical(errorShape(() => reference.parse(sql, opt)))
    assert.equal(c, d, `${label} parse ${sql}`)
    checks += 1
  }
  void parser
}

for (const sql of MOVED_SQL) compare(sql, candidate, 'moved')
for (const sql of DECLINED_SQL) compare(sql, candidate, 'declined')
for (const sql of REJECTED_BY_BOTH_SQL) {
  for (const opt of OPTIONS) {
    const a = errorShape(() => candidate.astify(sql, opt))
    const b = errorShape(() => reference.astify(sql, opt))
    assert.equal((a as { ok: boolean }).ok, false, `rejected-by-both candidate must throw: ${sql}`)
    assert.equal((b as { ok: boolean }).ok, true, `frozen baseline still accepts (approved correction): ${sql}`)
    checks += 2
  }
}

// Malformed forms: the candidate must throw, and the error must match Peggy's error.
for (const sql of MALFORMED_SQL) {
  for (const opt of OPTIONS) {
    const a = errorShape(() => candidate.astify(sql, opt))
    const b = errorShape(() => reference.astify(sql, opt))
    assert.equal((a as { ok: boolean }).ok, false, `malformed must throw: ${sql}`)
    assert.equal(canonical(a), canonical(b), `malformed astify ${sql}`)
    checks += 2
  }
}

// Exact hand-written error for the form that Peggy rejects with the separator alternatives. The
// candidate has the same location as Peggy, and its expected list is Peggy's list minus ";", "GO" and
// end of input (the approved R2 change). Expected entries are written as literal text or 'ws'.
const EMPTY_TAIL_SQL = 'CREATE TABLE t9 ENGINE=MEMORY IGNORE REPLACE AS SELECT 1'
// The expected arrays repeat the whitespace and comment alternatives after each token, so the lists are
// written out in full.
const EXACT_EXPECTED: readonly string[] = ['ws', '/*', '--', '#', 'AS', 'ws', '/*', '--', '#', '(', 'ws', '/*', '--', '#', 'WITH', 'ws', '/*', '--', '#', 'WITH', 'ws', '/*', '--', '#', 'SELECT', '(']
const PEGGY_EXPECTED: readonly string[] = ['ws', '/*', '--', '#', 'AS', 'ws', '/*', '--', '#', '(', 'ws', '/*', '--', '#', 'WITH', 'ws', '/*', '--', '#', 'WITH', 'ws', '/*', '--', '#', 'SELECT', '(', 'ws', '/*', '--', '#', ';', 'ws', '/*', '--', '#', 'ws', '/*', '--', '#', 'GO', 'end']
const describeExpect = (e: { type: string; text?: string }): string =>
  e.type === 'literal' ? (e.text ?? '') : e.type === 'class' ? 'ws' : e.type === 'end' ? 'end' : e.type
for (const opt of OPTIONS) {
  let candidateErr: { location: unknown; expected: { type: string; text?: string }[]; found: unknown } | undefined
  try {
    candidate.astify(EMPTY_TAIL_SQL, opt)
  } catch (err) {
    candidateErr = err as typeof candidateErr
  }
  assert.ok(candidateErr, 'candidate must reject the IGNORE REPLACE AS form')
  const peggyErr = (() => {
    try {
      reference.astify(EMPTY_TAIL_SQL, opt)
    } catch (err) {
      return err as { location: unknown; expected: { type: string; text?: string }[]; found: unknown }
    }
    throw new Error('frozen Peggy must reject the IGNORE REPLACE AS form')
  })()
  assert.deepEqual(candidateErr.location, peggyErr.location, 'candidate location must equal Peggy location')
  assert.equal(candidateErr.found, peggyErr.found, 'candidate found token must equal Peggy found token')
  assert.deepEqual(candidateErr.expected.map(describeExpect), [...EXACT_EXPECTED], 'candidate expected list')
  assert.deepEqual(
    peggyErr.expected.map(describeExpect),
    [...PEGGY_EXPECTED],
    'Peggy expected list',
  )
  // The candidate list must be Peggy's list with only ";", "GO", end of input, and whitespace, "/*",
  // "--", "#" entries removed, in the same order (the R2 rule).
  const allowedRemoved = new Set([';', 'GO', 'end', 'ws', '/*', '--', '#'])
  const candidateList = candidateErr.expected.map(describeExpect)
  const peggyList = peggyErr.expected.map(describeExpect)
  let j = 0
  for (const token of peggyList) {
    if (j < candidateList.length && candidateList[j] === token) j += 1
    else assert.ok(allowedRemoved.has(token), `Peggy-only expected token must be removable: ${token}`)
  }
  assert.equal(j, candidateList.length, 'candidate expected list must be an ordered subset of Peggy')
  checks += 4
}

// Fast route with the trap set, through both astify and parse.
const fastA = assertFastOnly(MOVED_SQL, { api: 'astify' })
const fastP = assertFastOnly(MOVED_SQL, { api: 'parse' })
checks += 2

console.log(`ctas-insert-more checks passed: ${checks} (fast-only astify ${fastA}, parse ${fastP})`)
