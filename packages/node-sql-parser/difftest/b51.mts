import { referenceParser } from './nested-projection.mts'
// SHOW forms for production 4 of the MySQL fast path.
//
// The fast path handles, each read to the end of input:
//   - SHOW [FULL] TABLES [{FROM | IN} db] [LIKE | NOT LIKE 'p' | WHERE expr]
//   - SHOW CREATE TABLE [db.]tbl
//   - SHOW {COLLATION | CHARACTER SET | CHARSET | DATABASES | SCHEMAS} [LIKE | NOT LIKE 'p' | WHERE expr]
//   - SHOW [GLOBAL | SESSION] VARIABLES [LIKE | NOT LIKE 'p' | WHERE expr]
// Every other SHOW form declines. That includes FULL with DATABASES or VARIABLES, ESCAPE, a backtick
// db name, a table alias, and a trailing statement after the form.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order and
//     undefined-vs-missing preserved.
// On every 4th input, it also runs success -> failure -> success on one candidate Parser instance and
// checks that a mutated returned object does not change a later parse.
//
// Mismatches are minimized and written to difftest/regressions/b51-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when each SHOW family is not hit at least
// once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b51.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260425
if (!Number.isInteger(SEED)) {
  console.error(`invalid --seed: ${seedArg}`)
  process.exit(2)
}
console.log(`seed: ${SEED}`)

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
type ParserLike = { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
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
      error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected },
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

// Runs every check for one input. `deep` adds the sequence and mutation checks.
function check(sql: string, deep: boolean): { problems: Problem[], fastHit: boolean } {
  const problems: Problem[] = []
  const add = (problem: Problem | null) => {
    if (problem) problems.push(problem)
  }

  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  add(compare('parse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
  add(compare('astify', basAstify, run(() => candParser.astify(sql, PARSE_OPTS))))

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
  }

  if (deep && basParse.ok) {
    const first = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-first', basParse, first))
    const suffixBase = run(() => baseline.parse(`${sql} FROM (`, PARSE_OPTS))
    const suffixCand = run(() => candParser.parse(`${sql} FROM (`, PARSE_OPTS))
    add(compare('suffix-parse', suffixBase, suffixCand))
    add(compare('sequence-second', first, run(() => candParser.parse(sql, PARSE_OPTS))))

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

// Deterministic PRNG (mulberry32). The seed is logged above.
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
function casify(text: string): string {
  const style = pick(['upper', 'lower', 'title', 'mixed'])
  if (style === 'upper') return text.toUpperCase()
  if (style === 'lower') return text.toLowerCase()
  if (style === 'title') return text[0].toUpperCase() + text.slice(1).toLowerCase()
  return [...text].map((ch) => (rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

const DB_NAMES = ['db', 'mysql', 'information_schema', 'zz_show', 'select', 'dual', '`db`', 'db.x']
const TABLE_NAMES = ['t', 't1', 'db.t', '`t`', 'select', 'dual_t', 'prototype', 'information_schema.tables', 'a.b.c']
const PATTERNS = ["'a'", "'a%'", "'%'", '"x"', "''", "'a' 'b'", '1', 'a', "'a' ESCAPE 'b'", "'a' COLLATE utf8mb4_bin"]
const WHERES = ['a = 1', 'Table_name = "t"', 'a = DEFAULT', 'a LIKE \'x\'', 'a IS NULL', 'a', 'a AND', 'x.a = 1']
const TAILS = ['', '', '', ';', ' ', ' /* c */', ' x', ' LIMIT 1']

// Optional tail: none, LIKE or NOT LIKE, or WHERE.
function makeTail(): string {
  const roll = rng()
  if (roll < 0.4) return ''
  if (roll < 0.6) return ` ${casify('LIKE')} ${pick(PATTERNS)}`
  if (roll < 0.7) return ` ${casify('NOT')} ${casify('LIKE')} ${pick(PATTERNS)}`
  return ` ${casify('WHERE')} ${pick(WHERES)}`
}

function makeTables(): string {
  const full = rng() < 0.4 ? ` ${casify('FULL')}` : ''
  const from = rng() < 0.5 ? '' : ` ${casify(pick(['FROM', 'IN']))} ${pick(DB_NAMES)}`
  return `SHOW${full} ${casify('TABLES')}${from}${makeTail()}${pick(TAILS)}`
}

function makeCreateTable(): string {
  return `${casify('SHOW')} ${casify('CREATE')} ${casify('TABLE')} ${pick(TABLE_NAMES)}${pick(TAILS)}`
}

function makeNamed(): string {
  const obj = pick(['COLLATION', 'CHARACTER SET', 'CHARSET', 'DATABASES', 'SCHEMAS', 'COLLATION'])
  const full = rng() < 0.15 ? ` ${casify('FULL')}` : ''
  return `SHOW${full} ${casify(obj)}${makeTail()}${pick(TAILS)}`
}

function makeVariables(): string {
  const scope = pick(['', '', ' GLOBAL', ' SESSION', ' LOCAL'])
  return `SHOW${scope} ${casify('VARIABLES')}${makeTail()}${pick(TAILS)}`
}

// Fixed inputs. Controls must hit the fast path. Boundary inputs and suffix probes must match the
// baseline, or decline when the baseline splits the word.
const REQUIRED_CONTROLS = [
  'SHOW CREATE TABLE t',
  'SHOW CREATE TABLE db.t',
  'SHOW TABLES',
  'SHOW FULL TABLES FROM db LIKE \'a\'',
  'SHOW TABLES WHERE a = 1',
  'SHOW COLLATION',
  'SHOW CHARACTER SET LIKE \'x\'',
  'SHOW VARIABLES LIKE \'x\'',
  'SHOW GLOBAL VARIABLES',
  'SHOW DATABASES',
  'SHOW SCHEMAS LIKE \'x\'',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SHOW CHARSET',
  'SHOW SESSION VARIABLES WHERE a = 1',
  'SHOW TABLES IN db NOT LIKE "x"',
  'SHOW CREATE TABLE information_schema.tables',
  'SHOW FULL DATABASES',
  'SHOW TABLES LIKE \'a\' ESCAPE \'b\'',
  'SHOW TABLES FROM `db`',
  'SHOW FULL VARIABLES',
  'SHOW CREATE TABLE `t`',
]
const FIXED_BOUNDARY = [
  'SHOW',
  'SHOW TABLES LIKE',
  'SHOW TABLES LIKE \'a\' \'b\'',
  'SHOW TABLES WHERE',
  'SHOW TABLES FROM',
  'SHOW TABLES FROM db.x',
  'SHOW TABLES;',
  'SHOW TABLESx',
  'SHOW TABLES LIKE \'a\';',
  'SHOW CREATE TABLE',
  'SHOW CREATE TABLE t x',
  'SHOW CREATE TABLE select',
  'SHOW CREATE VIEW v',
  'SHOW CREATE TABLE t1x',
  'SHOW CREATE TABLE a.b.c',
  'SHOW CREATE TABLE prototype',
  'SHOW CHARACTER',
  'SHOW CHARACTER SET',
  'SHOW CHARACTER SET x',
  'SHOW COLLATIONx',
  'SHOW DATABASESx',
  'SHOW DATABASE',
  'SHOW SCHEMASx',
  'SHOW VARIABLESx',
  'SHOW GLOBAL',
  'SHOW GLOBAL TABLES',
  'SHOW SESSION',
  'SHOW VARIABLES LIKE \'a\' ESCAPE \'b\'',
  'SHOW VARIABLES LIKE \'a\' COLLATE utf8mb4_bin',
  'SHOW VARIABLES WHERE',
  'SHOW VARIABLES WHERE a = DEFAULT',
  'SHOW DATABASES LIKE \'a\'',
  'SHOW DATABASES WHERE a = 1 x',
  'SHOW TABLES FROM prototype LIKE \'x\'',
  'SHOW COLLATION FROM db',
  'SHOW CHARSET IN db',
  'SHOW FULL TABLES FROM db WHERE a = 1',
  'SHOW FULL COLUMNS FROM t',
  'SHOW FULL SCHEMAS',
  'SHOW SCHEMAS FROM db',
  'show tables like \'a%\'',
  'SHOW  TABLES',
  'SHOW\nTABLES',
]
// Keyword-plus-letters and keyword-plus-digit suffixes after the new keywords.
const SUFFIXES = ['d', 'x', '_x', '1', ' d', 'ds', 's']
const SUFFIX_TEMPLATES = [
  'SHOW{s} TABLES',
  'SHOW TABLES{s}',
  'SHOW FULL{s} TABLES',
  'SHOW CREATE{s} TABLE t',
  'SHOW CREATE TABLE{s} t',
  'SHOW COLLATION{s}',
  'SHOW DATABASES{s}',
  'SHOW SCHEMAS{s}',
  'SHOW CHARSET{s}',
  'SHOW CHARACTER{s} SET',
  'SHOW CHARACTER SET{s}',
  'SHOW VARIABLES{s}',
  'SHOW GLOBAL{s} VARIABLES',
  'SHOW GLOBAL VARIABLES{s}',
]
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b51-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b51-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'show-tables', target: 500, make: makeTables },
  { name: 'show-create', target: 250, make: makeCreateTable },
  { name: 'show-named', target: 400, make: makeNamed },
  { name: 'show-variables', target: 400, make: makeVariables },
]
const generatedPerContext = new Map<string, number>()
for (const gen of GENERATORS) {
  let added = 0
  for (let attempt = 0; added < gen.target && attempt < gen.target * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const sql = gen.make()
    if (inputs.has(sql)) continue
    inputs.set(sql, gen.name)
    added += 1
  }
  generatedPerContext.set(gen.name, added)
}
const generatedCount = [...generatedPerContext.values()].reduce((sum, n) => sum + n, 0)

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
let totalHits = 0
const formHits = { tables: 0, create: 0, named: 0, variables: 0 }
let deepChecked = 0
let index = 0
for (const [sql, context] of inputs) {
  const deep = index % 4 === 0
  index += 1
  if (deep) deepChecked += 1
  const { problems, fastHit } = check(sql, deep)
  const stat = stats.get(context) ?? { total: 0, hits: 0 }
  stat.total += 1
  if (fastHit) {
    stat.hits += 1
    totalHits += 1
    if (/^SHOW\s+(FULL\s+)?TABLES\b/i.test(sql)) formHits.tables += 1
    if (/^SHOW\s+CREATE\s+TABLE\b/i.test(sql)) formHits.create += 1
    if (/^SHOW\s+(FULL\s+)?(COLLATION|CHARACTER\s+SET|CHARSET|DATABASES|SCHEMAS)\b/i.test(sql)) formHits.named += 1
    if (/^SHOW\s+(GLOBAL\s+|SESSION\s+)?VARIABLES\b/i.test(sql)) formHits.variables += 1
  }
  stats.set(context, stat)
  if (context === 'control') controlHit.set(sql, fastHit)
  if (problems.length > 0) failures.push({ sql, context, problems })
}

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
if (failures.length > 0) fs.mkdirSync(REGRESSIONS, { recursive: true })
for (const failure of failures.slice(0, 50)) {
  const minimal = minimize(failure.sql, failure.problems[0].kind)
  if (minimizedSeen.has(minimal) || SAVED.includes(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  let number = minimizedSeen.size + 1
  for (; fs.existsSync(path.join(REGRESSIONS, `b51-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b51-${String(number).padStart(3, '0')}.json`)
  fs.writeFileSync(file, `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...GENERATORS.map((gen) => gen.name), 'control', 'fixed', 'saved', 'suffix']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
console.log(`  tables:            ${formHits.tables}`)
console.log(`  create table:      ${formHits.create}`)
console.log(`  named lists:       ${formHits.named}`)
console.log(`  variables:         ${formHits.variables}`)
console.log('controls:')
for (const sql of CONTROLS) console.log(`  ${controlHit.get(sql) ? 'hit ' : 'miss'} ${sql}`)
console.log(`mismatching inputs:  ${failures.length}`)
console.log(`distinct minimized:  ${minimizedSeen.size}`)
for (const failure of failures.slice(0, 20)) {
  const first = failure.problems[0]
  console.log(`FAIL seed=${SEED} context=${failure.context} ${first.kind} at ${first.detail}`)
  console.log(`  sql: ${JSON.stringify(failure.sql)}`)
}
for (const file of writtenFiles) console.log(`wrote ${file}`)

const missingControls = REQUIRED_CONTROLS.filter((sql) => controlHit.get(sql) !== true)
if (missingControls.length > 0) console.log(`required controls not on fast path: ${JSON.stringify(missingControls)}`)
if (totalHits === 0) console.log('no input hit the fast path')
if (formHits.tables === 0) console.log('no fast hits for SHOW TABLES')
if (formHits.create === 0) console.log('no fast hits for SHOW CREATE TABLE')
if (formHits.named === 0) console.log('no fast hits for the named SHOW lists')
if (formHits.variables === 0) console.log('no fast hits for SHOW VARIABLES')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  formHits.tables > 0 && formHits.create > 0 && formHits.named > 0 && formHits.variables > 0
process.exit(ok ? 0 : 1)
