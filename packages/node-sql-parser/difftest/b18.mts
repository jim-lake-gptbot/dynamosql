import { projectReference } from './nested-projection.mts'
// Differential check for increment B18 of the MySQL fast path: USE, SET assignments, and
// START TRANSACTION, BEGIN, COMMIT and ROLLBACK.
//   USE db
//   SET [GLOBAL | SESSION | LOCAL | PERSIST | PERSIST_ONLY] name = expr [, name = expr]*
//   START TRANSACTION [READ ONLY | READ WRITE | WITH CONSISTENT SNAPSHOT [, ...]]
//   BEGIN [WORK]
//   COMMIT | ROLLBACK [WORK] [TO [SAVEPOINT] name]
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass the guard for their statement type, and have string-array
//     tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b11.
// Minimized mismatches are written to bench-results/mismatches/b18-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b18.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSetStatement, isTransaction, isUse } from '../test/types/mysql/types.guard.ts'
import { holdsForAll } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b18')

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

// The guard for the statement type the fast path returned. A statement type with no guard
// here is counted as a type issue, not a failure.
function guardHolds(ast: any): boolean | null {
  if (ast?.type === 'use') return isUse(ast)
  if (ast?.type === 'set') return isSetStatement(ast)
  if (ast?.type === 'transaction') return isTransaction(ast)
  return null
}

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
  const holds = holdsForAll(fast.ast, guardHolds)
  if (holds === false) {
    if (holdsForAll(peggyValue.ast, guardHolds) === true) {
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
  // USE
  'USE db', 'use db', 'Use Db', 'USE `db 1`', 'USE `select`', 'USE `a``b`', 'USE select_db', 'USE constructor',
  'USE status', 'USE db\n', '  USE db  ', 'USE\tdb', 'USE `db`',
  // SET, each scope and form
  'SET x = 1', 'set x = 1', 'SET SESSION x = 1', 'set session x = 1', 'SET GLOBAL x = 1', 'SET LOCAL x = 1',
  'SET PERSIST x = 1', 'SET PERSIST_ONLY x = 1', 'SET autocommit = 1', 'SET autocommit = 0', 'SET TIMESTAMP = 1700000100',
  "SET time_zone = '+00:00'", "SET sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_DATE'", "SET sql_mode = ''",
  'SET x = -1', 'SET x = 1.5', 'SET x = 1e3', 'SET x = 1 + 2', 'SET x = (1)', 'SET x = y', 'SET x = NULL',
  'SET x = TRUE', 'SET x = FALSE', 'SET x = ON', 'SET x = OFF', 'SET x = 1, y = 2', 'SET x = 1, y = 2, z = 3',
  'SET SESSION x = 1, y = 2', 'SET GLOBAL x = 1, GLOBAL y = 2', 'SET x = NOW()', 'SET x = CONCAT(a, b)',
  'SET x = `y`', 'SET `x` = 1', 'SET GLOBAL `x` = 1', 'SET GLOBAL constructor = 1', 'SET SESSION status = 1',
  'SET x = 1 OR 2', "SET x = 'a' || 'b'", 'SET x = CAST(1 AS CHAR)', 'SET x = CASE WHEN 1 THEN 2 END',
  'SET div_precision_increment = 4', 'SET @@session.div_precision_increment = 4', 'SET @@global.x = 1',
  'SET @@x = 1', 'SET @v = 1', 'SET x = @y', 'SET @@session.x = @@y',
  // SET near misses and declines
  'SET', 'SET x', 'SET x =', 'SET x 1', 'SET = 1', 'SET x = 1,', 'SET x = 1 y', "SET x = 1 'a'", 'SET x = 1;',
  'SET x = 1 /* c */', 'SET /* c */ x = 1', 'SET x := 1', 'SET @v := 1', 'SET @@x := 1', 'SET 1 = 2',
  'SET NAMES utf8', 'SET NAMES utf8mb4 COLLATE utf8mb4_bin', 'SET CHARACTER SET utf8', 'SET CHARSET utf8',
  'SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'SET PASSWORD = "x"', 'SET ROLE NONE', 'SET DEFAULT ROLE NONE',
  'SET session = 1', 'SET global = 1', 'SET GLOBAL session = 1', 'SET session.x = 1', 'SET x = DEFAULT',
  "SET x = 'a' COLLATE utf8mb4_bin", "SET x = 'a' 'b'", 'SET x = 1 AND', 'SET x = (1', 'SET x = ?',
  'SET x = 1 y = 2', 'SET x = a.b.c', 'SET GLOBAL', 'SET SESSION', 'SET GLOBAL x', 'SET x = 1 LIMIT 1',
  // Transactions: valid forms
  'START TRANSACTION', 'start transaction', 'Start Transaction', 'START TRANSACTION READ ONLY',
  'START TRANSACTION READ WRITE', 'START TRANSACTION WITH CONSISTENT SNAPSHOT', 'START TRANSACTION read only',
  'START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT', 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ WRITE',
  'START TRANSACTION READ ONLY, READ ONLY', 'START TRANSACTION   READ   ONLY', 'START TRANSACTION\nREAD ONLY',
  'BEGIN', 'begin', 'BEGIN WORK', 'begin work', 'Begin Work', 'BEGIN\n', 'COMMIT', 'commit', 'COMMIT WORK', 'commit work',
  'ROLLBACK', 'rollback', 'ROLLBACK WORK', 'rollback work', 'COMMIT TO x', 'COMMIT TO SAVEPOINT x', 'ROLLBACK TO x',
  'ROLLBACK TO SAVEPOINT x', 'rollback to savepoint x', 'ROLLBACK WORK TO SAVEPOINT x', 'COMMIT WORK TO x',
  'ROLLBACK TO `x y`', 'ROLLBACK TO select', '  ROLLBACK  ',
  // Transactions: near misses and declines
  'START', 'START TRANSACTION READ', 'START TRANSACTION READ ONLY, READ WRITE', 'START TRANSACTION READ WRITE, READ ONLY',
  'START TRANSACTION ISOLATION LEVEL READ COMMITTED', 'START TRANSACTION READ ONLY WITH CONSISTENT SNAPSHOT',
  'START TRANSACTION READ ONLY,', 'START TRANSACTION;', 'START TRANSACTION extra', 'START WORK',
  'BEGIN extra', 'BEGIN WORK extra', 'BEGIN;', 'COMMIT;', 'ROLLBACK;', 'COMMIT AND CHAIN', 'ROLLBACK AND CHAIN',
  'COMMIT WORK AND CHAIN', 'ROLLBACK TO', 'ROLLBACK TO x y', 'ROLLBACK TO SAVEPOINT', 'COMMIT x',
  'ROLLBACK RELEASE', 'COMMIT TO 1', 'ROLLBACK TO "x"',
  // USE near misses
  'USE', 'USE a b', 'USE select', 'USE key', 'USE a.b', 'USE "a"', "USE 'a'", 'USE 1abc', 'USE 123', 'USE db;', 'USE a``b`',
]

// Generated inputs: an enumerated cross product of the statement parts, with casing and
// spacing variants. The size is the product of the list lengths, so no input is requested
// beyond what the generator produces.
const KW = (word: string): string[] => [word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase()]
const SCOPES = ['', 'GLOBAL', 'SESSION', 'LOCAL', 'PERSIST', 'PERSIST_ONLY']
const NAMES = ['x', '`x`', 'autocommit', 'time_zone', '@@x', '@v', '@@session.x', '@@global.x', 'session.x', 'constructor']
const VALUES = ['1', "'a'", 'NULL', 'TRUE', 'ON', 'OFF', 'y', '(1)', '1 + 2', '-1', '`y`', '@y', 'DEFAULT']
const USE_NAMES = ['db', '`db 1`', '`select`', '`a``b`', 'select', 'a.b', '"a"', '123']
const SEPARATORS = [' ', '  ', '\n', '\t']
const TX_MODES = ['READ ONLY', 'READ WRITE', 'WITH CONSISTENT SNAPSHOT']
const SAVEPOINTS = ['x', '`x y`', 'SAVEPOINT x', 'select', '"x"']

const generated = new Set<string>()
for (const useName of USE_NAMES) {
  for (const useKw of KW('USE')) generated.add(`${useKw} ${useName}`)
}
for (const scope of SCOPES) {
  for (const name of NAMES) {
    for (const value of VALUES) {
      for (const setKw of KW('SET')) {
        const scopePart = scope === '' ? '' : `${scope} `
        generated.add(`${setKw} ${scopePart}${name} = ${value}`)
        generated.add(`${setKw} ${scopePart}${name}=${value}`)
        generated.add(`${setKw}${SEPARATORS[1]}${scopePart}${name} = ${value}, ${NAMES[0]} = ${value}`)
      }
    }
  }
}
for (const [name, value] of [['x', '1'], ['y', "'b'"], ['@@x', '1'], ['@v', 'NULL']]) {
  for (const sep of SEPARATORS) {
    generated.add(`SET x = 1${sep},${sep}${name} = ${value}`)
    generated.add(`SET GLOBAL x = 1, ${name} = ${value}`)
  }
}
for (const mode of TX_MODES) {
  for (const startKw of KW('START')) {
    for (const txKw of KW('TRANSACTION')) {
      generated.add(`${startKw} ${txKw} ${mode}`)
      generated.add(`${startKw}${SEPARATORS[1]}${txKw}${SEPARATORS[2]}${mode}`)
    }
  }
}
for (const word of KW('BEGIN')) {
  generated.add(word)
  for (const work of KW('WORK')) generated.add(`${word} ${work}`)
}
for (const action of ['COMMIT', 'ROLLBACK']) {
  for (const actionKw of KW(action)) {
    generated.add(actionKw)
    for (const work of KW('WORK')) generated.add(`${actionKw} ${work}`)
    for (const savepoint of SAVEPOINTS) {
      for (const toKw of KW('TO')) generated.add(`${actionKw} ${toKw} ${savepoint}`)
    }
  }
}

const GENERATED = [...generated]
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
  const file = path.join(OUT.dir(), `b18-${String(regressionIndex).padStart(3, '0')}.json`)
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
