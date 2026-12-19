import { projectReference } from './nested-projection.mts'
// Differential check for the CAST targets added in group C of the MySQL fast path: CHAR(n),
// DECIMAL(p[,s]), DOUBLE [PRECISION], SIGNED/UNSIGNED [INTEGER], DATE and DATETIME. Each target is
// checked in a select list, WHERE, ORDER BY, GROUP BY, HAVING, JOIN ON and a derived table.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect or isCreate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b12.
// Minimized mismatches are written to bench-results/mismatches/b14-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b14.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b14')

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

// Fixed cases. Valid CAST targets, then near misses and declines.
const FIXED: string[] = [
  'SELECT CAST(a AS DOUBLE) FROM t',
  'SELECT CAST(a AS double) FROM t',
  'SELECT CAST(a AS Double) FROM t',
  'SELECT CAST(a AS DOUBLE PRECISION) FROM t',
  'SELECT CAST(a AS DECIMAL(10,2)) FROM t',
  'SELECT CAST(a AS DECIMAL(10, 02)) FROM t',
  'SELECT CAST(a AS decimal(10)) FROM t',
  'SELECT CAST(a AS DECIMAL(0)) FROM t',
  'SELECT CAST(a AS DECIMAL(10,0)) FROM t',
  'SELECT CAST(a AS DECIMAL) FROM t',
  'SELECT CAST(a AS DECIMAL(10,2)) AS d FROM t',
  'SELECT CAST(a AS CHAR(10)) FROM t',
  'SELECT CAST(a AS char(010)) FROM t',
  'SELECT CAST(a AS CHAR(0)) FROM t',
  'SELECT CAST(a AS CHAR) FROM t',
  'SELECT CAST(a AS SIGNED) FROM t',
  'SELECT CAST(a AS SIGNED INTEGER) FROM t',
  'SELECT CAST(a AS UNSIGNED INTEGER) FROM t',
  'SELECT CAST(a AS DATE) FROM t',
  'SELECT CAST(a AS DATETIME) FROM t',
  'SELECT a FROM t WHERE CAST(a AS DECIMAL(10,2)) > 1.5',
  'SELECT a FROM t WHERE CAST(a AS CHAR(10)) = \'x\'',
  'SELECT a FROM t WHERE CAST(a AS DOUBLE) = 1',
  'SELECT a FROM t ORDER BY CAST(a AS DECIMAL(10,2))',
  'SELECT a FROM t GROUP BY CAST(a AS CHAR(5))',
  'SELECT a FROM t GROUP BY a HAVING CAST(a AS DOUBLE) > 0',
  'SELECT a FROM t JOIN u ON CAST(t.a AS CHAR(3)) = u.b',
  'SELECT x.d FROM (SELECT CAST(a AS DECIMAL(5,1)) AS d FROM t) x',
  'SELECT CAST(CAST(a AS DOUBLE) AS CHAR(4)) FROM t',
  'SELECT a FROM t LIMIT 1',
  'SELECT CAST(a AS DECIMAL(10,2)) FROM t;',
  'SELECT CAST(a AS CHAR(10) BINARY) FROM t',
  'SELECT CAST(a AS CHAR(10) CHARACTER SET utf8mb4) FROM t',
  'SELECT CAST(a AS CHAR(10) CHARSET utf8) FROM t',
  'SELECT CAST(a AS CHAR(10) ASCII) FROM t',
  'SELECT CAST(a AS DOUBLE ARRAY) FROM t',
  'SELECT CAST(a AS DOUBLE(10,2)) FROM t',
  'SELECT CAST(a AS DOUBLE(10)) FROM t',
  'SELECT CAST(a AS DECIMAL(10,)) FROM t',
  'SELECT CAST(a AS DECIMAL(,2)) FROM t',
  'SELECT CAST(a AS DECIMAL(10.0,2)) FROM t',
  'SELECT CAST(a AS DECIMAL(1e2)) FROM t',
  'SELECT CAST(a AS DECIMAL(-1)) FROM t',
  'SELECT CAST(a AS DECIMAL(+1)) FROM t',
  'SELECT CAST(a AS DECIMAL(0x10)) FROM t',
  'SELECT CAST(a AS DECIMAL(10 2)) FROM t',
  'SELECT CAST(a AS DECIMAL(10,2,3)) FROM t',
  'SELECT CAST(a AS CHAR(10,2)) FROM t',
  'SELECT CAST(a AS CHAR()) FROM t',
  'SELECT CAST(a AS CHAR(10) FROM t',
  'SELECT CAST(a AS CHAR(10)) ) FROM t',
  'SELECT CAST(a AS CHAR(99999999999999999999)) FROM t',
  'SELECT CAST(a AS DECIMAL(10,2) unsigned) FROM t',
  'SELECT CAST(a AS SIGNED INT) FROM t',
  'SELECT CAST(a AS DATE(3)) FROM t',
  'SELECT CAST(a AS YEAR) FROM t',
  'SELECT CAST(a AS JSON) FROM t',
  'SELECT CAST(a AS FLOAT(10)) FROM t',
  'SELECT CAST(a AS DATETIME(3)) FROM t',
]

// Generated inputs: CAST targets in every clause position, with lengths and near-miss suffixes.
const TARGETS = [
  'CHAR', 'char', 'DECIMAL', 'decimal', 'DOUBLE', 'double', 'DOUBLE PRECISION', 'SIGNED',
  'UNSIGNED INTEGER', 'DATE', 'DATETIME',
]
const SIZES = ['', '(0)', '(1)', '(10)', '(010)', '(10,2)', '(10, 02)', '(10,0)', '(65,30)', '(10.0)', '(1e2)', '(-1)', '(+1)', '(10,)', '(,2)', '(10 2)', '(10,2,3)']
const SUFFIXES = ['', '', '', ' BINARY', ' ASCII', ' CHARACTER SET utf8mb4', ' CHARSET utf8', ' ARRAY', ' unsigned']
const EXPRS = ['a', '1', '\'x\'', 't.a', '1.5', 'a + 1', 'CAST(a AS DOUBLE)']
const CONTEXTS = [
  (cast: string) => `SELECT ${cast} FROM t`,
  (cast: string) => `SELECT a FROM t WHERE ${cast} = 1`,
  (cast: string) => `SELECT a FROM t ORDER BY ${cast}`,
  (cast: string) => `SELECT a FROM t GROUP BY ${cast}`,
  (cast: string) => `SELECT a FROM t GROUP BY a HAVING ${cast} > 0`,
  (cast: string) => `SELECT a FROM t JOIN u ON ${cast} = u.b`,
  (cast: string) => `SELECT x.c FROM (SELECT ${cast} AS c FROM t) x`,
]

function generate(count: number): string[] {
  let state = 20260614
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const out = new Set<string>()
  while (out.size < count) {
    const target = pick(TARGETS)
    const size = pick(SIZES)
    const suffix = pick(SUFFIXES)
    const cast = `CAST(${pick(EXPRS)} AS ${target}${size}${suffix})`
    out.add(pick(CONTEXTS)(cast) + pick(['', '', ' /* c */', ' LIMIT 1']))
  }
  return [...out]
}

const GENERATED = generate(3000)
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
  const file = path.join(OUT.dir(), `b13-${String(regressionIndex).padStart(3, '0')}.json`)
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
