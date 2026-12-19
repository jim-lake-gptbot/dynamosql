import { projectReference } from './nested-projection.mts'
// Differential check for increment B25 of the MySQL fast path: INSERT ... ON DUPLICATE KEY UPDATE,
// INSERT ... SET, REPLACE, and DROP DATABASE / DROP SCHEMA.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled INSERT and REPLACE results pass isInsert_Replace, and handled DROP results pass
//     isDropTable (for DROP TABLE) or a shape check (for DROP DATABASE, which has no guard).
//   - Handled results have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b4.
// Minimized mismatches are written to bench-results/mismatches/b25-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b25.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect, isDropTable, isInsert_Replace } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b25')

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

// DROP DATABASE and DROP SCHEMA have no generated guard, so check their shape directly.
function isDropDatabase(ast: any): boolean {
  return ast !== null && typeof ast === 'object' && ast.type === 'drop'
    && (ast.keyword === 'database' || ast.keyword === 'schema')
    && typeof ast.name === 'string'
    && (ast.prefix === 'if exists' || ast.prefix === null)
}

// The guard for a handled result depends on its statement type.
function guardFor(ast: any): boolean {
  if (ast && typeof ast === 'object' && ast.type === 'drop') {
    return typeof ast.name === 'string' ? isDropDatabase(ast) : isDropTable(ast)
  }
  if (ast && typeof ast === 'object' && (ast.type === 'insert' || ast.type === 'replace')) {
    return isInsert_Replace(ast)
  }
  return isSelect(ast)
}

const failures: { sql: string, messages: string[] }[] = []
let guardViolations = 0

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
  if (!eachAst(fast.ast).every(guardFor)) {
    guardViolations += 1
    out.push(`guard-violation: ${JSON.stringify(sql)}`)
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

// Fixed cases: valid forms and near misses for each B25 production.
const FIXED: string[] = [
  // ON DUPLICATE KEY UPDATE: valid forms
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2',
  'insert into t(a)values(1)on duplicate key update a=2',
  'INSERT INTO `db`.`t` (`a`) VALUES (1) ON DUPLICATE KEY UPDATE `a` = 2',
  'INSERT INTO db.t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 1, b = 2, c = 3',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'INSERT INTO t (a,b) VALUES (1,2) ON DUPLICATE KEY UPDATE b = VALUES(b) + a',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = VALUES(a) * 2 + 1',
  "INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = CONCAT(VALUES(a), 'x')",
  'INSERT INTO t (a) VALUES (1) /* c */ ON DUPLICATE KEY UPDATE a = 2',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2 -- c',
  'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2',
  'INSERT INTO t () VALUES () ON DUPLICATE KEY UPDATE a = 2',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2 , b = 3',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = b',
  'INSERT IGNORE INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2',
  // ON DUPLICATE KEY UPDATE: near misses
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE UPDATE a = 2',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY a = 2',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2,',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2;',
  'INSERT INTO t (a) VALUES (1) AS new ON DUPLICATE KEY UPDATE a = new.a',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = t.a',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2 WHERE 1',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 1 ON DUPLICATE KEY UPDATE a = 2',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2 -- c',
  // INSERT ... SET: valid forms
  'INSERT INTO t SET a = 1',
  'INSERT INTO t SET a=1',
  'INSERT t SET a = 1',
  'insert into t set a = 1, b = 2, c = 3',
  "INSERT INTO t SET a = 1, b = 'x'",
  'INSERT IGNORE INTO t SET a = 1',
  'insert ignore t set a = 1, b = 2, c = 3',
  'INSERT LOW_PRIORITY INTO t SET a = 1',
  'INSERT INTO `db`.`t` SET `a` = 1',
  'INSERT INTO db.t SET a = VALUES(a), b = 2',
  'INSERT INTO t SET a = (1)',
  'INSERT INTO t SET a = 1 ON DUPLICATE KEY UPDATE a = VALUES(a)',
  'INSERT INTO t SET a = 1 ON DUPLICATE KEY UPDATE b = a',
  'INSERT INTO t SET a = 1 /* c */',
  // INSERT ... SET: near misses
  'INSERT INTO t SET',
  'INSERT INTO t SET a',
  'INSERT INTO t SET a =',
  'INSERT INTO t SET a = 1,',
  'INSERT INTO t SET a 1',
  'INSERT INTO t SET t.a = 1',
  'INSERT INTO t SET a = t.a',
  'INSERT INTO t (a) SET a = 1',
  'INSERT INTO t SET a = 1 ON DUPLICATE UPDATE a = 2',
  'INSERT INTO t SET a = 1;',
  // REPLACE: valid forms
  'REPLACE INTO t (id, v, u) VALUES (1, 2, 3)',
  'REPLACE t VALUES (1)',
  'REPLACE INTO t VALUES (1), (2)',
  'REPLACE INTO t SET a = 1',
  'REPLACE t SET a = VALUES(a)',
  'REPLACE DELAYED INTO t SET a = 1',
  'replace into `db`.`t` (`a`) values (1)',
  // REPLACE: near misses
  'REPLACE INTO t (a) VALUES (1,2)',
  'REPLACE INTO t (id) VALUES (1) ON DUPLICATE KEY UPDATE id = 2',
  'REPLACE HIGH_PRIORITY INTO t VALUES (1)',
  'REPLACE INTO t SELECT 1',
  'REPLACE INTO t VALUES (1);',
  'REPLACE',
  // DROP DATABASE / DROP SCHEMA: valid forms
  'DROP DATABASE d',
  'DROP SCHEMA d',
  'DROP DATABASE IF EXISTS d',
  'drop database if exists d',
  'DROP SCHEMA IF EXISTS d',
  'DROP DATABASE select',
  'DROP DATABASE IF EXISTS if',
  // DROP DATABASE / DROP SCHEMA: near misses
  'DROP DATABASE IF d',
  'DROP DATABASE',
  'DROP DATABASE IF EXISTS',
  'DROP DATABASE `d`',
  'DROP DATABASE d;',
  'DROP DATABASE d CASCADE',
  'DROP DATABASE d, e',
  'DROP DATABASE IFEXISTS d',
  'DROP DATABASE IF EXISTS d.e',
  'DROP DATABASE d x',
  'DROP DATABASE /* c */ d',
  'DROP DATABASE d /* c */',
  'DROP TEMPORARY DATABASE d',
  // Other statements near the new shapes
  'INSERT INTO t (a) VALUES (1)', 'REPLACE INTO t (a) VALUES (1)', 'DROP TABLE t', 'SELECT 1',
  'SELECT DISTINCT a FROM t', 'DROP TABLE t; DROP DATABASE d',
]

// Generated inputs: deterministic statements over the B25 productions.
function generate(count: number): string[] {
  let state = 20260417
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t', ' /* c */ ', ' -- c\n', '\r\n'])
  const names = ['t', 'u', 'x1', 'from', 'select', 'Total', '`t`', '`b c`', 'a']
  const dbs = ['d', 'db', '`db1`', '`my db`', 'select']
  const cols = ['a', 'b', '`c d`', 'select', '`x``y`']
  const values = ['1', '-2', "'s'", 'NULL', 'a', 't.a', 'a + 1', 'COUNT(*)', 'VALUES(a)', 'VALUES(b) + 1',
    "CONCAT(VALUES(a), 'x')", 'IF(1,2,3)', '?', '@v']
  const odkuTails = ['', '', ' ON DUPLICATE KEY UPDATE a = 1', ' ON DUPLICATE KEY UPDATE a = VALUES(a)',
    ' ON DUPLICATE KEY UPDATE a = 1, b = VALUES(b) + a', ' ON DUPLICATE KEY UPDATE a = 1,', ' ON DUPLICATE KEY UPDATE',
    ' ON DUPLICATE UPDATE a = 1', ' AS new ON DUPLICATE KEY UPDATE a = new.a', ' ON DUPLICATE KEY UPDATE t.a = 1',
    ' ;', ' /* c */', ' -- c\n']
  const out = new Set<string>()
  while (out.size < count) {
    const kind = pick(['values', 'values', 'set', 'replace', 'drop'])
    if (kind === 'drop') {
      const ifPart = rng() < 0.5 ? `${ws()}${kw('IF')}${ws()}${kw('EXISTS')}` : ''
      const name = `${rng() < 0.2 ? '' : ''}${pick(dbs)}`
      const word = kw(pick(['DATABASE', 'SCHEMA']))
      const tail = pick(['', '', ' ', ';', ' x', ' CASCADE', ' /*t*/'])
      out.add(`${kw('DROP')} ${word}${ifPart} ${name}${tail}`)
      continue
    }
    const mods: string[] = []
    if (kind === 'replace') {
      if (rng() < 0.2) mods.push(kw(pick(['LOW_PRIORITY', 'DELAYED'])))
    } else if (rng() < 0.2) {
      mods.push(kw('IGNORE'))
    }
    const lead = kind === 'replace' ? kw('REPLACE') : kw('INSERT')
    const into = rng() < 0.8 ? kw('INTO') : ''
    const prefix = [lead, ...mods, into].filter((part) => part !== '').join(ws())
    const table = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(names)}`
    const colCount = 1 + Math.floor(rng() * 3)
    const colList: string[] = []
    for (let idx = 0; idx < colCount; idx += 1) colList.push(pick(cols))
    let body: string
    if (kind === 'set') {
      const assignCount = 1 + Math.floor(rng() * 3)
      const assigns: string[] = []
      for (let idx = 0; idx < assignCount; idx += 1) {
        assigns.push(`${pick(cols)} ${pick(['=', '=', ' = ', '='])} ${pick(values)}`)
      }
      body = `${ws()}${kw('SET')} ${assigns.join(pick([', ', ',']))}`
    } else {
      const colsPart = rng() < 0.7 ? `${ws()}(${colList.join(pick([',', ', ']))})` : ''
      const rowCount = 1 + Math.floor(rng() * 2)
      const rows: string[] = []
      for (let r = 0; r < rowCount; r += 1) {
        const vals: string[] = []
        for (let idx = 0; idx < colCount; idx += 1) vals.push(pick(values))
        rows.push(`(${vals.join(', ')})`)
      }
      body = `${colsPart}${ws()}${kw('VALUES')}${ws()}${rows.join(', ')}`
    }
    const tail = kind === 'replace' ? pick(['', '', ';']) : pick(odkuTails)
    out.add(`${prefix}${ws()}${table}${body}${kind === 'values' || kind === 'set' ? tail : tail}`)
  }
  return [...out]
}

const GENERATED = generate(1500)
const inputs = [...new Set([...FIXED, ...GENERATED])]

let handled = 0
let handledInsert = 0
let handledDrop = 0
let fellBack = 0
for (const sql of inputs) {
  const messages = [...checkInput(sql), ...checkSequence(sql), ...checkMutation(sql)]
  const fast = tryFast(sql, candOpts) as any
  if (fast === UNSUPPORTED) {
    fellBack += 1
  } else {
    handled += 1
    if (fast.ast?.type === 'insert' || fast.ast?.type === 'replace') handledInsert += 1
    if (fast.ast?.type === 'drop') handledDrop += 1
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
  const file = path.join(OUT.dir(), `b25-${String(regressionIndex).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({ sql, messages: failures.find((f) => f.sql === sql)?.messages }, null, 2)}\n`)
}

console.log(`inputs:              ${inputs.length} (fixed ${FIXED.length}, generated ${GENERATED.length})`)
console.log(`handled:             ${handled} (insert ${handledInsert}, drop ${handledDrop}, other ${handled - handledInsert - handledDrop})`)
console.log(`fell back:           ${fellBack}`)
console.log(`guard violations:    ${guardViolations}`)
console.log(`failing inputs:      ${failures.length}`)
for (const f of failures.slice(0, 20)) {
  console.log(`  ${JSON.stringify(f.sql)}`)
  for (const m of f.messages) console.log(`    ${m}`)
}
process.exit(failures.length > 0 || guardViolations > 0 ? 1 : 0)
