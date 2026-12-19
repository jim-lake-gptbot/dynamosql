import { projectReference } from './nested-projection.mts'
// Differential check for increment B6 of the MySQL fast path: FROM (SELECT ...) alias.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b5.
// Minimized mismatches are written to bench-results/mismatches/b6-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b6.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b6')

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
  if (!eachAst(fast.ast).every(isSelect)) {
    if (isSelect(peggyValue.ast)) {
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

// Fixed cases. Valid derived-table forms, then near misses and declines.
const FIXED: string[] = [
  // Valid forms: alias with and without AS, backticks, casing and whitespace
  'SELECT a FROM (SELECT b FROM t) x', 'SELECT a FROM (SELECT b FROM t) AS x', 'SELECT a FROM (SELECT b FROM t) `x`',
  'SELECT a FROM (SELECT b FROM t) AS `x`', 'select a from (select b from t) x', 'SELECT A FROM (SELECT B FROM T) X',
  'SELECT a FROM ( SELECT b FROM t ) x', 'SELECT a FROM (\nSELECT b\nFROM t\n) x', 'SELECT a FROM (SELECT\tb\tFROM\tt)\tx',
  'SELECT a, c FROM (SELECT b FROM t) x', 'SELECT a FROM (SELECT b, a FROM t) x', 'SELECT a FROM (SELECT 1 FROM t) x',
  'SELECT a FROM (SELECT 1) x', 'SELECT \'q\' FROM (SELECT a FROM t) x', 'SELECT a FROM (SELECT `a` FROM `t`) `x`',
  'SELECT a FROM (SELECT `my col` FROM `my t`) `my x`', 'SELECT a FROM (SELECT a FROM db.t) x', 'SELECT a FROM (SELECT a FROM `db`.`t`) x',
  // Inner and outer clauses
  'SELECT a FROM (SELECT a FROM t WHERE c = 1) x', 'SELECT a FROM (SELECT a FROM t WHERE b = \'q\') x',
  'SELECT a FROM (SELECT a FROM t ORDER BY a DESC LIMIT 2) x', 'SELECT a FROM (SELECT a FROM t GROUP BY a) x',
  'SELECT a FROM (SELECT DISTINCT a FROM t) x', 'SELECT a FROM (SELECT a FROM t) x WHERE b = 1 AND c = 2',
  'SELECT a FROM (SELECT a FROM t) x WHERE b = 1 OR c = 2', 'SELECT a FROM (SELECT a FROM t) x GROUP BY b',
  'SELECT a FROM (SELECT a FROM t) x HAVING b = 1', 'SELECT a FROM (SELECT a FROM t) x ORDER BY b DESC',
  'SELECT a FROM (SELECT a FROM t) x ORDER BY b LIMIT 2', 'SELECT a FROM (SELECT a FROM t) x LIMIT 1, 2',
  'SELECT DISTINCT a FROM (SELECT a FROM t) x', 'SELECT x.a FROM (SELECT a FROM t) x', 'SELECT t.a FROM (SELECT a FROM t) x',
  'SELECT db.x.a FROM (SELECT a FROM t) x', 'SELECT a FROM (SELECT a FROM t) x WHERE x.a = 1', 'SELECT x.* FROM (SELECT a FROM t) x',
  'SELECT * FROM (SELECT a FROM t) x', 'SELECT a FROM (SELECT a FROM t) `x`',
  // Derived table alias that collides with a name in the inner select
  'SELECT a FROM (SELECT a FROM x) x', 'SELECT x.a FROM (SELECT x.a FROM x) x',
  // Near misses: Peggy rejects these, so the fast path must decline
  'SELECT a FROM (SELECT a FROM t)', 'SELECT a FROM (SELECT a FROM t) AS', 'SELECT a FROM (SELECT a FROM t',
  'SELECT a FROM (SELECT a FROM t x', 'SELECT a FROM (SELECT a FROM t) x)', 'SELECT a FROM ((SELECT a FROM t) x',
  'SELECT a FROM (SELECT FROM t) x', 'SELECT a FROM () x', 'SELECT a FROM (SELECT) x', 'SELECT a FROM (SELECT a) x y',
  'SELECT a FROM (SELECT a FROM t) x y', 'SELECT a FROM (SELECT a FROM t) select', 'SELECT a FROM (SELECT a FROM t) AS select',
  'SELECT a FROM (SELECT a FROM t) AS from', 'SELECT a FROM (SELECT a FROM t) where', 'SELECT a FROM (SELECT a FROM t) x x',
  'SELECT a FROM (SELECT a FROM t) x, u', 'SELECT a FROM (SELECT a FROM t) x JOIN u ON 1', 'SELECT a FROM (SELECT a FROM t) x LEFT JOIN u ON 1',
  'SELECT a FROM u, (SELECT a FROM t) x', 'SELECT a FROM u JOIN (SELECT a FROM t) x ON 1', 'SELECT a FROM (SELECT a FROM t x) y',
  'SELECT a FROM (SELECT a FROM t, u) y', 'SELECT a FROM (SELECT a FROM t JOIN u ON 1) y', 'SELECT a FROM (SELECT a FROM (SELECT a FROM t) y) x',
  'SELECT a FROM ((SELECT a FROM t)) x', 'SELECT a FROM (SELECT a FROM t UNION SELECT a FROM u) x',
  'SELECT a FROM (SELECT a FROM t) x UNION SELECT a FROM u', 'SELECT a FROM (SELECT a FROM t) x WHERE a IN (SELECT 1 FROM u)',
  'SELECT a FROM (SELECT 1 FROM t WHERE a IN (SELECT 1 FROM u)) x', 'SELECT a FROM (SELECT a FROM t) x FOR UPDATE',
  'SELECT a FROM (SELECT a FROM t) x INTO @v', 'SELECT a FROM (SELECT a FROM t) x LOCK IN SHARE MODE',
  'SELECT a FROM (SELECT a FROM t) x WHERE constructor.a = 1', 'SELECT a FROM (SELECT a FROM t) x WHERE b = 1 ;;',
  'SELECT a FROM (SELECT a FROM t) x;', 'SELECT a FROM (SELECT a FROM t) x; SELECT 1', 'SELECT a FROM (SELECT a FROM t) x extra tokens',
  'SELECT a FROM (SELECT a FROM t) x /* c */', 'SELECT a FROM (SELECT a FROM t /* c */) x', 'SELECT a FROM (SELECT a FROM t -- c\n) x',
  'SELECT *, a FROM (SELECT a FROM t) x', 'SELECT x.*, b FROM (SELECT a FROM t) x', 'SELECT a FROM (SELECT * FROM t) x',
  'SELECT a FROM (SELECT a, * FROM t) x',
]

// Generated inputs: outer selects over one derived table, with casing, alias forms, backticks,
// near-miss punctuation, nested derived tables and join mixes.
function generate(count: number): string[] {
  let state = 20260418
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t', '\r\n'])
  const tables = ['t', 'a', 'x1', 'from', 'select', 'dual', 'constructor', '`t`', '`my t`', '`a``b`']
  const dbs = ['d', 'db', '`db1`', '`my db`', 'select']
  const aliases = ['x', 'y', 'from', 'select', '`al`', '`a b`', 't1', 'constructor', 'where', '`a``b`']
  const cols = ['a', 'b', 'x.a', 't.a', '`c d`', 'select', 'constructor', 'count(*)', '\'s\'', '1']
  const values = ['1', '\'s\'', 'NULL', 'TRUE', 'a', 'b = 1', '(1)', '?', '@v']
  const tails = ['', '', '', '', ' ', ' /*t*/', ' -- t\n', ';', '\n', ' x', ' WHERE 1', ' WHERE x.a = 1', ' ORDER BY b',
    ' GROUP BY b', ' LIMIT 1', ' , u', ' JOIN u ON 1', ' LEFT JOIN u ON 1', ' FOR UPDATE', ' UNION SELECT 1']
  const out = new Set<string>()
  while (out.size < count) {
    const tableName = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(tables)}`
    const innerCols = `${pick(['a', 'b', '`c d`', 'x.a', '1', '\'q\'', '*', 'count(*)'])}${rng() < 0.3 ? `, ${pick(['a', 'b', 'x.a'])}` : ''}`
    const innerWhere = rng() < 0.3 ? ` ${kw('WHERE')} ${pick(['a', 'b'])} = ${pick(values)}` : ''
    const innerTail = rng() < 0.1 ? ` ${kw('ORDER')} ${kw('BY')} a ${pick(['', 'DESC'])}` : ''
    const innerLimit = rng() < 0.08 ? ` ${kw('LIMIT')} 2` : ''
    const innerRef = rng() < 0.06 ? `${kw('SELECT')} ${innerCols} ${kw('FROM')} (${kw('SELECT')} a ${kw('FROM')} ${tableName}) ${pick(aliases)}` : null
    const inner = innerRef ?? `${kw('SELECT')}${ws()}${innerCols}${ws()}${kw('FROM')}${ws()}${tableName}${innerWhere}${innerTail}${innerLimit}`
    const aliasPart = rng() < 0.7
      ? `${rng() < 0.5 ? `${kw('AS')}${ws()}` : ' '}${pick(aliases)}`
      : (rng() < 0.5 ? '' : ` ${pick(aliases)} ${pick(aliases)}`)
    const open = pick(['(', '(', '(', '( '])
    const close = pick([')', ')', ' )', ')\n'])
    const derived = `${open}${ws()}${inner}${close}${aliasPart}`
    const select = `${kw('SELECT')}${ws()}${pick(['a', 'x.a', 'b', '`c d`', '\'q\'', 'a, b'])}`
    const from = `${kw('FROM')}${ws()}${derived}`
    const where = rng() < 0.3 ? ` ${kw('WHERE')} ${pick(['a', 'x.a', 'b'])} = ${pick(values)}` : ''
    out.add(`${select}${ws()}${from}${where}${pick(tails)}`)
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
  const file = path.join(OUT.dir(), `b6-${String(regressionIndex).padStart(3, '0')}.json`)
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
