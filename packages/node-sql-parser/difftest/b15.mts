import { projectReference } from './nested-projection.mts'
// Differential check for double-quoted string literals in the MySQL fast path (group D). A dq
// literal is a general primary in SELECT list items, WHERE, HAVING, JOIN ON, GROUP BY, ORDER BY,
// function arguments, UPDATE SET and WHERE, DELETE WHERE and INSERT VALUES. COLLATE suffixes,
// adjacent literals, charset introducers and N"x" decline.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect or isCreate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b12.
// Minimized mismatches are written to bench-results/mismatches/b15-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b15.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b15')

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
const isStatement = (value: any): boolean => isSelect(value) || (value?.type === 'create')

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
  // The fast output equals Peggy's here, so a guard miss on both is a limit of the type guard.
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

// Fixed cases: plain literals in each context, then near misses and declines.
const FIXED: string[] = [
  'SELECT "x" FROM t',
  'SELECT "x" AS y FROM t',
  'SELECT "x" y FROM t',
  'SELECT ("x") FROM t',
  'SELECT "x" + 1 FROM t',
  'SELECT "" FROM t',
  'SELECT """" FROM t',
  'SELECT "a""b" FROM t',
  'SELECT "a\\"b" FROM t',
  'SELECT "a\\nb" FROM t',
  'SELECT "2024-01-15 10:30:00" FROM t',
  'SELECT UPPER("abc") FROM t',
  'SELECT COUNT("a") FROM t',
  'SELECT COALESCE("a", b) FROM t',
  'SELECT a FROM t WHERE b = "x"',
  'SELECT a FROM t WHERE b = ("x")',
  'SELECT a FROM t WHERE "x" = b',
  'SELECT a FROM t WHERE b = "x" AND c = ""',
  'SELECT a FROM t WHERE b = "x" OR (c = "y")',
  'SELECT a FROM t WHERE b = "x"+"y"',
  'SELECT a FROM t WHERE b IN ("x", "y")',
  'SELECT a FROM t WHERE b BETWEEN "x" AND "y"',
  'SELECT a FROM t WHERE b LIKE "x%"',
  'SELECT a FROM t WHERE b != "x"',
  'SELECT a FROM t WHERE b <=> "x"',
  'SELECT a FROM t WHERE b IS NOT "x"',
  'SELECT a FROM t WHERE b = "x" COLLATE utf8mb4_bin',
  'SELECT a FROM t WHERE b = "x" ESCAPE "y"',
  'SELECT a FROM t WHERE b = "x" ;',
  'SELECT a FROM t WHERE b = "x" ORDER BY "y"',
  'SELECT a FROM t GROUP BY "x" HAVING COUNT(*) > 0',
  'SELECT a FROM t GROUP BY a HAVING b = "x"',
  'SELECT a FROM t JOIN u ON t.a = "x"',
  'SELECT a FROM t LEFT JOIN u ON t.a = "x" AND u.b = "y"',
  'SELECT a FROM t JOIN u ON t.a = u.b WHERE u.c = "x"',
  'SELECT "x" FROM t UNION SELECT "y" FROM u',
  'SELECT "x" "y"',
  'SELECT _utf8mb4"x" FROM t',
  'SELECT N"x" FROM t',
  'UPDATE t SET a = "x"',
  'UPDATE t SET a = "x" WHERE b = "y"',
  'UPDATE t SET a = "x", b = "2024-01-15" WHERE c = 1',
  'UPDATE t SET a = 1 WHERE b = "x" AND c = "y"',
  'UPDATE t SET a = "x" COLLATE utf8mb4_bin',
  'DELETE FROM t WHERE b = "x"',
  'DELETE FROM t WHERE "x" = b OR c = "y"',
  'INSERT INTO t (a) VALUES ("x")',
  'INSERT INTO t (a, b) VALUES ("x", "2024-01-15"), ("y", 1)',
  'INSERT INTO t VALUES ("")',
]

// Generated inputs: literals in every context, with near-miss suffixes and shapes.
const LITERALS = ['"x"', '""', '""""', '"a""b"', '"a\\"b"', '"2024-01-15"', '"10:30:00"', '"1"', '"x" COLLATE utf8mb4_bin', '"x" "y"', '_utf8mb4"x"', 'N"x"', '"é"']
const COLUMNS = ['a', 't.a', 'b']
const CONTEXTS = [
  (lit: string, c: string) => `SELECT ${lit} FROM t`,
  (lit: string, c: string) => `SELECT ${lit} AS y FROM t`,
  (lit: string, c: string) => `SELECT (${lit}) FROM t`,
  (lit: string, c: string) => `SELECT UPPER(${lit}) FROM t`,
  (lit: string, c: string) => `SELECT ${lit} + ${c} FROM t`,
  (lit: string, c: string) => `SELECT a FROM t WHERE ${c} = ${lit}`,
  (lit: string, c: string) => `SELECT a FROM t WHERE ${lit} = ${c}`,
  (lit: string, c: string) => `SELECT a FROM t WHERE ${c} IN (${lit}, 1)`,
  (lit: string, c: string) => `SELECT a FROM t WHERE ${c} LIKE ${lit}`,
  (lit: string, c: string) => `SELECT a FROM t GROUP BY a HAVING ${c} = ${lit}`,
  (lit: string, c: string) => `SELECT a FROM t ORDER BY ${lit}`,
  (lit: string, c: string) => `SELECT a FROM t GROUP BY ${lit}`,
  (lit: string, c: string) => `SELECT a FROM t JOIN u ON ${c} = ${lit}`,
  (lit: string, c: string) => `UPDATE t SET ${c} = ${lit}`,
  (lit: string, c: string) => `UPDATE t SET a = 1 WHERE ${c} = ${lit}`,
  (lit: string, c: string) => `DELETE FROM t WHERE ${c} = ${lit}`,
  (lit: string, c: string) => `INSERT INTO t (a) VALUES (${lit})`,
  (lit: string, c: string) => `INSERT INTO t VALUES (${lit}, ${c})`,
  (lit: string, c: string) => `SELECT x.c FROM (SELECT ${lit} AS c FROM t) x`,
]
const TAILS = ['', '', '', ' /* c */', ' LIMIT 1', ' ;']

// Every combination of context, literal, column and tail. The space is 2,132 strings, so the
// generator enumerates it and the input count is fixed at that size. A count above the space
// would never finish.
function generate(): string[] {
  const out = new Set<string>()
  for (const context of CONTEXTS) {
    for (const literal of LITERALS) {
      for (const column of COLUMNS) {
        for (const tail of TAILS) out.add(context(literal, column) + tail)
      }
    }
  }
  return [...out]
}

const GENERATED = generate()
const inputs = [...new Set([...FIXED, ...GENERATED])]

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
  const key = failures.find((f) => f.sql === sql)?.messages[0].split(':')[0] ?? 'mismatch'
  if (seen.has(key)) continue
  seen.add(key)
  regressionIndex += 1
  const file = path.join(OUT.dir(), `b15-${String(regressionIndex).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({ sql, messages: failures.find((f) => f.sql === sql)?.messages }, null, 2)}\n`)
}

console.log(`inputs:              ${inputs.length} (fixed ${FIXED.length}, generated ${GENERATED.length})`)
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
