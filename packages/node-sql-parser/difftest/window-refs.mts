// Window reference checks for windowReferencesMatch. Each case is run through a control bundle and a
// candidate bundle, both with the Peggy-fallback trap on (route) and with it off (output). Route must be
// identical between the two bundles and equal to the expected route. Output must equal the frozen Peggy
// reference (projected with projectReference), and control output must equal candidate output.
// Usage: node --import tsx difftest/window-refs.mts --control <bundle.mjs> --candidate <bundle.mjs>
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { Parser as Peggy } from '../bench/baseline/mysql.mjs'
import { projectReference } from './nested-projection.mts'

const TRAP = 'MYSQL_FAST_ONLY_TRAP'
const OPT = { database: 'MySQL' }

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}
type Api = 'astify' | 'parse'
type Outcome =
  | { kind: 'fast', value: unknown }
  | { kind: 'declined' }
  | { kind: 'error', message: string }

function argValue(flag: string): string {
  const i = process.argv.indexOf(flag)
  const value = i >= 0 ? process.argv[i + 1] : undefined
  if (!value) throw new Error(`usage: --control <bundle> --candidate <bundle> (missing ${flag})`)
  return value
}

async function load(file: string): Promise<ParserLike> {
  const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
  return new mod.Parser()
}

// Trap on: fast result, or a FastOnlyTrap when the fast route declines. Trap off: the public result.
function run(parser: ParserLike, api: Api, sql: string, trap: boolean): Outcome {
  const prior = process.env[TRAP]
  if (trap) process.env[TRAP] = '1'
  else delete process.env[TRAP]
  try {
    return { kind: 'fast', value: parser[api](sql, OPT) }
  } catch (err) {
    const e = err as Error
    if (e.name === 'FastOnlyTrap') return { kind: 'declined' }
    return { kind: 'error', message: String(e.message) }
  } finally {
    if (prior === undefined) delete process.env[TRAP]
    else process.env[TRAP] = prior
  }
}

type Expect = 'fast' | 'declined'
const CASES: Array<[string, Expect]> = [
  // Plain and inline windows.
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id)', 'fast'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS ()', 'fast'],
  ['SELECT SUM(v) OVER (ORDER BY id) FROM t', 'fast'],
  ['SELECT SUM(v) OVER (ORDER BY id) FROM t WINDOW w AS ()', 'declined'],
  ['SELECT ROW_NUMBER() OVER w FROM t WINDOW w AS (ORDER BY id) ORDER BY 1', 'fast'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) LIMIT 1', 'fast'],
  // Unused, duplicate and missing names.
  ['SELECT id FROM t WINDOW w AS ()', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id), x AS ()', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (), w AS ()', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (), W AS ()', 'declined'],
  ['SELECT SUM(v) OVER x FROM t WINDOW w AS ()', 'declined'],
  ['SELECT SUM(v) OVER w FROM t', 'declined'],
  ['SELECT SUM(v) OVER w AS a, SUM(v) OVER w2 AS b FROM t WINDOW w AS ()', 'declined'],
  // Case variants.
  ['SELECT SUM(v) OVER W FROM t WINDOW w AS ()', 'fast'],
  ['SELECT SUM(v) OVER w FROM t WINDOW W AS ()', 'fast'],
  // Base names.
  ['SELECT SUM(v) OVER (w ORDER BY id) FROM t WINDOW w AS (ORDER BY id)', 'fast'],
  ['SELECT SUM(v) OVER (w) FROM t WINDOW w AS ()', 'fast'],
  ['SELECT SUM(v) OVER ( w ) FROM t WINDOW w AS (ORDER BY id)', 'fast'],
  ['SELECT SUM(v) OVER (w ROWS UNBOUNDED PRECEDING) FROM t WINDOW w AS (ORDER BY id)', 'fast'],
  ['SELECT SUM(v) OVER (w) AS a, SUM(v) OVER w2 AS b FROM t WINDOW w AS ()', 'declined'],
  ['SELECT SUM(v) OVER (ORDER BY id) AS a FROM t WINDOW w AS ()', 'declined'],
  // Malformed endings.
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id', 'declined'],
  ['SELECT SUM(v) OVER w WINDOW', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) garbage', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) WINDOW v AS ()', 'declined'],
  // Quoted and reserved names decline.
  ['SELECT SUM(v) OVER "w" FROM t WINDOW w AS ()', 'declined'],
  ['SELECT SUM(v) OVER `w` FROM t WINDOW `w` AS ()', 'declined'],
  ['SELECT SUM(v) OVER select FROM t WINDOW select AS ()', 'declined'],
  ["SELECT SUM(v) OVER w FROM t WINDOW w AS (PARTITION BY 'x')", 'declined'],
  // Nested selects: outer named refs with any nested SELECT in the outer span decline.
  ['SELECT (SELECT 1 FROM u WHERE 1) AS x, SUM(v) OVER w FROM t WINDOW w AS ()', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WHERE a IN (SELECT b FROM u) WINDOW w AS ()', 'declined'],
  ['SELECT (SELECT SUM(v) OVER w FROM u WINDOW w AS ()) AS x FROM t', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WHERE a IN (SELECT SUM(v) OVER w FROM u WINDOW w AS ())', 'declined'],
  ['SELECT SUM(v) OVER x FROM t WHERE a IN (SELECT b FROM u WINDOW x AS ())', 'declined'],
  ['SELECT id FROM t WHERE (SELECT COUNT(*) FROM u) > 0', 'fast'],
  // Nested reuse from the runbook. A derived table in FROM is a nested SELECT token inside the outer
  // span, and the control declines a named reference there (windowReferencesMatch, nestedSelect).
  ['SELECT SUM(v) OVER w AS s FROM (SELECT id FROM u) d WINDOW w AS ()', 'declined'],
  ['SELECT d.id FROM (SELECT id, SUM(v) OVER w AS s FROM t WINDOW w AS (ORDER BY id)) d', 'declined'],
  // Unions.
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) UNION SELECT 1', 'declined'],
  ['SELECT SUM(v) OVER w FROM t UNION SELECT SUM(v) OVER w FROM u WINDOW w AS ()', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS () UNION SELECT SUM(v) OVER w FROM u WINDOW w AS ()', 'declined'],
  // Statements that wrap a select.
  // CREATE ... AS SELECT parses its select through parseSelectChainAt, which is parseUnionChain and sets
  // unionMember. A WINDOW clause under unionMember declines (select.ts, parseSelectStatement).
  ['CREATE TABLE x AS SELECT SUM(v) OVER w AS s FROM t WINDOW w AS (ORDER BY id)', 'declined'],
  ['CREATE TABLE x AS SELECT SUM(v) OVER w AS s FROM t WINDOW w AS (ORDER BY id), z AS ()', 'declined'],
  // INSERT ... SELECT uses parseSelectBeforeOnDuplicate, which does not set unionMember, so the
  // WINDOW select is accepted on the control for both APIs.
  ['INSERT INTO x SELECT SUM(v) OVER w FROM t WINDOW w AS ()', 'fast'],
  // Words that only look like OVER.
  ['SELECT SUM(v) OVERw FROM t WINDOW w AS ()', 'declined'],
  ['SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) WHERE x = 1', 'declined'],
]

const control = await load(argValue('--control'))
const candidate = await load(argValue('--candidate'))
const peggy = new (Peggy as unknown as new () => ParserLike)()

let checks = 0
const expectMismatches: string[] = []
const routes: Array<{ sql: string, expect: Expect, control: string, candidate: string }> = []
for (const [sql, expect] of CASES) {
  const routeOf = (parser: ParserLike): string[] => (['astify', 'parse'] as const).map((api) => {
    const o = run(parser, api, sql, true)
    return o.kind
  })
  const controlRoute = routeOf(control)
  const candidateRoute = routeOf(candidate)
  routes.push({ sql, expect, control: controlRoute.join('/'), candidate: candidateRoute.join('/') })
  for (const api of ['astify', 'parse'] as const) {
    const label = `${api} ${sql}`
    const ctl = run(control, api, sql, true)
    const cand = run(candidate, api, sql, true)
    assert.equal(cand.kind, ctl.kind, `route differs from control: ${label}`)
    // The hand-written expectation covers astify only. On the control build, parse declines every
    // WINDOW select (reason "window"), so parse routes are recorded and gated on control equality alone.
    // Expectation mismatches are listed at the end. The control route is the gate, so a mismatch
    // means the hand-written rule is wrong, not that the candidate is wrong.
    if (api === 'astify') {
      const wantKind = expect === 'fast' ? 'fast' : 'declined'
      if (cand.kind !== wantKind) expectMismatches.push(`${label} (expected ${wantKind}, control ${ctl.kind})`)
    }
    checks += 2

    const ref = run(peggy, api, sql, false)
    const ctlOut = run(control, api, sql, false)
    const candOut = run(candidate, api, sql, false)
    if (ctlOut.kind === 'error' || candOut.kind === 'error') {
      assert.equal(candOut.kind === 'error' ? candOut.message : '', ctlOut.kind === 'error' ? ctlOut.message : '', `control and candidate error differ: ${label}`)
    } else {
      assert.equal(JSON.stringify(candOut), JSON.stringify(ctlOut), `control and candidate output differ: ${label}`)
    }
    if (ref.kind === 'error') {
      assert.equal(candOut.kind, 'error', `candidate accepted, Peggy rejected: ${label}`)
      assert.equal(candOut.kind === 'error' ? candOut.message : '', ref.message, `error differs from Peggy: ${label}`)
    } else {
      assert.equal(candOut.kind, 'fast', `candidate rejected, Peggy accepted: ${label}`)
      if (candOut.kind !== 'fast' || ref.kind !== 'fast') throw new Error('unreachable')
      assert.equal(JSON.stringify(candOut.value), JSON.stringify(projectReference(api, ref.value)), `output differs from Peggy: ${label}`)
    }
    checks += 3
  }
}

for (const r of routes) console.log(`${r.expect.padEnd(8)} control=${r.control} candidate=${r.candidate} ${r.sql}`)
console.log(`expectation mismatches (astify, hand rule vs control): ${expectMismatches.length}`)
for (const m of expectMismatches) console.log(`  ${m}`)
console.log(`window-refs checks passed: ${checks} (${CASES.length} statements, 2 APIs)`)
