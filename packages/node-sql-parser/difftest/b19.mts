import { projectReference } from './nested-projection.mts'
// Differential check for increment B19 of the MySQL fast path: user and system variables,
// `@name` and `@@name` with optional scope and member chains, in expressions and as SET targets.
//   @name | @@name, followed by .part [.part ...] (no whitespace in the form)
//   SET [GLOBAL | SESSION | LOCAL | PERSIST | PERSIST_ONLY] @name = expr
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify), with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Handled results pass the guard for their statement type, and have string-array
//     tableList and columnList.
//   - Success, failure, success sequences and mutate-then-reparse, as in b18.
// Minimized mismatches are written to bench-results/mismatches/b19-NNN.json.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b19.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSetStatement, isSelect, isUpdate, isCreateTable } from '../test/types/mysql/types.guard.ts'
import { holdsForAll } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b19')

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

// The guard for the statement type the fast path returned. A statement type with no guard
// here is counted as a type issue, not a failure.
function guardHolds(ast: any): boolean | null {
  if (ast?.type === 'set') return isSetStatement(ast)
  if (ast?.type === 'select') return isSelect(ast)
  if (ast?.type === 'update') return isUpdate(ast)
  if (ast?.type === 'create') return isCreateTable(ast)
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
  // Expressions: names, casing, reserved words, dollar and digits, non-ASCII
  'SELECT @a', 'SELECT @@a', 'SELECT @A', 'SELECT @@A', 'SELECT @select', 'SELECT @@select', 'SELECT @x_1',
  'SELECT @a$b', 'SELECT @a1', 'SELECT @ab1c', 'SELECT @_a', 'SELECT @@_', 'SELECT @é', 'SELECT @中文',
  'SELECT @a$', 'SELECT @a.b$c', 'SELECT @a1.b2', 'SELECT @a.1b', 'SELECT @a.select', 'SELECT @a.constructor',
  // Scopes and member chains
  'SELECT @@global.x', 'SELECT @@session.x', 'SELECT @@local.x', 'SELECT @@persist.x', 'SELECT @@GLOBAL.x',
  'SELECT @@global.max_connections', 'SELECT @a.b', 'SELECT @a.b.c', 'SELECT @@a.b.c', 'SELECT @a.b.c.d',
  'SELECT @@global', 'SELECT @@session', 'SELECT @@local', 'SELECT @@persist', 'SELECT @@global.session',
  'SET GLOBAL @a.b.c = 1', 'SET @@global.b.c = 1', 'SET @@a.b.c.d = 1', 'SET SESSION @@global = 1',
  // Select list, alias and clauses
  'SELECT @a AS c', 'SELECT @a c', 'SELECT @a AS `c d`', 'SELECT a, @a FROM t', 'SELECT @a, @@b FROM t',
  'SELECT a FROM t WHERE @a = 1', 'SELECT a FROM t WHERE a = @@b', 'SELECT a FROM t ORDER BY @a',
  'SELECT a FROM t ORDER BY @a DESC', 'SELECT a FROM t GROUP BY @a', 'SELECT a FROM t GROUP BY a HAVING @a > 1',
  'SELECT a FROM t JOIN u ON @a = u.a', 'SELECT a FROM t JOIN u ON t.a = @@b', 'SELECT * FROM (SELECT @a AS x) AS d',
  'SELECT a FROM (SELECT @a AS x) d', 'SELECT CONCAT(@a, b) FROM t', 'SELECT CAST(@a AS CHAR)',
  'SELECT CASE WHEN @a THEN 1 END', 'SELECT CASE @a WHEN 1 THEN 2 END', 'SELECT @a + 1', 'SELECT -@a',
  'SELECT @a IS NULL', 'SELECT @a = 1 AND b = 2', 'SELECT @a IN (1, 2)', 'SELECT @a BETWEEN 1 AND 2',
  'SELECT @a LIKE \'x%\'', 'SELECT (@a)', 'SELECT @a * @@b', 'SELECT @a || @b', 'SELECT @a, 1',
  'SELECT @a FROM t', 'SELECT @a;', 'select @a', 'Select @A As b',
  'INSERT INTO t (a) VALUES (@a)', 'INSERT INTO t (a, b) VALUES (@a, @@b)', 'UPDATE t SET a = @a',
  'UPDATE t SET a = @@global.x WHERE b = @c',
  'CREATE TABLE t2 AS SELECT @a AS x', 'CREATE TABLE t2 AS SELECT @a',
  // SET targets
  'SET @a = 1', 'set @a = 1', 'SET @@a = 1', 'SET @@global.x = 1', 'SET @@session.x = 4', 'SET GLOBAL @@x = 1',
  'SET SESSION @@x = 1', 'SET LOCAL @a = 1', 'SET PERSIST @@x = 1', 'SET PERSIST_ONLY @@x = 1',
  'SET @a = @b', 'SET @a = 1, @b = 2', 'SET @a = 1, @@b = 2', 'SET @a = @@global.x', 'SET @a=1',
  'SET @a = (SELECT 1)', 'SET @a = CONCAT(@b, 1)', 'SET @a = \'x\'',
  // Near misses and declines
  'SELECT @', 'SELECT @ x', 'SELECT @1', 'SELECT @1a', 'SELECT @\'a\'', 'SELECT @"a"', 'SELECT @`a`',
  'SELECT @a.', 'SELECT @a..b', 'SELECT @a := 1', 'SELECT @@', 'SELECT @@@a', 'SELECT @a@b', 'SELECT @a(1)',
  'SELECT @a.`b`', 'SELECT @a.1', 'SELECT @a.\'b\'', 'SELECT @$a', 'SELECT @a.$b', 'SELECT @@$a', 'SELECT @.a',
  'SELECT @a INTO @b', 'SELECT @a COLLATE utf8mb4_bin', 'SELECT @a COLLATE x', 'SELECT INTERVAL @a DAY',
  'SELECT DATE_ADD(d, INTERVAL @a DAY)', 'SELECT @a @b', 'SELECT @a b c', 'SELECT @a.b.c.d.e',
  'SELECT @a.b .c', 'SELECT @ a', 'SELECT @@ a', 'SELECT @a\n.b', 'SELECT @a .b', 'SELECT @a\t', 'SELECT @-a',
  'SET @a', 'SET @a := 1', 'SET @a = 1;', 'SET @a = 1 ;', 'SET @a.b = 1', 'SET @a.b.c = 1', 'SET @$a = 1',
  'SET @1 = 1', 'SET @\'a\' = 1', 'SET @a = ON', 'SET @a = OFF', 'SET @a = DEFAULT', 'SET @a = 1 @b = 2',
  'SET @@x := 1', 'SET GLOBAL @a', 'SET @a', 'SET @@', 'SET @a.',
]

// Generated inputs: an enumerated cross product of the statement parts, with casing and
// spacing variants. The size is the product of the list lengths, so no input is requested
// beyond what the generator produces.
const KW = (word: string): string[] => [word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase()]
const VARS = [
  '@a', '@@a', '@A', '@select', '@x_1', '@a$b', '@ab1', '@é', '@中文', '@a.b', '@a.b.c', '@a1.b2', '@a.b$c',
  '@@global.x', '@@session.x', '@@local.x', '@@a.b.c',
]
const BAD_VARS = ['@', '@1', "@'a'", '@"a"', '@`a`', '@a.', '@a..b', '@@', '@@@a', '@a@b', '@$a', '@a.$b']
const CONTEXTS = [
  'SELECT {v}', 'SELECT {v} AS c', 'SELECT {v} c', 'SELECT {v} + 1', 'SELECT -{v}', 'SELECT {v} IS NULL',
  'SELECT 1 WHERE {v} = 1', 'SELECT a FROM t ORDER BY {v}', 'SELECT a FROM t ORDER BY {v} DESC',
  'SELECT a FROM t GROUP BY {v}', 'SELECT a FROM t GROUP BY a HAVING {v} > 1', 'SELECT CONCAT({v}, a) FROM t',
  'SELECT CAST({v} AS CHAR)', 'SELECT CASE WHEN {v} THEN 1 END', 'SELECT a FROM t JOIN u ON {v} = u.a',
  'INSERT INTO t (a) VALUES ({v})', 'UPDATE t SET a = {v}', 'SELECT a FROM (SELECT {v} AS x) d',
  'SET {v} = 1', 'SET GLOBAL {v} = 1', 'SET SESSION {v} = {v}, {v} = 2', 'SELECT {v} COLLATE utf8mb4_bin',
]
const BAD_CONTEXTS = ['SELECT {v} INTO @b', 'SET {v} := 1', 'SELECT {v}.', 'SELECT CONCAT({v}(1))']

const generated = new Set<string>()
for (const context of CONTEXTS) {
  for (const v of VARS) {
    for (const kw of KW('SELECT')) generated.add(context.replace('SELECT', kw).split('{v}').join(v))
  }
}
for (const context of BAD_CONTEXTS) {
  for (const v of BAD_VARS) generated.add(context.split('{v}').join(v))
}
for (const v of BAD_VARS) {
  for (const context of CONTEXTS) generated.add(context.split('{v}').join(v))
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
  const file = path.join(OUT.dir(), `b19-${String(regressionIndex).padStart(3, '0')}.json`)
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
