import { projectReference } from './nested-projection.mts'
// Differential check for increment B23 of the MySQL fast path: ordinary function calls to the
// names added to SIMPLE_FUNCTIONS in this increment (113 names: math, string, date, JSON, regexp
// and miscellaneous functions). Same checks as b13.mts: a handled result must
// deep-equal Peggy (keys, order and undefined preserved), Peggy rejections must decline, handled
// results pass the shape guards, and the success, failure, sequence and mutation checks pass.
// Minimized mismatches are written to bench-results/mismatches/b23-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b23.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b23')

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

// Fixed cases: valid forms and near misses for the added names.
const FIXED: string[] = [
  'SELECT ABS(a) FROM t',
  'SELECT acos(0.5), ASIN(a), atan2(a, 2) FROM t',
  'SELECT ASCII(\'a\'), BIN(a), CHARSET(a), CHAR_LENGTH(a) FROM t',
  'SELECT CHAR(65, 66), CHAR(65) FROM t',
  'SELECT COALESCE(a, b, 0) FROM t',
  'SELECT CONVERT_TZ(a, \'+00:00\', \'+01:00\') FROM t',
  'SELECT CURDATE() FROM t',
  'SELECT CURTIME(), NOW() FROM t',
  'SELECT DATABASE(), USER(), VERSION() FROM t',
  'SELECT DATE(a) FROM t',
  'SELECT DATEDIFF(a, b) FROM t',
  'SELECT DATE_FORMAT(a, \'%Y\') FROM t',
  'SELECT DAY(a), MONTH(a), YEAR(a), HOUR(a), MINUTE(a), SECOND(a) FROM t',
  'SELECT DAYNAME(a), DAYOFMONTH(a), DAYOFWEEK(a), DAYOFYEAR(a) FROM t',
  'SELECT FIELD(a, 1, 2, 3) FROM t',
  'SELECT FORMAT(a, 2) FROM t',
  'SELECT FROM_DAYS(a), TO_DAYS(a), LAST_DAY(a) FROM t',
  'SELECT INET_ATON(\'10.0.0.1\'), ISNULL(a) FROM t',
  'SELECT INSTR(a, \'x\') FROM t',
  'SELECT JSON_ARRAY_APPEND(a, \'$\', 1) FROM t',
  'SELECT JSON_CONTAINS(a, \'1\'), JSON_CONTAINS_PATH(a, \'one\', \'$.x\') FROM t',
  'SELECT JSON_KEYS(a), JSON_LENGTH(a), JSON_DEPTH(a), JSON_TYPE(a) FROM t',
  'SELECT JSON_OBJECT(\'k\', a), JSON_QUOTE(a), JSON_UNQUOTE(a) FROM t',
  'SELECT JSON_SET(a, \'$.x\', 1), JSON_REMOVE(a, \'$.x\') FROM t',
  'SELECT JSON_MERGE_PATCH(a, b), JSON_MERGE_PRESERVE(a, b) FROM t',
  'SELECT JSON_SEARCH(a, \'one\', \'x\') FROM t',
  'SELECT JSON_VALID(a), JSON_PRETTY(a), JSON_OVERLAPS(a, b) FROM t',
  'SELECT LAST_INSERT_ID(), CONNECTION_ID(), FOUND_ROWS(), ROW_COUNT() FROM t',
  'SELECT LCASE(a), UCASE(a), LTRIM(a), RTRIM(a), REVERSE(a) FROM t',
  'SELECT LOCATE(\'x\', a), LOCATE(\'x\', a, 2) FROM t',
  'SELECT LOG(a), LOG(2, a), LOG2(a), LOG10(a), LN(a) FROM t',
  'SELECT LPAD(a, 5, \'x\'), RPAD(a, 5, \'x\') FROM t',
  'SELECT MAKEDATE(2020, 1), MD5(a), SHA1(a), SHA2(a, 256) FROM t',
  'SELECT OCT(a), ORD(a), PI(), RADIANS(a), DEGREES(a) FROM t',
  'SELECT POW(a, 2), RAND(), RAND(1), SIN(a), COS(a), TAN(a), COT(a) FROM t',
  'SELECT QUARTER(a), SEC_TO_TIME(a), TIME_TO_SEC(a), WEEK(a) FROM t',
  'SELECT REGEXP_INSTR(a, \'x\'), REGEXP_LIKE(a, \'x\'), REGEXP_REPLACE(a, \'x\', \'y\') FROM t',
  'SELECT REGEXP_SUBSTR(a, \'x\'), REPLACE(a, \'x\', \'y\'), RIGHT(a, 2) FROM t',
  'SELECT SHA2(a, 512), SLEEP(0), SPACE(a), STRCMP(a, b) FROM t',
  'SELECT STR_TO_DATE(a, \'%Y\'), TIME_FORMAT(a, \'%H\'), TRUNCATE(a, 2) FROM t',
  'SELECT UNHEX(a), UNIX_TIMESTAMP(a), UUID(), CRC32(a), CONV(a, 10, 16), INET_ATON(a) FROM t',
  'SELECT ELT(1, a, b), EXP(a), ACOS(a), ATAN(a), ASCII(a) FROM t',
  'SELECT a FROM t WHERE DATE(a) = \'2020-01-01\' AND NOW() > a',
  'SELECT a FROM t WHERE JSON_CONTAINS(a, \'1\') AND LOCATE(\'x\', b) > 0',
  'SELECT a FROM t ORDER BY MONTH(a), DAY(a) DESC',
  'SELECT a FROM t GROUP BY YEAR(a), MONTH(a) HAVING COUNT(*) > 1',
  'SELECT a FROM t ORDER BY REVERSE(a) LIMIT 1',
  'SELECT a.id FROM a JOIN b ON LOCATE(a.x, b.y) = a.id',
  'SELECT x.b FROM a, (SELECT LPAD(b, 3, \'0\') AS b FROM u) x',
  'CREATE TABLE t_x AS SELECT DATE_FORMAT(a, \'%Y\') AS y, JSON_KEYS(b) AS k FROM t',
  'INSERT INTO t (c) VALUES (UPPER(\'a\')), (DAYOFWEEK(NOW()))',
  'UPDATE t SET c = JSON_SET(c, \'$.x\', 1) WHERE LOCATE(\'x\', c) > 0',
  'DELETE FROM t WHERE DATEDIFF(a, b) > 0',
  'SELECT HEX(POW(a, 2)), SIGN(LOG(a)) FROM t',
  'SELECT REPLACE(REPLACE(a, \'x\', \'y\'), \'z\', \'w\') FROM t',
  'SELECT CHAR(65 USING utf8mb4) FROM t',
  // Near misses: the fast path must decline or match Peggy exactly.
  'SELECT POW (a, 2) FROM t',
  'SELECT LOCATE (\'x\', a) FROM t',
  'SELECT DATE (a) FROM t',
  'SELECT NOW () FROM t',
  'SELECT JSON_SET(a, \'$.x\', 1,) FROM t',
  'SELECT REPLACE(a, \'x\',) FROM t',
  'SELECT LPAD(a, 5, \'x\' FROM t',
  'SELECT NOW() OVER () FROM t',
  'SELECT RAND() COLLATE utf8mb4_bin FROM t',
  'SELECT DAY(a) OVER (PARTITION BY b) FROM t',
  'SELECT DATE_FORMAT(a) FROM t WHERE',
  'SELECT YEAR(a) FROM t;',
  'SELECT YEAR FROM t',
  'SELECT a FROM t WHERE NOW = 1',
  'SELECT CURDATE FROM t',
  'SELECT TRIM(a) FROM t',
  'SELECT TRIM(BOTH \'x\' FROM a) FROM t',
  'SELECT POSITION(\'x\' IN a) FROM t',
  'SELECT CONVERT(a, CHAR) FROM t',
  'SELECT CONVERT(a USING utf8mb4) FROM t',
  'SELECT EXTRACT(YEAR FROM a) FROM t',
  'SELECT USER() FROM t',
  'SELECT TIMESTAMPDIFF(DAY, a, b) FROM t',
  'SELECT a FROM t WHERE DATABASE = 1',
  'SELECT x.LOG(1) FROM t',
  'SELECT `LOG`(1) FROM t',
  'SELECT LOG(1, 2, 3, 4) FROM t',
  'SELECT FIELD() FROM t',
  'SELECT CHARSET() AS c, VERSION(), UUID(1) FROM t',
];

// Generated inputs: each added name, with casing, whitespace, arities, nesting and clauses.
// Every name added to SIMPLE_FUNCTIONS in this increment.
const NAMES = [
   'POW', 'UNIX_TIMESTAMP', 'JSON_UNQUOTE', 'JSON_SCHEMA_VALID', 'DATE_FORMAT', 'REGEXP_LIKE', 'LOCATE',
   'JSON_CONTAINS', 'NOW', 'JSON_TYPE', 'REGEXP_REPLACE', 'JSON_LENGTH', 'JSON_REMOVE', 'FIELD', 'RIGHT',
   'JSON_SEARCH', 'JSON_SET', 'JSON_OBJECT', 'LPAD', 'REPLACE', 'REGEXP_SUBSTR', 'TIME_FORMAT', 'CHAR',
   'STRCMP', 'JSON_ARRAY_INSERT', 'BIN', 'LOG', 'JSON_CONTAINS_PATH', 'CHAR_LENGTH', 'RPAD', 'YEAR', 'FORMAT',
   'JSON_KEYS', 'REGEXP_INSTR', 'ACOS', 'JSON_MERGE_PATCH', 'SPACE', 'SLEEP', 'CONVERT_TZ', 'JSON_VALID',
   'DATE', 'ASIN', 'ATAN', 'ATAN2', 'COS', 'COT', 'DEGREES', 'EXP', 'LN', 'LOG2', 'LOG10', 'PI', 'RADIANS',
   'RAND', 'SIN', 'TAN', 'TRUNCATE', 'CRC32', 'CONV', 'OCT', 'UNHEX', 'ORD', 'ASCII', 'INSTR', 'REVERSE',
   'LTRIM', 'RTRIM', 'LCASE', 'UCASE', 'MD5', 'SHA1', 'SHA2', 'CURDATE', 'CURTIME', 'DAY', 'DAYOFMONTH',
   'DAYOFWEEK', 'DAYOFYEAR', 'DAYNAME', 'MONTH', 'MONTHNAME', 'HOUR', 'MINUTE', 'SECOND', 'WEEK', 'QUARTER',
   'LAST_DAY', 'DATEDIFF', 'TO_DAYS', 'FROM_DAYS', 'MAKEDATE', 'STR_TO_DATE', 'SEC_TO_TIME', 'TIME_TO_SEC',
   'JSON_QUOTE', 'JSON_DEPTH', 'JSON_INSERT', 'JSON_REPLACE', 'JSON_ARRAY_APPEND', 'JSON_MERGE_PRESERVE',
   'JSON_PRETTY', 'JSON_OVERLAPS', 'ISNULL', 'ELT', 'INET_ATON', 'UUID', 'VERSION', 'DATABASE',
   'CONNECTION_ID', 'LAST_INSERT_ID', 'FOUND_ROWS', 'ROW_COUNT', 'CHARSET',
]
const ARGS = ['', 'a', 'a, 2', '1', '\'x\'', 'a, \'x\', 3', 'a, b', '-1', 'NULL', '1.5e2', 'a.id',
  'db.t.c', '`c d`', 'JSON_ARRAY(1)', 'HEX(a)', 'a + 1', 'a, 2, 3, 4', 'DATE(a)']
const CLAUSE_TAILS = ['', '', '', ' AS f', ' f', ' /*c*/', ' OVER ()', ' FROM t', ' COLLATE utf8mb4_bin', ' = 1', ' + 1', ' AND a']

function generate(count: number): string[] {
  let state = 20260615
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick(['', ' ', ' ', '  ', '\n', '\t', ' /* x */ '])
  const out = new Set<string>()
  while (out.size < count) {
    const name = pick(NAMES)
    const arg = pick(ARGS)
    const inner = rng() < 0.2 ? `${pick(NAMES)}(${pick(ARGS)})` : arg
    const call = `${kw(name)}${rng() < 0.05 ? ' ' : ''}(${ws()}${inner}${ws()})`
    const select = `${kw('SELECT')}${ws()}${call}${pick(CLAUSE_TAILS)}`
    const from = rng() < 0.6 ? ` ${kw('FROM')} ${pick(['t', 'db.t', '`my t`'])}` : ''
    const where = rng() < 0.3 ? ` ${kw('WHERE')} ${kw(pick(NAMES))}(${pick(ARGS)}) = 1` : ''
    const tail = pick(['', '', '', ' ;', ' LIMIT 1', ' ORDER BY 1', ' GROUP BY 1'])
    out.add(`${select}${from}${where}${tail}`)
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
  const file = path.join(OUT.dir(), `b23-${String(regressionIndex).padStart(3, '0')}.json`)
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
