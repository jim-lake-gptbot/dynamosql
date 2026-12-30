// Differential check for increment B3 of the MySQL fast path: SELECT set quantifiers
// (DISTINCT, DISTINCTROW, ALL) and DROP TABLE.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled SELECT results pass isSelect, and handled DROP results pass isDropTable.
//   - Handled results have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b2.
// Minimized mismatches are written to bench-results/mismatches/b3-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b3.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { loadReference } from '../bench/select.mjs'
import { isSelect, isDropTable, isDropDatabase, isDropIndex } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { recordTypesIssue } from './types-issue.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b3')

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, token?: string | null }) => unknown
  UNSUPPORTED: symbol
}
const Parser = (await loadReference()) as new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any }
}
const baseline = new Parser()
const candParser = new CandParser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const peggyParse = (sql: string) => baseline.parse(sql, PARSE_OPTS)
const peggyAstify = (sql: string) => baseline.astify(sql, PARSE_OPTS)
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

// The guard for a handled result depends on its statement type. DROP INDEX carries a column_ref
// name and a table part (its own DropIndex type), so it routes separately from DROP TABLE.
function guardFor(ast: any): boolean {
  if (ast && typeof ast === 'object' && ast.type === 'drop') {
    if (ast.keyword === 'index') return isDropIndex(ast)
    return typeof ast.name === 'string' ? isDropDatabase(ast) : isDropTable(ast)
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
  // Peggy output that fails the guard is a types issue (recorded, not checked). Only SELECT
  // outputs go through the recorder, which models the select guard.
  const peggyType = peggyValue.ast?.type
  const isDrop = peggyType === 'drop'
  const typesIssue = isDrop ? false : recordTypesIssue('b3', sql, peggyValue.ast)
  if (!typesIssue && !eachAst(fast.ast).every(guardFor)) {
    guardViolations += 1
    out.push(`guard-violation: ${JSON.stringify(sql)}`)
  }
  if (!isStringArray(fast.tableList) || !isStringArray(fast.columnList)) out.push(`list-type: ${JSON.stringify(sql)}`)
  const peggyAst = peggyAstify(sql)
  const astDiff = firstDiff(fast.ast, peggyAst)
  if (astDiff) out.push(`astify-mismatch at ${astDiff}: ${JSON.stringify(sql)}`)
  return out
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

function sameAsPeggy(candidate: any, sql: string): boolean {
  let peggy: any
  try { peggy = peggyParse(sql) } catch { return false }
  return encode(candidate) === encode(peggy)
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

// Fixed cases. Valid forms and near-misses for each production in B3.
const FIXED: string[] = [
  // SELECT quantifiers
  'SELECT DISTINCT a, b FROM t', 'select distinct a from t', 'SELECT Distinct a FROM t', 'SELECT DISTINCT * FROM t',
  'SELECT DISTINCT t.* FROM t', 'SELECT DISTINCT a FROM t WHERE a = 1 GROUP BY a ORDER BY a LIMIT 2',
  'SELECT DISTINCT(a) FROM t', 'SELECT DISTINCT (a) FROM t', 'SELECT DISTINCT 1', 'SELECT DISTINCT a x FROM t',
  'SELECT DISTINCT a AS `x y` FROM t', 'SELECT DISTINCT a, a FROM t', 'SELECT DISTINCT *, a FROM t',
  'SELECT DISTINCT COUNT(*) FROM t', 'SELECT DISTINCT a\nFROM t', 'SELECT DISTINCT\na FROM t',
  'SELECT DISTINCT /* c */ a FROM t', 'SELECT /* c */ DISTINCT a FROM t', 'SELECT DISTINCT -- c\na FROM t',
  'SELECT DISTINCT FROM t', 'SELECT DISTINCT DISTINCT a FROM t', 'SELECT DISTINCT ALL a FROM t',
  'SELECT DISTINCT SQL_NO_CACHE id FROM t', 'SELECT DISTINCT HIGH_PRIORITY a FROM t',
  'SELECT DISTINCTROW a FROM t', 'SELECT distinctrow * FROM t', 'SELECT DISTINCTROW a, b FROM t WHERE a = 1',
  'SELECT DISTINCTROWS a FROM t', 'SELECT DISTINCTROW FROM t', 'SELECT DISTINCTROW DISTINCT a FROM t',
  'SELECT ALL a FROM t', 'SELECT all a FROM t', 'SELECT ALL a, b FROM t', 'SELECT ALL * FROM t',
  'SELECT ALL t.a FROM t', 'SELECT ALL 1 FROM t', 'SELECT ALL a x FROM t', 'SELECT ALL a FROM t WHERE a = 1',
  'SELECT ALL FROM t', 'SELECT ALL', 'SELECT ALL ALL a FROM t', 'SELECT ALLx FROM t', 'SELECT ALL(a) FROM t',
  'SELECT ALL a, * FROM t', 'SELECT ALL SQL_NO_CACHE a FROM t', 'SELECT ALL a FROM t UNION SELECT b FROM u',
  'SELECT distinctx FROM t', 'SELECT distinct_a FROM t', 'SELECT DISTINCT`a` FROM t', 'SELECT DISTINCT `a` FROM t',
  'SELECT DISTINCT a FROM t u', 'SELECT DISTINCT a FROM `t`', 'SELECT DISTINCT a FROM t;', 'SELECT DISTINCT a FROM t, u',
  'SELECT DISTINCT a FROM', 'SELECT DISTINCT a FROM t JOIN u', 'SELECT DISTINCT count(a) x, max(b) y FROM t',
  'SELECT DISTINCT CASE WHEN a THEN 1 END FROM t', 'SELECT DISTINCT IF(a,1,0) FROM t',
  'SELECT DISTINCT CAST(a AS CHAR) FROM t', 'SELECT DISTINCT a FROM t LIMIT 1, 2',
  'SELECT DISTINCT constructor.a FROM t', 'SELECT DISTINCT a FROM t constructor',
  'SELECT DISTINCT a FROM t WHERE a IN (1,2)', 'SELECT DISTINCT a FROM t, t', 'SELECT DISTINCT a FROM db.t AS x',
  // DROP TABLE valid forms
  'DROP TABLE t', 'drop table t', 'Drop Table t', 'DROP TABLE t;', 'DROP TABLE  t', 'DROP\nTABLE\nt',
  'DROP TABLE `t`', 'DROP TABLE `db`.`t`', 'DROP TABLE db.t', 'DROP TABLE db.t, u', 'DROP TABLE t, u, v',
  'DROP TABLE t,u', 'DROP TABLE `t`   ,  `u` ', 'DROP TABLE t,t', 'DROP TABLE t, db.t', 'DROP TABLE `t b`',
  'DROP TABLE `select`', 'DROP TABLE `from`', 'DROP TABLE _1', 'DROP TABLE t$x', 'DROP TABLE iffy',
  'DROP TABLE if', 'DROP TABLE IF', 'DROP TABLE IF EXISTS IF', 'DROP TABLE db.select', 'DROP TABLE t u',
  'DROP TABLE t AS u', 'DROP TABLE `t` u', 'DROP TABLE t `u`', 'DROP TABLE t, u v',
  'DROP TABLE IF EXISTS t', 'drop table if exists t', 'DROP TABLE IF EXISTS db.t, u', 'DROP TABLE IF  EXISTS t',
  'DROP TABLE IF /*c*/ EXISTS t', 'DROP TABLE IF EXISTS /*c*/ t', 'DROP TABLE t /*x*/', 'DROP TABLE t -- c',
  'DROP TABLE t # c', 'DROP TABLE IF EXISTS `t`', 'DROP TABLE IF EXISTS `a`.`b`, `c`.`d`',
  'DROP TEMPORARY TABLE t', 'DROP TEMPORARY TABLE IF EXISTS a.b, c.d', 'drop temporary table t',
  'DROP TABLE t RESTRICT', 'DROP TABLE t cascade', 'DROP TABLE t CASCADE', 'DROP TABLE t restrict',
  'DROP TABLE IF EXISTS t RESTRICT', 'DROP TABLE t, u RESTRICT', 'DROP TEMPORARY TABLE t RESTRICT',
  'DROP TABLE t\n', 'DROP TABLE t \t', 'DROP TABLE t u RESTRICT', 'DROP TABLE t AS u RESTRICT',
  // DROP TABLE near-misses: Peggy throws or gives a different shape, so the fast path must decline
  'DROP TABLE', 'DROP', 'DROP TABLE ', 'DROP TABLE t,', 'DROP TABLE ,t', 'DROP TABLE t,,u', 'DROP TABLE t.',
  'DROP TABLE .t', 'DROP TABLE a.b.c', 'DROP TABLE a.b.c, d', 'DROP TABLE ifexists', 'DROP TABLE ifexists t',
  'DROP TABLE ifexistsfoo', 'DROP TABLE IF EXISTSt', 'DROP TABLE IF EXISTSX', 'DROP TABLE IF EXISTS',
  'DROP TABLE IF EXISTS;', 'DROP TABLE IF', 'DROP TABLE IF t', 'DROP TABLE EXISTS t', 'DROP TABLE if exists',
  'DROP TABLE t RESTRICT x', 'DROP TABLE t RESTRICT CASCADE', 'DROP TABLE t cascade cascade',
  'DROP TABLE t cascade, u', 'DROP TABLE t CASCADE;', 'DROP TABLE t;;', 'DROP TABLE t; DROP TABLE u',
  'DROP TABLE t x y', 'DROP TABLE t 1', 'DROP TABLE t ()', 'DROP TABLE t.u.v', 'DROP TABLE `t',
  'DROP TABLE "t"', 'DROP TABLE t "u"', 'DROP TABLE 1', 'DROP TABLE ?', 'DROP TABLE @v', 'DROP TABLE (t)',
  'DROP TABLE t JOIN u', 'DROP TABLE t, JOIN u', 'DROP TABLE t UNION SELECT 1', 'DROP TABLE t PARTITION (p)',
  'DROP TABLE t USE INDEX (i)', 'DROP TABLE t where', 'DROP TABLE where', 'DROP TABLE select', 'DROP TABLE dual',
  'DROP TABLE t, dual', 'DROP TABLE from', 'DROP TABLE t from', 'DROP TABLE t.constructor',
  'DROP TABLE constructor', 'DROP TABLE toString.x', 'DROP TABLE x, constructor', 'DROP TABLE x, `constructor`',
  'DROP TABLE t FOR UPDATE', 'DROP TABLE t INTO @v', 'DROP TABLE t -- c\n, u',
  'DROP TABLE t,\nu', 'DROP TABLE `t`.`u`.`v`',
  // Other DROP kinds and variants: must decline
  'DROP INDEX i ON t', 'DROP VIEW v', 'DROP VIEW IF EXISTS v', 'DROP DATABASE d', 'DROP SCHEMA s',
  'DROP TRIGGER tr', 'DROP PROCEDURE p', 'DROP FUNCTION f', 'DROP USER u', 'DROP EVENT e', 'DROP SERVER s',
  'DROP TABLESPACE ts', 'DROP RESOURCE GROUP g', 'DROP ROLE r', 'DROP LOGFILE GROUP g', 'DROP SPATIAL REFERENCE SYSTEM 1',
  'DROP TEMPORARY t', 'DROP TEMPORARY', 'DROP TEMPORARY TABLES t', 'DROP TABLES t', 'DROP t',
  'DROP TABLE t INDEX', 'DROP VIEW', 'DROP DATABASE', 'DROP', 'DROP  ', 'DROPTABLE t', 'DROP\tTABLE\tt',
  // Statement-kind boundary: keyword prefixes that are not DROP or SELECT
  'DROPS', 'DROPTABLE t', 'DROP_TABLE t', 'drops table t', 'SELECTX a FROM t', 'SELECTED',
  '(SELECT a FROM t)', ' DROP TABLE t', '\n\tDROP TABLE t', '  SELECT DISTINCT a FROM t  ',
  'DROP TABLE t /* unterminated', 'DROP TABLE t \'x', 'SELECT DISTINCT \'a', 'DROP TABLE `t\n',
]

// Generated inputs: deterministic statements over the quantifier and DROP productions.
function generate(count: number): string[] {
  let state = 20260415
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t', ' /* c */ ', ' -- c\n', '\r\n'])
  const names = ['t', 'u', 'x1', 'from', 'select', 'count', 'Total', 'mod', '`t`', '`b c`', '`select`', 'a', 'if', 'ifexists', 'dual', 'constructor']
  const dbs = ['d', 'db', '`db1`', '`my db`', 'select', 'if']
  const aliases = ['', ' x', ' `y`', ' AS z', ' AS `w`', ' AS from', ' AS constructor', ' mod', ' u', ' AS select']
  const cols = ['a', 'b', 't.a', 'x.a', 'db.t.a', '*', 't.*', '1', "'s'", 'COUNT(*)', 'a + 1']
  const tails = ['', '', '', ' RESTRICT', ' CASCADE', ' restrict', ' cascade', ';', ' RESTRICT CASCADE', ' x', ' /*t*/', ' -- t\n']
  const out = new Set<string>()
  while (out.size < count) {
    const quant = pick(['', '', kw('DISTINCT'), kw('DISTINCTROW'), kw('ALL')])
    const join = pick([',', ', ', ',\n'])
    if (rng() < 0.5) {
      // SELECT with a quantifier, a small projection list, and a FROM list
      const colCount = 1 + Math.floor(rng() * 3)
      const items: string[] = []
      for (let idx = 0; idx < colCount; idx += 1) items.push(pick(cols))
      const tableCount = 1 + Math.floor(rng() * 2)
      const tables: string[] = []
      for (let idx = 0; idx < tableCount; idx += 1) {
        const dotted = rng() < 0.3 ? `${pick(dbs)}.` : ''
        tables.push(`${dotted}${pick(names)}${pick(aliases)}`)
      }
      const sel = `${kw('SELECT')}${ws()}${quant ? quant + ws() : ''}${items.join(join)}`
      const from = rng() < 0.9 ? `${ws()}${kw('FROM')}${ws()}${tables.join(join)}` : ''
      out.add(`${sel}${from}${pick(tails)}`)
    } else {
      // DROP TABLE with optional TEMPORARY, IF EXISTS, a name list, and an optional suffix
      const temp = rng() < 0.2 ? `${kw('TEMPORARY')}${ws()}` : ''
      const ifExists = rng() < 0.4 ? `${kw('IF')}${ws()}${kw('EXISTS')}${ws()}` : ''
      const nameCount = rng() < 0.05 ? 0 : 1 + Math.floor(rng() * 3)
      const list: string[] = []
      for (let idx = 0; idx < nameCount; idx += 1) {
        const dotted = rng() < 0.3 ? `${pick(dbs)}.` : ''
        const alias = rng() < 0.1 ? pick(aliases) : ''
        list.push(`${dotted}${pick(names)}${alias}`)
      }
      const name = list.join(join)
      const drop = `${kw('DROP')}${ws()}${temp}${kw('TABLE')}${ws()}${ifExists}${name}`
      out.add(`${drop}${pick(tails)}`)
    }
  }
  return [...out]
}

const GENERATED = generate(3000)
export const inputs = [...new Set([...FIXED, ...GENERATED])]
if (import.meta.main) {

let handled = 0
let handledDrop = 0
let handledSelect = 0
let fellBack = 0
for (const sql of inputs) {
  const messages = [...checkInput(sql), ...checkSequence(sql), ...checkMutation(sql)]
  const fast = tryFast(sql, candOpts) as any
  if (fast === UNSUPPORTED) {
    fellBack += 1
  } else {
    handled += 1
    if (fast.ast?.type === 'drop') handledDrop += 1
    else handledSelect += 1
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
  const file = path.join(OUT.dir(), `b3-${String(regressionIndex).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({ sql, messages: failures.find((f) => f.sql === sql)?.messages }, null, 2)}\n`)
}

console.log(`inputs:              ${inputs.length} (fixed ${FIXED.length}, generated ${GENERATED.length})`)
console.log(`handled:             ${handled} (select ${handledSelect}, drop ${handledDrop})`)
console.log(`fell back:           ${fellBack}`)
console.log(`guard violations:    ${guardViolations}`)
console.log(`failing inputs:      ${failures.length}`)
for (const f of failures.slice(0, 20)) {
  console.log(`  ${JSON.stringify(f.sql)}`)
  for (const m of f.messages) console.log(`    ${m}`)
}
process.exit(failures.length > 0 || guardViolations > 0 ? 1 : 0)
}
