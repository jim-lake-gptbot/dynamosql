import { projectReference } from './nested-projection.mts'
// Differential check for increment A (B13) of the MySQL fast path: ordinary function calls to
// the names in SIMPLE_FUNCTIONS that Peggy reads through its generic func_call rule, such as
// HEX, SIGN, MOD, LEFT, COLLATION, JSON_EXTRACT, JSON_ARRAY and SUBSTRING_INDEX.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect or isCreate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b12.
// Minimized mismatches are written to bench-results/mismatches/b13-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b13.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b13')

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

// Fixed cases. Valid function calls, then near misses and declines.
const FIXED: string[] = [
  // Valid forms of each name, in a select list and in WHERE
  'SELECT HEX(a) FROM t',
  'SELECT hex(a) FROM t',
  'SELECT Hex(a) FROM t',
  'SELECT SIGN(a) FROM t',
  'SELECT SIGN(-1)',
  'SELECT SIGN(-1.5e2) AS s',
  'SELECT MOD(a, 2) FROM t',
  'SELECT mod(a,2)+1 FROM t',
  'SELECT LEFT(a, 2) AS l FROM t',
  'SELECT left(a, 2) FROM t WHERE LEFT(b, 1) = \'x\'',
  'SELECT COLLATION(\'a\')',
  'SELECT COLLATION(a) FROM t',
  'SELECT COERCIBILITY(\'a\')',
  'SELECT REPEAT(\'ab\', 3)',
  'SELECT JSON_EXTRACT(a, \'$.x\') FROM t',
  'SELECT JSON_ARRAY() , JSON_ARRAY(1, \'a\', a) FROM t',
  'SELECT SUBSTRING_INDEX(a, \'.\', 2) FROM t',
  'SELECT FROM_UNIXTIME(a) FROM t',
  'SELECT CONCAT_WS(\',\', a, b) FROM t',
  'SELECT SUBSTRING(a, 1, 2) FROM t',
  'SELECT SUBSTRING(a, 1) FROM t',
  'SELECT a FROM t WHERE HEX(a) = \'x\' AND MOD(b, 2) = 1',
  'SELECT a FROM t ORDER BY LEFT(a, 3)',
  'SELECT a FROM t GROUP BY SIGN(a) HAVING COUNT(*) > 1',
  'SELECT HEX(LEFT(a, 2)) FROM t',
  'SELECT SIGN(MOD(a, 3)), SIGN(LEFT(b, 1)) FROM t',
  'SELECT LEFT(a, 2) l FROM db.t AS x',
  'SELECT JSON_ARRAY(JSON_ARRAY(1)) FROM t',
  'CREATE TABLE t_x AS SELECT HEX(a) AS h FROM t',
  'SELECT a.id FROM a JOIN b ON MOD(b.id, 2) = a.id',
  'SELECT x.b FROM a, (SELECT LEFT(b, 2) AS b FROM u) x',
  // Near misses and declines. Peggy either rejects the input or parses it another way.
  'SELECT HEX(a, b) FROM t',
  'SELECT HEX() FROM t',
  'SELECT HEX(a FROM t',
  'SELECT HEX a FROM t',
  'SELECT HEX ( a ) FROM t',
  'SELECT HEX(a) OVER () FROM t',
  'SELECT MOD a 2 FROM t',
  'SELECT a MOD FROM t',
  'SELECT a FROM t WHERE HEXA(a) = 1',
  'SELECT LEFTX(a) FROM t',
  'SELECT LEFT (a, 2) FROM t',
  'SELECT LEFT JOIN b ON 1 FROM t',
  'SELECT a FROM t LEFT JOIN b ON b.id = t.id',
  'SELECT SUBSTRING(a FROM 1) FROM t',
  'SELECT SUBSTRING(a FROM 1 FOR 2) FROM t',
  'SELECT JSON_EXTRACT(a) FROM t',
  'SELECT JSON_VALUE(a, \'$.x\') FROM t',
  'SELECT COLLATION(a) COLLATE utf8mb4_bin FROM t',
  'SELECT HEX(a) FROM t;',
  'SELECT HEX(a)) FROM t',
  'SELECT HEX(a,) FROM t',
  'SELECT SIGN(a b) FROM t',
  'SELECT CONCAT_WS(\',\' a) FROM t',
  'SELECT COUNT(DISTINCT HEX(a)) FROM t',
  'SELECT HEX(a) HEX FROM t',
  'SELECT HEX(a) FROM t WHERE SIGN(a) = 1 OR',
  'SELECT HEX(a) FROM (SELECT 1) x',
  'SELECT a FROM t WHERE MOD(a, 2',
  'SELECT a FROM t WHERE SIGN(a))',
  'SELECT a FROM t WHERE SIGN(a)',
]

// Generated inputs: each name with casing, whitespace, argument counts, nesting and clauses.
const NAMES = ['HEX', 'SIGN', 'MOD', 'LEFT', 'COLLATION', 'COERCIBILITY', 'REPEAT', 'JSON_EXTRACT',
  'JSON_ARRAY', 'SUBSTRING_INDEX', 'FROM_UNIXTIME', 'CONCAT_WS', 'SUBSTRING', 'ABS', 'CEIL', 'LENGTH']
const ARGS = ['', 'a', 'a, 2', '1', '\'x\'', 'a, \'x\', 3', 'a, b', '-1', 'NULL', '1.5e2', 'a.id', 'db.t.c', '`c d`', 'JSON_ARRAY(1)', 'HEX(a)', 'a + 1']
const CLAUSE_TAILS = ['', '', '', ' AS f', ' f', ' /*c*/', ' OVER ()', ' FROM t', ' COLLATE utf8mb4_bin', ' = 1', ' + 1', ' AND a']

function generate(count: number): string[] {
  let state = 20260601
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick(['', ' ', ' ', '  ', '\n', '\t', ' /* x */ '])
  const out = new Set<string>()
  while (out.size < count) {
    const name = pick(NAMES)
    const arg = pick(ARGS)
    const inner = rng() < 0.2 ? `${pick(NAMES)}(${pick(ARGS)})` : arg
    const call = `${kw(name)}${rng() < 0.05 ? ' ' : ''}(${ws()}${inner}${ws()})`
    const select = `${kw('SELECT')}${ws()}${call}${pick(CLAUSE_TAILS)}`
    const from = rng() < 0.6 ? ` ${kw('FROM')} ${pick(['t', 'db.t', '`my t`'])}` : ''
    const where = rng() < 0.3 ? ` ${kw('WHERE')} ${kw(pick(NAMES))}(${pick(ARGS)}) = 1` : ''
    const tail = pick(['', '', '', ' ;', ' LIMIT 1', ' ORDER BY 1', ' GROUP BY 1'])
    out.add(`${select}${from}${where}${tail}`)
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
