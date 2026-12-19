import { projectReference } from './nested-projection.mts'
// Differential check for increment B20 of the MySQL fast path: CREATE DATABASE and CREATE SCHEMA,
// and CREATE [UNIQUE] INDEX.
//   CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] [db.]name
//   CREATE [UNIQUE] INDEX name [USING {BTREE | HASH}] ON [db.]tbl (col [ASC | DESC] [, ...]*)
//     [USING {BTREE | HASH}]*
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass the guard for their statement type, and have string-array
//     tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b18.
// Minimized mismatches are written to bench-results/mismatches/b20-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b20.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isCreateDatabase, isCreateSchema, isCreateIndex, isCreateTable } from '../test/types/mysql/types.guard.ts'
import { holdsForAll } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b20')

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

// The guard for the statement the fast path returned. The create node is matched by its keyword
// and, for a table, its create_definitions shape is left to the table guard.
function guardHolds(ast: any): boolean | null {
  if (ast?.type !== 'create') return null
  if (ast.keyword === 'database') return isCreateDatabase(ast)
  if (ast.keyword === 'schema') return isCreateSchema(ast)
  if (ast.keyword === 'index') return isCreateIndex(ast)
  if (ast.keyword === 'table') return isCreateTable(ast)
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
  // CREATE DATABASE and SCHEMA
  'CREATE DATABASE db', 'create database db', 'Create Database Db', 'CREATE SCHEMA db', 'create schema db',
  'CREATE DATABASE IF NOT EXISTS test_db', 'create database if not exists x', 'CREATE SCHEMA IF NOT EXISTS `x`',
  'CREATE DATABASE `my db`', 'CREATE DATABASE `IF`', 'CREATE DATABASE `a.b`', 'CREATE DATABASE `select`',
  'CREATE DATABASE `a``b`', 'CREATE DATABASE select', 'CREATE DATABASE constructor', 'CREATE DATABASE status',
  'CREATE DATABASE not', 'CREATE DATABASE exists', 'CREATE DATABASE if', 'CREATE DATABASE dual', 'CREATE DATABASE dualx',
  'CREATE DATABASE Test_DB', 'CREATE DATABASE a.b', 'create database `x`.`y`', 'CREATE DATABASE a . b',
  'CREATE DATABASE dualx.t', 'CREATE SCHEMA a.b', 'CREATE DATABASE x /* c */', '/* c */ CREATE DATABASE x',
  'CREATE DATABASE\nx', '  CREATE DATABASE x  ', 'CREATE DATABASE\tx', 'CREATE DATABASE IF NOT EXISTS a.b',
  'CREATE DATABASE IF NOT EXISTS `a`.`b`',
  // CREATE DATABASE declines and near misses
  'CREATE DATABASE', 'CREATE DATABASE IF', 'CREATE DATABASE IF NOT', 'CREATE DATABASE IF NOT EXISTS',
  'CREATE DATABASE IF EXISTS x', 'CREATE DATABASE x;', 'CREATE DATABASE x y', 'CREATE DATABASE a.b.c',
  'CREATE DATABASE 123', 'CREATE DATABASE 1abc', 'CREATE DATABASE ``', 'CREATE DATABASE `a:b`',
  'CREATE DATABASE x CHARACTER SET utf8', 'CREATE DATABASE x CHARSET utf8mb4', 'CREATE DATABASE x COLLATE utf8_bin',
  'CREATE DATABASE x DEFAULT CHARACTER SET utf8', 'CREATE DATABASE x ENCRYPTION = "Y"', 'CREATE DATABASE . x',
  'CREATE DATABASE a.', 'CREATE DATABASE "x"', "CREATE DATABASE 'x'", 'CREATE DATABASE x.`y` z',
  'CREATE DATABASE reading', 'CREATE DATABASE select.x', 'CREATE DATABASE x.select',
  'CREATE DATABASE x(', 'CREATE DATABASE @x', 'CREATE DATABASE x:y',
  // CREATE INDEX: valid forms
  'CREATE INDEX i ON t (a)', 'create index i on t (a)', 'Create Index I On T (A)', 'CREATE UNIQUE INDEX iu ON ix (a, c)',
  'create unique index iu on ix (a, c)', 'CREATE INDEX `my i` ON t (a)', 'CREATE INDEX i ON `a b` (a)',
  'CREATE INDEX i ON t (`a b`)', 'CREATE INDEX i ON t (A, a)', 'CREATE INDEX i ON t (a, a)',
  'CREATE INDEX i ON t (a DESC, b ASC)', 'CREATE INDEX i ON t (a desc)', 'CREATE INDEX i ON t (a asc)',
  'CREATE INDEX i ON t (a desc, b)', 'CREATE INDEX i ON t (`a` DESC)', 'CREATE INDEX i ON t (a, b, c, d)',
  'CREATE INDEX i ON db.t (a)', 'CREATE INDEX i ON `db`.`t` (a)', 'CREATE INDEX i ON db.`t` (a)',
  'CREATE INDEX i ON t2.dualx (a)', 'CREATE INDEX i ON dualx.t (a)', 'CREATE INDEX i ON dualx (a)',
  'CREATE INDEX i ON dual_ (a)', 'CREATE INDEX i ON DUALX (a)', 'CREATE INDEX i ON `dual` (a)',
  'CREATE INDEX i ON `dual`.t (a)', 'CREATE INDEX i ON t.`dual` (a)', 'CREATE INDEX i ON 1t (a)',
  'CREATE INDEX i ON t (dualx)', 'CREATE INDEX i ON t (dual)', 'CREATE INDEX i ON t (dual_a)',
  'CREATE INDEX i ON t (dualx, a)', 'CREATE INDEX i ON t (select)', 'CREATE INDEX `if` ON t (a)',
  'CREATE INDEX if ON t (a)', 'CREATE INDEX i ON t (`a:b`)', 'CREATE INDEX `a:b` ON t (a)',
  'CREATE INDEX i USING BTREE ON t (a)', 'CREATE INDEX i USING HASH ON t (a)', 'CREATE INDEX i USING btree ON t (a)',
  'CREATE INDEX i ON t (a) USING BTREE', 'CREATE INDEX i ON t (a) USING HASH', 'CREATE INDEX i ON t (a) using hash',
  'CREATE INDEX i ON t (a) USING BTREE USING HASH', 'CREATE INDEX i ON t (a) using hash using btree',
  'CREATE INDEX i USING BTREE ON t (a) USING HASH', 'CREATE UNIQUE INDEX i USING hash ON t (a) using BTREE',
  'CREATE UNIQUE INDEX i USING HASH ON t (a)', 'CREATE UNIQUE INDEX i ON t (a) USING BTREE',
  'CREATE INDEX i ON t (a)\n', '  CREATE INDEX i ON t (a)  ', 'CREATE INDEX i ON t (a) /* c */',
  'CREATE INDEX /* c */ i ON t (a)', 'CREATE INDEX i ON t (a /* c */)', 'CREATE INDEX i\nON\tt\n(a,\nb)',
  'CREATE INDEX i ON t (a) USING BTREE /* c */', 'CREATE INDEX i ON t(a)', 'CREATE INDEX i ON t(a,b)',
  'CREATE INDEX constructor ON t (a)', 'CREATE INDEX i ON constructor (a)', 'CREATE INDEX i ON t (status)',
  'CREATE INDEX i ON t (a) USING BTREE /* x */ USING HASH',
  // CREATE INDEX: declines and near misses
  'CREATE INDEX select ON t (a)', 'CREATE INDEX i ON select (a)', 'CREATE INDEX i ON t (t.a)',
  'CREATE INDEX i ON t (db.t.a)', 'CREATE INDEX i ON t (x.a)', 'CREATE INDEX i ON t (a+1)',
  'CREATE INDEX i ON t (a(10))', 'CREATE INDEX i ON t (a(10) DESC)', 'CREATE INDEX i ON t (a DESC, b(5))',
  'CREATE INDEX i ON t (a) ASC DESC', 'CREATE INDEX i ON t (`a`) ASC', 'CREATE INDEX i ON t ()', 'CREATE INDEX i ON t (a,)',
  'CREATE INDEX i ON t (a', 'CREATE INDEX i ON t a', 'CREATE INDEX i t (a)', 'CREATE INDEX ON t (a)',
  'CREATE INDEX i ON (a)', 'CREATE INDEX i ON t (a);', 'CREATE INDEX i ON t (a) USING BTREEX',
  'CREATE INDEX i ON t (a) USING', 'CREATE INDEX i USING ON t (a)', 'CREATE INDEX i ON t (a) USING BTREE ON',
  'CREATE INDEX i ON t (1)', 'CREATE INDEX i ON t (``)', 'CREATE INDEX i ON t (a) VISIBLE',
  'CREATE INDEX i ON t (a) COMMENT \'x\'', 'CREATE INDEX i ON t (a) ALGORITHM=INPLACE', 'CREATE INDEX i ON t (a) LOCK=NONE',
  'CREATE INDEX i ON t (a) KEY_BLOCK_SIZE=4', 'CREATE INDEX i ON t (a) KEY_BLOCK_SIZE 4',
  'CREATE INDEX i ON t (a) USING BTREE KEY_BLOCK_SIZE=4', 'CREATE INDEX i ON t (a) KEY_BLOCK_SIZE=4 USING BTREE',
  'CREATE INDEX i ON t (a) USING HASH KEY_BLOCK_SIZE=4', 'CREATE FULLTEXT INDEX i ON t (a)',
  'CREATE SPATIAL INDEX i ON t (a)', 'CREATE UNIQUE FULLTEXT INDEX i ON t (a)', 'CREATE INDEX i ON t (a);\n',
  'CREATE INDEX i ON dual (a)', 'CREATE INDEX i ON dual.t (a)', 'CREATE INDEX i ON t (a) ALGORITHM INPLACE',
  'CREATE INDEX i ON t (a) USING HASH ON', 'CREATE UNIQUE i ON t (a)', 'CREATE UNIQUE INDEX ON t (a)',
  'CREATE INDEX', 'CREATE INDEX i', 'CREATE INDEX i ON', 'CREATE INDEX i ON t', 'CREATE INDEX i ON t (',
  'CREATE INDEX i ON t (a) extra', 'CREATE INDEX i ON t (a) USING BTREE extra', 'CREATE INDEX i ON t (a),',
  'CREATE INDEX i ON t (a) ,', 'CREATE INDEX i ON t (a b)', 'CREATE INDEX i ON t (a, b c)',
  'CREATE INDEX i ON t (a DESC ASC)', 'CREATE INDEX i ON t (a COLLATE utf8_bin)', 'CREATE INDEX i ON t (a ) ON',
  'CREATE INDEX i ON t (a.b.c.d)', 'CREATE INDEX i ON `a`.`b`.`c` (a)', 'CREATE INDEX i ON t.select (a)',
  'CREATE INDEX i ON t (a) ON t', 'CREATE INDEX i ON t (`select`)', 'CREATE INDEX i ON t (`a``b`)',
  'CREATE INDEX i ON t (`a``b`) DESC', 'CREATE UNIQUE INDEX i ON t (a) USING BTREE USING HASH',
  'CREATE TABLE t (a int)', 'CREATE INDEX i ON t (a int)',
  // CREATE DATABASE and CREATE INDEX must not change the TABLE forms
  'CREATE TABLE dualx AS SELECT 1', 'CREATE TABLE t (a int)',
]

// Generated inputs: an enumerated cross product of the statement parts, with casing and
// spacing variants. The size is the product of the list lengths, so no input is requested
// beyond what the generator produces.
const KW = (word: string): string[] => [word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase()]
const SEPARATORS = [' ', '  ', '\n', '\t']
const DB_NAMES = ['db', '`db 1`', '`select`', '`a``b`', 'select', 'a.b', '`x`.`y`', '123', 'dualx', 'IF']
const IF_CLAUSES = ['', 'IF NOT EXISTS', 'if not exists', 'IF EXISTS']
const DB_TAILS = ['', ' ;', ' CHARACTER SET utf8', ' COLLATE x']
const IDX_NAMES = ['i', '`my i`', 'select', 'dualx', 'if']
const TABLE_NAMES = ['t', 'db.t', '`db`.`t`', 'dualx', 'dual', 'select', '`dual`.t', '1t']
const COLUMN_SETS = [
  ['a'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd'],
]
const ORDERS = ['', ' ASC', ' DESC', ' asc', ' desc']
const USINGS = ['', 'USING BTREE', 'using hash', 'USING btree', 'USING HASH']
const DECLINE_ORDERS = [' DESC ASC', ' ASC DESC', ' COLLATE x']
const DECLINE_TAILS = ['', ' ;', ' VISIBLE', ' COMMENT \'x\'', ' ALGORITHM=INPLACE', ' KEY_BLOCK_SIZE=4']

const generated = new Set<string>()

for (const dbName of DB_NAMES) {
  for (const createKw of KW('CREATE')) {
    for (const kind of KW('DATABASE').concat(KW('SCHEMA'))) {
      for (const ifClause of IF_CLAUSES) {
        for (const tail of DB_TAILS) {
          const ifPart = ifClause === '' ? '' : `${ifClause} `
          generated.add(`${createKw} ${kind} ${ifPart}${dbName}${tail}`)
        }
      }
    }
  }
}

for (const idxName of IDX_NAMES) {
  for (const table of TABLE_NAMES) {
    for (const columns of COLUMN_SETS) {
      for (const createKw of KW('CREATE')) {
        for (const uniqueClause of ['', 'UNIQUE ', 'unique ']) {
          for (const usingPre of USINGS) {
            for (const usingPost of USINGS) {
              for (const sep of SEPARATORS) {
                const colPart = columns.map((c, i) => `${c}${ORDERS[(i + columns.length) % ORDERS.length]}`).join(', ')
                const pre = usingPre === '' ? '' : `${usingPre} `
                const post = usingPost === '' ? '' : ` ${usingPost}`
                generated.add(`${createKw} ${uniqueClause}INDEX ${pre}${idxName}${sep}ON ${table} (${colPart})${post}`)
              }
            }
          }
        }
      }
    }
  }
}

for (const table of TABLE_NAMES) {
  for (const columns of COLUMN_SETS) {
    for (const decline of DECLINE_ORDERS) {
      for (const tail of DECLINE_TAILS) {
        const colPart = columns.map((c, i) => (i === 0 ? `${c}${decline}` : c)).join(', ')
        generated.add(`CREATE INDEX i ON ${table} (${colPart})${tail}`)
      }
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
  const file = path.join(OUT.dir(), `b20-${String(regressionIndex).padStart(3, '0')}.json`)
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
