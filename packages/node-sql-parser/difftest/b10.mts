import { projectReference } from './nested-projection.mts'
// Differential check for increment B10 of the MySQL fast path: UPDATE with a single table.
// UPDATE tbl SET col = expr [, col = expr]* [WHERE expr] [ORDER BY ...] [LIMIT ...]
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isUpdate, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b9.
// Minimized mismatches are written to bench-results/mismatches/b10-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b10.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isUpdate } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b10')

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
  if (!eachAst(fast.ast).every(isUpdate)) {
    if (isUpdate(peggyValue.ast)) {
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
  'UPDATE t SET a = 1', 'update t set a = 1', 'UPDATE t SET a = 1, b = 2', "UPDATE t SET a = 'x', b = 'y'",
  'UPDATE db.t SET a = 1', 'UPDATE `db`.`t` SET `a` = 1', 'UPDATE `t x` SET a = 1', 'UPDATE `select` SET a = 1',
  'UPDATE constructor SET a = 1', 'UPDATE t SET constructor = 1', 'UPDATE t SET `a b` = 1', 'UPDATE t SET A = 1, b = 2',
  'UPDATE T SET a = 1 WHERE X = 1', 'UPDATE t SET a = NULL, b = TRUE', 'UPDATE t SET a = -1, b = (2)',
  'UPDATE t SET a = 1 + 2 * 3', "UPDATE t SET a = 1 AND b = 2", 'UPDATE t SET a = b = 1',
  'UPDATE t SET a = b', 'UPDATE t SET a = a + 1', 'UPDATE t SET a = CONCAT(b, \'x\')',
  'UPDATE t SET a = 1 WHERE c = 1', "UPDATE t SET a = 1 WHERE b = 'x'", 'UPDATE t SET a = 1 WHERE b = 2 AND c = 3',
  "UPDATE t SET a = 1 WHERE b = 'x' AND c = 2 OR d", 'UPDATE t SET a = 1 WHERE id IN (1, 2)',
  "UPDATE t SET a = 1 WHERE id LIKE 'x%'", 'UPDATE t SET a = 1 WHERE t.x = 1', 'UPDATE t SET a = 1 WHERE x = 1, y = 2',
  'UPDATE t SET a = 1 ORDER BY b', 'UPDATE t SET a = 1 ORDER BY b DESC', 'UPDATE t SET a = 1 ORDER BY b ASC, c',
  'UPDATE t SET a = 1 LIMIT 3', 'UPDATE t SET a = 1 LIMIT 1, 2', 'UPDATE t SET a = 1 LIMIT 2 OFFSET 1',
  'UPDATE t SET a = 1 LIMIT 0', 'UPDATE t SET a = 1 LIMIT -1',
  'UPDATE t SET a = 1 WHERE c = 1 ORDER BY d LIMIT 2', 'UPDATE db.t SET a = 1, b = \'x\' WHERE c = 2 ORDER BY a DESC LIMIT 3',
  'UPDATE t SET a = 1 WHERE c = 1 ORDER BY d', 'UPDATE t SET a = 1 WHERE c = 1 LIMIT 2',
  // Whitespace and casing
  'UPDATE\tt\nSET\r\na = 1', '  UPDATE t SET a = 1  ', 'UPDATE   t   SET   a   =   1', 'UPDATE t SET a = 1\n',
  // Near misses and declines: Peggy accepts some of these, and the fast path must decline them
  'UPDATE t SET t.a = 1', 'UPDATE t SET a.b.c.d = 1', 'UPDATE t SET x.a = 1', 'UPDATE t SET a = 1 WHERE t.x = y.z',
  'UPDATE t x SET a = 1', 'UPDATE t AS x SET a = 1', 'UPDATE t, u SET a = 1', 'UPDATE t SET a = 1;',
  'UPDATE LOW_PRIORITY t SET a = 1', 'UPDATE IGNORE t SET a = 1', 'UPDATE LOW_PRIORITY IGNORE t SET a = 1',
  'update ignore t set a=1', 'UPDATE t SET a = (SELECT 1)', 'UPDATE t SET a = VALUES(b)', 'UPDATE t SET a = DEFAULT',
  'UPDATE t SET a = 1 limit ?', 'UPDATE t SET a = 1 ORDER BY b WHERE c = 1', 'UPDATE t SET a = 1 WHERE',
  'UPDATE t SET', 'UPDATE t SET a', 'UPDATE t SET a =', 'UPDATE t SET a = 1,', 'UPDATE t SET a = 1 LIMIT',
  'UPDATE t SET a = 1 LIMIT 1 2', 'UPDATE t SET a = 1 ORDER BY', 'UPDATE t', 'UPDATE', 'UPDATE t SET = 1',
  'UPDATE t WHERE a = 1', 'UPDATE t SET a = 1 extra', 'UPDATE t SET a = 1 /* c */ WHERE id = 1',
  'UPDATE t SET a = 1 -- c', 'UPDATE t SET a = "x"', "UPDATE t SET a = 'x", 'UPDATE t SET a = 1 WHERE b = ?',
  'UPDATE t SET a = @x', 'UPDATE t SET a = 1 WHERE (b = 1', 'UPDATE t SET a = 1 WHERE b = 1 +',
  'UPDATE t SET a = 1 ORDER BY b LIMIT', 'UPDATE t SET a = 1 LIMIT 1 OFFSET', 'UPDATE t SET a = 1 LIMIT - 1',
  'UPDATE quick SET a = 1', 'UPDATE t SET select = 1', 'UPDATE t SET a = 1 WHERE b = 1 WHERE c = 2',
  'UPDATE t.x SET a = 1', 'UPDATE a.b.c SET x = 1', 'UPDATE t SET a = 1 ORDER BY t.a',
]

// Generated inputs: each part of the statement picked at random, with casing, spacing,
// backticks, qualified names, SET counts, WHERE, ORDER BY and LIMIT permutations, and
// punctuation near misses.
function generate(count: number): string[] {
  let state = 20260915
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t'])
  const tblNames = ['t', 't2', '`t x`', 'T', 'test123', '`select`', 'constructor', 'status']
  const dbs = ['d', 'D', '`db 1`', 'select', '`select`', 'constructor']
  const setCols = ['a', 'Field', '`a b`', 'constructor', '`select`', 'x.a', 't.a']
  const setVals = ['1', "'x'", 'NULL', 'TRUE', '-1', '(2)', 'b', 'b + 1', 'CONCAT(b, \'x\')', '(SELECT 1)', 'DEFAULT', 'VALUES(b)', '"x"', '?', '1 AND 2']
  const wheres = ['c = 1', "c = 'x'", 'c IS NULL', 'c IN (1, 2)', 'c LIKE \'x\'', 'c = ?', 'c =', 'c = 1 AND d = 2', 'c = 1 OR d', 't.x = 1', 't.x = y.z', 'c = 1, d = 2', '(c = 1']
  const orders = ['b', 'b DESC', 'b ASC', 'b DESC, c', 'b ASC, c DESC', 't.b', 'b +']
  const limits = ['1', '3', '1, 2', '2 OFFSET 1', '0', '-1', '?', '1 2', '']
  const out = new Set<string>()
  while (out.size < count) {
    const parts: string[] = [kw('UPDATE')]
    if (rng() < 0.05) parts.push(kw(pick(['LOW_PRIORITY', 'IGNORE'])))
    const name = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(tblNames)}`
    parts.push(name)
    parts.push(kw('SET'))
    const sets: string[] = []
    const setCount = 1 + Math.floor(rng() * 3)
    for (let index = 0; index < setCount; index += 1) {
      sets.push(`${pick(setCols)} = ${pick(setVals)}`)
    }
    parts.push(sets.join(rng() < 0.9 ? ', ' : ' ,'))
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
  const file = path.join(OUT.dir(), `b10-${String(regressionIndex).padStart(3, '0')}.json`)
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
