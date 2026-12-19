import { projectReference } from './nested-projection.mts'
// Differential check for increment B5 of the MySQL fast path: SELECT FROM joins and aliases.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isSelect, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b4.
// Minimized mismatches are written to bench-results/mismatches/b5-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b5.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b5')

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
  // The fast output equals Peggy's here, so a guard miss on both is a limit of the type guard
  // (for example, isSelect does not accept a numeric WHERE). Count it as a type issue, not a failure.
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

// Fixed cases. Valid forms and near-misses for each join production in B5.
const FIXED: string[] = [
  // Valid joins, with and without ON and USING
  'SELECT * FROM a JOIN b', 'SELECT * FROM a JOIN b ON a.id = b.id', 'SELECT * FROM a INNER JOIN b ON 1',
  'SELECT * FROM a CROSS JOIN b', 'SELECT * FROM a CROSS JOIN b ON 1', 'SELECT * FROM a LEFT JOIN b ON 1',
  'SELECT * FROM a LEFT OUTER JOIN b ON a.x = b.x', 'SELECT * FROM a RIGHT JOIN b ON 1',
  'SELECT * FROM a RIGHT OUTER JOIN b ON a.x = b.x', 'SELECT * FROM a JOIN b USING (id)',
  'SELECT * FROM a JOIN b USING (id, x)', 'SELECT * FROM a LEFT JOIN b USING (id)', 'SELECT * FROM a CROSS JOIN b USING (id)',
  'SELECT * FROM a JOIN b USING (`id`)', 'SELECT * FROM a JOIN b USING (`my id`, x)', 'SELECT * FROM a JOIN b USING (select)',
  'SELECT * FROM a JOIN b USING (id) WHERE id = 1', 'SELECT * FROM a JOIN b ON a.id = b.id ORDER BY b.id',
  'SELECT * FROM a JOIN b ON a.id = b.id GROUP BY a.id', 'SELECT * FROM a JOIN b ON a.id = b.id LIMIT 3',
  'SELECT * FROM a JOIN b ON a.id = b.id ORDER BY b.id LIMIT 1, 3',
  // Keyword case, whitespace and comments
  'select * from a join b on a.id = b.id', 'SELECT * FROM a Join b On a.id=b.id', 'SELECT * FROM a\nJOIN\nb\nON\n1',
  'SELECT * FROM a\tLEFT\tOUTER\tJOIN\tb\tON\t1', 'SELECT * FROM a /* c */ JOIN /* c */ b /* c */ ON 1',
  'SELECT * FROM a -- c\nJOIN b ON 1', 'SELECT * FROM a INNER /* c */ JOIN b ON 1', 'SELECT * FROM a LEFT /* c */ JOIN b ON 1',
  'SELECT * FROM a JOIN b ON 1 -- c', 'SELECT * FROM a JOIN b USING (id) /* c */', 'SELECT * FROM a JOIN b USING ( id )',
  'SELECT * FROM a JOIN b USING (id ,x)', 'SELECT * FROM a JOIN b USING (id)\r\nWHERE 1',
  // Aliases with and without AS, on either side of a join
  'SELECT * FROM t1 AS a JOIN t2 AS b ON a.id = b.id', 'SELECT * FROM t1 a JOIN t2 b ON a.id = b.id',
  'SELECT * FROM t1 JOIN t2 AS b ON 1', 'SELECT * FROM t1 AS a JOIN t2 ON a.id = t2.id',
  'SELECT * FROM t1 `a` JOIN `t2` `b` ON `a`.id = `b`.id', 'SELECT * FROM t1 AS `a b` JOIN t2 ON `a b`.id = 1',
  'SELECT * FROM t1 AS a JOIN t2 AS a ON a.id = 1', 'SELECT * FROM t1 AS x JOIN x ON 1', 'SELECT * FROM t1 JOIN t1 AS y ON 1',
  'SELECT * FROM t1 AS a JOIN t2 AS b USING (id) WHERE a.id = 1', 'SELECT x.c FROM t1 AS x JOIN t2 y ON x.c = y.c',
  'SELECT b.id, a.id FROM a JOIN b ON a.id = b.id', 'SELECT a.id, b.id FROM t1 AS a JOIN t2 b ON a.id = b.id GROUP BY a.id',
  // Qualified names
  'SELECT * FROM db.a JOIN db.b ON 1', 'SELECT * FROM `db`.`a` JOIN `db`.`b` ON a.id = b.id', 'SELECT * FROM db.a JOIN b ON 1',
  'SELECT * FROM a JOIN db.b ON 1', 'SELECT * FROM db.a AS x JOIN db.b y ON x.id = y.id', 'SELECT * FROM a.b.c JOIN d ON 1',
  // Multiple joins, chained with ON and without
  'SELECT * FROM a JOIN b ON 1 JOIN c ON 2', 'SELECT * FROM a JOIN b ON 1 LEFT JOIN c ON 2 RIGHT JOIN d ON 3',
  'SELECT * FROM a CROSS JOIN b CROSS JOIN c', 'SELECT * FROM a JOIN b JOIN c', 'SELECT * FROM a JOIN b USING (id) JOIN c ON 1',
  'SELECT * FROM a JOIN b ON 1 JOIN c USING (id)', 'SELECT * FROM a JOIN b ON x = y JOIN c ON y.z = c.z',
  'SELECT * FROM a, b JOIN c ON b.id = c.id', 'SELECT * FROM a, b, c JOIN d ON 1 WHERE a.id = 1',
  'SELECT * FROM a JOIN b ON 1, c', 'SELECT * FROM a JOIN b ON 1, c WHERE 1', 'SELECT * FROM a JOIN b ON 1, c, d',
  // ON expressions with operators and column references
  'SELECT * FROM a JOIN b ON a.x = \'k\' AND b.y IS NULL', 'SELECT * FROM a JOIN b ON a.x = 1 OR b.y = 2',
  'SELECT * FROM a JOIN b ON a.x IN (1, 2)', 'SELECT * FROM a JOIN b ON a.x BETWEEN 1 AND 2', 'SELECT * FROM a JOIN b ON NOT a.x',
  'SELECT * FROM a JOIN b ON (a.x = 1)', 'SELECT * FROM a JOIN b ON a.x = b.y AND (a.z = 1 OR b.w = 2)',
  'SELECT * FROM a JOIN b ON a.id = b.id WHERE a.k = 1', 'SELECT * FROM a JOIN b ON a.id = (SELECT 1)',
  // Near misses: Peggy rejects these, so the fast path must decline
  'SELECT * FROM a LEFT JOIN b', 'SELECT * FROM a RIGHT JOIN b', 'SELECT * FROM a LEFT OUTER JOIN b',
  'SELECT * FROM a RIGHT OUTER JOIN b', 'SELECT * FROM a JOIN', 'SELECT * FROM a JOIN b ON',
  'SELECT * FROM a JOIN b ON x OR', 'SELECT * FROM a JOIN b USING', 'SELECT * FROM a JOIN b USING ()', 'SELECT * FROM a JOIN b USING (',
  'SELECT * FROM a JOIN b USING (id', 'SELECT * FROM a JOIN b USING (id,)', 'SELECT * FROM a JOIN b USING (,id)',
  'SELECT * FROM a JOIN b USING (x.y)', 'SELECT * FROM a JOIN b USING (1)', 'SELECT * FROM a JOIN b USING (\'id\')',
  'SELECT * FROM a JOIN b ON x USING (id)', 'SELECT * FROM a JOIN b USING (id) ON x',
  'SELECT * FROM a JOIN ON 1', 'SELECT * FROM a JOIN b c d ON 1', 'SELECT * FROM a JOIN b AS ON 1',
  'SELECT * FROM a JOIN b x y', 'SELECT * FROM a JOIN JOIN b ON 1', 'SELECT * FROM a JOIN b ON 1 ON 2',
  'SELECT * FROM a JOIN b ON 1 JOIN', 'SELECT * FROM a JOIN b ON 1 JOIN c', 'SELECT * FROM a LEFT b ON 1',
  'SELECT * FROM a OUTER JOIN b ON 1', 'SELECT * FROM a INNER b ON 1', 'SELECT * FROM a CROSS b ON 1',
  'SELECT * FROM a JOIN b ON 1 x', 'SELECT * FROM a JOIN b ON 1 AND', 'SELECT * FROM a JOIN b ON (1',
  'SELECT * FROM a JOIN b ON 1)', 'SELECT * FROM a JOIN b ON a.id = ', 'SELECT * FROM a JOIN b ON 1 ;',
  // Declines: Peggy accepts these, but the fast path does not handle them yet
  'SELECT * FROM a NATURAL JOIN b', 'SELECT * FROM a NATURAL LEFT JOIN b', 'SELECT * FROM a NATURAL RIGHT JOIN b',
  'SELECT * FROM a STRAIGHT_JOIN b', 'SELECT * FROM a JOIN b, c ON x', 'SELECT * FROM a JOIN b USING (id), c',
  'SELECT * FROM a JOIN b ON 1, c', 'SELECT * FROM a JOIN b JOIN c ON x ON y', 'SELECT * FROM a JOIN (b JOIN c USING (id)) JOIN d ON 1',
  'SELECT * FROM a JOIN (b, c) ON 1', 'SELECT * FROM a JOIN dual ON 1', 'SELECT * FROM a JOIN { OJ b LEFT JOIN c ON 1 } ON 1',
  'SELECT * FROM a JOIN b USE INDEX (i) ON 1', 'SELECT * FROM a JOIN b PARTITION (p) ON 1', 'SELECT * FROM a JOIN b FORCE INDEX (i) ON 1',
  'SELECT * FROM a JOIN b IGNORE INDEX (i) ON 1', 'SELECT * FROM a JOIN LATERAL (SELECT 1) x ON 1',
  // Alias conflicts: one name maps to two tables, so the column list depends on replay order
  'SELECT x.c FROM t1 AS x JOIN x ON 1 WHERE x.c = 1', 'SELECT x.c FROM t1 AS x, x WHERE x.c = 1',
  'SELECT x.c FROM t1 AS x, t2 AS x', 'SELECT x.c FROM t1 AS x, t2 AS t1 WHERE x.c = 1', 'SELECT t1.c FROM t1 AS t2, t2 AS t3 WHERE t2.c = 1',
  // Statement boundaries and trailing tokens
  'SELECT * FROM a JOIN b ON 1;', 'SELECT * FROM a JOIN b ON 1 ;;', 'SELECT * FROM a JOIN b ON 1 GO SELECT 1',
  'SELECT 1; SELECT * FROM a JOIN b ON 1', 'SELECT * FROM a JOIN b ON 1 UNION SELECT 1', 'SELECT * FROM a JOIN b ON 1 FOR UPDATE',
  'SELECT * FROM a JOIN b ON 1 INTO @x', 'SELECT * FROM a JOIN b ON 1 LOCK IN SHARE MODE',
  // Bare names starting with DUAL: the baseline rejects these in any table_ref (Peggy's KW_DUAL has no word boundary)
  'SELECT * FROM t1 y JOIN dualas b ON a = 1', 'SELECT * FROM t1 JOIN dualx b ON 1', 'SELECT * FROM dualx',
  'SELECT * FROM dualx.t', 'SELECT * FROM t1 JOIN DUAL_t ON 1', 'SELECT * FROM t1 JOIN duals ON 1',
  'SELECT x.k FROM t1 y JOIN dualas b ON @v', 'SELECT * FROM db.dualx', 'SELECT * FROM t1 dualx',
  'SELECT * FROM `dualx`', 'SELECT * FROM t1 JOIN `dualx` b ON 1',
  'DELETE FROM dualx', 'UPDATE dualx SET a = 1', 'SHOW COLUMNS FROM dualx', 'DROP TABLE dualx',
  'CREATE TABLE x1 AS SELECT * FROM dualx', 'DELETE FROM db.dualx', 'UPDATE db.dualx SET a = 1',
  'SHOW COLUMNS FROM db.dualx', 'DROP TABLE db.dualx', 'INSERT INTO dualx VALUES (1)', 'CREATE TABLE dualx (a INT)',
]

// Generated inputs: SELECT statements with a FROM clause built from joins, aliases and
// qualified names, plus near misses of the same shapes.
function generate(count: number): string[] {
  let state = 20260417
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t', ' /* c */ ', ' -- c\n', '\r\n'])
  const tables = ['a', 'b', 'c', 'x1', 'from', 'select', 'dual', 'constructor', '`t`', '`my t`', '`a``b`']
  const dbs = ['d', 'db', '`db1`', '`my db`', 'select']
  const aliases = ['a', 'b', 'x', 'y', 'from', '`al`', '`a b`', 't1', 'x1', 'constructor']
  const cols = ['a.id', 'b.id', 'x.k', '`c d`.v', 'id', 'select', 'constructor', 'count(*)']
  const values = ['1', '\'s\'', 'NULL', 'TRUE', 'a.id', 'b.id = 1', 'x.k IS NULL', '(1)', 'a + 1', '?', '@v']
  const joinOps = ['JOIN', 'INNER JOIN', 'CROSS JOIN', 'LEFT JOIN', 'LEFT OUTER JOIN', 'RIGHT JOIN', 'RIGHT OUTER JOIN',
    'NATURAL JOIN', 'STRAIGHT_JOIN', 'LEFT', 'INNER', 'OUTER JOIN', ',']
  const tails = ['', '', '', '', ' ', ' /*t*/', ' -- t\n', ';', '\n', ' x', ' WHERE 1', ' WHERE a.id = 1',
    ' ORDER BY a.id', ' GROUP BY a.id', ' LIMIT 1', ' , c', ' PARTITION (p)', ' USE INDEX (i)']
  const out = new Set<string>()
  while (out.size < count) {
    const tableRef = (): string => {
      const name = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(tables)}`
      const alias = rng() < 0.4 ? `${rng() < 0.5 ? `${kw('AS')}${ws()}` : ' '}${pick(aliases)}` : ''
      return `${name}${alias}`
    }
    const select = `${kw('SELECT')}${ws()}${pick(cols)}${rng() < 0.3 ? `, ${pick(cols)}` : ''}`
    const refs: string[] = [tableRef()]
    const joinCount = Math.floor(rng() * 4)
    for (let idx = 0; idx < joinCount; idx += 1) {
      const op = pick(joinOps)
      let link = `${ws()}${kw(op === ',' ? ',' : op) === ',' ? ',' : op}`
      if (op !== ',') link = `${ws()}${op.split(' ').map(kw).join(ws())}`
      const onPart = rng() < 0.6 ? `${ws()}${kw('ON')}${ws()}${pick(values)}` : ''
      const usingPart = rng() < 0.2 ? `${ws()}${kw('USING')}${ws()}(${pick(['id', '`id`', 'id, x', 'select'])})` : ''
      refs.push(`${link}${ws()}${tableRef()}${onPart}${usingPart}`)
    }
    const from = `${kw('FROM')}${ws()}${refs.join('')}`
    const where = rng() < 0.3 ? ` ${kw('WHERE')} ${pick(cols)} = ${pick(values)}` : ''
    out.add(`${select}${ws()}${from}${where}${pick(tails)}`)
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
  const file = path.join(OUT.dir(), `b5-${String(regressionIndex).padStart(3, '0')}.json`)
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
