// Parity for named windows (WINDOW clause, OVER name, OVER (name ...)) and session functions
// (USER, CURRENT_USER, SESSION_USER, SYSTEM_USER with empty parentheses) in src/mysql-fast. The
// candidate build is compared with the frozen Peggy reference for parse and astify, with and
// without includeLocations. The reference is projected with projectReference, because the
// candidate omits the tableList and columnList keys on nested select wrappers. Thrown errors are
// compared by message. A counted copy of the candidate bundle must show a fast astify hit, and no
// Peggy call, for a plain WINDOW select and for USER().
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { Parser as Peggy } from '../bench/baseline/mysql.mjs'
import { Parser as Candidate } from '../build/mysql.mjs'
import { projectReference } from './nested-projection.mts'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

const ROOT = path.resolve(path.dirname(CANDIDATE_BUILD), '..')
const CLASSES = JSON.parse(readFileSync(path.join(ROOT, 'bench-results', 'fallback-classes', 'classes.json'), 'utf8')) as
  | Array<{ id: string, sql: string, feature: string, route: string }>
  | { occurrences: Array<{ id: string, sql: string, feature: string, route: string }> }
const classOccurrences = Array.isArray(CLASSES) ? CLASSES : CLASSES.occurrences
const TARGET_FEATURES = new Set(['named windows', 'session functions'])
const targetSql = classOccurrences
  .filter((o) => o.route === 'peggy' && TARGET_FEATURES.has(o.feature))
  .map((o) => o.sql)
assert.ok(targetSql.length > 0, 'expected peggy-route window and session-function targets')

const VARIANTS = [
  'SELECT SUM(v) OVER w AS s FROM t WINDOW w AS (ORDER BY id)',
  'SELECT SUM(v) OVER (w ORDER BY id) AS s FROM t WINDOW w AS (PARTITION BY grp)',
  'SELECT ROW_NUMBER() OVER w FROM t WINDOW w AS (PARTITION BY a ORDER BY b ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id DESC), x AS (ORDER BY v)',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (), unused AS (ORDER BY id)',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id), w AS (PARTITION BY a)',
  'SELECT SUM(v) OVER W FROM t WINDOW w AS (ORDER BY id)',
  'SELECT SUM(v) OVER w FROM t',
  'SELECT SUM(v) OVER x FROM t WINDOW w AS (ORDER BY id)',
  'SELECT SUM(v) OVER (w) FROM t WINDOW w AS (ORDER BY id)',
  'SELECT SUM(v) OVER (w ROWS UNBOUNDED PRECEDING) FROM t WINDOW w AS (ORDER BY id)',
  'SELECT g, SUM(v) OVER w FROM t GROUP BY g WINDOW w AS (ORDER BY g)',
  'SELECT d.id FROM (SELECT id, SUM(v) OVER w AS s FROM t WINDOW w AS (ORDER BY id)) d',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) UNION SELECT 1',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) ORDER BY 1 LIMIT 2',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (PARTITION BY \'x\' ORDER BY id)',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) WINDOW v AS (PARTITION BY a)',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) garbage',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id',
  'SELECT SUM(v) OVER w FROM t WINDOW AS (ORDER BY id)',
  'SELECT SUM(v) OVER w FROM t WINDOW w (ORDER BY id)',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY)',
  'SELECT SUM(v) OVER w FROM t WINDOW select AS (ORDER BY id)',
  'SELECT USER() AS a, CURRENT_USER() AS b, SESSION_USER() AS c, SYSTEM_USER() AS d',
  'SELECT user() AS a, current_user() AS b',
  'SELECT USER(1)',
  'SELECT USER() COLLATE utf8mb4_bin',
  'SELECT USER() OVER w FROM t WINDOW w AS (ORDER BY id)',
  'SELECT COLLATION(CURRENT_USER()), COERCIBILITY(CURRENT_USER())',
  'SELECT CURRENT_USER',
  'SELECT DATABASE(), SCHEMA(), USER()',
  'CREATE TEMPORARY TABLE c AS SELECT USER() AS u, SYSTEM_USER() AS s',
  'SELECT USER() = 1',
]

// Malformed neighbours: each must decline to Peggy and match its outcome.
const MALFORMED = [
  'SELECT SUM(v) OVER w FROM t WINDOW',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id),',
  'SELECT SUM(v) OVER () FROM t WINDOW w AS (ORDER BY id) garbage',
  'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) WHERE x = 1',
  'SELECT USER( FROM t',
  'SELECT USER(',
  'SELECT USER() ) FROM t',
  'SELECT CURRENT_USER(1) FROM t',
]

// Generated combinations: fixed order of window name, OVER form, key list, frame and tail. The
// first 100 distinct statements are checked.
const NAMES = ['w', 'win', 'W', 'my_window']
const KEYS = ['ORDER BY id', 'PARTITION BY grp', 'PARTITION BY grp ORDER BY id', 'ORDER BY id DESC, v']
const FRAMES = ['', ' ROWS UNBOUNDED PRECEDING', ' RANGE BETWEEN 1 PRECEDING AND CURRENT ROW']
const TAILS = ['', ' ORDER BY 1', ' LIMIT 2']
const GENERATED: string[] = []
for (const name of NAMES) for (const key of KEYS) for (const frame of FRAMES) for (const tail of TAILS) {
  GENERATED.push(`SELECT SUM(v) OVER ${name} AS s FROM t WINDOW ${name} AS (${key}${frame})${tail}`)
  GENERATED.push(`SELECT SUM(v) OVER (${name} ${key}${frame}) AS s FROM t WINDOW ${name} AS (${key})${tail}`)
}
const generated = [...new Set(GENERATED)].slice(0, 100)
assert.ok(generated.length >= 100, `expected at least 100 generated statements, got ${generated.length}`)

const ALL = [...new Set([...targetSql, ...VARIANTS, ...MALFORMED, ...generated])]
const OPTIONS: Array<{ database: string, includeLocations?: boolean }> = [
  { database: 'MySQL' },
  { database: 'MySQL', includeLocations: true },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, message: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, message: String((e as Error).message) }
  }
}

const peggy = new (Peggy as unknown as new () => ParserLike)()
const candidate = new (Candidate as unknown as new () => ParserLike)()
let checks = 0
for (const sql of ALL) {
  for (const opt of OPTIONS) {
    for (const api of ['parse', 'astify'] as const) {
      const cand = outcome(() => candidate[api](sql, opt))
      const ref = outcome(() => peggy[api](sql, opt))
      const label = `${api} ${JSON.stringify(opt)} ${sql}`
      if (cand.ok && ref.ok) {
        assert.equal(
          JSON.stringify(cand.value),
          JSON.stringify(projectReference(api, ref.value)),
          `output differs from Peggy: ${label}`,
        )
      } else {
        assert.equal(cand.ok, ref.ok, `accept/reject differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.message, ref.ok ? '' : ref.message, `error differs: ${label}`)
      }
      checks += 1
    }
  }
}

// Route check: a counted copy of the candidate bundle must take the fast path for a plain WINDOW
// select and for USER(), with no Peggy call.
const bundle = readFileSync(CANDIDATE_BUILD, 'utf8')
const RESTART_NEEDLE = 'if (body !== RESTART) {'
const FAST_CALL = '    const fast = tryFastRoute(input, parseOptions, void 0, false);\n    if (fast !== UNSUPPORTED) return fast.ast;'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);\n  return result && result.ast;'
assert.equal(bundle.split(RESTART_NEEDLE).length - 1, 1, 'one astOnly select branch expected')
assert.equal(bundle.split(FAST_CALL).length - 1, 1, 'one astOnly fast call expected')
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
const dir = mkdtempSync(path.join(os.tmpdir(), 'windows-functions-'))
const file = path.join(dir, 'windows-functions-counted.mjs')
writeFileSync(file, bundle
  .replace(RESTART_NEEDLE, `globalThis.__win?.('select-ast-only', body === RESTART); ${RESTART_NEEDLE}`)
  .replace(FAST_CALL, `    const fast = tryFastRoute(input, parseOptions, void 0, false);\n    globalThis.__win?.(fast !== UNSUPPORTED ? 'fast-astify' : 'unsupported-astify');\n    if (fast !== UNSUPPORTED) return fast.ast;`)
  .replace(PEGGY_ASTONLY, `  globalThis.__win?.('peggy-astify');\n${PEGGY_ASTONLY}`))
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
let events: string[] = []
;(globalThis as unknown as { __win?: (kind: string, value?: unknown) => void }).__win = (kind, value) => {
  events.push(value === undefined ? kind : `${kind}=${String(value)}`)
}
// Both are SELECT statements, so the select-only path answers them with restart=false and no Peggy call.
for (const [routeSql, expected] of [
  ['SELECT SUM(v) OVER w AS s FROM t WINDOW w AS (ORDER BY id)', 'select-ast-only=false'],
  ['SELECT USER() AS u', 'select-ast-only=false'],
] as const) {
  events = []
  new mod.Parser().astify(routeSql, { database: 'MySQL' })
  assert.ok(events.includes(expected), `expected ${expected} for ${routeSql}, saw ${events.join(',') || '(none)'}`)
  assert.ok(!events.includes('peggy-astify'), `must not call Peggy for ${routeSql}, saw ${events.join(',')}`)
  checks += 2
}

console.log(`windows-functions checks passed: ${checks} (${ALL.length} statements, ${targetSql.length} targets)`)
