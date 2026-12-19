import { projectReference } from './nested-projection.mts'
// Differential check for increment B22 of the MySQL fast path: a parenthesized join group as a
// JOIN operand, (table [join table ON/USING ...]), in plain SELECT and in CREATE TABLE ... AS SELECT.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect or isCreate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b6.
// Minimized mismatches are written to bench-results/mismatches/b22-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b22.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b22')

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

// Fixed cases. Valid join group operands, then near misses and declines.
const FIXED: string[] = [
  // Valid forms: inner join, outer joins, comma, CROSS, backticks, casing
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a INNER JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a LEFT JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a LEFT OUTER JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a RIGHT JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a CROSS JOIN (b JOIN c ON b.id = c.id)',
  'SELECT a.id FROM a CROSS JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b LEFT JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b RIGHT JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b INNER JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b, c) ON a.id = b.id',
  'SELECT a.id FROM a LEFT JOIN (b, c) ON a.id = b.id AND c.id = a.id',
  'SELECT a.id FROM a JOIN (b, c) ON a.id = b.id WHERE c.id = 1',
  'SELECT a.id FROM a JOIN (b JOIN c USING (id)) ON a.id = b.id',
  'SELECT a.id FROM a CROSS JOIN (b JOIN c USING (id))',
  'SELECT a.id FROM a LEFT JOIN (b JOIN c USING (id)) USING (id)',
  'SELECT a.id FROM a JOIN (b, c JOIN d ON c.id = d.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id JOIN d ON d.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (`b` JOIN `c` ON `b`.id = `c`.id) ON a.id = `b`.id',
  'select a.id from a join (b join c on b.id = c.id) on a.id = b.id',
  'SELECT a.id FROM a JOIN (db.b JOIN db.c ON db.b.id = db.c.id) ON a.id = db.b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id WHERE c.id = 2',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id ORDER BY a.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id GROUP BY a.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id LIMIT 1',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id JOIN d ON d.id = a.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id, d',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id, d JOIN e ON e.id = d.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id JOIN (d JOIN e ON d.id = e.id) ON a.id = d.id',
  // CTAS wrapping
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'CREATE TEMPORARY TABLE t_x AS SELECT a.id, c.id FROM a LEFT JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'CREATE TABLE db.t_x AS SELECT a.id FROM a CROSS JOIN (b, c) WHERE a.id = 1',
  // Near misses and declines: Peggy rejects or the fast path does not pin the shape
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id)',
  'SELECT a.id FROM a LEFT JOIN (b JOIN c ON b.id = c.id)',
  'SELECT a.id FROM a RIGHT JOIN (b JOIN c ON b.id = c.id)',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) x ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id)) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id ON a.id = b.id',
  'SELECT a.id FROM a JOIN () ON 1',
  'SELECT a.id FROM a JOIN (b) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id,) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id, ) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b x JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c y ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON b.id = (SELECT 1)',
  'SELECT a.id FROM a JOIN (b JOIN (c JOIN d ON c.id = d.id) ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM a JOIN ((b JOIN c ON b.id = c.id)) ON a.id = b.id',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id, (d JOIN e ON d.id = e.id)',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) NATURAL JOIN d',
  'SELECT a.id FROM a NATURAL JOIN (b JOIN c ON b.id = c.id)',
  'SELECT a.id FROM a JOIN LATERAL (b JOIN c ON b.id = c.id) ON 1',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id;',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id UNION SELECT 1',
  'SELECT a.id FROM a JOIN (SELECT id FROM b) x ON x.id = a.id JOIN (c JOIN d ON c.id = d.id) ON 1',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) JOIN (SELECT id FROM d) x ON x.id = a.id',
  'SELECT a.id FROM a JOIN (SELECT id FROM d) x ON x.id = a.id JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id',
  'SELECT a.id FROM (b JOIN c ON b.id = c.id) JOIN a ON a.id = b.id',
  'SELECT a.id FROM (b JOIN c ON b.id = c.id), a',
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id)',
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (b JOIN c ON b.id = c.id) ON a.id = b.id, d',
  'CREATE TABLE t_x AS SELECT a.id FROM a JOIN (b JOIN c USING (id)) ON 1 = 1 x',
]

// Generated inputs: plain SELECT and CTAS with one join group operand, varying join kinds,
// inner join forms, ON and USING conditions, casing, whitespace, and near-miss punctuation.
function generate(count: number): string[] {
  let state = 20260522
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t'])
  const baseTables = ['a', 't1', '`my t`', 'db.a']
  const groupTables = ['b', 'u', '`my u`', 'db.u']
  const innerTables = ['c', 'v', '`my v`', 'db.v']
  const innerJoins = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'CROSS JOIN', ',']
  const innerOns = ['b.id = c.id', 'c.id = b.id', 'b.id = 1', 'b.id > 0 AND c.id = b.id', 'b.id = c.id OR c.id = 2']
  const innerUsings = ['(id)', '(id, k)']
  const outerCols = ['a.id', 'b.id', 'c.id', '`b`.`id`', 'a.id, c.id', '*', 'b.*', 'a.id AS q']
  const joinKinds = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'LEFT OUTER JOIN', 'RIGHT JOIN', 'CROSS JOIN']
  const outerOns = ['a.id = b.id', 'b.id = a.id', 'b.id = 1', 'a.id = b.id AND c.id = a.id', 'a.id = b.id OR a.id = 2']
  const tails = ['', '', '', ' ', ' /*t*/', ';', ' WHERE a.id = 1', ' WHERE c.id = 2', ' ORDER BY a.id',
    ' GROUP BY a.id', ' LIMIT 1', ' , d', ' JOIN d ON d.id = a.id', ' LEFT JOIN d ON 1', ' FOR UPDATE', ' UNION SELECT 1']
  const out = new Set<string>()
  while (out.size < count) {
    const baseTable = pick(baseTables)
    const groupFirst = pick(groupTables)
    const groupSecond = pick(innerTables)
    const innerJoin = pick(innerJoins)
    const innerOn = innerJoin === ',' || innerJoin === 'CROSS JOIN' ? '' : (rng() < 0.2 && innerJoin !== ',' ? ` ${kw('USING')}${ws()}${pick(innerUsings)}` : ` ${kw('ON')}${ws()}${pick(innerOns)}`)
    const inner = `${groupFirst}${ws()}${kw(innerJoin === ',' ? ',' : innerJoin)}${ws()}${groupSecond}${innerOn}`
    const group = `(${ws()}${inner}${ws()})`
    const joinPart = `${ws()}${pick(joinKinds)}${ws()}${group}`
    const outerOn = rng() < 0.85 ? `${ws()}${kw('ON')}${ws()}${pick(outerOns)}` : ''
    const select = `${kw('SELECT')}${ws()}${pick(outerCols)}`
    const from = `${kw('FROM')}${ws()}${baseTable}${joinPart}${outerOn}`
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
  const file = path.join(OUT.dir(), `b22-${String(regressionIndex).padStart(3, '0')}.json`)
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
