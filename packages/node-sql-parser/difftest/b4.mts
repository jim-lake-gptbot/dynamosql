// Differential check for increment B4 of the MySQL fast path: INSERT ... VALUES.
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled INSERT results pass isInsert_Replace, and handled SELECT and DROP results pass
//     isSelect and isDropTable.
//   - Handled results have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b3.
// Minimized mismatches are written to bench-results/mismatches/b4-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b4.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { loadReference } from '../bench/select.mjs'
import { isSelect, isDropTable, isInsert_Replace } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b4')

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

// The guard for a handled result depends on its statement type.
function guardFor(ast: any): boolean {
  if (ast && typeof ast === 'object' && ast.type === 'drop') return isDropTable(ast)
  if (ast && typeof ast === 'object' && (ast.type === 'insert' || ast.type === 'replace')) return isInsert_Replace(ast)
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

// Fixed cases. Valid forms and near-misses for each production in B4.
const FIXED: string[] = [
  // Valid forms
  'INSERT INTO t (a) VALUES (1)', 'insert into t (a) values (1)', 'Insert Into t (a) Values (1)',
  'INSERT INTO t (a,b) VALUES (1,\'x\')', 'INSERT INTO t VALUES (1)', 'INSERT t VALUES (1)',
  'INSERT t (a) VALUES (1)', 'INSERT INTO t (a) VALUES (1), (2), (3)', 'INSERT INTO t (a) VALUES (1),(2)',
  'INSERT INTO t (a) VALUES (1) ,\n (2)', 'INSERT INTO t () VALUES ()', 'INSERT INTO t VALUES ()',
  'INSERT INTO t () VALUES (), ()', 'INSERT INTO t VALUES (), ()', 'INSERT INTO `db`.`t` (`a`) VALUES (1)',
  'INSERT INTO db.t (a) VALUES (1)', 'INSERT INTO `t` (`a`) VALUES (1)', 'INSERT INTO `my t` (`a b`) VALUES (1)',
  'INSERT INTO t (`a`,`a`) VALUES (1,2)', 'INSERT INTO t (a,a) VALUES (1,2)', 'INSERT INTO t (a) VALUES (NULL)',
  'INSERT INTO t (a) VALUES (\'it\'\'s\')', 'INSERT INTO t (a) VALUES (\'\\\\n\')', 'INSERT INTO t (a) VALUES ("x")',
  'INSERT INTO t (a) VALUES (-1)', 'INSERT INTO t (a) VALUES (1.5e3)', 'INSERT INTO t (a) VALUES (0x1F)',
  'INSERT INTO t (a) VALUES (1 + 2 * 3)', 'INSERT INTO t (a) VALUES (COUNT(*))', 'INSERT INTO t (a) VALUES (CURRENT_TIMESTAMP)',
  'INSERT INTO t (a) VALUES (IF(1,2,3))', 'INSERT INTO t (a) VALUES (CASE WHEN 1 THEN 2 END)',
  'INSERT INTO t (a) VALUES (CAST(1 AS CHAR))', 'INSERT INTO t (a) VALUES ((1))', 'INSERT INTO t (a) VALUES (1 IS NULL)',
  'INSERT INTO t (a) VALUES (TRUE)', 'INSERT INTO t (a) VALUES (?)', 'INSERT INTO t (a) VALUES (@v)',
  'INSERT INTO t (a) VALUES (1) -- c', 'INSERT INTO t (a) VALUES (1) /* c */', 'INSERT INTO t (a) VALUES (1)\n',
  'INSERT INTO t (a) VALUES (1)\t', '/* c */ INSERT INTO t (a) VALUES (1)', '-- c\nINSERT INTO t (a) VALUES (1)',
  'INSERT /* c */ INTO t (a) VALUES (1)', 'INSERT INTO /* c */ t (a) VALUES (1)', 'INSERT INTO t /* c */ (a) VALUES (1)',
  'INSERT INTO t (a /* c */) VALUES (1)', 'INSERT INTO t (a) /* c */ VALUES (1)', 'INSERT INTO t (a) VALUES /* c */ (1)',
  'INSERT INTO t (a) VALUES (1 /* c */)', 'INSERT INTO t (a) VALUES (1, -- c\n2)',
  'INSERT INTO t (a) VALUES (1) , (2)', 'INSERT INTO t (a) VALUES (1)\r\n',
  // Task 3 E2 (hot-scan streak, insert.ts HOT_SKIP_STREAK): runs of >= 8 consecutive
  // general-stream cells inside one literalTupleRun, where the inline hot scan is skipped,
  // followed by literal cells of every kind the skipped scan handles (int, string, NULL,
  // DEFAULT-adjacent words, placeholders through the general path), which must re-enter the
  // fast scan after the streak reset. Every form here parses through the stream after a
  // skip, so a divergence between the inline scan, cursorCell, and the general path on these
  // cells fails this case against Peggy. MySQL 8.4 accepts all five statements.
  'INSERT INTO t (a) VALUES (1+2),(3+4),(5+6),(7+8),(9+10),(11+12),(13+14),(15+16),(17+18),(19+20),(23),(24),(25)',
  'INSERT INTO t (a) VALUES (@v),(@v),(@v),(@v),(@v),(@v),(@v),(@v),(@v),(@v),(23)',
  'INSERT INTO t (b) VALUES (NOW()),(NOW()),(NOW()),(NOW()),(NOW()),(NOW()),(NOW()),(NOW()),(NOW()),(\'q\'),(23),(24),(\'x\'),(NULL)',
  'INSERT INTO t (b) VALUES (1+2),(3+4),(5+6),(7+8),(9+10),(11+12),(13+14),(15+16),(17+18),(19+20)',
  'INSERT INTO t (a,b,c) VALUES (1+2,CONCAT(\'e1\',3),4+5),(6+7,CONCAT(\'e2\',8),9+10),(11+12,CONCAT(\'e3\',13),14+15),(16+17,CONCAT(\'e4\',18),19+20),(21+22,CONCAT(\'e5\',23),24+25),(22,\'e6\',23)',
  // Priority and IGNORE modifiers (Peggy keeps them in prefix)
  'INSERT IGNORE INTO t (a) VALUES (1)', 'INSERT IGNORE t (a) VALUES (1)', 'insert ignore into t (a) values (1)',
  'INSERT LOW_PRIORITY INTO t (a) VALUES (1)', 'INSERT HIGH_PRIORITY INTO t (a) VALUES (1)',
  'INSERT DELAYED INTO t (a) VALUES (1)', 'INSERT QUICK INTO t (a) VALUES (1)',
  'INSERT LOW_PRIORITY IGNORE INTO t (a) VALUES (1)', 'INSERT LOW_PRIORITY QUICK IGNORE INTO t VALUES (1)',
  'INSERT low_priority ignore t VALUES (1)', 'INSERT IGNORE VALUES (1)', 'INSERT INTO VALUES (1)',
  // Keyword and identifier boundaries
  'INSERTX INTO t VALUES (1)', 'INSERT INTOX t VALUES (1)', 'INSERT IGNOREX INTO t VALUES (1)',
  'INSERT INTO valuesx VALUES (1)', 'INSERT INTO t VALUESX (1)', 'INSERT INTO `select` (`from`) VALUES (1)',
  'INSERT INTO select (a) VALUES (1)', 'INSERT INTO t (select) VALUES (1)', 'INSERT INTO t (a) VALUES (dual)',
  'INSERT INTO constructor (a) VALUES (1)', 'INSERT INTO t (constructor) VALUES (1)', 'INSERT INTO `constructor`.t VALUES ()',
  'INSERT INTO toString.t () VALUES ()', 'INSERT INTO t (`a:b`) VALUES (1)', 'INSERT INTO `a:b` VALUES ()',
  'INSERT INTO t (a) VALUES (t.a)', 'INSERT INTO t (a) VALUES (x.a)', 'INSERT INTO t (a) VALUES (a+1)',
  'INSERT INTO t VALUES (a)', 'INSERT INTO t (a) VALUES (DEFAULT)', 'INSERT INTO t VALUES (1 AS x)',
  'INSERT INTO t (a) VALUES (1) ;', 'INSERT INTO t (a) VALUES (1);', 'INSERT INTO t (a) VALUES (1);;',
  // Declines: Peggy accepts these, but the fast path does not handle them
  'INSERT INTO t (a) VALUE (1)', 'INSERT INTO t (a) VALUES ROW(1)', 'INSERT INTO t (a) VALUES (ROW(1))',
  'INSERT INTO t (a) VALUES (ROW(1,2))', 'INSERT INTO t (a) VALUES ROW (1)',
  'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 1', 'INSERT INTO t (a) VALUES (1) on duplicate key update a=a',
  'INSERT INTO t (a) SELECT 1', 'INSERT INTO t SELECT * FROM u', 'INSERT INTO t (a) (SELECT 1)',
  'INSERT INTO t SET a = 1', 'INSERT INTO t SET a = 1, b = 2', 'INSERT INTO t () SET a = 1',
  'REPLACE INTO t (a) VALUES (1)', 'REPLACE t VALUES (1)', 'INSERT INTO t PARTITION (p) (a) VALUES (1)',
  'INSERT INTO t PARTITION (p) VALUES (1)', 'INSERT INTO t AS x (a) VALUES (1)', 'INSERT INTO t x VALUES (1)',
  'INSERT INTO t (a) VALUES (1) AS x', 'INSERT INTO t VALUES (:v)', 'INSERT INTO t VALUES ($1)',
  'INSERT INTO db.t.u VALUES (1)', 'INSERT INTO 1 VALUES (1)', 'INSERT INTO ? VALUES (1)',
  // Width mismatch and malformed lists: Peggy throws, so the fast path must decline
  'INSERT INTO t (a,b) VALUES (1)', 'INSERT INTO t () VALUES (1)', 'INSERT INTO t (a) VALUES ()',
  'INSERT INTO t (a) VALUES (1,2)', 'INSERT INTO t (a) VALUES (1), (2,3)', 'INSERT INTO t (a,b) VALUES (1,2), (3)',
  'INSERT INTO t (a) VALUES (1), ()', 'INSERT INTO t () VALUES (), (1)',
  'INSERT INTO t', 'INSERT INTO t (a)', 'INSERT INTO t (a) VALUES', 'INSERT INTO t (a) VALUES (', 'INSERT INTO t (a) VALUES (1',
  'INSERT INTO t (a VALUES (1)', 'INSERT INTO t (a,) VALUES (1)', 'INSERT INTO t (,a) VALUES (1)', 'INSERT INTO t (a,,b) VALUES (1,2)',
  'INSERT INTO t (a) VALUES 1', 'INSERT INTO t (a) VALUES (1,)', 'INSERT INTO t (a) VALUES (,1)', 'INSERT INTO t (a) VALUES (1,,2)',
  'INSERT INTO t (a) VALUES (1)) ', 'INSERT INTO t (a) VALUES ((1)', 'INSERT INTO t (a) VALUES (1), ',
  'INSERT INTO t (a) VALUES (1) (2)', 'INSERT INTO t (a) VALUES (1) 2', 'INSERT INTO t (a) VALUES (1) x',
  'INSERT INTO t (a) (1)', 'INSERT INTO t (a) VALUES (1) FROM u', 'INSERT INTO t (a) VALUES (1) WHERE 1',
  'INSERT INTO t (a) VALUES (1) LIMIT 1', 'INSERT INTO t (a) VALUES (1) RETURNING a', 'INSERT INTO t VALUES (1) x y',
  'INSERT', 'INSERT ', 'INSERT IGNORE', 'INSERT INTO', 'INSERT LOW_PRIORITY', 'INSERT INTO `t', 'INSERT INTO t (`a) VALUES (1)',
  'INSERT INTO t (a) VALUES (\'x)', 'INSERT INTO t (a) VALUES (1) /* unterminated', 'INSERT INTO `t`` (a) VALUES (1)',
  'INSERT INTO `a``b` (`c``d`) VALUES (1)', 'INSERT INTO t (a) VALUES (1) -- c',
  'INSERT INTO t.u.v (a) VALUES (1)', 'INSERT INTO t. (a) VALUES (1)', 'INSERT INTO .t (a) VALUES (1)',
  // Other statements with a leading INSERT-like or DROP/SELECT boundary
  'INSERTS INTO t VALUES (1)', 'INSERT_INTO t VALUES (1)', 'INSERT\tINTO t VALUES (1)', 'INSERT\nINTO\nt\nVALUES\n(1)',
  '(INSERT INTO t VALUES (1))', ' INSERT INTO t VALUES (1)', 'SELECT 1; INSERT INTO t VALUES (1)',
  'DROP TABLE t; INSERT INTO t VALUES (1)', 'SELECT DISTINCT a FROM t', 'DROP TABLE t', 'SELECT 1',
]

// Generated inputs: deterministic INSERT statements over the VALUES productions.
function generate(count: number): string[] {
  let state = 20260416
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t', ' /* c */ ', ' -- c\n', '\r\n'])
  const names = ['t', 'u', 'x1', 'from', 'select', 'count', 'Total', 'mod', '`t`', '`b c`', '`select`', 'a', 'dual', 'constructor', '`a``b`']
  const dbs = ['d', 'db', '`db1`', '`my db`', 'select', 'if']
  const cols = ['a', 'b', '`c d`', 'select', '`x``y`', 'constructor']
  const values = ['1', '-2', '0x1f', '1.5', "'s'", "'it''s'", 'NULL', 'TRUE', '?', '@v', 'a', 't.a', 'a + 1', 'COUNT(*)',
    'IF(1,2,3)', 'CURRENT_TIMESTAMP', 'CAST(1 AS CHAR)', '"dq"', '1 IS NULL', 'DEFAULT', 'ROW(1)']
  const tails = ['', '', '', '', ' ', ' /*t*/', ' -- t\n', ';', '\n', ' x', ' ON DUPLICATE KEY UPDATE a = 1', ' SELECT 1',
    ' SET a = 1', ' FROM u', ' PARTITION (p)', ' AS x']
  const out = new Set<string>()
  while (out.size < count) {
    const mods: string[] = []
    if (rng() < 0.2) mods.push(kw(pick(['LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED', 'QUICK'])))
    if (rng() < 0.2) mods.push(kw('IGNORE'))
    const into = rng() < 0.8 ? kw('INTO') : ''
    const prefix = [kw('INSERT'), ...mods, into].filter((part) => part !== '').join(ws())
    const table = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(names)}`
    const colCount = rng() < 0.1 ? 0 : 1 + Math.floor(rng() * 3)
    const colList: string[] = []
    for (let idx = 0; idx < colCount; idx += 1) colList.push(pick(cols))
    const withCols = rng() < 0.7
    const colsPart = withCols ? `${ws()}(${colList.join(pick([',', ', ', ',\n']))})` : ''
    const rowCount = 1 + Math.floor(rng() * 3)
    const rows: string[] = []
    for (let r = 0; r < rowCount; r += 1) {
      // Row width follows the column count most of the time, so valid and mismatched rows both occur
      const width = rng() < 0.85 && withCols ? colCount : Math.floor(rng() * 3)
      const vals: string[] = []
      for (let idx = 0; idx < width; idx += 1) vals.push(pick(values))
      rows.push(`(${vals.join(pick([',', ', ']))})`)
    }
    const valuesWord = rng() < 0.92 ? kw('VALUES') : kw(pick(['VALUE', 'ROWS', 'SET']))
    const sql = `${prefix}${ws()}${pick(['', '', '', ' ', '  '])}${table}${colsPart}${ws()}${valuesWord}${ws()}${rows.join(pick([',', ', ', ',\n']))}`
    out.add(`${sql}${pick(tails)}`)
  }
  return [...out]
}

const GENERATED = generate(3000)
export const inputs = [...new Set([...FIXED, ...GENERATED])]
if (import.meta.main) {

let handled = 0
let handledInsert = 0
let fellBack = 0
for (const sql of inputs) {
  const messages = [...checkInput(sql), ...checkSequence(sql), ...checkMutation(sql)]
  const fast = tryFast(sql, candOpts) as any
  if (fast === UNSUPPORTED) {
    fellBack += 1
  } else {
    handled += 1
    if (fast.ast?.type === 'insert') handledInsert += 1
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
  const file = path.join(OUT.dir(), `b4-${String(regressionIndex).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({ sql, messages: failures.find((f) => f.sql === sql)?.messages }, null, 2)}\n`)
}

console.log(`inputs:              ${inputs.length} (fixed ${FIXED.length}, generated ${GENERATED.length})`)
console.log(`handled:             ${handled} (insert ${handledInsert}, other ${handled - handledInsert})`)
console.log(`fell back:           ${fellBack}`)
console.log(`guard violations:    ${guardViolations}`)
console.log(`failing inputs:      ${failures.length}`)
for (const f of failures.slice(0, 20)) {
  console.log(`  ${JSON.stringify(f.sql)}`)
  for (const m of f.messages) console.log(`    ${m}`)
}
process.exit(failures.length > 0 || guardViolations > 0 ? 1 : 0)
}
