import { projectReference } from './nested-projection.mts'
// Differential check for increment B2 of the MySQL fast path: FROM clause with plain
// table references (db.tbl, backticks, alias with and without AS), comma lists, the
// tableList and columnList alias rewrite, and the prototype-name decline.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify),
//     with key order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Every handled result must pass isSelect when Peggy's result does, and string-array checks.
//   - Success, failure, success sequences: a handled result must not change after an
//     intervening Peggy failure.
//   - Mutate-then-reparse: the handled result is mutated, then the same input is
//     parsed again and must still equal Peggy.
//   - Corpus harvest: every corpus call with a FROM clause that the fast path handles
//     must match Peggy.
// Minimized mismatches are written to bench-results/mismatches/.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b2.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { recordTypesIssue, typesIssueTotals, writeTypesIssues } from './types-issue.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b2')

const CAND_BUNDLE = await buildFastBundle()
// Full candidate package bundle, the same Parser the release ships (build/mysql.mjs).
const CAND_BUNDLE_PARSER = CANDIDATE_BUILD
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, token?: string | null }) => unknown
  UNSUPPORTED: symbol
}
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): { ast: unknown, tableList: string[], columnList: string[] } } & Record<string, any>
}
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const baseline = orCorrected(new Parser())
assertOrAdapter(new Parser(), { database: 'mysql' })
const candParser = new (await import(pathToFileURL(CAND_BUNDLE_PARSER).href)).Parser() as { parse(sql: string, opts?: unknown): any }
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const peggyParse = (sql: string) => projectReference('parse', baseline.parse(sql, PARSE_OPTS))
const peggyAstify = (sql: string) => projectReference('astify', baseline.astify(sql, PARSE_OPTS))
// The fast path accepts only { includeLocations: false }.
const candOpts = { includeLocations: false }

const { buildCorpusManifest } = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as {
  buildCorpusManifest: () => { inputs: { sql: string }[] }
}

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

// Runs one input and returns a list of failure strings (empty when it passes).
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
  const fastParse = tryFast(sql, candOpts) as any
  const diff = firstDiff(fastParse, peggyValue)
  if (diff) out.push(`parse-mismatch at ${diff}: ${JSON.stringify(sql)}`)
  // Peggy output that fails the guard is a types issue (recorded, not checked).
  if (!recordTypesIssue('b2', sql, peggyValue.ast) && !eachAst(fast.ast).every(isSelect)) out.push(`guard-violation: ${JSON.stringify(sql)}`)
  if (!isStringArray(fast.tableList) || !isStringArray(fast.columnList)) out.push(`list-type: ${JSON.stringify(sql)}`)
  const peggyAst = peggyAstify(sql)
  const fastAst = tryFast(sql, candOpts) as any
  if (fastAst !== UNSUPPORTED) {
    const astDiff = firstDiff(fastAst.ast, peggyAst)
    if (astDiff) out.push(`astify-mismatch at ${astDiff}: ${JSON.stringify(sql)}`)
  }
  return out
}

// Success, failure, success on the candidate's full Parser path. The first call must be handled and
// equal Peggy. Then a Peggy failure on a different input runs, and the same input is parsed again
// through the candidate Parser. The second result must equal the first, and both must equal Peggy.
function checkSequence(sql: string): string[] {
  const failures: string[] = []
  // Only inputs the fast path handles. Other inputs go through Peggy and are covered elsewhere.
  if ((tryFast(sql, candOpts) as unknown) === UNSUPPORTED) return failures
  const first = candParser.parse(sql, PARSE_OPTS)
  if (!sameAsPeggy(first, sql)) failures.push(`sequence-first-differs: ${JSON.stringify(sql)}`)
  try { baseline.parse(`${sql} FROM (`, PARSE_OPTS) } catch { /* expected: Peggy rejects the suffix */ }
  const second = candParser.parse(sql, PARSE_OPTS)
  if (encode(first) !== encode(second)) failures.push(`sequence-changed: ${JSON.stringify(sql)}`)
  return failures
}

// True when the candidate Parser's result for sql equals Peggy's full result. Only called on
// inputs the fast path handles, so a Peggy throw is a mismatch.
function sameAsPeggy(candidate: any, sql: string): boolean {
  let peggy: any
  try { peggy = peggyParse(sql) } catch { return false }
  return encode(candidate) === encode(peggy)
}

// Mutate-then-reparse: mutating a handled result must not affect the next call.
function checkMutation(sql: string): string[] {
  const failures: string[] = []
  const fast = tryFast(sql, candOpts) as any
  if (fast === UNSUPPORTED) return failures
  fast.tableList.push('mutated')
  fast.columnList.push('mutated')
  if (fast.ast && typeof fast.ast === 'object') fast.ast.from = 'mutated'
  const again = tryFast(sql, candOpts) as any
  let peggyValue: any
  try {
    peggyValue = peggyParse(sql)
  } catch {
    return failures
  }
  const diff = firstDiff(again, peggyValue)
  if (diff) failures.push(`reparse-after-mutation at ${diff}: ${JSON.stringify(sql)}`)
  return failures
}

// Fixed cases. Valid FROM forms and near-misses for each production in the B2 scope.
const FIXED: string[] = [
  // Increment 4a: aggregates
  'SELECT COUNT(*) FROM t', 'SELECT count(*) FROM t', 'SELECT COUNT( * ) FROM t', 'SELECT COUNT(*) AS c FROM t',
  'SELECT COUNT(a) FROM t', 'SELECT COUNT(DISTINCT a) FROM t', 'SELECT count(distinct a) FROM t',
  'SELECT COUNT(DISTINCT a, b) FROM t', 'SELECT COUNT(a, b) FROM t', 'SELECT COUNT() FROM t',
  'SELECT COUNT(DISTINCT) FROM t', 'SELECT count(distinct) FROM t', 'SELECT COUNT(*, a) FROM t',
  'SELECT COUNT(a) OVER () FROM t', 'SELECT COUNT(*) OVER (PARTITION BY a) FROM t',
  'SELECT SUM(a), AVG(DISTINCT b) FROM t', 'SELECT sum(distinct a) FROM t', 'SELECT MIN(a) FROM t',
  'SELECT MAX(a+1) FROM t', 'SELECT max(a) FROM t GROUP BY a', 'SELECT AVG(a) FROM t HAVING AVG(a) > 1',
  'SELECT SUM(a) s FROM t', 'SELECT SUM(a) AS `s` FROM t', 'SELECT SUM() FROM t', 'SELECT MIN(a, b) FROM t',
  'SELECT COUNT(a.b) FROM t', 'SELECT COUNT(t.*) FROM t', 'SELECT COUNT(DISTINCT t.a) FROM t',
  'SELECT COUNT(a) FROM t ORDER BY COUNT(a) DESC', 'SELECT SUM(a) + 1 FROM t', 'SELECT -SUM(a) FROM t',
  'SELECT count /* c */ (a) FROM t', 'SELECT COUNT(a) FROM t\nGROUP BY b',
  'SELECT GROUP_CONCAT(a) FROM t', 'SELECT STDDEV(a) FROM t', 'SELECT COUNT(DISTINCT a) x, MAX(b) y FROM t',
  // Increment 4b: CASE, simple and searched
  "SELECT CASE a WHEN 1 THEN 'x' ELSE 'y' END FROM t", "SELECT CASE WHEN a > 1 THEN 'x' END FROM t",
  'SELECT case when a then 1 when b then 2 else 3 end FROM t', 'SELECT CASE a WHEN 1 THEN 2 WHEN 3 THEN 4 END FROM t',
  'SELECT CASE END FROM t', 'SELECT CASE a END FROM t', 'SELECT CASE WHEN a THEN END FROM t',
  'SELECT CASE WHEN a THEN 1 END x FROM t', 'SELECT a end FROM t', 'SELECT CASE WHEN a THEN 1 END CASE FROM t',
  'SELECT CASE WHEN a THEN 1 END CASE', 'SELECT CASE WHEN a, b THEN 1 END FROM t',
  'SELECT CASE WHEN a THEN 1 ELSE 2 ELSE 3 END FROM t', 'SELECT CASE WHEN a > 1 AND b < 2 THEN 1 END FROM t',
  'SELECT CASE WHEN a THEN 1\n  WHEN b THEN 2\n  ELSE 3\nEND FROM t', 'SELECT CASE a + 1 WHEN 2 THEN 3 END FROM t',
  'SELECT (CASE WHEN a THEN 1 END) FROM t', 'SELECT CASE WHEN a THEN CASE WHEN b THEN 1 END END FROM t',
  'SELECT CASE WHEN a THEN 1 END + 1 FROM t', 'SELECT SUM(CASE WHEN a THEN 1 ELSE 0 END) FROM t',
  'SELECT CASE WHEN a IS NULL THEN 1 END FROM t', 'SELECT CASE WHEN THEN 1 END FROM t',
  'SELECT CASE WHEN a THEN 1 END;', 'SELECT CASE WHEN a THEN 1 END FROM t WHERE CASE WHEN b THEN 1 END = 1',
  'SELECT case WHEN a then 1 ELSE 2 end as `x` FROM t',
  // Increment 4c: IF and common functions shaped like ordinary calls
  "SELECT IF(a > 1, 'x', 'y') FROM t", 'SELECT if(a, 1, 2) FROM t', 'SELECT IF(a) FROM t', 'SELECT IF(a, 1) FROM t',
  'SELECT IF( a , 1 , 2 ) FROM t', 'SELECT IF() FROM t', 'SELECT IF(a,) FROM t', 'SELECT IF(a, 1, 2, 3) FROM t',
  'SELECT IFNULL(a, 1) FROM t', 'SELECT COALESCE(a, 1) FROM t', 'SELECT coalesce(a) FROM t', 'SELECT NULLIF(a, 1) FROM t',
  'SELECT COALESCE(a, b, c, 1) FROM t', 'SELECT IF(a > 1 AND b, 1, 0) FROM t', 'SELECT IF(a, 1, 2) x FROM t',
  'SELECT IF(a, 1, 2)+1 FROM t', 'SELECT IF (a, 1, 2) FROM t', 'SELECT IF\n(a, 1, 2) FROM t',
  'SELECT IF(a, COUNT(*), 0) FROM t', 'SELECT IF(a, CASE WHEN b THEN 1 END, 0) FROM t',
  'SELECT ABS(a), ROUND(a, 2), LENGTH(a) FROM t', 'SELECT CONCAT(a, b) FROM t WHERE IF(a, 1, 0)',
  'SELECT IFNULL(a, b) FROM t GROUP BY IFNULL(a, b) ORDER BY IFNULL(a, b) LIMIT 1',
  // Increment 4d: CAST with the narrow target set, and near-misses
  'SELECT CAST(a AS CHAR) FROM t', 'SELECT cast(a as char) FROM t', 'SELECT CAST(a AS date) FROM t',
  'SELECT CAST(a AS DATE) x FROM t', 'SELECT CAST(a AS DATETIME) FROM t', 'SELECT CAST(a AS DECIMAL) FROM t',
  'SELECT CAST(a AS SIGNED) FROM t', 'SELECT CAST(a AS SIGNED INTEGER) FROM t', 'SELECT CAST(a AS unsigned) FROM t',
  'SELECT CAST(a AS UNSIGNED INTEGER) FROM t', 'SELECT CAST( a AS CHAR ) FROM t', 'SELECT CAST(\na\nAS\nCHAR\n) FROM t',
  'SELECT CAST(/* c */ a AS CHAR) FROM t', 'SELECT CAST(a /* c */ AS CHAR) FROM t', 'SELECT CAST(a AS CHAR /* c */) FROM t',
  'SELECT CAST(a AS CHAR(10)) FROM t', 'SELECT CAST(a AS DECIMAL(10,2)) FROM t', 'SELECT CAST(a AS DATETIME(3)) FROM t',
  'SELECT CAST(a AS BINARY) FROM t', 'SELECT CAST(a AS JSON) FROM t', 'SELECT CAST(a AS CHAR CHARACTER SET utf8) FROM t',
  'SELECT CAST(a AS CHAR ARRAY) FROM t', 'SELECT CAST(a CHAR) FROM t', 'SELECT CAST(a) FROM t', 'SELECT CAST(a AS) FROM t',
  'SELECT CAST(a AS CHAR FROM t', 'SELECT CAST(a AS CHAR, 1) FROM t', 'SELECT CAST(a AS CHARX) FROM t',
  'SELECT CAST(a AS CHAR) + 1 FROM t', 'SELECT CAST(a + 1 AS SIGNED) FROM t', 'SELECT CAST(a AS CHAR) = b FROM t',
  'SELECT CAST(a AS CHAR), CAST(b AS DATE) FROM t', 'SELECT CAST(CAST(a AS SIGNED) AS CHAR) FROM t',
  'SELECT CAST(IF(a, 1, 0) AS CHAR) FROM t', 'SELECT CAST(COUNT(*) AS SIGNED) FROM t',
  'SELECT CAST(a AS CHAR) FROM t WHERE CAST(a AS DATE) > \'2020-01-01\' GROUP BY CAST(a AS CHAR) ORDER BY CAST(a AS SIGNED) DESC LIMIT 2',
  'SELECT CAST(a AS CHAR) FROM t WHERE CAST(a AS DATE) > \'2020-01-01\' GROUP BY CAST(a AS CHAR) ORDER BY CAST(a AS SIGNED) DESC LIMIT 2',
  'SELECT CAST(\'2020-01-01\' AS DATE) d', 'SELECT CAST(NULL AS CHAR) FROM t', 'SELECT CAST(TRUE AS SIGNED) FROM t',
  'SELECT CAST(a AS CHAR) FROM t, u', 'SELECT CAST(a AS CHAR) FROM t AS x WHERE 1',
  // Backtick alias after AS (and bare), with near-misses
  'SELECT a AS `x y` FROM t', 'SELECT a AS `x` FROM t', 'SELECT a `x` FROM t', 'SELECT a AS `` FROM t',
  'SELECT a AS `a``b` FROM t', 'SELECT CAST(a AS CHAR) AS `c` FROM t', 'SELECT COUNT(*) AS `n` FROM t',
  'SELECT a AS `select` FROM t', 'SELECT a AS `x` , b `y` FROM t', 'SELECT a AS `x`, b AS y FROM t',
  'SELECT a AS `x` FROM t AS `tt`', 'SELECT a AS `x`', 'SELECT a AS `x` AS y FROM t', 'SELECT a AS ` FROM t',
  // SELECT query options and modifiers decline (Peggy reads them as options)
  'SELECT SQL_NO_CACHE id FROM t', 'SELECT SQL_BUFFER_RESULT id FROM t', 'SELECT SQL_CALC_FOUND_ROWS id FROM t',
  'SELECT HIGH_PRIORITY id FROM t', 'SELECT STRAIGHT_JOIN id FROM t', 'SELECT DISTINCT SQL_NO_CACHE id FROM t',
  'SELECT sql_no_cache id FROM t', 'SELECT SQL_CACHE id FROM t',
  // Increment 3: GROUP BY, HAVING, ORDER BY, LIMIT
  'SELECT a FROM t GROUP BY a', 'SELECT a, b FROM t GROUP BY a, b', 'select a from t group by a',
  'SELECT a FROM t GROUP BY a WITH ROLLUP', 'SELECT a FROM t GROUP BY a with rollup',
  'SELECT a FROM t GROUP BY a WITH  ROLLUP', 'SELECT a FROM t GROUP BY a, b WITH ROLLUP',
  'SELECT a FROM t GROUP BY a WITH ROLLUPX', 'SELECT a FROM t GROUP BY WITH ROLLUP',
  'SELECT a FROM t GROUP BY', 'SELECT a FROM t GROUP BY a,', 'SELECT a FROM t GROUP a',
  'SELECT a FROM t GROUP BY a WITH', 'SELECT a FROM t GROUP BY a WITH CUBE',
  'SELECT a FROM t GROUP BY 1', 'SELECT a FROM t GROUP BY t.a, t.b',
  'SELECT a FROM t GROUP BY a + 1, -b', 'SELECT a FROM t GROUP BY a\n  , b\n  WITH ROLLUP',
  'SELECT a FROM t HAVING a > 1', 'SELECT a FROM t GROUP BY a HAVING count(a) > 1',
  'SELECT a FROM t GROUP BY a HAVING a > 1 AND b < 2', 'SELECT a FROM t HAVING', 'SELECT a FROM t HAVING a > 1, b < 2',
  'SELECT a FROM t GROUP BY a WITH ROLLUP HAVING a > 1', 'SELECT a FROM t HAVING NOT a',
  'SELECT a FROM t ORDER BY a', 'SELECT a FROM t ORDER BY a ASC', 'SELECT a FROM t ORDER BY a DESC',
  'SELECT a FROM t ORDER BY a desc, b ASC', 'SELECT a FROM t ORDER BY a DESC ASC', 'SELECT a FROM t ORDER BY a,',
  'SELECT a FROM t ORDER BY', 'SELECT a FROM t ORDER BY ascending', 'SELECT a FROM t ORDER BY 1 desc',
  'SELECT a FROM t ORDER BY x.y ASC', 'SELECT a FROM t ORDER a', 'SELECT a FROM t ORDER BY a\nDESC',
  'SELECT a FROM t ORDER BY a + 1 DESC, b', 'SELECT a FROM t ORDER BY a COLLATE utf8mb4_bin',
  'SELECT a FROM t LIMIT 5', 'SELECT a FROM t LIMIT 5, 10', 'SELECT a FROM t LIMIT 5 , 10',
  'SELECT a FROM t LIMIT 5 OFFSET 10', 'SELECT a FROM t LIMIT 5 offset 10', 'SELECT a FROM t LIMIT -1',
  'SELECT a FROM t LIMIT +5', 'SELECT a FROM t LIMIT - 1', 'SELECT a FROM t LIMIT 1e3', 'SELECT a FROM t LIMIT 1.5',
  'SELECT a FROM t LIMIT 0x10', 'SELECT a FROM t LIMIT ?', 'SELECT a FROM t LIMIT 5,', 'SELECT a FROM t LIMIT',
  'SELECT a FROM t LIMIT 5 OFFSET', 'SELECT a FROM t LIMIT 1 2', 'SELECT a FROM t LIMIT 5,10 OFFSET 3',
  'SELECT a FROM t LIMIT 5 FOR UPDATE', 'SELECT a FROM t LIMIT 5 limit 3',
  'SELECT a FROM t WHERE a = 1 GROUP BY a HAVING a > 1 ORDER BY a DESC LIMIT 5, 10',
  'SELECT a FROM t\nWHERE a > 1\nGROUP BY a\nHAVING count(a) > 1\nORDER BY a DESC\nLIMIT 10 OFFSET 5',
  'SELECT a FROM t GROUP BY a ORDER BY a LIMIT 1 ORDER BY b',
  'SELECT a FROM t ORDER BY a LIMIT 3 WITH ROLLUP', 'SELECT a FROM t LIMIT 3 GROUP BY a',
  'SELECT a FROM t ORDER BY a GROUP BY a',
  // Plain table refs
  'SELECT a FROM t', 'SELECT a FROM db.t', 'SELECT a FROM `t`', 'SELECT a FROM `db`.`t`',
  'SELECT a FROM `t b`', 'SELECT a FROM `select`', 'SELECT a FROM `from`', 'SELECT a FROM `t`.`u`',
  'SELECT * FROM t', 'SELECT * FROM db.t', 'SELECT a.* FROM t', 'SELECT a.b FROM t',
  'SELECT a FROM t1', 'SELECT a FROM _t', 'SELECT a FROM T', 'SELECT a FROM t$x',
  // Aliases with and without AS
  'SELECT a FROM t u', 'SELECT a FROM t AS u', 'SELECT a FROM db.t u', 'SELECT a FROM db.t AS u',
  'SELECT a FROM `t` u', 'SELECT a FROM t `u`', 'SELECT a FROM t AS `u`', 'SELECT u.a FROM t u',
  'SELECT t.a FROM t AS u', 'SELECT db.t.a FROM db.t u', 'SELECT u.a, t.b, a FROM t u',
  'SELECT a FROM t x WHERE 1', 'SELECT a FROM t x x2',
  // Comma lists
  'SELECT a FROM t, u', 'SELECT a FROM t u, v w', 'SELECT a FROM t u, t u', 'SELECT a FROM t x, v x',
  'SELECT a FROM db.t x, v y', 'SELECT u.a FROM t u, v w', 'SELECT a FROM t, t', 'SELECT a FROM t,',
  'SELECT a FROM t, , u', 'SELECT a FROM t, u, v, w', 'SELECT a FROM t AS u, v AS w',
  // Qualifiers in columnList and the rewrite to real table names
  'SELECT a.b FROM t', 'SELECT t.a, u.b FROM t u, t v', 'SELECT db.t.a FROM db.t', 'SELECT db.t.a FROM t',
  'SELECT x.a FROM t', 'SELECT a.a, a FROM t x', 'SELECT a, a FROM t x', 'SELECT u.a, u.a FROM t u',
  // Prototype-name qualifiers: must decline
  'SELECT constructor.a FROM t', 'SELECT toString.a FROM t', 'SELECT valueOf.a FROM t x',
  'SELECT hasOwnProperty.a FROM t', 'SELECT a FROM t constructor', 'SELECT constructor.a FROM t u',
  'SELECT a FROM constructor', 'SELECT a FROM db.toString',
  // Near-misses and unsupported FROM shapes: must decline or match Peggy
  'SELECT a FROM', 'SELECT a FROM ', 'SELECT a FROM t x y', 'SELECT a FROM t AS', 'SELECT a FROM t AS 1',
  'SELECT a FROM 1', 'SELECT a FROM t.', 'SELECT a FROM .t', 'SELECT a FROM a.b.c', 'SELECT a FROM a.b.c d',
  'SELECT a FROM t JOIN u', 'SELECT a FROM t LEFT JOIN u ON 1', 'SELECT a FROM (t)', 'SELECT a FROM (SELECT 1)',
  'SELECT a FROM t, (u)', 'SELECT a FROM t FOR UPDATE', 'SELECT a FROM t INTO @v', 'SELECT a FROM t USE INDEX (i)',
  'SELECT a FROM t UNION SELECT b FROM u', 'SELECT a FROM t PARTITION (p)', 'SELECT a FROM t AS select',
  'SELECT a FROM select', 'SELECT a FROM t from', 'SELECT a FROM t where', 'SELECT a FROM t;', 'SELECT a FROM t /* c */',
  'SELECT a FROM t -- c', 'SELECT a FROM t # c', 'SELECT a FROM "t"', 'SELECT a FROM t "u"', 'SELECT a FROM `t',
  'SELECT a FROM t.u.v', 'SELECT a FROM t u.v', 'SELECT a FROM t 1', 'SELECT a FROM t ()',
  'SELECT a FROM t AS `u`.`v`', 'select a from t', 'SELECT A FROM T U',
  // WHERE after FROM (increment 2)
  'SELECT a FROM t WHERE a = 1', 'SELECT a FROM t WHERE a IS NULL', 'SELECT a FROM t WHERE a IS NOT NULL',
  'SELECT a FROM t WHERE a IS UNKNOWN', 'SELECT a FROM t WHERE a IS NOT UNKNOWN',
  "SELECT a FROM t WHERE a LIKE 'x%'", "SELECT a FROM t WHERE a NOT LIKE 'x%'", "SELECT a FROM t WHERE a LIKE 'x' 'y'",
  "SELECT a FROM t WHERE a LIKE 'x' ESCAPE 'y'", 'SELECT a FROM t WHERE a LIKE b', 'SELECT a FROM t WHERE a LIKE 1',
  'SELECT a FROM t WHERE a IN (1,2)', 'SELECT a FROM t WHERE a NOT IN (1,2)', 'SELECT a FROM t WHERE a IN (1)',
  'SELECT a FROM t WHERE a IN ()', 'SELECT a FROM t WHERE a IN (1', 'SELECT a FROM t WHERE a IN 1',
  'SELECT a FROM t WHERE a BETWEEN 1 AND 2', 'SELECT a FROM t WHERE a NOT BETWEEN 1 AND 2',
  'SELECT a FROM t WHERE a BETWEEN 1 AND 2 AND b', 'SELECT a FROM t WHERE a BETWEEN 1', 'SELECT a FROM t WHERE a BETWEEN 1 OR 2',
  'SELECT a FROM t WHERE a = 1 OR b = 2 AND c = 3', 'SELECT a FROM t WHERE NOT a AND b OR c',
  'SELECT a FROM t WHERE a = 1 || b = 2', 'SELECT a FROM t WHERE a = 1 && b = 2 XOR c = 3',
  'SELECT a FROM t WHERE a = 1, b = 2', 'SELECT a FROM t WHERE 1', 'SELECT a FROM t x WHERE x.b = 1',
  'SELECT a FROM t x WHERE t.c = 2', 'SELECT x.a FROM t x WHERE x.b = 1', 'SELECT a FROM t WHERE a = 1 AND',
  'SELECT a FROM t WHERE', 'SELECT a FROM t WHERE a = ', 'SELECT a FROM t WHERE a = 1 GROUP BY a',
  'SELECT a FROM t WHERE (a = 1) AND (b = 2)', 'SELECT a FROM t WHERE a = (1)', 'SELECT a FROM t WHERE a < 1 + 2',
  'SELECT a FROM t WHERE a = 1 MEMBER OF (x)', 'SELECT a FROM t WHERE a SOUNDS LIKE b', 'SELECT a FROM t WHERE a REGEXP b',
  'SELECT a FROM t WHERE a IS TRUE', 'SELECT a FROM t WHERE a IS NOT FALSE', 'SELECT a FROM t WHERE a IS NULL IS NULL',
  'SELECT a FROM t WHERE a = b = c', 'SELECT a FROM t WHERE a NOT = 1', 'SELECT a FROM t WHERE NOT (a = 1)',
  'SELECT a FROM t WHERE constructor.a = 1', 'SELECT a FROM t constructor WHERE constructor.a = 1',
]

// Generated inputs: deterministic FROM clauses over names, aliases, and comma lists.
function generate(count: number): string[] {
  let state = 20260203
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const names = ['t', 'u', 'x1', 'from', 'select', 'count', 'Total', 'mod', '`t`', '`b c`', '`select`', 'a', 'constructor', 'toString']
  const dbs = ['d', 'db', '`db1`', '`my db`']
  const aliases = ['', ' x', ' `y`', ' AS z', ' AS `w`', ' AS from', ' AS constructor', ' mod', ' AS select']
  const cols = ['a', 'b', 't.a', 'u.b', 'x.a', 'db.t.a', 'constructor.a', '*', 't.*', '1']
  const wheres = [
    'a = 1', 'a <> b', 't.a >= 2', "a LIKE 'x%'", "a NOT LIKE 'y'", 'a IS NULL', 'a IS NOT NULL', 'a IS UNKNOWN',
    'a IN (1, 2)', 'a NOT IN (x)', 'a BETWEEN 1 AND 2', 'a NOT BETWEEN b AND 3', 'a = 1 OR b = 2 AND c = 3',
    'NOT a AND b OR c', 'a = 1 || b = 2', 'a = 1 && b XOR c', 'x.b = 1', 'constructor.a = 1', '1', 'a = 1 AND b',
  ]
  const out = new Set<string>()
  while (out.size < count) {
    const tableCount = 1 + Math.floor(rng() * 3)
    const tables: string[] = []
    for (let idx = 0; idx < tableCount; idx += 1) {
      const dotted = rng() < 0.3 ? `${pick(dbs)}.` : ''
      tables.push(`${dotted}${pick(names)}${pick(aliases)}`)
    }
    const colCount = 1 + Math.floor(rng() * 3)
    const items: string[] = []
    for (let idx = 0; idx < colCount; idx += 1) items.push(pick(cols))
    const tail = rng() < 0.1 ? pick([';', ' /**/', ' -- c', ' JOIN x']) : ''
    const where = rng() < 0.4 ? ` WHERE ${pick(wheres)}` : ''
    out.add(`SELECT ${items.join(', ')} FROM ${tables.join(', ')}${where}${tail}`)
  }
  return [...out]
}

const GENERATED = generate(3000)

// Corpus harvest: corpus calls that contain a FROM clause. Only single SELECT statements
// are useful here. The fast path declines everything else, and that is checked by the other
// differentials.
const corpusCalls = buildCorpusManifest().inputs.map((input) => input.sql.trim())
const CORPUS_FROM = [...new Set(corpusCalls.filter((sql) => /^\s*select\b/i.test(sql) && /\bfrom\b/i.test(sql)))]

const inputs = [...new Set([...FIXED, ...GENERATED, ...CORPUS_FROM])]

let handled = 0
let fellBack = 0
let guardChecked = 0
let guardViolations = 0
let corpusHandled = 0
const corpusSet = new Set(CORPUS_FROM)
for (const sql of inputs) {
  const messages = [...checkInput(sql), ...checkSequence(sql), ...checkMutation(sql)]
  const fast = tryFast(sql, candOpts) as any
  if (fast === UNSUPPORTED) fellBack += 1
  else {
    handled += 1
    if (corpusSet.has(sql)) corpusHandled += 1
    // Guard checked only when Peggy's own output passes it. Otherwise it is a types issue.
    let peggyAst: unknown = null
    try { peggyAst = peggyParse(sql).ast } catch { peggyAst = null }
    if (isSelect(peggyAst)) guardChecked += 1
  }
  guardViolations += messages.filter((m) => m.startsWith('guard-violation')).length
  if (messages.length > 0) failures.push({ sql, messages })
}

// Minimize: keep one failing input per distinct first message, saved for regression.
const minimized = failures.map((f) => f.sql).sort((a, b) => a.length - b.length)
const seen = new Set<string>()
let regressionIndex = 0
for (const sql of minimized) {
  const key = failures.find((f) => f.sql === sql)?.messages[0].split(':')[0] ?? 'mismatch'
  if (seen.has(key)) continue
  seen.add(key)
  regressionIndex += 1
  const file = path.join(OUT.dir(), `b2-${String(regressionIndex).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({ sql, messages: failures.find((f) => f.sql === sql)?.messages }, null, 2)}\n`)
}

console.log(`inputs:              ${inputs.length} (fixed ${FIXED.length}, generated ${GENERATED.length}, corpus FROM ${CORPUS_FROM.length})`)
console.log(`handled:             ${handled}`)
console.log(`handled corpus:      ${corpusHandled}`)
console.log(`fell back:           ${fellBack}`)
console.log(`guard checked:       ${guardChecked}`)
console.log(`guard violations:    ${guardViolations}`)
const issues = typesIssueTotals('b2')
console.log(`types-issue cases:   ${issues.cases} (Peggy output fails the guard; guard skipped for these)`)
console.log(`types-issue shapes:  ${issues.shapes} distinct`)
console.log(`failing inputs:      ${failures.length}`)
for (const f of failures.slice(0, 20)) {
  console.log(`  ${JSON.stringify(f.sql)}`)
  for (const m of f.messages) console.log(`    ${m}`)
}
writeTypesIssues()
process.exit(failures.length > 0 || guardViolations > 0 ? 1 : 0)
