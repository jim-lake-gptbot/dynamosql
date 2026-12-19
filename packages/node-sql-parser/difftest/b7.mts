import { projectReference } from './nested-projection.mts'
// Differential check for increment B7 of the MySQL fast path: CREATE [TEMPORARY] TABLE
// [IF NOT EXISTS] [db.]tbl [AS] SELECT ...
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isCreateTable, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b6.
// Minimized mismatches are written to bench-results/mismatches/b7-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b7.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isCreateTable } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b7')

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
  if (!eachAst(fast.ast).every(isCreateTable)) {
    if (isCreateTable(peggyValue.ast)) {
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

// Fixed cases. Valid CTAS forms, then near misses and declines.
const FIXED: string[] = [
  // Valid forms: with and without AS, TEMPORARY, IF NOT EXISTS, db-qualified names, backticks
  'CREATE TABLE t2 AS SELECT a FROM t1', 'CREATE TABLE t2 SELECT a FROM t1', 'create table t2 as select a from t1',
  'Create Table T2 As Select A From T1', 'CREATE TEMPORARY TABLE t2 AS SELECT a FROM t1', 'CREATE TEMPORARY TABLE t2 SELECT a FROM t1',
  'create temporary table t2 select a from t1', 'CREATE TABLE IF NOT EXISTS t2 AS SELECT a FROM t1', 'CREATE TABLE IF NOT EXISTS t2 SELECT a FROM t1',
  'create table if not exists t2 select a from t1', 'CREATE TEMPORARY TABLE IF NOT EXISTS t2 AS SELECT a FROM t1',
  'CREATE TABLE db1.t2 AS SELECT a FROM t1', 'CREATE TABLE `db1`.`t2` AS SELECT a FROM t1', 'CREATE TABLE `t2` AS SELECT a FROM `t1`',
  'CREATE TABLE `my t2` AS SELECT `my a` FROM `my t1`', 'CREATE TABLE `a``b` AS SELECT a FROM t1', 'CREATE TABLE t2 AS SELECT * FROM t1',
  'CREATE TABLE t2 AS SELECT a AS x, b y FROM t1', 'CREATE TABLE t2 AS SELECT a FROM t1 AS q', 'CREATE TABLE t2 AS SELECT q.a FROM t1 q',
  'CREATE TABLE t2 AS SELECT t1.a FROM t1', 'CREATE TABLE t2 AS SELECT t2.a FROM t1', 'CREATE TABLE t AS SELECT t.a FROM t1',
  'CREATE TABLE x AS SELECT x.a FROM t1 AS x', 'CREATE TABLE t AS SELECT a FROM t', 'CREATE TABLE t2 AS SELECT 1',
  'CREATE TABLE t2 AS SELECT \'s\', NULL, TRUE FROM t1', 'CREATE TABLE t2 AS SELECT COUNT(*) FROM t1',
  // Inner select clauses
  'CREATE TABLE t2 AS SELECT a FROM t1 WHERE a > 1', 'CREATE TABLE t2 AS SELECT a FROM t1 WHERE a > 1 AND b = \'q\'',
  'CREATE TABLE t2 AS SELECT a FROM t1 GROUP BY a', 'CREATE TABLE t2 AS SELECT a FROM t1 ORDER BY a DESC LIMIT 2',
  'CREATE TABLE t2 AS SELECT DISTINCT a FROM t1', 'CREATE TABLE t2 AS SELECT a FROM t1 LIMIT 1, 2',
  'CREATE TABLE t2 AS SELECT a FROM t1 INNER JOIN t3 ON t1.id = t3.id', 'CREATE TABLE t2 AS SELECT a FROM t1 LEFT JOIN t3 ON t1.id = t3.id',
  'CREATE TABLE t2 AS SELECT x.a, y.b FROM t1 AS x INNER JOIN t3 AS y ON x.id = y.id WHERE x.a = 1',
  'CREATE TABLE t2 AS SELECT a FROM (SELECT b AS a FROM t1) d', 'CREATE TABLE t2 AS SELECT d.a FROM (SELECT b AS a FROM t1) d',
  'CREATE TABLE t2 AS SELECT a FROM t1 GROUP BY a HAVING COUNT(*) > 1',
  // Create name that equals a select table or qualifier
  'CREATE TABLE t1 AS SELECT a FROM t1', 'CREATE TABLE t1 AS SELECT t1.a FROM t1', 'CREATE TABLE d.t1 AS SELECT a FROM d.t1',
  // Non-reserved words used as names
  'CREATE TABLE if AS SELECT a FROM t1', 'CREATE TABLE TEMPORARY AS SELECT a FROM t1', 'CREATE TABLE t2 AS SELECT a FROM t1 AS temporary',
  // Names with a colon: tableList entries are split on '::', so check against Peggy
  'CREATE TABLE `a:b` AS SELECT a FROM t1', 'CREATE TABLE `a::b` AS SELECT a FROM t1', 'CREATE TABLE t2 AS SELECT a FROM `x:y`',
  // Comments and whitespace
  'CREATE /* c */ TABLE t2 AS SELECT a FROM t1', 'CREATE TABLE t2 /* c */ AS SELECT a FROM t1', 'CREATE TABLE t2 AS /* c */ SELECT a FROM t1',
  'CREATE TABLE t2 AS SELECT a FROM t1 /* c */', 'CREATE TABLE t2 AS SELECT a FROM t1 -- c\n', 'CREATE\tTABLE\nt2\r\nAS\nSELECT a FROM t1',
  'CREATE TABLE t2 AS SELECT a FROM t1 ', '  CREATE TABLE t2 AS SELECT a FROM t1',
  // Near misses: Peggy rejects these or takes a shape the fast path does not handle, so the fast path must decline
  'CREATE TABLE t2', 'CREATE TABLE t2 AS', 'CREATE TABLE t2 AS SELECT', 'CREATE TABLE t2 AS SELECT a FROM t1;',
  'CREATE TABLE t2 AS SELECT a FROM t1; SELECT 1', 'CREATE TABLE t2 AS (SELECT a FROM t1)', 'CREATE TABLE t2 AS SELECT a FROM t1 extra',
  'CREATE TABLE t2 AS SELECT a FROM t1 WHERE', 'CREATE TABLE t2 AS SELECT a FROM t1 FOR UPDATE', 'CREATE TABLE t2 AS SELECT a FROM t1 INTO @v',
  'CREATE TABLE t2 AS SELECT a FROM t1 UNION SELECT a FROM t3', 'CREATE TABLE t2 AS SELECT a FROM t1 WHERE a IN (SELECT 1 FROM t3)',
  'CREATE TABLE t2 AS SELECT a FROM (SELECT a FROM t1 UNION SELECT a FROM t3) d', 'CREATE TABLE t2 AS SELECT a FROM t1 WHERE a = ?',
  'CREATE TABLE IF NOT EXISTSt AS SELECT a FROM t1', 'CREATE TABLE IFNOTEXISTS t AS SELECT a FROM t1', 'CREATE TABLE IF NOT t AS SELECT a FROM t1',
  'CREATE TABLE IF t AS SELECT a FROM t1', 'CREATE TABLE IF NOT EXISTS AS SELECT a FROM t1', 'CREATE TABLE IF NOT EXISTS',
  'CREATE TEMPORARY t2 AS SELECT a FROM t1', 'CREATE TEMPORARY TABLE AS SELECT a FROM t1', 'CREATE TABLE AS SELECT a FROM t1',
  'CREATE TABLE select AS SELECT a FROM t1', 'CREATE TABLE from AS SELECT a FROM t1', 'CREATE TABLE t2 AS select AS SELECT a FROM t1',
  'CREATE TABLE t2 AS SELECT a FROM t1 AS', 'CREATE TABLE db. AS SELECT a FROM t1', 'CREATE TABLE .t2 AS SELECT a FROM t1',
  'CREATE TABLE db.db.t2 AS SELECT a FROM t1', 'CREATE TABLE t2 t3 AS SELECT a FROM t1', 'CREATE TABLE t2 AS AS SELECT a FROM t1',
  'CREATE TABLE t2 (a INT) AS SELECT a FROM t1', 'CREATE TABLE t2 (a INT)', 'CREATE TABLE t2 LIKE t1', 'CREATE TABLE t2 AS SELECT a FROM t1 ENGINE=InnoDB',
  'CREATE TABLE t2 AS SELECT a FROM t1 IGNORE', 'CREATE TABLE t2 AS SELECT a FROM t1 REPLACE', 'CREATE TABLE t2 AS SELECT a FROM t1 PARTITION BY HASH(a)',
  'CREATE INDEX i ON t2 (a)', 'CREATE DATABASE d', 'CREATE VIEW v AS SELECT a FROM t1', 'CREATE TABLE t2 AS SELECT a FROM t1 WHERE a = 1 ;;',
  'CREATE TABLE t2 AS SELECT a FROM t1 AS x y', 'CREATE TABLE t2 AS SELECT a FROM t1, t3 AS', 'CREATE TABLE t2 AS SELECT a FROM t1 x,',
  'CREATE TABLE t2 AS SELECT a FROM t1 LIMIT', 'CREATE TABLE t2 AS SELECT a FROM t1 ORDER BY', 'CREATE TABLE t2 AS SELECT a FROM ((SELECT a FROM t1)) d',
  'CREATE TABLE t2 AS SELECT a FROM t1 WHERE a = \'unterminated', 'CREATE TABLE t2 AS SELECT a FROM t1 WHERE a = `unterminated',
  'CREATE TABLE t2 AS SELECT a FROM t1 WHERE constructor.a = 1',
  // Parenthesized select: Peggy keeps the plain node and adds parentheses_symbol last
  'CREATE TABLE t2 AS (SELECT a FROM t1)', 'CREATE TABLE t2 (SELECT a FROM t1)', 'create table t2 as ( select a from t1 )',
  'CREATE TEMPORARY TABLE IF NOT EXISTS db1.`t2` AS (SELECT `a` FROM `t1` AS q JOIN t3 ON 1)', 'CREATE TABLE t2 AS (SELECT * FROM t1)',
  'CREATE TABLE t2 AS (SELECT a FROM t1 WHERE a = 1 GROUP BY a HAVING COUNT(*) > 1)', 'CREATE TABLE t2 AS (SELECT DISTINCT q.a FROM t1 q)',
  'CREATE TABLE t2 AS (SELECT a FROM (SELECT b AS a FROM t1) d)', 'CREATE TABLE t2 AS (SELECT 1)', 'CREATE TABLE t2 (SELECT a FROM t1 x, t3 y)',
  'CREATE TABLE t2 AS (SELECT a FROM t1)/*c*/', 'CREATE TABLE t2 AS (/*c*/SELECT a FROM t1/*d*/)', 'CREATE TABLE t2 AS (SELECT a FROM t1) ',
  'CREATE TABLE t2 AS (SELECT a FROM t1 WHERE a IN (SELECT 1 FROM t3))', 'CREATE TABLE t2 AS (SELECT a FROM t1 LIMIT 1, 2)',
  // Parenthesized near misses: a clause or set operation after `)`, nested parentheses, a column list, a missing `)`
  'CREATE TABLE t2 AS (SELECT a FROM t1) ORDER BY a', 'CREATE TABLE t2 AS (SELECT a FROM t1) LIMIT 2', 'CREATE TABLE t2 AS (SELECT a FROM t1) FOR UPDATE',
  'CREATE TABLE t2 AS (SELECT a FROM t1) UNION (SELECT a FROM t3)', 'CREATE TABLE t2 (SELECT a FROM t1) UNION SELECT a FROM t3',
  'CREATE TABLE t2 AS ((SELECT a FROM t1))', 'CREATE TABLE t2 ((SELECT a FROM t1))', 'CREATE TABLE t2 AS (SELECT a FROM t1',
  'CREATE TABLE t2 AS (SELECT a FROM t1 WHERE a = 1', 'CREATE TABLE t2 AS (SELECT a FROM t1) x', 'CREATE TABLE t2 AS (SELECT a FROM t1);',
  'CREATE TABLE t2 AS (SELECT a FROM t1 AS)', 'CREATE TABLE t2 AS (SELECT a FROM t1 WHERE)', 'CREATE TABLE t2 AS (SELECT a FROM t1) (SELECT 1)',
  'CREATE TABLE t2 AS (SELECT a FROM t1 ORDER BY a LIMIT 2) LIMIT 1', 'CREATE TABLE t2 AS (SELECT a FROM t1 FOR UPDATE) FOR UPDATE',
  'CREATE TABLE t2 AS (SELECT a FROM t1 UNION SELECT a FROM t3)', 'CREATE TABLE t2 AS ( )', 'CREATE TABLE t2 AS ()', 'CREATE TABLE t2 ()',
  'CREATE TABLE t2 (a INT)', 'CREATE TABLE t2 (a INT) AS (SELECT 1)', 'CREATE TABLE t2 (a INT, b INT)', 'CREATE TABLE t2 (a INT) SELECT 1',
  'CREATE TABLE t2 (a) AS (SELECT 1)', 'CREATE TABLE t2 (SELECT a FROM t1, t3)', 'CREATE TABLE t2 (SELECT a FROM t1) PARTITION BY HASH(a)',
  'CREATE TABLE t2 (SELECT a FROM t1) IGNORE', 'CREATE TABLE t2 AS (SELECT a FROM t1) ENGINE=InnoDB', 'CREATE TABLE t2 AS (SELECT a FROM t1 INTO @v)',
  'CREATE TABLE t2 AS (SELECT a FROM (SELECT a FROM t1 AS q) d)', 'CREATE TABLE t2 AS (SELECT a FROM t1 AS q, t3)',
  'CREATE TABLE t2 AS (SELECT * FROM t1 ORDER BY a)', 'CREATE TABLE t2 AS (FROM t1)', 'CREATE TABLE t2 AS (SELECT SQL_NO_CACHE a FROM t1)',
  'CREATE TABLE t2 AS (SELECT a FROM t1 WHERE a = \'unterminated)',
]

// Generated inputs: CTAS over a simple, joined or derived-table select, with casing, optional
// clauses, names, comments and punctuation near misses.
function generate(count: number): string[] {
  let state = 20260419
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t', '\r\n'])
  const names = ['t', 't2', 'a', 'x1', 'from', 'select', 'dual', 'constructor', '`t`', '`my t`', '`a``b`', 'temporary', 'if']
  const dbs = ['d', 'db1', '`db 1`', 'select']
  const aliases = ['x', 'y', 'from', 'select', '`al`', '`a b`', 't1', 'where', 'constructor']
  const cols = ['a', 'b', 'x.a', 't.a', '`c d`', 'select', 'constructor', 'count(*)', '\'s\'', '1']
  const tails = ['', '', '', '', ' ', ' /*t*/', ' -- t\n', ';', '\n', ' x', ' WHERE 1', ' ORDER BY b', ' GROUP BY b',
    ' LIMIT 1', ' , u', ' JOIN u ON 1', ' FOR UPDATE', ' UNION SELECT 1', ' extra']
  const out = new Set<string>()
  while (out.size < count) {
    const prefix = `${kw('CREATE')}${ws()}${rng() < 0.25 ? `${kw('TEMPORARY')}${ws()}` : ''}${kw('TABLE')}`
    const ifPart = rng() < 0.25 ? `${ws()}${kw('IF')}${ws()}${kw('NOT')}${ws()}${kw('EXISTS')}` : ''
    const nameText = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(names)}`
    const asPart = rng() < 0.6 ? `${ws()}${kw('AS')}` : ''
    const selectBody = rng() < 0.5
      ? `${kw('SELECT')}${ws()}${pick(cols)}${ws()}${kw('FROM')}${ws()}${pick(names)}${rng() < 0.3 ? ` ${kw('WHERE')} ${pick(['a', 'x.a'])} = ${pick(['1', '\'s\'', 'NULL', '?'])}` : ''}`
      : rng() < 0.5
        ? `${kw('SELECT')} ${pick(['a', 'x.a'])} ${kw('FROM')} ${pick(names)} ${kw('AS')} ${pick(aliases)} ${kw('INNER')} ${kw('JOIN')} ${pick(names)} ${kw('ON')} 1`
        : `${kw('SELECT')} ${pick(['a', 'd.a'])} ${kw('FROM')} (${kw('SELECT')} ${pick(['a', 'b'])} ${kw('FROM')} ${pick(names)}) ${pick(aliases)}`
    // Parenthesized form: the select sits inside one pair of parentheses with optional spaces.
    const parenBody = rng() < 0.5 ? `(${ws()}${selectBody}${ws()})` : `(${selectBody})`
    const body = rng() < 0.25 ? parenBody : selectBody
    out.add(`${prefix}${ifPart}${ws()}${nameText}${asPart}${ws()}${body}${pick(tails)}`)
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
  const file = path.join(OUT.dir(), `b7-${String(regressionIndex).padStart(3, '0')}.json`)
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
