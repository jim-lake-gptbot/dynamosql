import { projectReference } from './nested-projection.mts'
// Differential check for increment B21 of the MySQL fast path: nested derived tables,
// FROM (SELECT ... FROM (SELECT ...) alias) alias, up to MAX_DERIVED_DEPTH wrappers.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved. Every wrapper's tableList and columnList are
//     compared, because they are part of the deep compare.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b6.
// Minimized mismatches are written to bench-results/mismatches/b21-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b21.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b21')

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
  if (!eachAst(fast.ast).every(isSelect)) {
    if (isSelect(peggyValue.ast)) {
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

// Fixed cases. Valid nested forms in plain SELECT and CTAS, then near misses.
const FIXED: string[] = [
  // Two levels, with and without AS, on each alias
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) x) y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) x) AS y',
  'SELECT x.c FROM (SELECT y.c FROM (SELECT a AS c FROM t1) AS y) AS x',
  'SELECT y.c FROM (SELECT y.c FROM (SELECT a AS c FROM t1) AS y) AS y',
  'SELECT x.c FROM (SELECT y.c FROM (SELECT a AS c FROM t1 AS y) AS x) AS x',
  // The probe examples
  'SELECT * FROM (SELECT * FROM (SELECT i, j, k FROM s) AS inner1) AS outer1',
  'SELECT * FROM (SELECT i, j FROM (SELECT i, j, k FROM s) AS inner1) AS outer1',
  'SELECT a FROM (SELECT a FROM (SELECT a FROM t1) AS x) AS y',
  'SELECT a FROM (SELECT b FROM (SELECT a FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c, x.d FROM (SELECT a AS c, b AS d FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT z.a FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT x.a FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT w.c FROM (SELECT a AS c FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT 1 AS c FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT db1.t.a AS c FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT t1.a AS c FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT q.a AS c FROM t1 AS q WHERE q.b = 1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT * FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT * FROM (SELECT a AS c FROM t1) AS x) AS y',
  'SELECT * FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y',
  // Clauses at each level
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 WHERE z > 1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x WHERE z > 1) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x GROUP BY q) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x ORDER BY q LIMIT 1) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x HAVING q > 1) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x WHERE w > 1) AS y WHERE v = 2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE w.v = 2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE x.v = 2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE y.v = 2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE q.z = 1',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE z = 1 AND q.z = 2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE x.c = 1 ORDER BY x.c, z LIMIT 1',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y ORDER BY y.c',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y GROUP BY y.c',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y LIMIT 2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y LIMIT 1, 2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 GROUP BY a) AS x GROUP BY x.c HAVING x.c > 1) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x ORDER BY z) AS y ORDER BY w',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x WHERE x.c > y.c) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE y.c IN (SELECT 1)',
  // Three levels
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM (SELECT d AS a FROM t1) AS w) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM (SELECT d AS a FROM t1 WHERE k=1) AS w) AS x WHERE r=2) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM (SELECT d AS a FROM t1 WHERE k=1) AS w) AS x) AS y',
  'SELECT y.c FROM (SELECT a AS c FROM (SELECT b AS a FROM (SELECT q AS b FROM t1) AS x) AS w) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM (SELECT d AS a FROM t1) AS w) AS x) AS y WHERE k = 1',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM (SELECT d AS a FROM t1) AS w) AS x) AS y LIMIT 4',
  // Inner table aliases, joins and duplicate names across levels
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 AS q) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 JOIN t2 AS q ON t1.a = q.a) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE q.z = 1',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE x.c = 1',
  'SELECT x.c FROM (SELECT y.c FROM (SELECT a AS c FROM t1) AS y) AS x',
  'SELECT b.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b',
  'SELECT t1.a, b.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b ON t1.a = b.c',
  'SELECT b.c FROM t1 AS a JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b ON a.z = b.c',
  // CTAS forms
  'CREATE TABLE t_n AS SELECT y.c AS c FROM (SELECT x.c AS c FROM (SELECT a AS c FROM t1) AS x) AS y',
  'CREATE TEMPORARY TABLE d_1_1_nested AS SELECT y.c AS c FROM (SELECT x.c AS c FROM (SELECT a AS c FROM t1) AS x) AS y',
  'CREATE TEMPORARY TABLE IF NOT EXISTS d.t_n AS SELECT * FROM (SELECT * FROM (SELECT i, j, k FROM s) AS inner1) AS outer1',
  'CREATE TEMPORARY TABLE t_d3 AS SELECT * FROM (SELECT * FROM (SELECT i, j, k FROM s) AS inner1) AS outer1',
  'create table t_n as select y.c as c from (select x.c as c from (select a as c from t1) x) y',
  'CREATE TABLE t_n AS SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1 WHERE k = 1) AS x) AS y WHERE y.c > 1',
  // Near misses: Peggy rejects these, so the fast path must decline
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1)) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) y z',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x)) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x,) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x JOIN t2 ON 1) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1), t2) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x, t2) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x LEFT JOIN t2 ON 1) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y LEFT JOIN t2 ON 1',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y, t2',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y JOIN t2 USING (a)',
  'SELECT y.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b USING (c)',
  'SELECT y.c FROM t1 LEFT JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b',
  'SELECT y.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b JOIN t3 ON 1',
  'SELECT y.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b, t3',
  'SELECT y.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b ON 1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS z) AS w ON 1',
  'SELECT y.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x)',
  'SELECT y.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) b ON 1 LATERAL',
  'SELECT y.c FROM (SELECT x.c FROM LATERAL (SELECT a AS c FROM t1) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y;',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y extra',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y /* c */',
  'SELECT y.c FROM (SELECT x.c FROM ((SELECT a AS c FROM t1)) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 UNION SELECT a AS c FROM t2) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x UNION SELECT 1) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x WHERE x.c IN (SELECT 1 FROM u)) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE constructor.a = 1',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT * FROM (SELECT a FROM t1)) AS x) AS y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1)) y',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1) AS x) AS y AS z',
  'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y WHERE',
  'CREATE TABLE t_n (SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1) AS x) AS y)',
  'CREATE TABLE t_n AS (SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1) AS x) AS y)',
  'CREATE TABLE t_n AS SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1) AS x) AS y LIKE t2',
  'CREATE TABLE t_n AS SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1) AS x) AS y;',
  'CREATE TABLE t_n AS SELECT y.c FROM (SELECT x.c FROM (SELECT a FROM t1) AS x) AS y ORDER BY 1 extra',
]

// Generated inputs: nested derived tables with clauses, casing, whitespace, comments and
// alias forms, plus near misses. The space is enumerated (not sampled), so every input is
// distinct and the list is fixed for a given run.
const DEPTHS = [2, 3]
const OUTER_COLS = ['y.c', 'c', 'y.*', '*']
const CLAUSES = [
  '',
  ' WHERE z > 1',
  ' WHERE y.c = 1',
  ' GROUP BY c',
  ' ORDER BY c DESC',
  ' LIMIT 3',
  ' LIMIT 1, 2',
]
const INNER_FROMS = ['t1', 'db.t1', '`my t`', 't1 AS q', 't1 q']
const ALIAS_FORMS = [
  (name: string) => ` AS ${name}`,
  (name: string) => ` ${name}`,
  (name: string) => ` \`${name}\``,
]
const LEVEL_NAMES = ['x', 'w', 'v']
const LEVEL_COLS = ['a AS c', 'b AS c', 'x.a AS c', 'a', 'a, b', '*', '1 AS c', 'a AS c, b AS d']
const WRAP_CLAUSES = ['', ' WHERE x.c > 1', ' GROUP BY x.c', ' ORDER BY x.c', ' LIMIT 2']

function buildNested(depth: number, inner: string, rng: { next: () => number }): string {
  // Each level wraps the one inside it. Levels after the innermost choose columns and a clause.
  let sql = inner
  for (let level = depth - 1; level >= 1; level -= 1) {
    const name = LEVEL_NAMES[level - 1]
    const cols = LEVEL_COLS[Math.floor(rng.next() * LEVEL_COLS.length)]
    const clause = WRAP_CLAUSES[Math.floor(rng.next() * WRAP_CLAUSES.length)]
    sql = `SELECT ${cols} FROM (${sql}) AS ${name}${clause}`
  }
  return sql
}

function generate(): string[] {
  const out = new Set<string>()
  // Deterministic walk over the enumerated space. A simple cycling index keeps each run fixed.
  let counter = 0
  const rng = { next: () => { counter += 1; return ((counter * 2654435761) % 4294967296) / 4294967296 } }
  for (const depth of DEPTHS) {
    for (const from of INNER_FROMS) {
      for (const outerCol of OUTER_COLS) {
        for (const clause of CLAUSES) {
          for (const [formIndex, alias] of ALIAS_FORMS.entries()) {
            const innerSelect = `SELECT a AS c FROM ${from}`
            const innerWrapped = `SELECT x.c FROM (${innerSelect})${alias('x')}`
            const outerAliasName = depth === 2 ? 'y' : 'y'
            const nested = buildNested(depth, innerSelect, rng)
            const body = depth === 2 ? `SELECT x.c FROM (${innerSelect})${alias('x')}` : nested
            const sql = `SELECT ${outerCol} FROM (${body})${alias(outerAliasName)}${clause}`
            out.add(sql)
            out.add(`CREATE TEMPORARY TABLE IF NOT EXISTS t_n_${formIndex} AS ${sql}`)
            out.add(`${innerWrapped}${clause}`)
          }
        }
      }
    }
  }
  // Casing, whitespace and comment variants of the fixed shape, with each level's clause.
  const shapes = [
    'select y.c from (select x.c from (select a as c from t1) as x) as y',
    'SELECT Y.C FROM (SELECT X.C FROM (SELECT A AS C FROM T1) AS X) AS Y',
    'SELECT\ny.c\nFROM\n(\nSELECT x.c FROM (\nSELECT a AS c FROM t1\n) AS x\n) AS y',
    'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 /* c */) AS x /* d */) AS y',
    'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1 -- c\n) AS x) AS y',
    'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1)x)y',
    'SELECT y.c FROM ( SELECT x.c FROM ( SELECT a AS c FROM t1 ) AS x ) AS y',
    'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS `x`) AS `y`',
    'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM `my t`) AS x) AS y',
    'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM db.t1) AS x) AS y',
    'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x WHERE x.c = 1 LIMIT 2) AS y',
    'CREATE temporary TABLE if not exists d.t_n as select * from (select * from (select i, j, k from s) as inner1) as outer1',
  ]
  for (const shape of shapes) out.add(shape)
  // Near misses at each depth: a missing alias at any level, unbalanced parens, a trailing comma,
  // a nested join, a nested comma list, LATERAL, a trailing semicolon, and a nested derived JOIN.
  for (const depth of DEPTHS) {
    const base = depth === 2
      ? 'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM t1) AS x) AS y'
      : 'SELECT y.c FROM (SELECT x.c FROM (SELECT a AS c FROM (SELECT d AS a FROM t1) AS w) AS x) AS y'
    out.add(base.replace(') AS y', ')'))
    out.add(base.replace(') AS x)', ') x)'))
    out.add(base.replace(') AS x)', ')) AS x)'))
    out.add(base.replace('(SELECT a AS c FROM t1)', '(SELECT a AS c FROM t1'))
    out.add(base.replace(' AS y', ' AS y,'))
    out.add(base.replace('FROM t1', 'FROM t1 JOIN t2 ON 1'))
    out.add(base.replace('FROM t1', 'FROM t1, t2'))
    out.add(base.replace('FROM t1', 'FROM LATERAL t1'))
    out.add(`${base};`)
    out.add(base.replace(') AS y', ') AS y JOIN t2 ON 1'))
    out.add(base.replace('FROM t1', 'FROM (SELECT 1) AS z'))
  }
  // A nested derived operand in a JOIN. Peggy's JOIN forms are not pinned for two levels in a join.
  out.add('SELECT b.c FROM t1 JOIN (SELECT x.c FROM (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS x) AS b ON 1')
  out.add('SELECT b.c FROM t1 JOIN (SELECT x.c FROM (SELECT a AS c FROM t2) AS x) AS b ON 1 JOIN t3 ON 1')
  return [...out]
}

const GENERATED = generate()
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
  const file = path.join(OUT.dir(), `b21-${String(regressionIndex).padStart(3, '0')}.json`)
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
