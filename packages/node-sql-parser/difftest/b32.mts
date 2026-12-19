import { referenceParser } from './nested-projection.mts'
// Differential check for increment B32 of the MySQL fast path: CREATE TABLE column types
// added in this increment (TIME, TIMESTAMP, YEAR, BINARY, VARBINARY, BIT, the BLOB and TEXT
// families, ENUM and SET value lists, DEC, NUMERIC, REAL, SERIAL, BOOL), with the options
// NOT NULL, NULL, DEFAULT, AUTO_INCREMENT, PRIMARY KEY and UNIQUE.
//
// Seeded generated inputs (about 4,000 in all) mix the valid forms with near misses: casing,
// whitespace, comments, missing and extra sizes, bad sizes, UNSIGNED where it is not allowed,
// missing delimiters and trailing tokens.
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the
//     frozen baseline (bench/baseline/mysql.mjs), including error name, message, location,
//     found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order
//     and undefined-vs-missing preserved. It must also pass isCreateTable, unless Peggy's own
//     output fails the guard too (logged to bench-results/mismatches/).
// On every 4th input (a deterministic sample), it also runs success -> failure -> success on
// one candidate Parser instance, and checks that mutating a returned object does not change
// a later parse.
//
// Each mismatch is minimized and written to bench-results/mismatches/b32-NNN.json. The script exits
// 1 on any mismatch, when a required control does not hit the fast path, or when no input hits.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b32.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isCreateTable } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b32')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260432
if (!Number.isInteger(SEED)) {
  console.error(`invalid --seed: ${seedArg}`)
  process.exit(2)
}
console.log(`seed: ${SEED}`)

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, token?: string | null }) => unknown
  UNSUPPORTED: symbol
}
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
const baseline = referenceParser(new Parser())
// One candidate instance is shared by every input, so state carried between calls is tested too.
const candParser = new CandParser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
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

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }

function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as Record<string, unknown>
    return {
      ok: false,
      error: {
        name: e?.name,
        message: e?.message,
        location: e?.location,
        found: e?.found,
        expected: e?.expected,
      },
    }
  }
}

interface Problem { kind: string, detail: string }

function compare(label: string, base: Outcome, cand: Outcome): Problem | null {
  if (base.ok !== cand.ok) {
    return {
      kind: `${label}-outcome`,
      detail: `baseline ${base.ok ? 'returns' : 'throws'}, candidate ${cand.ok ? 'returns' : 'throws'}`,
    }
  }
  if (base.ok && cand.ok) {
    const diff = firstDiff(base.value, cand.value)
    return diff ? { kind: `${label}-value`, detail: diff } : null
  }
  if (!base.ok && !cand.ok) {
    const diff = firstDiff(base.error, cand.error)
    return diff ? { kind: `${label}-error`, detail: diff } : null
  }
  return null
}

function mutateParseResult(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const obj = value as { tableList?: unknown, columnList?: unknown, ast?: unknown }
  if (Array.isArray(obj.tableList)) obj.tableList.push('mutated')
  if (Array.isArray(obj.columnList)) obj.columnList.push('mutated')
  if (obj.ast && typeof obj.ast === 'object' && !Array.isArray(obj.ast)) {
    (obj.ast as { type?: unknown }).type = 'mutated'
  }
}

const typeIssueLog: string[] = []
const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === 'string')

// Runs every check for one input. `deep` adds the sequence and mutation checks.
function check(sql: string, deep: boolean): { problems: Problem[], fastHit: boolean } {
  const problems: Problem[] = []
  const add = (problem: Problem | null) => {
    if (problem) problems.push(problem)
  }

  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  const candParse = run(() => candParser.parse(sql, PARSE_OPTS))
  const candAstify = run(() => candParser.astify(sql, PARSE_OPTS))
  add(compare('parse', basParse, candParse))
  add(compare('astify', basAstify, candAstify))

  const fastOut = run(() => tryFast(sql, candOpts))
  if (!fastOut.ok) {
    add({ kind: 'tryFast-threw', detail: String(fastOut.error.message) })
    return { problems, fastHit: false }
  }
  const fastHit = fastOut.value !== UNSUPPORTED
  const baselineOk = basParse.ok && basAstify.ok
  if (!baselineOk && fastHit) {
    add({ kind: 'fast-handled-baseline-throws', detail: 'tryFast returned a result' })
  }
  if (baselineOk && fastHit) {
    const parseDiff = firstDiff(fastOut.value, basParse.ok ? basParse.value : undefined)
    if (parseDiff) add({ kind: 'fast-parse-value', detail: parseDiff })
    const astDiff = firstDiff((fastOut.value as { ast: unknown }).ast, basAstify.ok ? basAstify.value : undefined)
    if (astDiff) add({ kind: 'fast-astify-value', detail: `ast${astDiff.slice(1)}` })
    const fast = fastOut.value as { ast: unknown, tableList: unknown, columnList: unknown }
    if (!eachAst(fast.ast).every(isCreateTable)) {
      const peggyAst = basParse.ok ? (basParse.value as { ast: unknown }).ast : undefined
      if (isCreateTable(peggyAst)) {
        add({ kind: 'guard-violation', detail: 'handled CREATE TABLE fails isCreateTable' })
      } else {
        typeIssueLog.push(sql)
      }
    }
    if (!isStringArray(fast.tableList) || !isStringArray(fast.columnList)) {
      add({ kind: 'list-type', detail: 'tableList or columnList is not a string array' })
    }
  }

  if (deep && basParse.ok) {
    // Success -> failure -> success on the shared candidate instance.
    const first = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-first', basParse, first))
    const suffixBase = run(() => baseline.parse(`${sql} FROM (`, PARSE_OPTS))
    const suffixCand = run(() => candParser.parse(`${sql} FROM (`, PARSE_OPTS))
    add(compare('suffix-parse', suffixBase, suffixCand))
    const second = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-second', first, second))

    // Mutate a returned object, then parse again.
    const victim = run(() => candParser.parse(sql, PARSE_OPTS))
    if (victim.ok) mutateParseResult(victim.value)
    add(compare('mutation-reparse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
    if (fastHit) {
      const fastVictim = run(() => tryFast(sql, candOpts))
      if (fastVictim.ok) mutateParseResult(fastVictim.value)
      add(compare('fast-mutation-reparse', basParse, run(() => tryFast(sql, candOpts))))
    }
  }
  return { problems, fastHit }
}

// Mulberry32 PRNG. The seed is logged above.
let rngState = SEED >>> 0
function rng(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0
  let t = rngState
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function pick<T>(list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)]
}
function kw(word: string): string {
  return pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
}

// Fixed controls: supported forms that must take the fast path.
const REQUIRED_CONTROLS = [
  'CREATE TABLE t (a TIME)',
  'CREATE TABLE t (a TIME(3) NOT NULL)',
  'CREATE TABLE t (a YEAR)',
  'CREATE TABLE t (a YEAR(4) UNSIGNED)',
  'CREATE TABLE t (a VARBINARY(4))',
  'CREATE TABLE t (a BINARY(4))',
  'CREATE TABLE t (a BIT(3))',
  'CREATE TABLE t (a BLOB)',
  'CREATE TABLE t (a LONGTEXT NOT NULL)',
  "CREATE TABLE t (a ENUM('a','b') NOT NULL DEFAULT 'a')",
  "CREATE TABLE t (a SET('x'))",
  'CREATE TABLE t (a DEC(5,2))',
  'CREATE TABLE t (a NUMERIC UNSIGNED)',
  'CREATE TABLE t (a REAL)',
  'CREATE TABLE t (a SERIAL NOT NULL)',
  'CREATE TABLE t (a BOOL)',
]

// Fixed near misses and declines, including the forms Peggy rejects or shapes differently.
const FIXED_BOUNDARY = [
  'CREATE TABLE t (a BLOB(10))', 'CREATE TABLE t (a TEXT(10))', 'CREATE TABLE t (a TINYTEXT(10))',
  'CREATE TABLE t (a MEDIUMBLOB(10))', 'CREATE TABLE t (a BLOB UNSIGNED)', 'CREATE TABLE t (a BIT UNSIGNED)',
  'CREATE TABLE t (a TIMESTAMP UNSIGNED)', 'CREATE TABLE t (a BOOL UNSIGNED)', 'CREATE TABLE t (a TIME(3) UNSIGNED)',
  'CREATE TABLE t (a ENUM(\'a\') UNSIGNED)', 'CREATE TABLE t (a SET(\'a\') UNSIGNED)',
  "CREATE TABLE t (a ENUM('it''s'))", "CREATE TABLE t (a ENUM('a\\\\'b'))", "CREATE TABLE t (a ENUM('a' 'b'))",
  'CREATE TABLE t (a ENUM())', 'CREATE TABLE t (a ENUM)', 'CREATE TABLE t (a ENUM(\'a\',))', 'CREATE TABLE t (a ENUM(1))',
  'CREATE TABLE t (a ENUM("a"))', 'CREATE TABLE t (a SET)', "CREATE TABLE t (a SET('a') NULL)",
  'CREATE TABLE t (a VARBINARY(4,2))', 'CREATE TABLE t (a VARBINARY(2,1))', 'CREATE TABLE t (a BIT(0))',
  'CREATE TABLE t (a BINARY(03))', 'CREATE TABLE t (a TIME(03))', 'CREATE TABLE t (a TIME(7))',
  'CREATE TABLE t (a TIMESTAMP(2) NOT NULL)', 'CREATE TABLE t (a YEAR(2))', 'CREATE TABLE t (a YEAR NOT NULL DEFAULT 2000)',
  'CREATE TABLE t (a YEAR AUTO_INCREMENT)', 'CREATE TABLE t (a MEDIUMBLOB UNSIGNED)', 'CREATE TABLE t (a BLOB ZEROFILL)',
  'CREATE TABLE t (a LONGTEXT(1))', 'CREATE TABLE t (a DEC UNSIGNED)', 'CREATE TABLE t (a SERIAL UNSIGNED)',
  'CREATE TABLE t (a TIME PRIMARY KEY)', 'CREATE TABLE t (a BLOB UNIQUE)',
  'CREATE TABLE t (a ENUM(\'a\'), b SET(\'x\'))', "CREATE TABLE t (a ENUM('x'), PRIMARY KEY (a))",
  'CREATE TABLE t (a TIME) ENGINE=MEMORY', 'CREATE TABLE t (a TINYBLOB NOT NULL)', 'CREATE TABLE t (a BLOB NULL)',
  "CREATE TABLE t (a TINYTEXT NOT NULL DEFAULT 'it''s')", 'CREATE TABLE t (a MEDIUMTEXT AUTO_INCREMENT)',
  'CREATE TABLE t (a time(0))', 'CREATE TABLE t (a Blob, b tinyblob)', 'CREATE TABLE t (a TIME(6) UNIQUE KEY)',
]

// Generated inputs. Each column is a type drawn from the pools below, with optional size,
// UNSIGNED, and options, in mixed casing, whitespace and comment forms.
const SIZED_TYPES = [
  'TIME', 'TIME(0)', 'TIME(3)', 'TIME(6)', 'TIME(7)', 'TIME(03)', 'TIMESTAMP', 'TIMESTAMP(2)',
  'YEAR', 'YEAR(4)', 'YEAR(2)', 'BINARY', 'BINARY(4)', 'BINARY(03)', 'VARBINARY', 'VARBINARY(4)', 'VARBINARY(0)',
  'VARBINARY(4,2)', 'BIT', 'BIT(1)', 'BIT(0)', 'BIT(64)', 'BLOB', 'BLOB(10)', 'TINYBLOB', 'MEDIUMBLOB', 'LONGBLOB',
  'TEXT', 'TEXT(10)', 'TINYTEXT', 'MEDIUMTEXT', 'LONGTEXT', 'LONGTEXT(1)', 'ENUM', "ENUM('a')", "ENUM('a','b')",
  "ENUM('it''s')", "ENUM('a' 'b')", "ENUM(1)", 'SET', "SET('x')", "SET('x', 'y')",
  'DEC', 'DEC(5)', 'DEC(5,2)', 'NUMERIC', 'NUMERIC(5,2)', 'REAL', 'SERIAL', 'BOOL', 'BOOLEAN', 'INT', 'INT(11)', 'DECIMAL(10,2)',
]
const UNSIGNED_OK = ['YEAR', 'YEAR(4)', 'DEC', 'DEC(5)', 'DEC(5,2)', 'NUMERIC', 'NUMERIC(5,2)', 'REAL', 'SERIAL', 'INT', 'INT(11)', 'DECIMAL(10,2)']
const DEFAULTS = ["DEFAULT '12:00:00'", "DEFAULT 'x'", "DEFAULT 'it''s'", 'DEFAULT 1', 'DEFAULT 2000', 'DEFAULT NULL', 'DEFAULT 1.5', 'DEFAULT -1']
const COL_OPTS = ['NOT NULL', 'NULL', 'AUTO_INCREMENT', 'PRIMARY KEY', 'UNIQUE', 'UNIQUE KEY']
const NAMES = ['a', 'b', 'Name', '`x y`', '`select`', 'key_1', 'c1', '`a:b`']
const TBLS = ['t', 't2', '`t x`']
const ENGINES = ['MEMORY', 'memory', 'InnoDB', '`x`']

function generate(count: number): string[] {
  const out = new Set<string>()
  let attempts = 0
  while (out.size < count && attempts < count * 20) {
    attempts += 1
    const cols: string[] = []
    const n = 1 + Math.floor(rng() * 4)
    for (let i = 0; i < n; i += 1) {
      const type = pick(SIZED_TYPES)
      const unsigned = rng() < 0.15 && UNSIGNED_OK.some((t) => type.startsWith(t)) ? ` ${kw('UNSIGNED')}` : ''
      const optCount = Math.floor(rng() * 3)
      const opts: string[] = []
      for (let j = 0; j < optCount; j += 1) opts.push(rng() < 0.2 ? pick(DEFAULTS) : pick(COL_OPTS))
      const ws = pick([' ', ' ', '  ', '\n', '\t'])
      const cm = pick(['', '', '', '/*c*/', ' -- c\n'])
      cols.push(`${pick(NAMES)}${ws}${kw(type)}${unsigned}${opts.map((o) => ` ${kw(o)}`).join('')}${cm}`)
    }
    if (rng() < 0.2) cols.push(`${kw('PRIMARY')} ${kw('KEY')} (${pick(['a', 'b', '`a`', 'a, b'])})`)
    let list = cols.join(`,${pick([' ', '', '\n'])}`)
    // Near-miss edits: trailing comma, missing comma, missing paren, stray trailing token
    const edit = rng()
    if (edit < 0.04) list += ','
    else if (edit < 0.07) list = list.replace(',', ' ')
    else if (edit < 0.09) list = `${list} ${pick(['x', ';', 'NOT', 'UNSIGNED'])}`
    const close = rng() < 0.04 ? '' : ')'
    const tableOpts = rng() < 0.25 ? ` ${kw('ENGINE')}${pick(['=', ' = ', ' '])}${pick(ENGINES)}` : ''
    const temp = rng() < 0.15 ? `${kw('TEMPORARY')} ` : ''
    out.add(`${kw('CREATE')} ${temp}${kw('TABLE')} ${pick(TBLS)} (${list}${close}${tableOpts}`)
  }
  return [...out]
}

const GENERATED = generate(3600)
const inputs = [...new Set([...REQUIRED_CONTROLS, ...FIXED_BOUNDARY, ...GENERATED])]

interface Failure { sql: string, problems: Problem[] }
const failures: Failure[] = []
let totalHits = 0
let controlHits = 0
let deepChecked = 0
const controlHit = new Map<string, boolean>()
for (let index = 0; index < inputs.length; index += 1) {
  const sql = inputs[index]
  const deep = index % 4 === 0
  if (deep) deepChecked += 1
  const { problems, fastHit } = check(sql, deep)
  if (fastHit) totalHits += 1
  if (REQUIRED_CONTROLS.includes(sql)) controlHit.set(sql, fastHit)
  if (problems.length > 0) failures.push({ sql, problems })
}
for (const sql of REQUIRED_CONTROLS) if (controlHit.get(sql) === true) controlHits += 1

// Greedy character-deletion minimizer. It keeps a deletion only when the same problem kind still appears.
function minimize(sql: string, kind: string): string {
  let cur = sql
  let budget = 4000
  let progressed = true
  while (progressed && budget > 0) {
    progressed = false
    for (let idx = 0; idx < cur.length && budget > 0; idx += 1) {
      const candidate = cur.slice(0, idx) + cur.slice(idx + 1)
      budget -= 1
      if (check(candidate, true).problems.some((problem) => problem.kind === kind)) {
        cur = candidate
        progressed = true
        idx -= 1
      }
    }
  }
  return cur
}

const minimizedSeen = new Map<string, number>()
const writtenFiles: string[] = []
for (const failure of failures.slice(0, 50)) {
  const kind = failure.problems[0].kind
  const minimal = minimize(failure.sql, kind)
  if (minimizedSeen.has(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  const number = minimizedSeen.size + 1
  minimizedSeen.set(minimal, number)
  const file = path.join(OUT.dir(), `b32-${String(number).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({
    seed: SEED,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

console.log(`inputs:              ${inputs.length} (controls ${REQUIRED_CONTROLS.length}, fixed ${FIXED_BOUNDARY.length}, generated ${GENERATED.length})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log(`fast hits:           ${totalHits}`)
console.log(`required controls on fast path: ${controlHits} / ${REQUIRED_CONTROLS.length}`)
console.log(`type-guard misses:   ${typeIssueLog.length} (Peggy output fails the guard too; logged to bench-results/mismatches/)`)
console.log(`mismatching inputs:  ${failures.length}`)
console.log(`distinct minimized:  ${minimizedSeen.size}`)
for (const failure of failures.slice(0, 20)) {
  const first = failure.problems[0]
  console.log(`FAIL seed=${SEED} ${first.kind} at ${first.detail}`)
  console.log(`  sql: ${JSON.stringify(failure.sql)}`)
}
for (const file of writtenFiles) console.log(`wrote ${file}`)
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const missingControls = REQUIRED_CONTROLS.filter((sql) => controlHit.get(sql) !== true)
if (missingControls.length > 0) console.log(`required controls not on fast path: ${JSON.stringify(missingControls)}`)
const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0
process.exit(ok ? 0 : 1)
