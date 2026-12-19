import { projectReference } from './nested-projection.mts'
// Differential check for INTERVAL, added with the MySQL fast path's INTERVAL support. Covered:
//   - the right operand of + and - (with ^, *, /, DIV, MOD and || after it), in a select list,
//     WHERE, ORDER BY, GROUP BY, JOIN ON, CREATE TABLE ... AS SELECT, UPDATE SET and INSERT VALUES
//   - DATE_ADD, DATE_SUB, ADDDATE and SUBDATE with a bare INTERVAL second argument, in any casing
//   - near misses: a leading INTERVAL, an INTERVAL with no unit or value, unknown, plural and
//     alias units, quoted units, 1DAY, OVER, a multiplication before INTERVAL, and trailing tokens
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect or isCreate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b16.
// Minimized mismatches are written to bench-results/mismatches/b17-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b17.mts from the package dir)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b17')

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
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const baseline = orCorrected(new Parser())
assertOrAdapter(new Parser(), { database: 'mysql' })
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

// Fixed cases: valid INTERVAL forms first, then near misses and declines.
const FIXED: string[] = [
  'SELECT d + INTERVAL 1 DAY FROM t',
  'SELECT d - INTERVAL 1 DAY FROM t',
  'SELECT d + interval 1 day FROM t',
  'SELECT d + Interval 1 Day FROM t',
  'SELECT d + INTERVAL 1 DAY * 2 FROM t',
  'SELECT d - INTERVAL 1 day ^ 2 FROM t',
  'SELECT d + INTERVAL 1 DAY / 2 FROM t',
  'SELECT d + INTERVAL 1 DAY DIV 2 FROM t',
  'SELECT d + INTERVAL 1 DAY MOD 2 FROM t',
  'SELECT d + INTERVAL 1 DAY || 2 FROM t',
  'SELECT d + INTERVAL 1 DAY - d FROM t',
  'SELECT d + INTERVAL 1 DAY + n FROM t',
  'SELECT d + INTERVAL n + 1 MONTH FROM t',
  'SELECT d + INTERVAL -1 DAY FROM t',
  'SELECT d + INTERVAL 1:30 HOUR_MINUTE FROM t',
  'SELECT d + INTERVAL \'1:30\' HOUR_MINUTE FROM t',
  'SELECT d + INTERVAL t.n DAY FROM t',
  'SELECT d + INTERVAL ABS(n) DAY FROM t',
  'SELECT d + /* c */ INTERVAL /* c */ 1 /* c */ DAY /* c */ FROM t',
  'SELECT d +INTERVAL 1 DAY FROM t',
  'SELECT d-INTERVAL 1 DAY FROM t',
  'SELECT d + INTERVAL 1 DAY AS x FROM t',
  'SELECT d + INTERVAL 1 DAY FROM t WHERE d > n - INTERVAL 7 DAY',
  'SELECT a FROM t WHERE d > d - INTERVAL 7 DAY',
  'SELECT a FROM t WHERE d BETWEEN d AND d + INTERVAL 1 DAY',
  'SELECT a FROM t ORDER BY d + INTERVAL 1 DAY DESC',
  'SELECT a FROM t GROUP BY d + INTERVAL 1 DAY',
  'SELECT a FROM t GROUP BY a HAVING d + INTERVAL 1 DAY > d',
  'SELECT a FROM t JOIN u ON t.d < u.d + INTERVAL 1 DAY',
  'CREATE TABLE t2 AS SELECT d + INTERVAL 1 DAY AS c FROM t',
  'CREATE TABLE IF NOT EXISTS db.t2 AS SELECT d - INTERVAL 1 MONTH FROM t',
  'UPDATE t SET d = d + INTERVAL 1 DAY WHERE id = 1',
  'INSERT INTO t (d) VALUES (d + INTERVAL 1 DAY)',
  'SELECT DATE_ADD(d, INTERVAL 1 DAY) FROM t',
  'SELECT date_add(d, interval 1 day) FROM t',
  'SELECT Date_Add(d, Interval 1 Week) FROM t',
  'SELECT DATE_SUB(d, INTERVAL 1 HOUR) FROM t',
  'SELECT date_sub(d, INTERVAL n * 2 DAY) FROM t',
  'SELECT ADDDATE(d, INTERVAL 1 YEAR_MONTH) FROM t',
  'SELECT adddate(d, INTERVAL 1 QUARTER) FROM t',
  'SELECT SUBDATE(d, INTERVAL 1 MICROSECOND) FROM t',
  'SELECT subdate(d, INTERVAL 1 DAY) AS x FROM t',
  'SELECT a FROM t WHERE DATE_ADD(d, INTERVAL 1 DAY) > NOW()',
  'SELECT a FROM t ORDER BY DATE_SUB(d, INTERVAL 1 DAY)',
  'SELECT a FROM t GROUP BY ADDDATE(d, INTERVAL 1 DAY)',
  'SELECT DATE_ADD(d, INTERVAL d + INTERVAL 1 DAY DAY) FROM t',
  'SELECT DATE_ADD(d, INTERVAL 1 DAY) + INTERVAL 1 DAY FROM t',
  'SELECT d + INTERVAL 1 DAY FROM t;',
  // Near misses and declines. Peggy's result decides the outcome; these must not be handled
  // unless Peggy gives the same AST.
  'SELECT INTERVAL 1 DAY FROM t',
  'SELECT INTERVAL 1 DAY + d FROM t',
  'SELECT -INTERVAL 1 DAY + d FROM t',
  'SELECT d + INTERVAL 1 FROM t',
  'SELECT d + INTERVAL DAY FROM t',
  'SELECT d + INTERVAL FROM t',
  'SELECT d + INTERVAL 1 FOO FROM t',
  'SELECT d + INTERVAL 1 DAYS FROM t',
  'SELECT d + INTERVAL 1 W FROM t',
  'SELECT d + INTERVAL 1 WK FROM t',
  'SELECT d + INTERVAL 1 WEEKS FROM t',
  'SELECT d + INTERVAL 1 \'DAY\' FROM t',
  'SELECT d + INTERVAL 1 `DAY` FROM t',
  'SELECT d + INTERVAL 1DAY FROM t',
  'SELECT d + INTERVAL 1 DAY OVER () FROM t',
  'SELECT 1 * INTERVAL 1 DAY FROM t',
  'SELECT INTERVAL 1 DAY = d FROM t',
  'SELECT d + INTERVAL 1 DAY = d FROM t',
  'SELECT d + INTERVAL 1 DAY x FROM t',
  'SELECT d + INTERVAL 1 DAY FROM t extra',
  'SELECT d + INTERVAL 1 DAY + INTERVAL 1 DAY FROM t',
  'SELECT d + INTERVAL INTERVAL 1 DAY DAY FROM t',
  'SELECT d + INTERVAL 1 DAY ^ FROM t',
  'SELECT d + INTERVAL (1) DAY FROM t',
  'SELECT DATE_ADD(d, INTERVAL 1 DAY, 3) FROM t',
  'SELECT DATE_ADD(d, 1) FROM t',
  'SELECT DATE_ADD(d, INTERVAL 1 DAY ) FROM t',
  'SELECT DATE_ADD(d, INTERVAL 1 DAY) OVER () FROM t',
  'SELECT DATE_ADD(d, INTERVAL 1 DAY) x y FROM t',
  'SELECT DATE_ADD(d, INTERVAL 1) FROM t',
  'SELECT DATE_ADD(INTERVAL 1 DAY, d) FROM t',
  'SELECT DATE_ADD(d) FROM t',
  'SELECT DATE_ADD() FROM t',
  'SELECT DATE_ADD(d, INTERVAL 1 DAY FROM t',
  'SELECT `DATE_ADD`(d, INTERVAL 1 DAY) FROM t',
  'SELECT db.DATE_ADD(d, INTERVAL 1 DAY) FROM t',
  'SELECT d + INTERVAL 1 DAY FROM t WHERE INTERVAL 1 DAY',
  'SELECT a FROM t WHERE d > NOW() - INTERVAL 7 DAY',
  'SELECT a FROM t WHERE INTERVAL 1 DAY > d',
  'SELECT a FROM t ORDER BY INTERVAL 1 DAY',
  'SELECT a FROM t GROUP BY INTERVAL 1 DAY',
  'UPDATE t SET d = INTERVAL 1 DAY',
  'INSERT INTO t (d) VALUES (INTERVAL 1 DAY)',
  'SELECT d + INTERVAL 1 DAY FROM t UNION SELECT 1',
]

// Generated inputs: an INTERVAL right operand (with and without a trailing operator) in every
// clause position, plus the DATE_ADD family, with units in three casings.
const UNITS = ['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MICROSECOND',
  'SECOND_MICROSECOND', 'MINUTE_MICROSECOND', 'MINUTE_SECOND', 'HOUR_MICROSECOND', 'HOUR_SECOND',
  'HOUR_MINUTE', 'DAY_MICROSECOND', 'DAY_SECOND', 'DAY_MINUTE', 'DAY_HOUR', 'YEAR_MONTH']
const CASED = (unit: string, mode: number) => (mode === 0 ? unit : mode === 1 ? unit.toLowerCase()
  : unit[0] + unit.slice(1).toLowerCase())
const VALUES = ['1', '0', '-1', '+2', "'1:30'", 'n', 't.n', 'n + 1', 'ABS(n)', 'IFNULL(d, d)', '1.5', 'db.t.n']
const LEFTS = ['d', 'n', 't.d', 'db.t.d', 'IFNULL(d, d)', "'2020-01-01'", 'DATE(d)']
const TAILS = ['', '', '', ' * 2', ' ^ 2', ' / 2', ' DIV 2', ' MOD 3', ' || 1', ' - d', ' + n']
const DATE_FUNCS = ['DATE_ADD', 'DATE_SUB', 'ADDDATE', 'SUBDATE', 'date_add', 'Date_Sub', 'adddate', 'SubDate']
const CONTEXTS = [
  (x: string) => `SELECT ${x} FROM t`,
  (x: string) => `SELECT a FROM t WHERE d > ${x}`,
  (x: string) => `SELECT a FROM t ORDER BY ${x} DESC`,
  (x: string) => `SELECT a FROM t GROUP BY ${x}`,
  (x: string) => `SELECT a FROM t GROUP BY a HAVING ${x} > d`,
  (x: string) => `SELECT a FROM t JOIN u ON t.d < ${x}`,
  (x: string) => `CREATE TABLE t2 AS SELECT ${x} AS c FROM t`,
  (x: string) => `UPDATE t SET d = ${x} WHERE id = 1`,
  (x: string) => `INSERT INTO t (d) VALUES (${x})`,
]

function generate(count: number): string[] {
  let state = 20260615
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const out = new Set<string>()
  while (out.size < count) {
    const unit = CASED(pick(UNITS), Math.floor(rng() * 3))
    const interval = `INTERVAL ${pick(VALUES)} ${unit}`
    let expr: string
    if (rng() < 0.3) {
      const func = pick(DATE_FUNCS)
      expr = `${func}(${pick(LEFTS)}, ${interval})`
    } else {
      expr = `${pick(LEFTS)} ${pick(['+', '-'])} ${interval}${pick(TAILS)}`
    }
    out.add(pick(CONTEXTS)(expr) + pick(['', '', ' /* c */', ' LIMIT 1']))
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
  const file = path.join(OUT.dir(), `b17-${String(regressionIndex).padStart(3, '0')}.json`)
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
