// Checks that astify(sql) equals parse(sql).ast for the write and restarted-SELECT shapes that the
// AST-only route now handles without the top-level columnList formatting. Also counts, outside any
// timed code, how often the public column-list formatter runs on each entry point.
//
// The counted copy is a throwaway bundle in a temp directory with hooks for the publicLists test
// and actual Peggy calls. build/ and src/ are not changed.
//
// Usage (from the package dir, on Node 24): tsx difftest/astify-meta.mts
// Exit 1 on any mismatch, any unexpected counter value, or a route that falls back to Peggy.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'

const NEEDLE = '  if (!publicLists || result === UNSUPPORTED || !("columnList" in result)) return result;'

interface ParserLike {
  parse(sql: string, opt?: unknown): unknown
  astify(sql: string, opt?: unknown): unknown
}
type ParserCtor = new () => ParserLike

// The counted copy records, per call, whether the public formatter was requested.
const bundle = readFileSync(CANDIDATE_BUILD, 'utf8')
assert.equal(bundle.split(NEEDLE).length - 1, 1, 'expected exactly one publicLists test in the candidate bundle')
const WRAPPER = 'function wrapMysql(peggyParse) {'
assert.equal(bundle.split(WRAPPER).length - 1, 1, 'expected one MySQL wrapper in the candidate bundle')
const countedDir = mkdtempSync(path.join(os.tmpdir(), 'astify-meta-'))
const COUNTED_BUILD = path.join(countedDir, 'astify-meta-counted.mjs')
writeFileSync(
  COUNTED_BUILD,
  bundle
    .replace(WRAPPER, `${WRAPPER}
    const originalPeggy = peggyParse;
    peggyParse = (...args) => { globalThis.__astifyMetaFallback(); return originalPeggy(...args); };`)
    .replace(NEEDLE, `globalThis.__astifyMetaPublic?.(publicLists); ${NEEDLE}`),
)
const { Parser } = (await import(pathToFileURL(COUNTED_BUILD).href)) as { Parser: ParserCtor }
rmSync(countedDir, { recursive: true, force: true })

let fallbacks = 0
globalThis.__astifyMetaFallback = () => { fallbacks += 1 }
let publicCalls = 0
let internalCalls = 0
globalThis.__astifyMetaPublic = (publicLists: boolean) => {
  if (publicLists) publicCalls += 1
  else internalCalls += 1
}

// Shapes. Each is a complete statement that astify must handle. The list covers wide and mixed
// rows, expressions, row aliases, ODKU, INSERT ... SELECT, UPDATE, DELETE, restarted SELECT, and
// trailing-semicolon and client-wrapped forms.
const SHAPES: string[] = [
  "INSERT INTO t (a, b, c) VALUES (1, 'x', NULL), (2, 'y', 3)",
  "INSERT INTO t VALUES (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16)",
  "INSERT INTO t (a, b) VALUES (1 + 2, CONCAT('a', 'b')), (-1, - 1)",
  "INSERT INTO t (a, b) VALUES (1, 2) AS new ON DUPLICATE KEY UPDATE a = new.a, b = VALUES(b)",
  "INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = a + 1",
  "INSERT INTO t (a, b) SELECT x, y FROM u WHERE x > 1",
  "INSERT INTO t (a, b) SELECT x, y FROM u ON DUPLICATE KEY UPDATE b = u.y",
  "INSERT INTO t SET a = 1, b = a + 2",
  "REPLACE INTO t (a) VALUES (1), (2)",
  "UPDATE t SET a = 1, b = b + 1 WHERE c IN (1, 2) ORDER BY a LIMIT 3",
  "UPDATE t AS x SET x.a = 2 WHERE x.b = 'z'",
  "DELETE FROM t WHERE a = 1 AND b > 2 ORDER BY c",
  "SELECT a, b FROM t WHERE c IN (SELECT d FROM u)",
  "SELECT a FROM t WHERE b IN (SELECT c FROM u WHERE d = 'q')",
  "SELECT t.a, u.b FROM t JOIN u ON t.id = u.id",
  "SELECT a FROM t;",
  "  INSERT INTO t (a) VALUES (1);  ",
  "/* client */ INSERT INTO t (a) VALUES ('semi;colon')",
]

// Malformed inputs. astify and parse must throw the same error, with the same location, or
// both must return the same value. Error text is compared exactly.
const MALFORMED: string[] = [
  'INSERT INTO t (a, b) VALUES (1, 2',
  'INSERT INTO t (a) VALUES (1), (2) ON DUPLICATE KEY UPDATE',
  'INSERT INTO t (a) VALUES (1) trailing',
  'UPDATE t SET a = ',
  'DELETE FROM t WHERE',
  'SELECT a FROM t WHERE b IN (SELECT',
  'INSERT INTO t (a, b) VALUES (1)',
]

// Encodes a value so that key order and undefined are both visible in the comparison.
function encode(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v === undefined ? '__undefined__' : v))
}

function errorShape(fn: () => unknown): { message: string; location: unknown } | { value: string } {
  try {
    return { value: encode(fn()) }
  } catch (err) {
    const e = err as { message?: string; location?: unknown }
    return { message: String(e.message), location: encode(e.location ?? null) }
  }
}

const parser = new Parser()
// Prove that the fallback hook fires before requiring fast hits on valid shapes.
parser.astify('SELECT 1', { parseOptions: { includeLocations: true } })
assert.equal(fallbacks, 1, 'location requests must use Peggy')
fallbacks = 0
let checks = 0
for (const sql of SHAPES) {
  const viaAstify = parser.astify(sql)
  assert.equal(fallbacks, 0, `astify fell back to Peggy for: ${sql}`)
  const viaParse = (parser.parse(sql) as { ast: unknown }).ast
  assert.equal(fallbacks, 0, `parse fell back to Peggy for: ${sql}`)
  assert.equal(encode(viaAstify), encode(viaParse), `astify differs from parse().ast for: ${sql}`)
  checks += 1
}
for (const sql of MALFORMED) {
  const fromAstify = errorShape(() => parser.astify(sql))
  const fromParse = errorShape(() => (parser.parse(sql) as { ast: unknown }).ast)
  assert.deepEqual(fromAstify, fromParse, `error mismatch for: ${sql}`)
  checks += 1
}

// Counter proof. For each shape, astify and parse are each run once with the counter reset.
// - astify never runs the public formatter.
// - parse never takes the internal route, and a successful fast parse runs the public formatter once.
// - astify takes the internal route for every write. For a SELECT it does so only on a restart,
//   because a SELECT the AST-only route finishes returns before tryFastRoute is reached.
const counterRows = SHAPES.map((sql) => {
  publicCalls = 0
  internalCalls = 0
  parser.astify(sql)
  const astify = { public: publicCalls, internal: internalCalls }
  publicCalls = 0
  internalCalls = 0
  parser.parse(sql)
  const parse = { public: publicCalls, internal: internalCalls }
  return { sql, astify, parse }
})
for (const { sql, astify, parse } of counterRows) {
  assert.equal(astify.public, 0, `astify must skip the public formatter for: ${sql}`)
  assert.equal(parse.internal, 0, `parse must not take the internal route for: ${sql}`)
  assert.ok(parse.public <= 1, `parse must run the public formatter at most once for: ${sql}`)
  assert.ok(astify.internal <= 1, `astify must run the internal route at most once for: ${sql}`)
  if (!/^\s*SELECT\b/i.test(sql)) {
    assert.equal(astify.internal, 1, `astify must take the internal write route for: ${sql}`)
  }
  checks += 1
}
const internalShapes = counterRows.filter((row) => row.astify.internal === 1).length

console.log(`astify-meta: ${checks} checks passed (${SHAPES.length} shapes, ${MALFORMED.length} malformed), ${internalShapes} via tryFastRoute in astify`)
