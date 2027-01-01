// Checks for derived tables whose body is a UNION chain: `(SELECT ... UNION [ALL|DISTINCT] SELECT ...) alias`.
// Run from the package dir: node --import tsx difftest/union-derived.mts
//
// Each input runs on the candidate build (build/mysql.mjs) and on the Peggy reference
// (bench/reference/mysql.mjs), through both parse() and astify(), with and without location options.
// - If Peggy throws, the candidate must throw the same error name and message (first 200 chars).
// - If Peggy parses, the candidate result must deep-equal the reference, raw.
//   which removes only the lists on nested wrappers from the reference side.
// - Positive fast hits: the derived-chain statements on the default-options astify path must record
//   a SELECT route event with no restart and no Peggy call. A fallback control must reach Peggy.
// Generated combinations cover long branch lists, nesting, and invalid tails.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { BASELINE_BUILD } from './build-candidate.mts'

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

const dir = mkdtempSync(path.join(os.tmpdir(), 'union-derived-'))
const file = path.join(dir, 'union-derived-counted.mjs')
writeFileSync(file, bundle
  .replace(RESTART_NEEDLE, `globalThis.__ud?.('restart', ${RESTART_VAR} === RESTART); ${RESTART_NEEDLE}`)
  .replace(PEGGY_ASTONLY, `globalThis.__ud?.('peggy-astify'); ${PEGGY_ASTONLY}`)
  .replace(PEGGY_PARSE, `globalThis.__ud?.('peggy-parse'); ${PEGGY_PARSE}`))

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
;(globalThis as unknown as { __ud?: (kind: string, restarted?: boolean) => void }).__ud = (kind, restarted) => {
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

// Positive fast hits. The derived chain must take the AST-only route with no restart and no Peggy call.
const FAST_SQL = [
  'SELECT t.a FROM (SELECT 1 a UNION ALL SELECT 2) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) AS t',
  'SELECT t.a FROM (SELECT 1 a UNION DISTINCT SELECT 2) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 UNION ALL SELECT 3) AS t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t WHERE t.a > 0',
  // Moved from the fallback controls (2026-12-30 adjudication): the UNION chain as a JOIN operand
  // and the branch-local IN subquery are now taken by the fast path with exact parse/astify and
  // tableList/columnList parity to the reference (agent2b probes + the union-parity run).
  'SELECT u.a FROM (SELECT 1 a) s JOIN (SELECT 2 a UNION SELECT 3) u ON u.a = s.a',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 FROM u WHERE u.b IN (SELECT 1)) t',
]
for (const sql of FAST_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.length > 0, `empty route trace: ${sql}`)
  assert.ok(seen.includes('restart:false'), `missing positive fast hit restart:false: ${sql} saw ${seen.join(',')}`)
  const failures = seen.filter((e) => e === 'restart:true' || e.startsWith('peggy'))
  assert.deepEqual(failures, [], `fast hit must not restart or call Peggy: ${sql} saw ${seen.join(',')}`)
  compare(sql)
}

// Fallback controls. These must reach Peggy, and their results must still match.
const FALLBACK_SQL = [
  // ORDER BY / LIMIT inside the derived chain: Peggy attaches a trailing clause to the last branch.
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 ORDER BY a LIMIT 1) t',
  // Column alias list on a UNION derived table.
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t (x)',
  // Parenthesized branch.
  'SELECT t.a FROM (SELECT 1 a UNION (SELECT 2)) t',
]
for (const sql of FALLBACK_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.some((e) => e.startsWith('peggy')), `fallback control must reach Peggy: ${sql} saw ${seen.join(',') || '(none)'}`)
  compare(sql)
}

// Malformed and edge inputs. Errors must equal Peggy's.
const MALFORMED_SQL = [
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 t',
  'SELECT t.a FROM (SELECT 1 a UNION) t',
  'SELECT t.a FROM (SELECT 1 a UNION ALL) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t garbage',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 x) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 FROM u) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 garbage garbage) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2)',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t t2',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t WHERE',
]
for (const sql of MALFORMED_SQL) compare(sql)

// Named shapes: _next and set_op, grouping, alias scope, branch vs global ORDER BY and LIMIT.
const NAMED_SQL = [
  'SELECT t.a FROM (SELECT 1 a UNION ALL SELECT 2 UNION DISTINCT SELECT 3) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t ORDER BY t.a',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t ORDER BY t.a LIMIT 1',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t LIMIT 1, 2',
  'SELECT t.a FROM (SELECT b a FROM u UNION SELECT c FROM u) t',
  'SELECT COUNT(*) FROM (SELECT v FROM ua WHERE id IN (1, 3) UNION SELECT \'abc\') t',
  'SELECT 1 + 1 FROM (SELECT 1 a UNION ALL SELECT 2) t',
  'SELECT * FROM (SELECT 1 a UNION SELECT 2) x',
  'SELECT x.a, t.a FROM (SELECT 1 a UNION SELECT 2) x, (SELECT 3 a) t',
]
for (const sql of NAMED_SQL) compare(sql)

// Generated combinations. Each list keeps the same shape but grows in branch count and operator.
const OPS = ['UNION', 'UNION ALL', 'UNION DISTINCT']
function chain(count: number, from: boolean): string {
  const parts: string[] = []
  for (let i = 0; i < count; i += 1) {
    const branch = from ? `SELECT ${i} a FROM u` : `SELECT ${i} a`
    parts.push(i === 0 ? branch : `${OPS[i % OPS.length]} ${branch}`)
  }
  return parts.join(' ')
}
for (let count = 1; count <= 6; count += 1) {
  for (const from of [false, true]) {
    compare(`SELECT t.a FROM (${chain(count + 1, from)}) t`)
  }
}
// Long list: 40 branches.
compare(`SELECT t.a FROM (${chain(40, false)}) t`)

// Nesting depth: derived chains inside derived chains, up to and past MAX_DERIVED_DEPTH.
function nest(depth: number): string {
  let inner = 'SELECT 1 a UNION SELECT 2'
  for (let d = 0; d < depth; d += 1) inner = `SELECT q${d}.a FROM (${inner}) q${d}`
  return inner
}
for (let depth = 1; depth <= 4; depth += 1) compare(nest(depth))

// Invalid tails appended to valid chains: trailing garbage, a missing close paren, and a dangling UNION.
for (const tail of [' x', ' )', ' UNION', ' UNION ALL', ' ORDER', ' LIMIT', ' ,']) {
  compare(`SELECT t.a FROM (SELECT 1 a UNION SELECT 2${tail}) t`)
  compare(`SELECT t.a FROM (SELECT 1 a UNION SELECT 2 FROM u${tail}) t`)
}

// Decline-path inputs for derived UNION chains (select.ts parseDerived and parseDerivedOperand). Each
// must equal Peggy's outcome.
const DECLINE_SQL = [
  // Column alias list on a derived UNION chain ("derived-union-alias-list").
  'SELECT t.x FROM (SELECT 1 a UNION SELECT 2) t (x)',
  // Derived UNION chain as a JOIN operand ("derived-union-join").
  'SELECT x.a FROM t JOIN (SELECT 1 a UNION SELECT 2) x ON x.a = t.a',
  // A later member that does not parse (body NO_MATCH inside the chain).
  'SELECT t.a FROM (SELECT 1 a UNION SELECT) t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2 FROM) t',
  // A subquery in a later member sets the statement-level subquery flag.
  'SELECT t.a FROM (SELECT 1 a UNION SELECT b FROM (SELECT 2 b) s) t',
  // JSON_TABLE in a member of the chain ("derived-union-unmodeled"), first and later position.
  "SELECT t.v FROM (SELECT v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) j UNION SELECT 2) t",
  "SELECT t.v FROM (SELECT 1 v UNION SELECT v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) j) t",
]
for (const sql of DECLINE_SQL) compare(sql)

console.log(`union-derived checks passed: ${checks}`)
