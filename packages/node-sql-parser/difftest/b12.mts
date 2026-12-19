import { projectReference } from './nested-projection.mts'
// Differential check for increment B12 of the MySQL fast path: a derived table as a JOIN operand,
// (SELECT ...) [AS] alias [ON expr], in plain SELECT and in CREATE TABLE ... AS SELECT.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect or isCreate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b6.
// Minimized mismatches are written to bench-results/mismatches/b12-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b12.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b12')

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

// Fixed cases. Valid derived JOIN operands, then near misses and declines.
const FIXED: string[] = [
  // Valid forms: INNER, LEFT, RIGHT, CROSS, bare JOIN, with and without AS, backticks
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) AS x ON x.id = a.id',
  'SELECT a.id FROM a INNER JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a LEFT JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a LEFT OUTER JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a RIGHT JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a CROSS JOIN (SELECT id FROM b) x',
  'SELECT a.id FROM a CROSS JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) `x` ON `x`.id = a.id',
  'select a.id from a join (select id from b) as x on x.id = a.id',
  'SELECT a.id FROM a AS aa JOIN (SELECT id FROM b) x ON x.id = aa.id',
  'SELECT aa.id FROM a AS aa JOIN (SELECT id FROM b) x ON x.id = aa.id',
  'SELECT t1.a, x.b FROM t1 JOIN (SELECT a, b FROM t2) x ON x.a = t1.a',
  'SELECT a.id, x.b FROM a LEFT JOIN (SELECT id AS k, b FROM u) x ON x.k = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id WHERE x.id = 2',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id WHERE a.id = 2 ORDER BY a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id GROUP BY a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id LIMIT 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b WHERE id = 1) x ON x.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b ORDER BY id LIMIT 2) x ON x.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT DISTINCT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id AND x.id > 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id OR a.id = 3',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = 1',
  'SELECT a.id FROM a CROSS JOIN (SELECT id FROM b) x WHERE a.id = x.id',
  // Derived operand after a base table with an alias and a second base table join
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id JOIN c ON c.id = a.id',
  'SELECT a.id FROM a JOIN c ON c.id = a.id JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a, c JOIN (SELECT id FROM b) x ON x.id = c.id',
  // CTAS wrapping
  'CREATE TABLE t_x AS SELECT a.id, x.b FROM a JOIN (SELECT id, b FROM u) x ON x.id = a.id',
  'CREATE TEMPORARY TABLE t_x AS SELECT a.id, x.b FROM a LEFT JOIN (SELECT id, b FROM u) AS x ON x.id = a.id',
  'CREATE TABLE t_x AS SELECT a.id FROM a CROSS JOIN (SELECT id FROM b) x',
  'CREATE TABLE t_x AS SELECT a.id FROM a RIGHT JOIN (SELECT id FROM b) x ON x.id = a.id',
  'CREATE TABLE t_x (SELECT a.id, x.b FROM a JOIN (SELECT id, b FROM u) x ON x.id = a.id)',
  'CREATE TABLE db.t_x AS SELECT x.b FROM a JOIN (SELECT b FROM u) x ON x.b = a.id WHERE a.id = 1',
  // Near misses and declines: Peggy rejects or the fast path does not pin the shape
  'SELECT a.id FROM a LEFT JOIN (SELECT id FROM b) x',
  'SELECT a.id FROM a RIGHT JOIN (SELECT id FROM b) x',
  'SELECT a.id FROM a JOIN (SELECT id FROM b)',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) ON 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON',
  'SELECT a.id FROM a JOIN (SELECT id FROM b x ON 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b)) x ON 1',
  'SELECT a.id FROM a JOIN (SELECT) x ON 1',
  'SELECT a.id FROM a JOIN () x ON 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x y ON 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x USING (id)',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x (c) ON 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = (SELECT 1)',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id IN (SELECT k FROM w)',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x JOIN (SELECT id FROM c) y ON y.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id RIGHT JOIN (SELECT id FROM c) y ON y.k = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x, c',
  'SELECT a.id FROM a, (SELECT id FROM b) x',
  'SELECT a.id FROM (SELECT id FROM b) x JOIN a ON a.id = x.id',
  'SELECT a.id FROM (SELECT id FROM b) x JOIN (SELECT id FROM c) y ON y.id = x.id',
  'SELECT a.id FROM a JOIN ((SELECT id FROM b) x) ON 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM (SELECT id FROM z) q) x ON x.id = a.id',
  'SELECT * FROM a JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.*, x.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id UNION SELECT 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b UNION SELECT id FROM c) x ON x.id = a.id',
  'CREATE TABLE t_x AS SELECT a.id FROM a LEFT JOIN (SELECT id FROM b) x',
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (SELECT id FROM b) x USING (id)',
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (SELECT id FROM b) ON 1',
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = (SELECT 1)',
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id, c',
]

// Generated inputs: plain SELECT and CTAS with one derived JOIN operand, varying join kind,
// alias forms, casing, whitespace, ON expressions, and near-miss punctuation.
function generate(count: number): string[] {
  let state = 20260501
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t'])
  const baseTables = ['a', 't1', '`my t`', 'db.a', 'select', 'constructor']
  const innerTables = ['b', 'u', '`my u`', 'db.u', 'from', 'dual']
  const aliases = ['x', 'y', 'al', '`al`', '`a b`', 'constructor', 'from', 'where']
  const innerCols = ['id', 'b', '`c d`', 'id AS k', 'b, id', '*', '1', 'count(*)']
  const outerCols = ['a.id', 'x.id', 'x.b', '`x`.`b`', 'a.id, x.b', '*', 'x.*', 'a.id AS q']
  const joinKinds = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'LEFT OUTER JOIN', 'RIGHT JOIN', 'CROSS JOIN']
  const onExprs = ['x.id = a.id', 'a.id = x.id', 'x.id = 1', 'x.id > 0 AND a.id = x.id', 'x.id = a.id OR a.id = 2', 'x.b = a.id']
  const tails = ['', '', '', ' ', ' /*t*/', ';', ' WHERE a.id = 1', ' WHERE x.id = 2', ' ORDER BY a.id',
    ' GROUP BY a.id', ' LIMIT 1', ' , c', ' JOIN c ON c.id = a.id', ' LEFT JOIN c ON 1', ' FOR UPDATE', ' UNION SELECT 1']
  const out = new Set<string>()
  while (out.size < count) {
    const baseTable = pick(baseTables)
    const innerTable = pick(innerTables)
    const inner = `${kw('SELECT')}${ws()}${pick(innerCols)}${ws()}${kw('FROM')}${ws()}${innerTable}${rng() < 0.2 ? ` ${kw('WHERE')} id = 1` : ''}`
    const alias = rng() < 0.6 ? `${rng() < 0.5 ? `${kw('AS')}${ws()}` : ' '}${pick(aliases)}` : ''
    const operand = `(${ws()}${inner}${ws()})${alias}`
    const joinPart = `${ws()}${pick(joinKinds)}${ws()}${operand}`
    const on = rng() < 0.85 ? `${ws()}${kw('ON')}${ws()}${pick(onExprs)}` : ''
    const select = `${kw('SELECT')}${ws()}${pick(outerCols)}`
    const from = `${kw('FROM')}${ws()}${baseTable}${joinPart}${on}`
    const body = `${select}${ws()}${from}`
    const isCtas = rng() < 0.3
    const prefix = isCtas ? `${kw('CREATE')} ${pick(['', 'TEMPORARY '])}${kw('TABLE')} ${pick(['t_x', 'db.t_x', '`t x`'])} ${kw('AS')} ` : ''
    out.add(`${prefix}${body}${pick(tails)}`)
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
  const file = path.join(OUT.dir(), `b12-${String(regressionIndex).padStart(3, '0')}.json`)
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
