// JSON_TABLE columns: ON EMPTY and ON ERROR, NESTED PATH, EXISTS PATH, FOR ORDINALITY, JSON columns,
// double-quoted paths and the alias and join positions.
// Run from the package dir: node --import tsx difftest/json-table.mts
//
// Each input runs on the candidate build (build/mysql.mjs) and on the Peggy reference
// (bench/reference/mysql.mjs), through both parse() and astify(), with and without location options.
// - If Peggy throws, the candidate must throw the same error name and message (first 200 chars).
// - If Peggy parses, the candidate result must deep-equal the reference raw.
// - Positive fast hits: the JSON_TABLE statements on the default astify path must record a SELECT
//   route event with restart:false and no Peggy call. Fallback controls must reach Peggy.
// Generated combinations cover column counts, nesting depth and invalid final tokens.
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

const dir = mkdtempSync(path.join(os.tmpdir(), 'json-table-'))
const file = path.join(dir, 'json-table-counted.mjs')
writeFileSync(file, bundle
  .replace(RESTART_NEEDLE, `globalThis.__jt?.('restart', ${RESTART_VAR} === RESTART); ${RESTART_NEEDLE}`)
  .replace(PEGGY_ASTONLY, `globalThis.__jt?.('peggy-astify'); ${PEGGY_ASTONLY}`)
  .replace(PEGGY_PARSE, `globalThis.__jt?.('peggy-parse'); ${PEGGY_PARSE}`))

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
;(globalThis as unknown as { __jt?: (kind: string, restarted?: boolean) => void }).__jt = (kind, restarted) => {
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

// Positive fast hits. These must take the AST-only route with no restart and no Peggy call.
const FAST_SQL = [
  "SELECT * FROM JSON_TABLE('[1,[2,3]]', '$[*]' COLUMNS (a INT PATH '$', NESTED PATH '$[*]' COLUMNS (b INT PATH '$'))) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (n FOR ORDINALITY, a INT PATH '$.a' DEFAULT '9' ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[1, \"x\", [1]]', '$[*]' COLUMNS (a INT PATH '$' DEFAULT '7' ON ERROR, s VARCHAR(3) PATH '$' DEFAULT '\"d\"' ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":null}]', '$[*]' COLUMNS (u INT EXISTS PATH '$.a', v VARCHAR(3) EXISTS PATH '$.b', j JSON PATH '$.a')) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":null}]', '$[*]' COLUMNS (u INT PATH '$.a' ERROR ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a' NULL ON EMPTY NULL ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a' DEFAULT '5' ON ERROR DEFAULT '6' ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a' ERROR ON EMPTY NULL ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a' ERROR ON EMPTY)) jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a', j JSON PATH '$.a' DEFAULT '{\"x\":1}' ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a')) AS jt",
  // Double-quoted nested path.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED PATH \"$[*]\" COLUMNS (v INT PATH '$'))) AS jt",
  // Double-quoted column path.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH \"$\")) AS jt",
  // Plain table then JSON_TABLE join (MySQL 8.4 accepts it).
  "SELECT 1 FROM t JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) jt ON jt.v = t.a",
  // Moved from the fallback controls (2026-12-30 adjudication): a derived table whose body joins a
  // JSON_TABLE is now taken by the fast route with exact parse/astify and metadata parity to the
  // reference (agent2b probes).
  "SELECT x.v FROM (SELECT v FROM JSON_TABLE('[3,1,2]', '$[*]' COLUMNS (v INT PATH '$')) t) x",
]
for (const sql of FAST_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.length > 0, `empty route trace: ${sql}`)
  assert.ok(seen.includes('restart:false'), `missing positive fast hit restart:false: ${sql} saw ${seen.join(',')}`)
  const failures = seen.filter((e) => e === 'restart:true' || e.startsWith('peggy'))
  assert.deepEqual(failures, [], `fast hit must not restart or call Peggy: ${sql} saw ${seen.join(',')}`)
  compare(sql)
}

// Fallback controls. Each one is a form MySQL 8.4 rejects or a position the fast path declines.
// These must reach Peggy, and their results must still match.
const FALLBACK_SQL = [
  // Numeric DEFAULT: MySQL 8.4 rejects it (error 1235), Peggy accepts it.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' DEFAULT 5 ON EMPTY)) AS jt",
  // Negated numeric DEFAULT.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' DEFAULT -2 ON ERROR)) AS jt",
  // Boolean DEFAULT.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' DEFAULT TRUE ON EMPTY)) AS jt",
  // Double-quoted DEFAULT.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' DEFAULT \"5\" ON EMPTY)) AS jt",
  // NESTED without PATH: MySQL 8.4 rejects it, Peggy accepts it.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED '$[*]' COLUMNS (v INT PATH '$'))) AS jt",
  // Double-quoted document.
  "SELECT * FROM JSON_TABLE(\"[1]\", '$[*]' COLUMNS (v INT PATH '$')) AS jt",
  // EXISTS on a JSON column: not an accepted form.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v JSON EXISTS PATH '$')) AS jt",
  // JSON_TABLE as the joined operand of a NATURAL JOIN: the fast path declines this position.
  "SELECT * FROM t NATURAL JOIN JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a')) jt",
  // A third join after a JSON_TABLE join: the fast path declines a second join after JSON_TABLE.
  "SELECT a.v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) a JOIN JSON_TABLE('[2]', '$[*]' COLUMNS (w INT PATH '$')) b ON a.v = b.w JOIN t ON t.a = a.v",
  // Unsupported column type.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v BIT(4) PATH '$')) AS jt",
]
for (const sql of FALLBACK_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.some((e) => e.startsWith('peggy')), `fallback control must reach Peggy: ${sql} saw ${seen.join(',') || '(none)'}`)
  compare(sql)
}

// Malformed neighbours of the fast forms. Errors must equal Peggy's.
const MALFORMED_SQL = [
  // Trailing comma in the column list: MySQL 8.4 rejects it (1064).
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$',)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' ON EMPTY NULL)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' NULL ON)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' NULL ON EMPTY NULL ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' DEFAULT 'x' ON EMPTY ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' DEFAULT ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' ERROR ON EMPTY ERROR ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' NULL ON ERROR NULL ON ERROR NULL ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED PATH '$[*]' COLUMNS ())) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED PATH '$[*]')) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED PATH '$[*]' COLUMNS (v INT PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$'), ) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) AS jt garbage",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$'), NESTED PATH '$' COLUMNS (w INT PATH '$' ON EMPTY)) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v VARCHAR(256) PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v VARCHAR(0) PATH '$')) AS jt",
]
for (const sql of MALFORMED_SQL) {
  compare(sql)
}

// Generated combinations. The generator is deterministic, so a failure reproduces by index.
// Each statement mixes column kinds in a fixed rotation. Nesting depth and column count vary.
const KINDS = [
  (n: number) => `c${n} FOR ORDINALITY`,
  (n: number) => `c${n} INT PATH '$.c${n}'`,
  (n: number) => `c${n} VARCHAR(${(n % 9) + 1}) PATH '$.c${n}'`,
  (n: number) => `c${n} INT PATH '$.c${n}' NULL ON EMPTY`,
  (n: number) => `c${n} INT PATH '$.c${n}' ERROR ON ERROR NULL ON EMPTY`,
  (n: number) => `c${n} INT PATH '$.c${n}' DEFAULT '${n}' ON EMPTY DEFAULT 'x' ON ERROR`,
  (n: number) => `c${n} JSON PATH '$.c${n}'`,
  (n: number) => `c${n} INT EXISTS PATH '$.c${n}'`,
]
function columnList(count: number, depth: number, base: number): string {
  const parts: string[] = []
  for (let i = 0; i < count; i++) {
    const n = base + i
    if (depth > 0 && i === count - 1) {
      parts.push(`NESTED PATH '$.n${n}[*]' COLUMNS (${columnList(count, depth - 1, n * 10)})`)
    } else {
      parts.push(KINDS[(n + depth) % KINDS.length](n))
    }
  }
  return parts.join(', ')
}
const TAILS = ['', ' garbage', ')', ', ', ' ON EMPTY', ' NULL ON', ' DEFAULT']
let generated = 0
for (let count = 1; count <= 5; count++) {
  for (let depth = 0; depth <= 2; depth++) {
    for (let tail = 0; tail < TAILS.length; tail++) {
      const cols = columnList(count, depth, 1)
      const sql = `SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (${cols}${TAILS[tail]})) AS jt`
      compare(sql)
      generated += 1
    }
  }
}
for (let count = 6; count <= 12; count += 3) {
  const cols = columnList(count, 0, 1)
  compare(`SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (${cols})) AS jt`)
  generated += 1
}

// Decline-path inputs. Each one makes the fast JSON_TABLE parser return a decline, so the result comes from
// Peggy. The result must equal Peggy's outcome, whether it parses or fails.
const DECLINE_SQL = [
  // ON clause keyword after a behavior word is not ON (select.ts parseJsonOnClauses, "json-on").
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$' NULL ERROR)) AS jt",
  // NESTED PATH whose path is not a quoted string (parseJsonNested, "json-column-path").
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED PATH 5 COLUMNS (v INT PATH '$'))) AS jt",
  // NESTED PATH without the COLUMNS keyword after it ("json-table-columns").
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED PATH '$[*]' v INT PATH '$')) AS jt",
  // NESTED column list with a garbage token before the closing paren ("json-table-columns").
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (NESTED PATH '$[*]' COLUMNS (v INT PATH '$' x))) AS jt",
]
for (const sql of DECLINE_SQL) compare(sql)

console.log(`json-table: ${checks} comparisons, ${FAST_SQL.length} fast hits, ${FALLBACK_SQL.length} fallback controls, ${MALFORMED_SQL.length} malformed, ${generated} generated`)
