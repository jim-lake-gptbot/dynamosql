// Checks the Peggy blockers recovered in the fast parser against the current Peggy reference (bench/reference/mysql.mjs).
// Each step adds its statements to SECTIONS. For every SQL string the check compares astify and parse
// output (raw, no projection) with exact key-order, undefined-preserving encoding, and compares error name, message, location,
// found and expected for invalid input. It also counts Peggy fallbacks on the candidate build with a
// throwaway copy of build/mysql.mjs, so the must-hit and must-decline expectations are checked.
//
// Usage (from the package dir, on Node 24): tsx difftest/peggy-recover.mts
// Exit 1 on any difference, any count mismatch, or an empty section.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { loadReference } from '../bench/select.mjs'

// Route hooks. Each occurrence of the Peggy fallback in the bundle is counted separately.
const PARSE_NEEDLE = '    if (result === UNSUPPORTED) return peggyParse(input, parseOptions);'
const ASTONLY_NEEDLE = '  const result = peggyParse(input, parseOptions);\n  return result && result.ast;'

const bundle = readFileSync(CANDIDATE_BUILD, 'utf8')
assert.equal(bundle.split(PARSE_NEEDLE).length - 1, 1, 'expected one parse fallback in the candidate bundle')
assert.equal(bundle.split(ASTONLY_NEEDLE).length - 1, 1, 'expected one astOnly fallback in the candidate bundle')
const countedDir = mkdtempSync(path.join(os.tmpdir(), 'peggy-recover-'))
const COUNTED_BUILD = path.join(countedDir, 'peggy-recover-counted.mjs')
writeFileSync(
  COUNTED_BUILD,
  bundle
    .replace(PARSE_NEEDLE, `    if (result === UNSUPPORTED) { globalThis.__peggyFallback?.('parse'); return peggyParse(input, parseOptions); }`)
    .replace(ASTONLY_NEEDLE, `  globalThis.__peggyFallback?.('astify'); ${ASTONLY_NEEDLE}`),
)

let fallbacks: string[] = []
;(globalThis as unknown as { __peggyFallback?: (api: string) => void }).__peggyFallback = (api: string) => {
  fallbacks.push(api)
}

interface ParserLike {
  parse(sql: string, opt?: unknown): unknown
  astify(sql: string, opt?: unknown): unknown
}
type ParserCtor = new () => ParserLike

const ReferenceCtor = (await loadReference()) as ParserCtor
const { Parser: CountedCtor } = (await import(pathToFileURL(COUNTED_BUILD).href)) as { Parser: ParserCtor }
rmSync(countedDir, { recursive: true, force: true })
const control = new ReferenceCtor()
const counted = new CountedCtor()
const CONTROL_OPTS = { database: 'mysql' }
const OPTS = { database: 'mysql', trimQuery: true }

// Key-order and undefined preserving encoder (same rules as b84.mts).
function encode(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).map((k) => `${JSON.stringify(k)}:${encode(obj[k])}`).join(',')}}`
}

type Outcome = { ok: true, value: string } | { ok: false, error: string }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: encode(fn()) }
  } catch (err) {
    const e = err as { name?: unknown, message?: unknown, location?: unknown, found?: unknown, expected?: unknown }
    return { ok: false, error: encode({ name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected }) }
  }
}

// The SQL strings. Each section names the Peggy blocker it covers and says whether the fast path must
// take the string (`hit`) or must still decline it to Peggy (`decline`). The error sections are invalid
// tails that both builds must reject with the same error.
type Section = { name: string, expectFallback: boolean, sql: string[] }
const SECTIONS: Section[] = [
  {
    name: 'like-escape: accepted (fast path must take these)',
    expectFallback: false,
    sql: [
      "SELECT 'a_b' LIKE 'a!_b' ESCAPE '!' AS like_escape_underscore",
      "SELECT 'ab' LIKE 'a!_b' ESCAPE '!' AS like_escape_underscore_no_match",
      "SELECT 'a%' LIKE 'a!%' ESCAPE '!' AS like_escape_percent",
      "SELECT 'a!b' LIKE 'a!!b' ESCAPE '!' AS like_escape_char_itself",
      "SELECT 'a' NOT LIKE 'a!' ESCAPE '!' AS not_like_escape",
      "SELECT NULL LIKE 'a!_' ESCAPE '!' AS like_escape_null_subject",
      "SELECT 'a\\\\b' LIKE 'a\\\\b' ESCAPE '' AS like_escape_empty_literal",
      "SELECT 'a_b' LIKE 'a\\\\_b' ESCAPE NULL AS like_escape_null_default",
      "SELECT 'a' LIKE 'a' ESCAPE '!' AND 1 AS m",
      "SELECT 'a' LIKE 'a' ESCAPE '!' OR 0 AS m",
      "SELECT 'a' LIKE 'a' ESCAPE '!' XOR 0 AS m",
      "SELECT 'a' LIKE 'a' ESCAPE '!' && 1 AS m",
      "SELECT 'a' LIKE 'a' ESCAPE NULL AND 1 AS m",
      "SELECT 'a' LIKE 'a' ESCAPE '!' FROM DUAL WHERE 1",
      "SELECT id, code LIKE 'A!_B' ESCAPE '!' AS m FROM _dynamodb.like_escape_col ORDER BY id",
      "SELECT id FROM _dynamodb.like_escape_col WHERE code LIKE 'A!%B' ESCAPE '!' ORDER BY id",
      "SELECT id, code NOT LIKE 'A!_B' ESCAPE '!' AS m FROM _dynamodb.like_escape_col ORDER BY id",
      "SELECT a FROM t WHERE a LIKE 'x!_' ESCAPE '!'",
      "SELECT a FROM t WHERE a NOT LIKE 'x!_' ESCAPE '!' AND b = 1",
      "SELECT a LIKE b ESCAPE '!' AS m FROM t",
      // Moved from the declined section (2026-12-30 adjudication): the operand reader now takes
      // multi-char and double-quoted escape values with exact parse/astify parity to the reference
      // (the grammar keeps the whole string; MySQL rejects them at execution, not at parse).
      "SELECT 'a' LIKE 'a' ESCAPE 'ab' AS like_escape_multi_char",
      "SELECT 'a' NOT LIKE 'a' ESCAPE '!!' AS not_like_escape_multi_char",
      "SELECT 'a' LIKE 'a' ESCAPE 'ab' AS like_escape_multi_char_where FROM DUAL WHERE 0",
      "SELECT 'a' LIKE 'a' ESCAPE \"!\" AS m",
    ],
  },
  {
    name: 'like-escape: declined (Peggy decides, outputs must still match)',
    expectFallback: true,
    sql: [
      "SELECT 'a' LIKE 'a' ESCAPE '!' COLLATE utf8mb4_bin AS m",
      "SELECT 'a' LIKE 'a' ESCAPE 1 AS m",
      "SELECT 'a' LIKE 'a' ESCAPE '!' = 1 AS m",
      "SELECT 'a' LIKE 'a' ESCAPE '!' 'b' AS m",
      "SELECT 'a' SOUNDS LIKE 'a' ESCAPE '!' AS m",
      "SELECT 'a' LIKE 'a' ESCAPE",
      "SELECT 'a' LIKE 'a' ESCAPE 'x' 'y'",
    ],
  },
  {
    name: 'derived-alias-list-join: accepted (fast path must take these)',
    expectFallback: false,
    sql: [
      'SELECT d.id, s.y FROM (SELECT id, x FROM ta) AS d (id, x) JOIN (SELECT id, y FROM tb) AS s (id, y) ON d.id = s.id ORDER BY d.id',
      'SELECT d.id, s.y FROM (SELECT id, x FROM ta) AS d (id, x) RIGHT JOIN (SELECT id, y FROM tb) AS s (id, y) ON ABS(d.id - s.id) = 0 ORDER BY s.id, d.id',
      'SELECT s.id, s.k, u.nc FROM (SELECT id, x FROM ta) AS s(id, k) JOIN u u ON u.id = s.id ORDER BY s.id',
      'SELECT s.k, u.nc FROM (SELECT id AS x FROM ta) AS s(k) LEFT JOIN u u ON u.id = s.k ORDER BY s.k',
      'SELECT u.id, s.lo FROM u u JOIN (SELECT 2, 3) AS s(lo, hi) ON s.hi = 3 ORDER BY u.id',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, X) JOIN (SELECT id, y FROM tb) AS t (id, y) ON t.id = s.id',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS t (id, y) ON t.id = s.id AND s.x = 2',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS t (id, y) ON t.id = s.id WHERE s.x = 2',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS t (id, y) ON t.id = s.id ORDER BY t.y',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS t (id, y)',
      // Moved from the declined section (2026-12-30 adjudication): count mismatches (MySQL 1353)
      // and USING on derived operands are now handled by the fast path with exact parse/astify
      // parity to the reference (the reference accepts them; MySQL rejects at execution).
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id) JOIN (SELECT id, y FROM tb) AS t (id, y) ON t.id = s.id',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS t (id) ON t.id = s.id',
      'SELECT * FROM (SELECT 1, 2) AS bounds (lo) JOIN u ON u.id = bounds.lo',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS t (id, y) USING (id)',
    ],
  },
  {
    name: 'derived-alias-list-join: declined (Peggy decides, outputs must still match)',
    expectFallback: true,
    sql: [
      // MySQL 8.4 error 1066: the same alias is used twice.
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS s (id, y) ON s.id = s.id',
      // MySQL 8.4 syntax error: LEFT JOIN needs ON.
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) LEFT JOIN (SELECT id, y FROM tb) AS t (id, y)',
      'SELECT s.id FROM (SELECT id, x FROM ta) AS s (id, x) JOIN (SELECT id, y FROM tb) AS t (id, y) ON t.id = s.id ORDER BY t.y LIMIT',
    ],
  },
  {
    name: 'ctas-union: accepted (fast path must take these)',
    expectFallback: false,
    sql: [
      // MySQL 8.4 accepts each form (checked in zz_parser_chk).
      'CREATE TEMPORARY TABLE t_s5 AS SELECT 1 AS x UNION ALL SELECT 1.5',
      'CREATE TEMPORARY TABLE t_s6 AS SELECT \'abc\' AS x UNION ALL SELECT 12345',
      'CREATE TEMPORARY TABLE t_u AS SELECT 1 AS x UNION SELECT 2 UNION ALL SELECT 3',
    ],
  },
  {
    name: 'ctas-union: declined (Peggy decides, outputs must still match)',
    expectFallback: true,
    sql: [
      // MySQL 8.4 syntax error 1064: a dangling LIMIT after a CTAS union.
      'CREATE TEMPORARY TABLE t_bad AS SELECT 1 AS x UNION ALL SELECT 2 LIMIT',
    ],
  },
]

let checks = 0
let mismatches = 0
const sectionCounts: Record<string, number> = {}
for (const section of SECTIONS) {
  assert.ok(section.sql.length > 0, `section ${section.name} is empty`)
  let sectionFallbacks = 0
  for (const sql of section.sql) {
    for (const api of ['astify', 'parse'] as const) {
      const expected = run(() => (api === 'astify' ? control.astify(sql, CONTROL_OPTS) : control.parse(sql, CONTROL_OPTS)))
      fallbacks = []
      const actual = run(() => (api === 'astify' ? counted.astify(sql, OPTS) : counted.parse(sql, OPTS)))
      checks += 1
      if (encode(expected) !== encode(actual)) {
        mismatches += 1
        console.log(`MISMATCH [${api}] ${section.name}: ${sql}\n  control=${encode(expected).slice(0, 240)}\n  candidate=${encode(actual).slice(0, 240)}`)
      }
      const usedPeggy = fallbacks.length > 0
      sectionFallbacks += usedPeggy ? 1 : 0
      if (usedPeggy !== section.expectFallback) {
        mismatches += 1
        console.log(`ROUTE [${api}] expected peggy=${section.expectFallback}, got ${usedPeggy}: ${sql}`)
      }
    }
  }
  sectionCounts[section.name] = sectionFallbacks
  console.log(`${section.name}: ${section.sql.length} SQL, peggy calls ${sectionFallbacks}`)
}

console.log(`checks=${checks} mismatches=${mismatches}`)
assert.equal(mismatches, 0)
