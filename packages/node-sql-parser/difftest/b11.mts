import { projectReference } from './nested-projection.mts'
// Differential check for increment B11 of the MySQL fast path: DELETE from a single table.
// DELETE FROM tbl [WHERE expr] [ORDER BY ...] [LIMIT ...]
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isDelete, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b9.
// Minimized mismatches are written to bench-results/mismatches/b11-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b10.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isDelete } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b11')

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
  if (!eachAst(fast.ast).every(isDelete)) {
    if (isDelete(peggyValue.ast)) {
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

// Fixed cases: valid forms first, then near misses and declines.
const FIXED: string[] = [
  // Valid forms
  'DELETE FROM t', 'delete from t', 'DELETE FROM db.t', 'DELETE FROM `db`.`t`', 'DELETE FROM `t x`',
  'DELETE FROM `select`', 'DELETE FROM constructor', 'DELETE FROM status', 'DELETE FROM T', 'DELETE FROM test123',
  'DELETE FROM t WHERE a = 1', "DELETE FROM t WHERE a = 'x'", 'DELETE FROM t WHERE a IS NULL',
  'DELETE FROM t WHERE a IN (1, 2)', "DELETE FROM t WHERE a LIKE 'x%'", 'DELETE FROM t WHERE a = 1 AND b = 2',
  "DELETE FROM t WHERE a = 'x' AND b = 2 OR c", 'DELETE FROM t WHERE a = b + 1', 'DELETE FROM t WHERE a = -1',
  'DELETE FROM t WHERE t.a = 1', 'DELETE FROM t WHERE a = t.b', 'DELETE FROM db.t WHERE t.a = 1',
  'DELETE FROM t ORDER BY a', 'DELETE FROM t ORDER BY a DESC', 'DELETE FROM t ORDER BY a ASC, b',
  'DELETE FROM t LIMIT 3', 'DELETE FROM t LIMIT 1, 2', 'DELETE FROM t LIMIT 2 OFFSET 1', 'DELETE FROM t LIMIT 0',
  'DELETE FROM t LIMIT -1', 'DELETE FROM t WHERE a = 1 ORDER BY b LIMIT 2', 'DELETE FROM db.t WHERE a = 1 ORDER BY b DESC LIMIT 2',
  'DELETE FROM t WHERE a = 1 LIMIT 2', 'DELETE FROM t WHERE a = 1 ORDER BY b',
  // Whitespace and casing
  'DELETE\tFROM\nt', '  DELETE FROM t  ', 'DELETE   FROM   t   WHERE   a   =   1', 'DELETE FROM t\n',
  // Near misses and declines
  'DELETE FROM t;', 'DELETE t FROM t', 'DELETE FROM t x', 'DELETE FROM t AS x', 'DELETE FROM t AS x WHERE x.a = 1',
  'DELETE FROM t PARTITION (p0)', 'DELETE FROM t USING t', 'DELETE FROM t, u', 'DELETE t, u FROM t, u',
  'DELETE FROM t WHERE x.a = 1', 'DELETE FROM t WHERE t.x = y.z', 'DELETE FROM a.b.c', 'DELETE FROM t.x.y',
  'DELETE QUICK FROM t', 'DELETE LOW_PRIORITY FROM t', 'DELETE IGNORE FROM t', 'DELETE QUICK IGNORE FROM t',
  'delete ignore from t', 'DELETE FROM quick', 'DELETE FROM LOW_PRIORITY', 'DELETE FROM', 'DELETE', 'DELETE t',
  'DELETE FROM t WHERE', 'DELETE FROM t WHERE a', 'DELETE FROM t WHERE a =', 'DELETE FROM t WHERE (a = 1',
  'DELETE FROM t ORDER BY', 'DELETE FROM t ORDER BY a WHERE b = 1', 'DELETE FROM t LIMIT', 'DELETE FROM t LIMIT 1 2',
  'DELETE FROM t LIMIT 1 OFFSET', 'DELETE FROM t LIMIT ?', 'DELETE FROM t WHERE a = 1 WHERE b = 2',
  'DELETE FROM t extra', 'DELETE FROM t /* c */ WHERE a = 1', 'DELETE FROM t -- c', 'DELETE FROM t WHERE a = "x"',
  "DELETE FROM t WHERE a = 'x", 'DELETE FROM t WHERE a = ?', 'DELETE FROM t WHERE a = @x', 'DELETE FROM t WHERE a = (SELECT 1)',
  'DELETE FROM t WHERE a = VALUES(b)', 'DELETE FROM t WHERE a = DEFAULT', 'DELETE FROM t WHERE a = 1 +',
  'DELETE FROM t ORDER BY a LIMIT', 'DELETE FROM t WHERE a IN (SELECT 1)', 'DELETE FROM constructor WHERE a = 1',
]

// Generated inputs: each part of the statement picked at random, with casing, spacing,
// backticks, qualified names, WHERE, ORDER BY and LIMIT permutations, and punctuation near misses.
function generate(count: number): string[] {
  let state = 20260916
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t'])
  const tblNames = ['t', 't2', '`t x`', 'T', 'test123', '`select`', 'constructor', 'status']
  const dbs = ['d', 'D', '`db 1`', 'select', '`select`', 'constructor']
  const wheres = ['c = 1', "c = 'x'", 'c IS NULL', 'c IN (1, 2)', "c LIKE 'x'", 'c = ?', 'c =', 'c = 1 AND d = 2',
    'c = 1 OR d', 't.x = 1', 't.x = y.z', 'c = 1, d = 2', '(c = 1', 'c = b + 1', 'c = VALUES(b)', 'c = (SELECT 1)', 'c = -1']
  const orders = ['b', 'b DESC', 'b ASC', 'b DESC, c', 'b ASC, c DESC', 't.b', 'b +']
  const limits = ['1', '3', '1, 2', '2 OFFSET 1', '0', '-1', '?', '1 2', '']
  const out = new Set<string>()
  while (out.size < count) {
    const parts: string[] = [kw('DELETE')]
    if (rng() < 0.05) parts.push(kw(pick(['QUICK', 'LOW_PRIORITY', 'IGNORE'])))
    parts.push(kw('FROM'))
    const name = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(tblNames)}`
    parts.push(name)
    if (rng() < 0.05) parts.push(pick(['x', 'AS x', 'PARTITION (p0)', 'USING u', ', u']))
    if (rng() < 0.5) parts.push(kw('WHERE'), pick(wheres))
    if (rng() < 0.3) parts.push(kw('ORDER'), kw('BY'), pick(orders))
    if (rng() < 0.3) {
      const limit = pick(limits)
      if (limit !== '') parts.push(kw('LIMIT'), limit)
    }
    let sql = parts.join(ws())
    const edit = rng()
    if (edit < 0.04) sql += ';'
    else if (edit < 0.07) sql += ' /*c*/'
    else if (edit < 0.09) sql = sql.replace(' ', '')
    else if (edit < 0.11) sql += ` ${kw('extra')}`
    out.add(sql)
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
  const file = path.join(OUT.dir(), `b11-${String(regressionIndex).padStart(3, '0')}.json`)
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
