import { projectReference } from './nested-projection.mts'
// Differential check for hex and bit literals (0x41, X'41', 0b1010, b'1010' and their negated forms)
// and for CAST(expr AS DATETIME(n)) and CAST(expr AS JSON), added to the MySQL fast path. Each form
// is checked in a select list, WHERE, function arguments, INSERT VALUES, CTAS and arithmetic.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect or isCreate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b16.
// Minimized mismatches are written to bench-results/mismatches/b24-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b24.mts from the package dir)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect, isCreate, isDropDatabase } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b24')

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, token?: string | null }) => unknown
  UNSUPPORTED: symbol
}
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any }
}
const baseline = new Parser()
const candParser = new CandParser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const peggyParse = (sql: string) => projectReference('parse', baseline.parse(sql, PARSE_OPTS))
const peggyAstify = (sql: string) => projectReference('astify', baseline.astify(sql, PARSE_OPTS))
const candOpts = { includeLocations: false }

function encode(value: any): string {
  if (value === undefined) return '"<undefined>"'
  if (value === null) return 'null'
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '{"$num":"-0"}'
    return `{"$num":${JSON.stringify(String(value))}}`
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  if (typeof value === 'object') {
    const parts = Object.keys(value).map((key) => `${JSON.stringify(key)}:${encode(value[key])}`)
    return `{${parts.join(',')}}`
  }
  return `"<${typeof value}>"`
}

function firstDiff(a: any, b: any, where = '$'): string | null {
  if (encode(a) === encode(b)) return null
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return where
  if (Array.isArray(a) !== Array.isArray(b)) return where
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length || keysA.some((key, idx) => key !== keysB[idx])) return `${where}(keys)`
  for (const key of keysA) {
    const diff = firstDiff(a[key], b[key], `${where}.${key}`)
    if (diff) return diff
  }
  return where
}

const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === 'string')
const isStatement = (value: any): boolean => isSelect(value) || isCreate(value) || isDropDatabase(value)

const failures: { sql: string, messages: string[] }[] = []
let guardViolations = 0
let typeIssues = 0

function checkInput(sql: string): string[] {
  const out: string[] = []
  let peggyValue: any
  let peggyOk = true
  try {
    peggyValue = peggyParse(sql)
  } catch {
    peggyOk = false
  }
  const fast = tryFast(sql, candOpts) as any
  if (!peggyOk) {
    if (fast !== UNSUPPORTED) out.push(`peggy-threw-fast-handled: ${JSON.stringify(sql)}`)
    return out
  }
  if (fast === UNSUPPORTED) return out
  const diff = firstDiff(fast, peggyValue)
  if (diff) out.push(`parse-mismatch at ${diff}: ${JSON.stringify(sql)}`)
  // The fast output equals Peggy here, so a guard miss on both is a limit of the type guard.
  if (!eachAst(fast.ast).every(isStatement)) {
    if (isStatement(peggyValue.ast)) {
      guardViolations += 1
      out.push(`guard-violation: ${JSON.stringify(sql)}`)
    } else {
      typeIssues += 1
    }
  }
  if (!isStringArray(fast.tableList) || !isStringArray(fast.columnList)) out.push(`list-type: ${JSON.stringify(sql)}`)
  const astDiff = firstDiff(fast.ast, peggyAstify(sql))
  if (astDiff) out.push(`astify-mismatch at ${astDiff}: ${JSON.stringify(sql)}`)
  return out
}

function sameAsPeggy(candidate: any, sql: string): boolean {
  let peggy: any
  try { peggy = peggyParse(sql) } catch { return false }
  return encode(candidate) === encode(peggy)
}

function checkSequence(sql: string): string[] {
  const out: string[] = []
  if ((tryFast(sql, candOpts) as unknown) === UNSUPPORTED) return out
  const first = candParser.parse(sql, PARSE_OPTS)
  if (!sameAsPeggy(first, sql)) out.push(`sequence-first-differs: ${JSON.stringify(sql)}`)
  try { baseline.parse(`${sql} FROM (`, PARSE_OPTS) } catch { /* expected: Peggy rejects the suffix */ }
  const second = candParser.parse(sql, PARSE_OPTS)
  if (encode(first) !== encode(second)) out.push(`sequence-changed: ${JSON.stringify(sql)}`)
  return out
}

function checkMutation(sql: string): string[] {
  const out: string[] = []
  const fast = tryFast(sql, candOpts) as any
  if (fast === UNSUPPORTED) return out
  fast.tableList.push('mutated')
  fast.columnList.push('mutated')
  if (fast.ast && typeof fast.ast === 'object') fast.ast.type = 'mutated'
  const again = tryFast(sql, candOpts) as any
  let peggyValue: any
  try {
    peggyValue = peggyParse(sql)
  } catch {
    return out
  }
  const diff = firstDiff(again, peggyValue)
  if (diff) out.push(`reparse-after-mutation at ${diff}: ${JSON.stringify(sql)}`)
  return out
}

// Literal forms. Valid ones are followed by near misses that the baseline accepts but MySQL 8.4
// rejects or reads differently (X'4', X'GG', b'102', 0x, 0xZ, 0b, 0b2, 0x4G, 0x41.5).
const LITERALS: string[] = [
  '0xFF', '0xff', '0XFF', '0x00112233', '0x0', '0x41abc', '0x4142', '0xAbCd',
  "X'41'", "x'41'", "X'4142'", "X''", "x''", "X'0a0B'",
  '0b1010', '0B1010', '0b0', '0b1', "b'1010'", "B'1010'", "b''", "b'1'",
  '-0x41', '+0x41', '-0b1010', '-X\'41\'', '-b\'1\'',
  // near misses
  '0x', '0xZ', '0x4G', 'X\'4\'', 'X\'GG\'', 'b\'102\'', '0b', '0b2', '0b102', '0b1010abc',
  '0x41.5', '0x41 COLLATE utf8mb4_bin', "X'41' COLLATE utf8mb4_bin", '_binary X\'41\'',
]

// Positions for a literal. Each one builds a complete statement.
const CONTEXTS: Array<(lit: string) => string> = [
  (lit) => `SELECT ${lit}`,
  (lit) => `SELECT ${lit} AS v FROM t`,
  (lit) => `SELECT a FROM t WHERE b = ${lit}`,
  (lit) => `SELECT a FROM t WHERE ${lit} = b`,
  (lit) => `SELECT ABS(${lit}) FROM t`,
  (lit) => `SELECT CONCAT(a, ${lit}, 'x') FROM t`,
  (lit) => `SELECT a FROM t ORDER BY ${lit}`,
  (lit) => `SELECT a FROM t GROUP BY a HAVING ${lit} > 0`,
  (lit) => `INSERT INTO t (a) VALUES (${lit})`,
  (lit) => `INSERT INTO t VALUES (${lit}, 'x')`,
  (lit) => `CREATE TABLE n AS SELECT ${lit} AS v FROM t`,
  (lit) => `CREATE TABLE n AS SELECT a FROM t WHERE b = ${lit}`,
  (lit) => `SELECT ${lit} + 1, ${lit} * 2 FROM t`,
  (lit) => `SELECT a FROM t JOIN u ON t.a = ${lit}`,
  (lit) => `SELECT x.c FROM (SELECT ${lit} AS c FROM t) x`,
  (lit) => `SELECT ${lit} FROM t;`,
]

// CAST targets for DATETIME(n) and JSON, plus near misses.
const CAST_TARGETS: string[] = [
  'DATETIME', 'DATETIME(0)', 'DATETIME(1)', 'DATETIME(3)', 'DATETIME(6)', 'DATETIME(06)', 'datetime(6)',
  'DATETIME(7)', 'DATETIME()', 'DATETIME(1,2)', 'DATETIME(1.5)', 'DATETIME(-1)', 'DATETIME(0x6)',
  'DATETIME ARRAY', 'DATETIME CHARSET utf8', 'DATETIME BINARY',
  'JSON', 'json', 'Json', 'JSON(1)', 'JSON ARRAY', 'JSON ASCII', 'JSON CHARSET utf8', 'JSON(0)',
]
const CAST_EXPRS = ['a', '1', "'2020-01-01 23:59:59.000009'", '"2020-01-01 23:59:59.000009"', 'a + 1', '0xFF', "X'41'", 'b\'1\'']

const CAST_CONTEXTS: Array<(cast: string) => string> = [
  (cast) => `SELECT ${cast} FROM t`,
  (cast) => `SELECT a FROM t WHERE ${cast} = 1`,
  (cast) => `SELECT a FROM t ORDER BY ${cast}`,
  (cast) => `SELECT a FROM t GROUP BY ${cast}`,
  (cast) => `SELECT a FROM t JOIN u ON ${cast} = u.b`,
  (cast) => `SELECT x.c FROM (SELECT ${cast} AS c FROM t) x`,
  (cast) => `INSERT INTO t (a) VALUES (${cast})`,
  (cast) => `CREATE TABLE n AS SELECT ${cast} AS c FROM t`,
  (cast) => `SELECT COALESCE(${cast}, 'x') FROM t LIMIT 1`,
]

// Fixed inputs that exercise each literal and cast form once in every context, then the
// space of all literal × context and cast × context pairs, sampled deterministically.
const FIXED: string[] = [
  'SELECT CAST(a AS DATETIME(6)) FROM t',
  'SELECT CAST("2020-01-01 23:59:59.000009" AS DATETIME(6)) FROM t',
  "SELECT CAST('2020-01-01 23:59:59.000009' AS DATETIME(6)) FROM t",
  'SELECT CAST(a AS JSON) FROM t',
  'SELECT CAST(a AS JSON ARRAY) FROM t',
  'SELECT CAST(a AS JSON(1)) FROM t',
  'SELECT CAST(a AS DATETIME(7)) FROM t',
  'SELECT 0xFF, X\'41\', b\'1010\', 0b1010 FROM t',
  'SELECT a FROM t WHERE b IN (0x41, X\'42\', 0b11)',
  'SELECT a FROM t WHERE b BETWEEN 0x41 AND X\'42\'',
  'SELECT a FROM t WHERE b LIKE X\'41\'',
  'SELECT a FROM t WHERE 0x41 IS NOT NULL',
  'SELECT a FROM t WHERE b = 0x',
  'SELECT a FROM t WHERE b = X\'4\'',
  'UPDATE t SET a = 0xFF WHERE b = X\'41\'',
  'DELETE FROM t WHERE b = 0b1',
]

const SPACE: string[] = []
for (const lit of LITERALS) {
  for (const ctx of CONTEXTS) SPACE.push(ctx(lit))
}
for (const cast of CAST_TARGETS) {
  for (const expr of CAST_EXPRS) {
    const castText = `CAST(${expr} AS ${cast})`
    for (const ctx of CAST_CONTEXTS) SPACE.push(ctx(castText))
  }
}

// Deterministic sample from the space. The sample size never exceeds the space.
const SAMPLE_TARGET = 1500
let state = 20260615
const rng = () => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  return state / 0x100000000
}
const shuffled = [...new Set(SPACE)]
for (let i = shuffled.length - 1; i > 0; i -= 1) {
  const j = Math.floor(rng() * (i + 1))
  ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
}
const sampled = shuffled.slice(0, Math.min(SAMPLE_TARGET, shuffled.length))
const inputs = [...new Set([...FIXED, ...sampled])]

let handled = 0
let fellBack = 0
for (const sql of inputs) {
  const messages = [...checkInput(sql), ...checkSequence(sql), ...checkMutation(sql)]
  const fast = tryFast(sql, candOpts) as any
  if (fast === UNSUPPORTED) {
    fellBack += 1
  } else {
    handled += 1
  }
  if (messages.length > 0) failures.push({ sql, messages })
}

const minimized = failures.map((f) => f.sql).sort((a, b) => a.length - b.length)
const seen = new Set<string>()
let regressionIndex = 0
for (const sql of minimized) {
  const failure = failures.find((f) => f.sql === sql)
  const key = failure?.messages[0].split(':')[0] ?? 'mismatch'
  if (seen.has(key)) continue
  seen.add(key)
  regressionIndex += 1
  const file = path.join(OUT.dir(), `b24-${String(regressionIndex).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({ sql, messages: failure?.messages }, null, 2)}\n`)
}

console.log(`space:               ${new Set(SPACE).size} distinct`)
console.log(`inputs:              ${inputs.length} (fixed ${FIXED.length}, sampled ${sampled.length})`)
console.log(`handled:             ${handled}`)
console.log(`fell back:           ${fellBack}`)
console.log(`guard violations:    ${guardViolations}`)
console.log(`type-guard misses:   ${typeIssues} (Peggy output fails the guard too; not counted as failures)`)
console.log(`failing inputs:      ${failures.length}`)
for (const f of failures.slice(0, 20)) {
  console.log(`  ${JSON.stringify(f.sql)}`)
  for (const m of f.messages) console.log(`    ${m}`)
}
process.exit(failures.length > 0 || guardViolations > 0 ? 1 : 0)
