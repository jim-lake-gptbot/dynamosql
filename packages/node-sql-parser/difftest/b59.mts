import { referenceParser } from './nested-projection.mts'
// Typed literals, DEFAULT(), UTC_* functions, row constructors, CHAR USING and SELECT INTO, production
// 5 of the MySQL fast path.
//
// The fast path adds these shapes:
//   - DATE, TIME and TIMESTAMP followed by one string or double-quoted literal, with an optional
//     COLLATE suffix. An adjacent second literal declines, because Peggy reads it as an alias.
//   - DEFAULT(...) as a function call. The name keeps the input spelling.
//   - UTC_DATE, UTC_TIME and UTC_TIMESTAMP with or without parentheses. The name is uppercased
//     (`origin`). The bare form has no args key. OVER after them declines.
//   - Row constructors (a, b) with two or more items, compared with = or another comparison
//     operator. Only equal widths are handled.
//   - CHAR(n [, n] USING cs), with the suffix on the last argument only.
//   - SELECT ... INTO @var [, @var], at the column, FROM, WHERE, ORDER BY or LIMIT position.
// Still declined: bare INTO x, INTO with a non-variable item, width-mismatched rows, DEFAULT without
// parentheses, DEFAULTx, UTC_* followed by OVER, UTC_* as a column name, and any other form not listed.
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
// Mismatches are minimized and written to difftest/regressions/b59-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when a form is not hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b59.mts [--seed=N]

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
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  return JSON.stringify(value)
}

function firstDiff(a: any, b: any, where = '$'): string | null {
  if (Object.is(a, b)) return null
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${where}: ${encode(a)} vs ${encode(b)}`
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${where}: array mismatch`
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.join('\u0000') !== keysB.join('\u0000')) {
    return `${where}: keys [${keysA.join(',')}] vs [${keysB.join(',')}]`
  }
  for (const key of keysA) {
    const diff = firstDiff(a[key], b[key], `${where}.${key}`)
    if (diff) return diff
  }
  return null
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    const err = error as Record<string, unknown> & { message?: string, name?: string, location?: unknown, found?: unknown, expected?: unknown }
    return {
      ok: false,
      error: { name: err.name, message: err.message, location: err.location, found: err.found, expected: err.expected },
    }
  }
}

interface Problem { kind: string, detail: string }
function compare(label: string, base: Outcome, cand: Outcome): Problem | null {
  if (base.ok !== cand.ok) return { kind: `${label}-outcome`, detail: `baseline ok=${base.ok} candidate ok=${cand.ok}` }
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

// Mutates a returned object so that a later parse which shares state would show the change.
function mutateParseResult(value: unknown): void {
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    obj.__mutated = true
    if (Array.isArray(obj.columnList)) obj.columnList.push('mutated')
    if (Array.isArray(obj.tableList)) obj.tableList.push('mutated')
  }
}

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
  if (text === '') return text
  const style = pick(['upper', 'lower', 'title', 'mixed'])
  if (style === 'upper') return text.toUpperCase()
  if (style === 'lower') return text.toLowerCase()
  if (style === 'title') return text[0].toUpperCase() + text.slice(1).toLowerCase()
  return [...text].map((ch) => (rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('')
}
// Replaces some single spaces with a block comment, so the scanner's comment skipping is exercised.
function commentify(sql: string): string {
  if (rng() >= 0.25) return sql
  return sql.replace(/ /g, () => (rng() < 0.3 ? ' /* c */ ' : ' '))
}

// Controls must hit the fast path. Each one is a form the fast path must handle.
const REQUIRED_CONTROLS = [
  "SELECT DATE '2025-01-01'",
  "SELECT TIMESTAMP '2025-01-01 10:00:00'",
  'SELECT DEFAULT(a) FROM t',
  'SELECT UTC_TIMESTAMP(3)',
  'SELECT * FROM t WHERE (a, b) = (1, 2)',
  'SELECT CHAR(1 USING latin1)',
  'SELECT a INTO @x FROM t',
  'SELECT a FROM t INTO @x',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT TIME \'10:00:00\' COLLATE utf8mb4_bin',
  'SELECT DATE "2025-01-01"',
  'SELECT DEFAULT(a.b)',
  'SELECT UTC_DATE',
  'SELECT utc_time()',
  'SELECT * FROM t WHERE (a,b) != (1,2)',
  'SELECT CHAR(1, 2 USING utf8mb4)',
  'SELECT a FROM t WHERE a=1 INTO @x',
  'SELECT a FROM t ORDER BY a INTO @x',
]

// Boundary inputs must match the baseline, or decline. Every form has a decline case here.
const FIXED_BOUNDARY = [
  "SELECT DATE 'a' 'b'",
  'SELECT DATE "a" \'b\'',
  'SELECT DATE \'a\' "b"',
  'SELECT DATE "a" "b"',
  "SELECT DATEx '1'",
  'SELECT DEFAULTx(a)',
  'SELECT DEFAULT a',
  'SELECT UTC_DATE OVER ()',
  'SELECT UTC_DATEx',
  'SELECT utc_date',
  'SELECT UTC_TIMESTAMP(3) OVER ()',
  'SELECT * FROM t WHERE (a,b) = (1)',
  'SELECT * FROM t WHERE (a,b) = (1,2,3)',
  'SELECT (1,)',
  'SELECT CHAR(1 USING latin1, 2)',
  'SELECT CHARx(1 USING latin1)',
  'SELECT CHAR(1 USING)',
  'SELECT a INTO x FROM t',
  'SELECT a INTO @x, b FROM t',
  'SELECT a FROM t INTO x',
  'SELECT a INTO @x UNION SELECT b FROM t',
  'SELECT a FROM t UNION SELECT b INTO @x FROM u',
  'SELECT a INTOx FROM t',
]

// Keyword-suffix probes. A word that starts with one of the new keywords must decline, or match Peggy's split.
const SUFFIX_TEMPLATES = [
  "SELECT DATE{s} '1'",
  "SELECT TIME{s} '10:00:00'",
  'SELECT DEFAULT{s}(a) FROM t',
  'SELECT UTC_DATE{s}',
  'SELECT UTC_TIME{s}()',
  'SELECT UTC_TIMESTAMP{s}(3)',
  'SELECT CHAR{s}(1 USING latin1)',
  'SELECT a INTO{s} @x FROM t',
  'SELECT * FROM t WHERE (a, b){s} = (1, 2)',
]
const SUFFIXES = ['X', '_x', '1', 'S', ' X', 'x']
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

const TYPED_WORDS = ['DATE', 'TIME', 'TIMESTAMP']
const TYPED_VALUES = ['2025-01-01', '10:00:00', '2025-01-01 10:00:00', "a\\'b", "it''s", 'x', '']
const UTC_WORDS = ['UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP']
const UTC_ARGS = ['', '()', '(3)', '(7)', '(3, 4)', '(a)', '( )']
const DEFAULT_ARGS = ['a', 'a.b', '1', '', 'a + 1', '`a`']
const ROW_OPS = ['=', '!=', '<>', '<=>', '>=', '<']
const CHAR_CHARSETS = ['latin1', 'utf8mb4', 'utf8', 'ascii', 'foo', 'binary']
const INTO_LISTS = ['@x', '@@x', '@x.y', '@a, @b', '@a, @b, @c']
const INTO_DECLINE_LISTS = ['x', '@x, b', 'a', '@x, 1']
const INTO_POSITIONS = ['col', 'from', 'where', 'order', 'limit']

function makeTypedLiteral(): string {
  const word = casify(pick(TYPED_WORDS))
  const quote = pick(["'", '"'])
  const value = pick(TYPED_VALUES)
  const collate = rng() < 0.2 ? ' COLLATE utf8mb4_bin' : ''
  const tail = rng() < 0.2 ? ' FROM t' : ''
  return commentify(`SELECT ${word} ${quote}${value}${quote}${collate}${tail}`)
}

function makeDefault(): string {
  const word = pick(['DEFAULT', 'default', 'Default'])
  const alias = rng() < 0.2 ? ' AS c' : ''
  return commentify(`SELECT ${word}(${pick(DEFAULT_ARGS)})${alias} FROM t`)
}

function makeUtc(): string {
  const word = casify(pick(UTC_WORDS))
  const args = pick(UTC_ARGS)
  const tail = rng() < 0.3 ? ' FROM t' : ''
  return commentify(`SELECT ${word}${args}${tail}`)
}

function makeRow(): string {
  const width = 2 + Math.floor(rng() * 2)
  const cols = Array.from({ length: width }, (_, i) => `c${i + 1}`)
  const vals = Array.from({ length: rng() < 0.15 ? width + 1 : width }, (_, i) => String(i + 1))
  const op = pick(ROW_OPS)
  return commentify(`SELECT * FROM t WHERE (${cols.join(', ')}) ${op} (${vals.join(', ')})`)
}

function makeCharUsing(): string {
  const count = 1 + Math.floor(rng() * 3)
  const args = Array.from({ length: count }, (_, i) => (i === count - 1 ? pick(['1', 'a']) : pick(['1', '2'])))
  const charset = pick(CHAR_CHARSETS)
  // Puts USING after a non-last argument in a small share of inputs, which Peggy rejects.
  if (count > 1 && rng() < 0.1) {
    return commentify(`SELECT CHAR(${args[0]} USING ${charset}, ${args.slice(1).join(', ')})`)
  }
  return commentify(`SELECT ${casify('CHAR')}(${args.slice(0, -1).concat([`${args[args.length - 1]} USING ${charset}`]).join(', ')})`)
}

function makeInto(): string {
  const position = pick(INTO_POSITIONS)
  const list = rng() < 0.1 ? pick(INTO_DECLINE_LISTS) : pick(INTO_LISTS)
  const into = `INTO ${list}`
  const clauses: Record<string, string> = {
    col: `SELECT a ${into} FROM t`,
    from: `SELECT a FROM t ${into}`,
    where: `SELECT a FROM t WHERE a=1 ${into}`,
    order: `SELECT a FROM t ORDER BY a ${into}`,
    limit: `SELECT a FROM t LIMIT 1 ${into}`,
  }
  return commentify(casify(clauses[position]))
}

function makeNearMiss(): string {
  return pick([
    "SELECT DATEx '1'",
    "SELECT TIMEx '1'",
    'SELECT DEFAULTx(a)',
    'SELECT UTC_DATEx',
    'SELECT UTC_TIMEx()',
    'SELECT CHARx(1 USING latin1)',
    'SELECT a INTOx FROM t',
    'SELECT utc_datex(3)',
    'SELECT DATE_ADD(a, INTERVAL 1 DAY)',
    'SELECT DEFAULT_x FROM t',
  ])
}

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'typed-literal', target: 500, make: makeTypedLiteral },
  { name: 'default', target: 350, make: makeDefault },
  { name: 'utc', target: 450, make: makeUtc },
  { name: 'row-constructor', target: 450, make: makeRow },
  { name: 'char-using', target: 350, make: makeCharUsing },
  { name: 'select-into', target: 450, make: makeInto },
  { name: 'near-miss', target: 200, make: makeNearMiss },
]
const TYPED_RE = /\b(?:DATE|TIME|TIMESTAMP)\s+['"]/i
const DEFAULT_RE = /\bDEFAULT\s*\(/i
const UTC_RE = /\bUTC_(?:DATE|TIME|TIMESTAMP)\b/i
const ROW_RE = /\(\s*[\w.]+\s*,\s*[\w.]+[\s\S]*?\)\s*(?:=|!=|<>|<=>|>=|<)\s*\(/i
const CHAR_RE = /\bCHAR\s*\([^)]*\bUSING\b/i
const INTO_RE = /\bINTO\s+@/i

const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b59-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b59-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const gen of GENERATORS) {
  let produced = 0
  let attempts = 0
  while (produced < gen.target && attempts < gen.target * 20) {
    attempts += 1
    const sql = gen.make()
    if (inputs.has(sql)) continue
    inputs.set(sql, gen.name)
    produced += 1
    if (inputs.size >= TOTAL_LIMIT) break
  }
  generatedPerContext.set(gen.name, produced)
  if (inputs.size >= TOTAL_LIMIT) break
}
const generatedCount = [...generatedPerContext.values()].reduce((sum, n) => sum + n, 0)

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
let totalHits = 0
const formHits = { typed: 0, default: 0, utc: 0, row: 0, char: 0, into: 0 }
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
    if (TYPED_RE.test(sql)) formHits.typed += 1
    if (DEFAULT_RE.test(sql)) formHits.default += 1
    if (UTC_RE.test(sql)) formHits.utc += 1
    if (ROW_RE.test(sql)) formHits.row += 1
    if (CHAR_RE.test(sql)) formHits.char += 1
    if (INTO_RE.test(sql)) formHits.into += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b59-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b59-${String(number).padStart(3, '0')}.json`)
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
console.log(`  typed literal:     ${formHits.typed}`)
console.log(`  DEFAULT():         ${formHits.default}`)
console.log(`  UTC_*:             ${formHits.utc}`)
console.log(`  row constructor:   ${formHits.row}`)
console.log(`  CHAR USING:        ${formHits.char}`)
console.log(`  SELECT INTO @:     ${formHits.into}`)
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
for (const [label, count] of Object.entries(formHits)) {
  if (count === 0) console.log(`no fast hits for ${label}`)
}
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  Object.values(formHits).every((count) => count > 0)
process.exit(ok ? 0 : 1)
