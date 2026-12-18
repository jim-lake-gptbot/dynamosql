import { referenceParser } from './nested-projection.mts'
// INSERT ... SELECT and bare DEFAULT items in VALUES, for production 3 of the MySQL fast path.
//
// The fast path adds these to INSERT/REPLACE [modifiers] [INTO] tbl [(cols)] SELECT ...:
//   - a plain SELECT (parsed by parseSelectAt) with an optional column list
// and a bare DEFAULT item in a VALUES row. Every other form declines. That includes a parenthesized
// select, UNION, ON DUPLICATE KEY UPDATE after a select, and DEFAULT inside an expression.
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
// Mismatches are minimized and written to difftest/regressions/b50-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when INSERT ... SELECT and bare DEFAULT
// are not each hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b50.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260424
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

const VERBS = ['INSERT', 'INSERT IGNORE', 'INSERT LOW_PRIORITY', 'INSERT DELAYED', 'REPLACE', 'REPLACE LOW_PRIORITY']
const TABLE_NAMES = ['t', 't1', 'db.t', '`t`', 'select', 'dual_t', 'dualx']
const COLUMN_LISTS = ['', '', ' (a)', ' (a, b)', ' (`a`)', ' (a, a)', ' ()', ' (b, a)']
const SELECTS = [
  'SELECT 1', 'SELECT a, b FROM s', 'SELECT a FROM s WHERE b = 1', 'SELECT * FROM s',
  'SELECT s.a FROM s', 'SELECT a FROM t', 'SELECT 1 FROM dual', 'SELECT a AS x FROM s',
  'SELECT 1 UNION SELECT 2', 'SELECT (SELECT 1)', 'SELECT a FROM s JOIN u ON s.a = u.a',
  'SELECT a FROM s WHERE b IN (SELECT c FROM u)', 'SELECT a FROM s ORDER BY a LIMIT 1',
  'SELECT a FROM s GROUP BY a', 'SELECT COUNT(*) FROM s', 'SELECT DISTINCT a FROM s',
]
const TAILS = ['', '', '', ';', ' ', ' /* c */', ' ON DUPLICATE KEY UPDATE a = 1', ' FOR UPDATE', ' x']
const ROW_VALUES = ['1', "'x'", 'NULL', 'DEFAULT', 'DEFAULT, 1', '(DEFAULT)', 'DEFAULT + 1', 'DEFAULTx', 'default', 'a', '1, 2']
const VALUES_TAILS = ['', '', ' ON DUPLICATE KEY UPDATE a = 1', ' ON DUPLICATE KEY UPDATE a = DEFAULT', ' ;']

function makeSelectInsert(): string {
  return `${casify(pick(VERBS))} ${casify('INTO')} ${pick(TABLE_NAMES)}${pick(COLUMN_LISTS)} ${casify(pick(SELECTS))}${pick(TAILS)}`
}

function makeValuesInsert(): string {
  const rows = 1 + Math.floor(rng() * 3)
  const parts: string[] = []
  for (let idx = 0; idx < rows; idx += 1) parts.push(`(${pick(ROW_VALUES)})`)
  return `${casify(pick(VERBS))} ${casify('INTO')} ${pick(TABLE_NAMES)}${pick(COLUMN_LISTS)} ${casify('VALUES')} ${parts.join(', ')}${pick(VALUES_TAILS)}`
}

// Alias collisions. The baseline rewrites an insert column's qualifier to the table of an inner alias
// whose text equals the insert target exactly (case-sensitive, database ignored). Aliases inside a
// WHERE IN subquery count too, and a later alias with the same name wins.
const CLASH_TARGETS = ['t', 'T', 'db.t', '`t`', '`T`']
const CLASH_NAMES = ['t', 'T', 'x', '`t`', '`T`']
const CLASH_QUALIFIERS = ['t', 'T', 'x', 'db.t', '`t`']
const CLASH_SOURCES = ['u', 'v', 'db.u', '`u`']
function makeAliasClash(): string {
  const target = pick(CLASH_TARGETS)
  const src = pick(CLASH_SOURCES)
  const alias = pick(CLASH_NAMES)
  const qual = pick(CLASH_QUALIFIERS)
  const shape = rng()
  let from = `${src} ${pick(['', 'AS '])}${alias}`
  if (shape < 0.25) {
    from += `, ${pick(['v', 'w', 'db.w'])} ${pick(CLASH_NAMES)}`
  } else if (shape < 0.45) {
    from += ` WHERE ${qual}.b IN (SELECT ${pick(CLASH_QUALIFIERS)}.c FROM w ${pick(CLASH_NAMES)})`
  }
  const cols = pick(['', ' (a)', ' (a, b)'])
  return `${casify(pick(['INSERT', 'REPLACE']))} ${casify('INTO')} ${target}${cols} ${casify('SELECT')} ${qual}.a FROM ${from}${pick(TAILS)}`
}

// Fixed inputs. Controls must hit the fast path. Boundary inputs and suffix probes must match the
// baseline, or decline when the baseline splits the word.
const REQUIRED_CONTROLS = [
  'INSERT INTO t SELECT 1',
  'INSERT INTO t (a,b) SELECT a,b FROM s',
  'INSERT IGNORE INTO t SELECT 1',
  'REPLACE INTO t (a) SELECT b FROM s',
  'INSERT INTO t SELECT a FROM t',
  'INSERT INTO t VALUES (DEFAULT, 1)',
  'INSERT INTO t (a) VALUES (DEFAULT), (1)',
  'INSERT INTO t VALUES (default)',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'INSERT LOW_PRIORITY INTO t SELECT 1',
  'INSERT INTO db.t SELECT s.a FROM s',
  'INSERT INTO t SELECT a FROM s WHERE b IN (SELECT c FROM u)',
  'INSERT INTO t SELECT 1 ON DUPLICATE KEY UPDATE a=1',
  'INSERT INTO t SELECT 1 UNION SELECT 2',
  'INSERT INTO t (SELECT 1)',
  'INSERT INTO t VALUES (DEFAULT + 1)',
]
const FIXED_BOUNDARY = [
  'INSERT INTO t (a) SELECT',
  'INSERT INTO t SELECT',
  'INSERT INTO t SELECT 1 FROM',
  'INSERT INTO t () SELECT 1',
  'INSERT INTO t (a, a) SELECT a, a FROM s',
  'INSERT INTO t (a) SELECT b FROM s WHERE',
  'INSERT INTO t SELECT 1 FROM dual',
  'INSERT INTO t SELECT 1;',
  'INSERT INTO t SELECT 1 x',
  'INSERT INTO t SELECT 1, DEFAULT',
  'INSERT INTO t SELECT DEFAULT',
  'INSERT INTO t VALUES (DEFAULT), DEFAULT',
  'INSERT INTO t VALUES (DEFAULT',
  'INSERT INTO t VALUES DEFAULT',
  'INSERT INTO t VALUES (DEFAULT) ON DUPLICATE KEY UPDATE a = DEFAULT',
  'INSERT INTO t VALUES (DEFAULT) ON DUPLICATE KEY UPDATE a = 1 b',
  'INSERT INTO t SELECT 1 ON DUPLICATE KEY UPDATE a = DEFAULT',
  'REPLACE INTO t SELECT 1 ON DUPLICATE KEY UPDATE a = 1',
  'REPLACE INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 1',
  'INSERT INTO t SELECT a FROM s FOR UPDATE',
  'INSERT INTO t SELECT a FROM s INTO @v',
  'INSERT INTO t SELECT a FROM s LIMIT 1',
  'INSERT INTO t SELECT a FROM s WHERE a = DEFAULT',
  'INSERT INTO t SELECT (1)',
  'INSERT INTO t SELECT * FROM (SELECT 1) x',
  'INSERT INTO t SELECT 1 WHERE EXISTS (SELECT 1)',
  'INSERT t SELECT 1',
  'INSERT INTO t PARTITION (p) SELECT 1',
  'INSERT INTO t (a) VALUES (1), (2, 3)',
  'INSERT INTO t (a, b) VALUES (1)',
  'INSERT INTO t SELECT 1 AS dual',
  'INSERT INTO dual SELECT 1',
  'INSERT INTO dualx SELECT 1',
  'INSERT INTO select SELECT 1',
  'INSERT INTO `select` SELECT 1',
  'INSERT INTO t (a) SELECT t.a FROM u t',
  'INSERT INTO T (a) SELECT T.a FROM u T',
  'INSERT INTO t (a) SELECT t.a FROM u T',
  'INSERT INTO T (a) SELECT t.a FROM u t',
  'INSERT INTO t SELECT t.a FROM u t',
  'INSERT INTO db.t (a) SELECT t.a FROM u t',
  'INSERT INTO t (a) SELECT t.a FROM u x, v t',
  'INSERT INTO t (a) SELECT t.a FROM u t, v x',
  'INSERT INTO t (a) SELECT a FROM u x WHERE x.b IN (SELECT t.c FROM w t)',
  'INSERT INTO t (a) SELECT a FROM u t WHERE t.b IN (SELECT t.c FROM w)',
  'INSERT INTO `t` (a) SELECT t.a FROM u `t`',
  'INSERT INTO `T` (a) SELECT T.a FROM u `T`',
  'INSERT INTO t (a) SELECT t.a FROM u AS T',
  'INSERT INTO t (a) SELECT t.a FROM u x',
  'INSERT INTO t (a) SELECT t.a FROM db.u t',
  'REPLACE INTO t (a) SELECT t.a FROM u t',
]
// Keyword-plus-letters and keyword-plus-digit suffixes after the new keywords.
const SUFFIXES = ['d', 'x', '_x', '1', ' d', 'ds']
const SUFFIX_TEMPLATES = [
  'INSERT INTO t{s} SELECT 1',
  'INSERT INTO t SELECT{s} 1',
  'INSERT INTO t (a) SELECT b FROM s{s}',
  'INSERT INTO t VALUES (DEFAULT{s})',
  'INSERT INTO t VALUES (DEFAULT){s}',
  'INSERT INTO t VALUES (1), (DEFAULT{s})',
]
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

const TOTAL_LIMIT = 3000
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b50-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b50-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'select-insert', target: 1000, make: makeSelectInsert },
  { name: 'values-insert', target: 1000, make: makeValuesInsert },
  { name: 'alias-clash', target: 500, make: makeAliasClash },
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
const formHits = { selectInsert: 0, defaultItem: 0 }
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
    if (/\bSELECT\b/i.test(sql) && !/\bVALUES\b/i.test(sql)) formHits.selectInsert += 1
    if (/\bDEFAULT\b/i.test(sql) && /\bVALUES\b/i.test(sql)) formHits.defaultItem += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b50-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b50-${String(number).padStart(3, '0')}.json`)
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
console.log(`  insert-select:     ${formHits.selectInsert}`)
console.log(`  default items:     ${formHits.defaultItem}`)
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
if (formHits.selectInsert === 0) console.log('no fast hits for INSERT ... SELECT')
if (formHits.defaultItem === 0) console.log('no fast hits for DEFAULT items')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  formHits.selectInsert > 0 && formHits.defaultItem > 0
process.exit(ok ? 0 : 1)
