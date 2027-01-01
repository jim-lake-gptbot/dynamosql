// Checks parenthesized join groups and derived JOIN operands (batch 4).
// Run from the package dir: node --import tsx difftest/grouped-derived.mts
//
// Each input runs on the candidate build (build/mysql.mjs) and on the Peggy reference
// (bench/reference/mysql.mjs), through both parse() and astify(), with and without location options.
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

const dir = mkdtempSync(path.join(os.tmpdir(), 'grouped-derived-'))
const file = path.join(dir, 'grouped-derived-counted.mjs')
writeFileSync(file, bundle
  .replace(RESTART_NEEDLE, `globalThis.__gd?.('restart', ${RESTART_VAR} === RESTART); ${RESTART_NEEDLE}`)
  .replace(PEGGY_ASTONLY, `globalThis.__gd?.('peggy-astify'); ${PEGGY_ASTONLY}`)
  .replace(PEGGY_PARSE, `globalThis.__gd?.('peggy-parse'); ${PEGGY_PARSE}`))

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
;(globalThis as unknown as { __gd?: (kind: string, restarted?: boolean) => void }).__gd = (kind, restarted) => {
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
  new Counted().astify(sql, { database: 'MySQL' })
  return [...events]
}

// Positive fast hits: NATURAL joins whose operand is a join group. These take the AST-only route.
const FAST_SQL = [
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc) ORDER BY ta.x, tb.y, tc.z',
  'SELECT ta.x AS a_x, tc.z AS c_z FROM ta NATURAL JOIN (tb NATURAL JOIN tc) WHERE tc.z > 1000 ORDER BY a_x, c_z',
  'SELECT * FROM ta NATURAL LEFT JOIN (tb NATURAL JOIN tc) ORDER BY ta.x, tb.y, tc.z',
  'SELECT * FROM ta JOIN (tb NATURAL JOIN tc) ON ta.id = tb.id ORDER BY ta.x, tb.y, tc.z',
  'SELECT ta.x AS a_x, tb.y AS b_y, tc.z AS c_z FROM ta JOIN (tb NATURAL JOIN tc) ON ta.id = tb.id ORDER BY a_x, b_y, c_z',
  // STRAIGHT_JOIN inside a NATURAL operand group is now modeled (2026-12-30 adjudication): exact
  // parse/astify and metadata parity to the reference (agent2b probes). MySQL 8.4 parses the shape
  // (its complaint on the sample tables, 1052, is a column-ambiguity error, not a syntax one).
  'SELECT * FROM ta NATURAL JOIN (tb STRAIGHT_JOIN tc ON tb.id = tc.id)',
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
  // A derived table as a NATURAL operand.
  'SELECT * FROM ta NATURAL JOIN (SELECT id FROM tb) s',
  // A STRAIGHT_JOIN between a plain table and a derived operand.
  'SELECT x.a FROM t STRAIGHT_JOIN (SELECT 1 a) x ON x.a = t.a',
]
for (const sql of FALLBACK_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.some((e) => e.startsWith('peggy')), `fallback control must reach Peggy: ${sql} saw ${seen.join(',') || '(none)'}`)
  compare(sql)
}

// Malformed and edge inputs. Errors must equal Peggy's.
const MALFORMED_SQL = [
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN) ORDER BY ta.x',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc ON tb.id = tc.id) ORDER BY ta.x',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc) ON ta.id = tb.id',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc) USING (id)',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc) garbage',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN) tc',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc) JOIN',
  'SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc) WHERE',
  'SELECT * FROM ta NATURAL JOIN () ORDER BY ta.x',
  'SELECT * FROM ta NATURAL JOIN (tb) ORDER BY ta.x',
]
for (const sql of MALFORMED_SQL) compare(sql)

// Generated combinations. A chain of NATURAL joins inside one group, of growing length.
function naturalChain(count: number): string {
  const tables = Array.from({ length: count }, (_, i) => `t${i + 1}`)
  return tables.join(' NATURAL JOIN ')
}
for (let count = 2; count <= 6; count += 1) {
  compare(`SELECT * FROM ta NATURAL JOIN (${naturalChain(count)}) ORDER BY ta.x`)
}
// A long join chain: 30 NATURAL joins in one group.
compare(`SELECT * FROM ta NATURAL JOIN (${naturalChain(30)}) ORDER BY ta.x`)

// Nesting depth: groups inside groups. Depth 1 is one pair of parentheses around the join list.
function nestGroup(depth: number): string {
  let inner = 'tb NATURAL JOIN tc'
  for (let d = 0; d < depth; d += 1) inner = `t${d} NATURAL JOIN (${inner})`
  return inner
}
for (let depth = 1; depth <= 5; depth += 1) {
  compare(`SELECT * FROM ta NATURAL JOIN (${nestGroup(depth)}) ORDER BY ta.x`)
}

// Invalid final tokens appended to a valid group.
for (const tail of [' x', ' )', ' NATURAL', ' JOIN', ' ON', ' ,', ' ORDER']) {
  compare(`SELECT * FROM ta NATURAL JOIN (tb NATURAL JOIN tc${tail}) ORDER BY ta.x`)
}

console.log(`grouped-derived checks passed: ${checks}`)
