import { projectReference } from './nested-projection.mts'
// Differential check for increment B8 of the MySQL fast path: CREATE [TEMPORARY] TABLE
// [IF NOT EXISTS] [db.]tbl (column definitions and table-level PRIMARY KEY) [ENGINE=name]
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass isCreateTable, and have string-array tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b7.
// Minimized mismatches are written to bench-results/mismatches/b8-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b8.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isCreateTable } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b8')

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

// Fixed cases: valid forms first, then near misses and declines.
const FIXED: string[] = [
  // Valid single columns and types
  'CREATE TABLE t (id INT)', 'CREATE TABLE t (id INT, v INT)', 'create table t (id int)', 'CREATE TABLE t (`id` INT)',
  'CREATE TABLE d.t (id INT)', 'CREATE TABLE `d`.`t` (`id` INT)', 'CREATE TEMPORARY TABLE t (id INT)',
  'CREATE TABLE IF NOT EXISTS t (id INT)', 'CREATE TEMPORARY TABLE IF NOT EXISTS T.test123 (id DOUBLE PRIMARY KEY)',
  'CREATE TABLE t (id INTEGER)', 'CREATE TABLE t (a TINYINT, b SMALLINT, c MEDIUMINT, d BIGINT, e FLOAT, f DOUBLE)',
  'CREATE TABLE t (a INT(11))', 'CREATE TABLE t (a INT(0))', 'CREATE TABLE t (a INT(011))', 'CREATE TABLE t (a INT(999))',
  'CREATE TABLE t (a DECIMAL)', 'CREATE TABLE t (a DECIMAL(5))', 'CREATE TABLE t (a DECIMAL(10,2))', 'CREATE TABLE t (a DECIMAL(65,30))',
  'CREATE TABLE t (a DECIMAL(10,11))', 'CREATE TABLE t (a DECIMAL(0))', 'CREATE TABLE t (a DECIMAL(10, 2))',
  'CREATE TABLE t (a VARCHAR)', 'CREATE TABLE t (a VARCHAR(0))', 'CREATE TABLE t (a VARCHAR(8))', 'CREATE TABLE t (a VARCHAR(65535))',
  'CREATE TABLE t (a VARCHAR(01))', 'CREATE TABLE t (a CHAR)', 'CREATE TABLE t (a CHAR(255))', 'CREATE TABLE t (a CHAR(256))',
  'CREATE TABLE t (a TEXT)', 'CREATE TABLE t (a DATETIME)', 'CREATE TABLE t (a DATE)', 'CREATE TABLE t (a JSON)', 'CREATE TABLE t (a BOOLEAN)',
  'CREATE TABLE t (a date, b text, c json)', 'CREATE TABLE t (a Int, B Decimal(4,1))',
  // UNSIGNED
  'CREATE TABLE t (a INT UNSIGNED)', 'CREATE TABLE t (a int unsigned)', 'CREATE TABLE t (a INT(11) UNSIGNED)',
  'CREATE TABLE t (a BIGINT UNSIGNED)', 'CREATE TABLE t (a DOUBLE UNSIGNED)', 'CREATE TABLE t (a DECIMAL(10,2) UNSIGNED)',
  'CREATE TABLE t (a INT ZEROFILL)', 'CREATE TABLE t (a CHAR(1) UNSIGNED)', 'CREATE TABLE t (a TEXT UNSIGNED)',
  // Options: NOT NULL, NULL, DEFAULT, AUTO_INCREMENT, PRIMARY KEY, UNIQUE
  'CREATE TABLE t (id INT PRIMARY KEY)', 'CREATE TABLE t (id INT PRIMARY KEY, v INT)', 'CREATE TABLE t (id INT NOT NULL)',
  'CREATE TABLE t (id INT NULL)', 'CREATE TABLE t (id INT NOT NULL PRIMARY KEY)', 'CREATE TABLE t (id INT PRIMARY KEY NOT NULL)',
  'CREATE TABLE t (id INT NOT NULL AUTO_INCREMENT)', 'CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY)',
  'CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY NOT NULL)', 'CREATE TABLE t (id INT NOT NULL DEFAULT 1)',
  'CREATE TABLE t (id INT DEFAULT 1 NOT NULL)', 'CREATE TABLE t (id INT DEFAULT 0)', 'CREATE TABLE t (id INT DEFAULT 00)',
  'CREATE TABLE t (id INT DEFAULT 12345678901234567890)', "CREATE TABLE t (id VARCHAR(8) DEFAULT 'x')",
  "CREATE TABLE t (id VARCHAR(8) DEFAULT 'it''s')", "CREATE TABLE t (id VARCHAR(8) DEFAULT 'a\\'b')", "CREATE TABLE t (id VARCHAR(8) DEFAULT '')",
  'CREATE TABLE t (a INT UNIQUE)', 'CREATE TABLE t (a INT UNIQUE KEY)', 'CREATE TABLE t (a INT UNIQUE PRIMARY KEY)',
  'CREATE TABLE t (a INT UNIQUE KEY NOT NULL DEFAULT 2)', 'CREATE TABLE t (a INT, b INT UNIQUE)',
  'CREATE TABLE t (a INT NOT NULL, n BIGINT NULL)', 'CREATE TABLE t (a BIGINT NOT NULL, n BIGINT NULL)',
  // Table-level PRIMARY KEY and ENGINE
  'CREATE TABLE t (a INT, PRIMARY KEY (a))', 'CREATE TABLE t (a INT, b INT, PRIMARY KEY (a, b))', 'CREATE TABLE t (a INT, PRIMARY KEY (z))',
  'CREATE TABLE t (a INT, PRIMARY KEY (a, z))', 'CREATE TABLE t (a INT PRIMARY KEY, PRIMARY KEY (a))', 'CREATE TABLE t (a INT, PRIMARY KEY (`a`))',
  'CREATE TABLE t (a INT) ENGINE=MEMORY', 'CREATE TABLE t (a INT) ENGINE = MEMORY', 'CREATE TABLE t (a INT) ENGINE MEMORY',
  'CREATE TABLE t (a INT) ENGINE=memory', 'CREATE TABLE t (a INT) ENGINE=mysql', 'CREATE TABLE t (a INT) ENGINE=InnoDB',
  'CREATE TABLE t (a INT PRIMARY KEY) ENGINE=MEMORY', 'CREATE TABLE t (a INT, PRIMARY KEY (a)) ENGINE=MEMORY',
  // Casing, whitespace and comments
  'CREATE /* c */ TABLE t (a INT)', 'CREATE TABLE t /* c */ (a INT)', 'CREATE TABLE t (/* c */ a INT)', 'CREATE TABLE t (a /* c */ INT)',
  'CREATE TABLE t (a INT /* c */)', 'CREATE TABLE t (a INT) /* c */', 'CREATE TABLE t (a INT) -- c\n', 'CREATE\tTABLE\nt\r\n(a\nINT)',
  '  CREATE TABLE t (a INT)  ', 'CREATE TABLE t (a INT PRIMARY /* c */ KEY)',
  // Names: keywords and quoted identifiers
  'CREATE TABLE t (`select` INT)', 'CREATE TABLE t (`a b` INT)', 'CREATE TABLE t (`a``b` INT)', 'CREATE TABLE t (`a:b` INT)',
  'CREATE TABLE t (status INT)', 'CREATE TABLE t (ID INT, Name VARCHAR(4))', 'CREATE TABLE t (key_1 INT)',
  'CREATE TABLE t (a INT, a INT)', 'CREATE TABLE if (a INT)', 'CREATE TABLE t (temporary INT)',
  // Near misses: Peggy rejects these, so the fast path must decline
  'CREATE TABLE t ()', 'CREATE TABLE t (id INT,)', 'CREATE TABLE t (id INT', 'CREATE TABLE t (id INT DEFAULT_TEST INT)',
  'CREATE TABLE t (id INT, )', 'CREATE TABLE t (id INT id INT)', 'CREATE TABLE t (id)', 'CREATE TABLE t (id INT PRIMARY KEY PRIMARY KEY)',
  'CREATE TABLE t (int INT)', 'CREATE TABLE t (a CHAR(1) UNSIGNED)', 'CREATE TABLE t (a INT(1,2))', 'CREATE TABLE t (a VARCHAR(1,2))',
  'CREATE TABLE t (a INT DEFAULT -1)', 'CREATE TABLE t (a INT DEFAULT - 1)', "CREATE TABLE t (a INT DEFAULT 'a' 'b')",
  'CREATE TABLE t (a INT DEFAULT "x")', 'CREATE TABLE t (a INT DEFAULT 1.5)', 'CREATE TABLE t (a INT DEFAULT NULL)',
  'CREATE TABLE t (a INT DEFAULT CURRENT_TIMESTAMP)', 'CREATE TABLE t (a INT DEFAULT 1 + 2)', 'CREATE TABLE t (a INT DEFAULT x)',
  'CREATE TABLE t (a INT NOT NULL NULL)', 'CREATE TABLE t (a INT NULL NOT NULL)', 'CREATE TABLE t (a INT DEFAULT 1 DEFAULT 2)',
  'CREATE TABLE t (a INT AUTO_INCREMENT AUTO_INCREMENT)', 'CREATE TABLE t (a INT UNIQUE UNIQUE)', 'CREATE TABLE t (a INT NOTNULL)',
  'CREATE TABLE t (a INT PRIMARYKEY)', 'CREATE TABLE t (a INTX)', 'CREATE TABLE t (a INT PRIMARY)', 'CREATE TABLE t (a INT NOT)',
  'CREATE TABLE t (a INT CHARACTER SET utf8mb4)', 'CREATE TABLE t (a INT COLLATE utf8mb4_bin)', 'CREATE TABLE t (a INT COMMENT \'x\')',
  'CREATE TABLE t (a INT REFERENCES u (id))', 'CREATE TABLE t (a INT CHECK (a > 0))', 'CREATE TABLE t (a INT GENERATED ALWAYS AS (1))',
  'CREATE TABLE t (a INT, PRIMARY KEY ())', 'CREATE TABLE t (a INT, PRIMARY KEY (a,))', 'CREATE TABLE t (a INT, PRIMARY (a))',
  'CREATE TABLE t (a INT, PRIMARY KEY a)', 'CREATE TABLE t (a INT, PRIMARY KEY (z.a))', 'CREATE TABLE t (a INT, PRIMARY KEY (`a:b`))',
  'CREATE TABLE t (a INT, KEY (a))', 'CREATE TABLE t (a INT, INDEX ix (a))', 'CREATE TABLE t (a INT, UNIQUE KEY uk (a))',
  'CREATE TABLE t (a INT) ENGINE', 'CREATE TABLE t (a INT) ENGINE=', 'CREATE TABLE t (a INT) ENGINE=`x`', 'CREATE TABLE t (a INT) ENGINE=1',
  'CREATE TABLE t (a INT) ENGINE=MEMORY ENGINE=MEMORY', 'CREATE TABLE t (a INT) ENGINE=MEMORY,', 'CREATE TABLE t (a INT) ENGINE=MEMORY;',
  'CREATE TABLE t (a INT);', 'CREATE TABLE t (a INT) ;', 'CREATE TABLE t (a INT) AUTO_INCREMENT=2', 'CREATE TABLE t (a INT) COMMENT=\'x\'',
  'CREATE TABLE t (a INT) CHARSET=utf8', 'CREATE TABLE t (a INT) ENGINE=MEMORY, ENGINE=MEMORY', 'CREATE TABLE t (a INT) IGNORE',
  'CREATE TABLE t AS (a INT)', 'CREATE TABLE t AS SELECT (a INT)', 'CREATE TABLE t (a INT) AS SELECT 1', 'CREATE TABLE t (a INT) LIKE u',
  'CREATE TABLE t (a INT) PARTITION BY HASH(a)', 'CREATE TABLE t (a INT, b)', 'CREATE TABLE t (a INT b INT)', 'CREATE TABLE t (a INT, , b INT)',
  'CREATE TABLE t (a INT(), b INT)', 'CREATE TABLE t (a INT(11)(12))', 'CREATE TABLE t ((a INT))', 'CREATE TABLE t (a INT))',
  'CREATE TABLE t (a INT) (b INT)', 'CREATE TABLE t (a INT) ENGINE=MEMORY x', 'CREATE TABLE t (a INT, b INT) SELECT 1',
  'CREATE TABLE t (a INT) x', 'CREATE TABLE t (a INT DEFAULT \'x\\\')', "CREATE TABLE t (a INT DEFAULT 'x",
]

// Generated inputs: column lists built from types, options, table keys and table options, with
// casing, comments, backticks and punctuation near misses.
function generate(count: number): string[] {
  let state = 20260501
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const kw = (word: string) => pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
  const ws = () => pick([' ', ' ', '  ', '\n', '\t'])
  const cmt = () => pick(['', '', '', '/*c*/', ' -- c\n'])
  const sized = [
    'INT', 'INT(11)', 'INT(0)', 'INT(011)', 'INTEGER', 'BIGINT', 'BIGINT(20)', 'TINYINT', 'SMALLINT', 'MEDIUMINT', 'DOUBLE', 'FLOAT',
    'DECIMAL', 'DECIMAL(5)', 'DECIMAL(10,2)', 'DECIMAL(10, 2)', 'DECIMAL(0)', 'VARCHAR', 'VARCHAR(0)', 'VARCHAR(8)', 'VARCHAR(01)',
    'CHAR', 'CHAR(1)', 'CHAR(255)', 'TEXT', 'TEXT(10)', 'DATETIME', 'DATETIME(3)', 'DATE', 'JSON', 'BOOLEAN', 'YEAR', 'BLOB',
    'VARBINARY(4)', 'BIT(3)', 'TIMESTAMP', 'TIME', 'LONGTEXT', 'MEDIUMTEXT',
  ]
  const unsignedOk = ['INT', 'INT(11)', 'BIGINT', 'DOUBLE', 'DECIMAL(10,2)', 'DECIMAL']
  const defaults = ['DEFAULT 1', 'DEFAULT 0', "DEFAULT 'x'", "DEFAULT 'it''s'", 'DEFAULT 00', 'DEFAULT -1', 'DEFAULT NULL', 'DEFAULT CURRENT_TIMESTAMP', 'DEFAULT 1.5']
  const colOpts = ['NOT NULL', 'NULL', 'AUTO_INCREMENT', 'PRIMARY KEY', 'UNIQUE', 'UNIQUE KEY', 'PRIMARY KEY', 'DEFAULT 1', "DEFAULT 'x'", 'DEFAULT -1']
  const names = ['a', 'b', 'id', 'v', 'Name', 'status', '`x y`', '`a``b`', '`select`', 'key_1', 'c1', 'int', 'key', 'a:b', '`a:b`']
  const tblNames = ['t', 't2', '`t x`', 'T', 'test123']
  const dbs = ['d', '`db 1`']
  const engines = ['MEMORY', 'memory', 'InnoDB', 'mysql', 'mvcc', '`x`', '1']
  const out = new Set<string>()
  while (out.size < count) {
    // Column list: 1 to 4 columns, each with a type, optional UNSIGNED, and up to 3 options
    const cols: string[] = []
    const n = 1 + Math.floor(rng() * 4)
    for (let i = 0; i < n; i += 1) {
      const type = pick(sized)
      const unsigned = rng() < 0.15 && unsignedOk.some((t) => type.startsWith(t)) ? ` ${kw('UNSIGNED')}` : ''
      const optCount = Math.floor(rng() * 4)
      const opts: string[] = []
      for (let j = 0; j < optCount; j += 1) opts.push(rng() < 0.2 ? pick(defaults) : pick(colOpts))
      const name = pick(names)
      cols.push(`${name}${ws()}${kw(type)}${unsigned}${opts.map((o) => ` ${kw(o)}`).join('')}`)
    }
    if (rng() < 0.4) cols.push(`${kw('PRIMARY')} ${kw('KEY')}${ws()}(${pick(['a', 'id', '`a`', 'b, a', 'v'])})`)
    let list = cols.join(`,${cmt()}${ws()}`)
    // Near-miss edits: trailing comma, missing comma, missing paren, duplicate PRIMARY KEY
    const edit = rng()
    if (edit < 0.05) list += ','
    else if (edit < 0.08) list = list.replace(',', ' ')
    else if (edit < 0.10) list = `${list}, ${kw('PRIMARY')} ${kw('KEY')} (id)`
    const close = rng() < 0.04 ? '' : ')'
    const tableOpts = rng() < 0.3 ? ` ${kw('ENGINE')}${pick(['=', ' = ', ' '])}${pick(engines)}` : ''
    const ifPart = rng() < 0.2 ? ` ${kw('IF')} ${kw('NOT')} ${kw('EXISTS')}` : ''
    const temp = rng() < 0.2 ? `${kw('TEMPORARY')} ` : ''
    const nameText = `${rng() < 0.3 ? `${pick(dbs)}.` : ''}${pick(tblNames)}`
    out.add(`${kw('CREATE')} ${temp}${kw('TABLE')}${ifPart} ${nameText} (${list}${close}${tableOpts}`)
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
  const file = path.join(OUT.dir(), `b8-${String(regressionIndex).padStart(3, '0')}.json`)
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
