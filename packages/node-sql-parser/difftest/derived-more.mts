// Checks a leading parenthesized join group at the start of a FROM list (batch 4b), and the comma
// derived table. Run from the package dir: node --import tsx difftest/derived-more.mts
//
// Each input runs on the candidate build (build/mysql.mjs) and on the Peggy reference
// (bench/reference/mysql.mjs), through parse() and astify(), with and without location options.
// - If Peggy throws, the candidate must throw the same error name and message (first 200 chars).
// - If Peggy parses, the candidate result must deep-equal the reference raw.
// - Positive fast hits: the statement on the default-options astify path must record a SELECT route
//   event with restart:false and no Peggy call.
// - Fallback controls must reach Peggy, and their results must still match.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD, BASELINE_BUILD } from './build-candidate.mts'

const RESTART_NEEDLE_CTRL = 'if (body !== RESTART) {'
const RESTART_NEEDLE_DIRECT = 'if (ast !== RESTART) {'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);'
const PEGGY_PARSE = 'if (result === UNSUPPORTED) return peggyParse(input, parseOptions);'

const bundle = readFileSync(CANDIDATE_BUILD, 'utf8')
// Bundle shape: control tests an intermediate `body`; the direct-AST build (experiment A) binds the
// final SelectAst as `ast` at the same spot. Exactly one shape may match (count pinned below).
const restartDirect = bundle.split(RESTART_NEEDLE_DIRECT).length - 1
assert.equal(restartDirect + (bundle.split(RESTART_NEEDLE_CTRL).length - 1), 1, 'one RESTART test expected')
const RESTART_NEEDLE = restartDirect === 1 ? RESTART_NEEDLE_DIRECT : RESTART_NEEDLE_CTRL
const RESTART_VAR = restartDirect === 1 ? 'ast' : 'body'
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
assert.equal(bundle.split(PEGGY_PARSE).length - 1, 1, 'one parse Peggy fallback expected')

const dir = mkdtempSync(path.join(os.tmpdir(), 'derived-more-'))
const file = path.join(dir, 'derived-more-counted.mjs')
writeFileSync(file, bundle
  .replace(RESTART_NEEDLE, `globalThis.__dm?.('restart', ${RESTART_VAR} === RESTART); ${RESTART_NEEDLE}`)
  .replace(PEGGY_ASTONLY, `globalThis.__dm?.('peggy-astify'); ${PEGGY_ASTONLY}`)
  .replace(PEGGY_PARSE, `globalThis.__dm?.('peggy-parse'); ${PEGGY_PARSE}`))

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}
type ParserCtor = new () => ParserLike
const Counted = ((await import(pathToFileURL(file).href)) as { Parser: ParserCtor }).Parser
const Candidate = ((await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: ParserCtor }).Parser
const Reference = ((await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: ParserCtor }).Parser
rmSync(dir, { recursive: true, force: true })

let events: string[] = []
;(globalThis as unknown as { __dm?: (kind: string, restarted?: boolean) => void }).__dm = (kind, restarted) => {
  events.push(restarted === undefined ? kind : `${kind}:${restarted}`)
}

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
function compare(sql: string): void {
  const reference = new Reference()
  const candidate = new Candidate()
  for (const { label, opt } of OPTIONS) {
    for (const api of ['parse', 'astify'] as const) {
      const expected = outcome(() => reference[api](sql, opt))
      const actual = outcome(() => candidate[api](sql, opt))
      const where = `${api} ${label}: ${sql}`
      if (!expected.ok) {
        assert.equal(actual.ok, false, `candidate must reject, Peggy throws: ${where}`)
        if (!actual.ok) {
          assert.equal(actual.name, expected.name, `error name differs: ${where}`)
          assert.equal(actual.message, expected.message, `error message differs: ${where}`)
        }
      } else {
        assert.equal(actual.ok, true, `candidate threw, Peggy parses: ${where}: ${actual.ok ? '' : actual.message}`)
        if (actual.ok) {
          assert.deepEqual(actual.value, expected.value, `result differs from Peggy: ${where}`)
        }
      }
      checks += 1
    }
  }
}

function routeEvents(sql: string): string[] {
  events = []
  try {
    new Counted().astify(sql, { database: 'MySQL' })
  } catch {
    // A rejected statement still records its route events. compare() checks the error text.
  }
  return [...events]
}

// Positive fast hits: a leading join group, with or without trailing joins. These take the AST-only route.
const FAST_SQL = [
  'SELECT * FROM (a JOIN b ON a.id = b.id) ORDER BY a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id) JOIN c ON b.id = c.id ORDER BY a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id) CROSS JOIN c ORDER BY a.id',
  'SELECT * FROM (a NATURAL JOIN b) WHERE a.x > 1',
  'SELECT a.id, c.z FROM (a JOIN b ON a.id = b.id) LEFT JOIN c ON b.id = c.id WHERE b.y > 2 ORDER BY a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id JOIN c ON b.id = c.id) ORDER BY a.id',
  // Moved from the fallback controls (2026-12-30 adjudication): these forms are now taken by the
  // fast route with exact parse/astify and metadata parity to the reference (agent2b probes).
  'SELECT * FROM (a) JOIN b ON a.id = b.id',
  'SELECT * FROM (a STRAIGHT_JOIN b ON a.id = b.id) ORDER BY a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id) STRAIGHT_JOIN c ON b.id = c.id ORDER BY a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id), c ORDER BY a.id',
  'SELECT * FROM ((a JOIN b ON a.id = b.id)) ORDER BY a.id',
]
for (const sql of FAST_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.includes('restart:false'), `missing positive fast hit restart:false: ${sql} saw ${seen.join(',')}`)
  const failures = seen.filter((e) => e === 'restart:true' || e.startsWith('peggy'))
  assert.deepEqual(failures, [], `fast hit must not restart or call Peggy: ${sql} saw ${seen.join(',')}`)
  compare(sql)
}

// Fallback controls. These must reach Peggy, and their results must still match.
const FALLBACK_SQL = [
  // A trailing alias on the group declines.
  'SELECT * FROM (a JOIN b ON a.id = b.id) AS g ORDER BY a.id',
]
for (const sql of FALLBACK_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.some((e) => e.startsWith('peggy')), `fallback control must reach Peggy: ${sql} saw ${seen.join(',') || '(none)'}`)
  compare(sql)
}

// Malformed and edge inputs. Errors must equal Peggy's.
const MALFORMED_SQL = [
  'SELECT * FROM (a JOIN b ON a.id = b.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id) JOIN',
  'SELECT * FROM (a JOIN b ON a.id = b.id) JOIN c',
  'SELECT * FROM (a JOIN b ON a.id = b.id) WHERE',
  'SELECT * FROM (a JOIN b ON a.id = b.id) garbage ORDER BY a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id) JOIN (c JOIN d ON c.id = d.id) ON b.id = c.id ORDER BY a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id) JOIN (SELECT 1) s ON TRUE',
  'SELECT * FROM (a JOIN b ON a.id = b.id) LATERAL (SELECT 1) s',
  'SELECT * FROM (a, b) JOIN c ON b.id = c.id ORDER BY a.id',
  'SELECT * FROM () ORDER BY a.id',
]
for (const sql of MALFORMED_SQL) compare(sql)

// Generated combinations. A leading group of growing length, then a trailing join with ON.
function groupChain(count: number): string {
  const tables = Array.from({ length: count }, (_, i) => `t${i + 1}`)
  const parts = [tables[0]]
  for (let i = 1; i < tables.length; i += 1) parts.push(`JOIN ${tables[i]} ON ${tables[i - 1]}.id = ${tables[i]}.id`)
  return parts.join(' ')
}
for (let count = 2; count <= 5; count += 1) {
  compare(`SELECT * FROM (${groupChain(count)}) ORDER BY t1.id`)
  compare(`SELECT * FROM (${groupChain(count)}) JOIN tz ON t1.id = tz.id ORDER BY t1.id`)
}

// Comma derived tables, `t1, (SELECT ...) [AS] d`, as the last FROM item. Correlated bodies are included.
// These take the fast path when the list is plain tables followed by one derived table.
const COMMA_FAST_SQL = [
  'SELECT t11.a, d.nn FROM t11, (SELECT NULL AS nn) AS d',
  'SELECT t1.id, d.nn FROM t1, (SELECT NULL AS nn) AS d WHERE t1.id > 1 ORDER BY t1.id',
  'SELECT t1.id AS t1_id, d.x AS x FROM t1, (SELECT t2.x AS x FROM t2 WHERE t2.a = t1.a) d',
  'SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral_err.t1, (SELECT t2.x AS x FROM mem_lateral_err.t2 WHERE t2.a = t1.a) d',
  'SELECT * FROM t1, t2, (SELECT 1 AS a) d ORDER BY t1.id',
  'SELECT x.j, i2 FROM (SELECT i AS j FROM mem_join.du) x, mem_join.dt ORDER BY x.j, i2',
  'SELECT d.k, t3.z FROM (SELECT id AS k FROM t1) d, t3 WHERE t3.id = d.k',
]
for (const sql of COMMA_FAST_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.includes('restart:false'), `missing comma derived fast hit: ${sql} saw ${seen.join(',')}`)
  compare(sql)
}

// Comma derived fallbacks. A second derived operand, or a join after the derived table, declines.
const COMMA_FALLBACK_SQL = [
  'SELECT * FROM t1, (SELECT 1 AS a) d, t2',
  'SELECT * FROM t1, (SELECT 1 AS a) d JOIN t2 ON t2.id = d.a',
  'SELECT * FROM t1, (SELECT 1 AS a) d, (SELECT 2 AS b) e',
]
for (const sql of COMMA_FALLBACK_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.some((e) => e.startsWith('peggy')), `comma derived fallback must reach Peggy: ${sql} saw ${seen.join(',') || '(none)'}`)
  compare(sql)
}

// Comma derived malformed inputs. Errors must equal Peggy's.
const COMMA_MALFORMED_SQL = [
  'SELECT * FROM t1, (SELECT 1 AS a) d WHERE',
  'SELECT * FROM t1, (SELECT 1 AS a)',
  'SELECT * FROM t1, (SELECT 1 AS a) AS',
  'SELECT * FROM t1, (SELECT 1 AS a d',
  'SELECT * FROM t1, (SELECT 1 AS a) d garbage',
]
for (const sql of COMMA_MALFORMED_SQL) compare(sql)

// Generated comma lists: growing plain-table prefixes, then one derived table.
for (let count = 1; count <= 4; count += 1) {
  const tables = Array.from({ length: count }, (_, i) => `t${i + 1}`).join(', ')
  compare(`SELECT ${tables.split(', ')[0]}.id, d.a FROM ${tables}, (SELECT 1 AS a) d ORDER BY d.a`)
}

console.log(`derived-more checks passed: ${checks}`)
