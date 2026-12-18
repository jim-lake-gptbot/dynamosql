import { referenceParser } from './nested-projection.mts'
// ODBC outer join groups in FROM, production 2 of the MySQL fast path.
//
// The fast path accepts `{ OJ tbl [join_op tbl [ON | USING]] ... }` as a FROM item, as the leading item
// of a list with joins, as a JOIN operand, and after CROSS JOIN. The group's tables take no alias. A
// comma list, a nested group, an alias inside the group, a LEFT or RIGHT join without ON, and a brace
// anywhere else decline.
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
// Mismatches are minimized and written to difftest/regressions/b57-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when no ODBC group is hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b57.mts [--seed=N]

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

// Controls must hit the fast path.
const REQUIRED_CONTROLS = [
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id }',
  'SELECT t.a FROM { OJ t LEFT OUTER JOIN u ON t.id = u.id }',
  'SELECT * FROM { OJ t JOIN u ON t.id = u.id }',
  'SELECT * FROM t JOIN { OJ u LEFT JOIN v ON u.id = v.id } ON t.id = u.id',
  'SELECT * FROM t CROSS JOIN { OJ u LEFT JOIN v ON u.id = v.id }',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } LEFT JOIN v ON v.id = t.id',
  'SELECT * FROM { OJ t LEFT JOIN u USING (id) }',
  'SELECT * FROM { OJ t }',
  'SELECT * FROM { OJ t, u }',
  'SELECT * FROM { OJ t LEFT JOIN u }',
  'SELECT * FROM { OJ t x LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM { t LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM { OJX t LEFT JOIN u ON t.id = u.id }',
  'SELECT {a} FROM t',
  'SELECT * FROM t WHERE a = {b}',
]

// Boundary inputs must match the baseline, or decline.
const FIXED_BOUNDARY = [
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM { oj t LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM {OJ t LEFT JOIN u ON t.id = u.id}',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id LEFT JOIN v ON v.id = u.id }',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id RIGHT JOIN v ON v.id = u.id }',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } AS x',
  'SELECT * FROM { OJ OJ LEFT JOIN b ON OJ.id = b.id }',
  'SELECT * FROM { OJ db1.t LEFT JOIN db1.u ON t.id = u.id }',
  'SELECT * FROM { OJ t LEFT JOIN u USING (id) }',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id, v }',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } ORDER BY t.id',
  'SELECT * FROM { OJ t NATURAL JOIN u }',
  'SELECT * FROM { OJ t STRAIGHT_JOIN u ON t.id = u.id }',
  'SELECT * FROM t NATURAL JOIN { OJ u LEFT JOIN v ON u.id = v.id }',
  'SELECT * FROM t STRAIGHT_JOIN { OJ u LEFT JOIN v ON u.id = v.id }',
  'SELECT * FROM t JOIN { OJ u LEFT JOIN v ON u.id = v.id } ON t.id = u.id JOIN w ON w.id = t.id',
  'SELECT * FROM t JOIN { OJ u LEFT JOIN v ON u.id = v.id } ON t.id = u.id, w',
  'SELECT * FROM t JOIN { OJ u LEFT JOIN v ON u.id = v.id }',
  'SELECT * FROM t JOIN { OJ u LEFT JOIN v }',
  'SELECT * FROM t LEFT JOIN { OJ u LEFT JOIN v ON u.id = v.id } ON t.id = u.id',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } LEFT JOIN v ON v.id = t.id',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } JOIN v',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id }, v',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id }, { OJ v LEFT JOIN w ON v.id = w.id }',
  'SELECT * FROM { OJ t LEFT JOIN { OJ u LEFT JOIN v ON u.id = v.id } ON t.id = u.id }',
  'SELECT * FROM { OJ (t JOIN u ON t.id = u.id) }',
  'SELECT * FROM { OJ t LEFT JOIN (SELECT id FROM u) d ON t.id = d.id }',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id',
  'SELECT * FROM OJ t LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM { t LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM { OJ }',
  'SELECT * FROM { }',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } WHERE t.id = 1',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } UNION SELECT * FROM v',
  'SELECT * FROM (SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id }) d',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id } WHERE t.id IN (SELECT id FROM { OJ v LEFT JOIN w ON v.id = w.id })',
  'SELECT t.* FROM { OJ t LEFT JOIN u ON t.id = u.id }',
  'SELECT a FROM t WHERE a = {b}',
  'SELECT {a} FROM t',
  'SELECT * FROM t WHERE {fn x()}',
  'SELECT {d \'2025-01-01\'} FROM t',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id ORDER BY t.id',
]

// Keyword-suffix and identifier-boundary probes around the brace and OJ word.
const SUFFIX_TEMPLATES = [
  'SELECT * FROM { OJ{s} t LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id }{s}',
  'SELECT * FROM { OJ t LEFT JOIN u ON t.id = u.id{s} }',
  'SELECT * FROM { OJ t{s} LEFT JOIN u ON t.id = u.id }',
  'SELECT * FROM t JOIN { OJ u LEFT JOIN v ON u.id = v.id }{s} ON t.id = u.id',
]
const SUFFIXES = ['X', '_x', '1', ' X', ' AS', '.b', ' ;', '}']
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

const TABLES = ['t', 'u', 'v', 'ta', 'tb', 'db1.t', 'db1.u', '`t`', '`u`']
const JOIN_KINDS = ['LEFT JOIN', 'LEFT OUTER JOIN', 'RIGHT JOIN', 'RIGHT OUTER JOIN', 'JOIN', 'INNER JOIN', 'CROSS JOIN']
const ON_CLAUSES = ['ON t.id = u.id', 'ON u.id = v.id', 'ON t.a = u.b AND t.c > 1', 'ON t.id = 1']
const WHERE_TAILS = ['', ' WHERE t.a = 1', ' ORDER BY t.a', ' LIMIT 5']

// A chain of group members: a table, then join operators with ON or USING, as the baseline shapes them.
function groupBody(count: number): string {
  const tables = Array.from({ length: count }, () => pick(TABLES))
  let body = `OJ ${tables[0]}`
  for (let i = 1; i < count; i += 1) {
    const join = pick(JOIN_KINDS)
    const cond = rng() < 0.85 ? ` ${pick(ON_CLAUSES)}` : ''
    body += ` ${join} ${tables[i]}${cond}`
  }
  return body
}

function makeSoleGroup(): string {
  return casify(`SELECT * FROM { ${groupBody(1 + Math.floor(rng() * 3))} }${pick(WHERE_TAILS)}`)
}

function makeLeadingGroup(): string {
  return casify(`SELECT * FROM { ${groupBody(2)} } ${pick(JOIN_KINDS)} v ${pick(ON_CLAUSES)}${pick(WHERE_TAILS)}`)
}

function makeOperandGroup(): string {
  const lead = pick(TABLES)
  return casify(`SELECT * FROM ${lead} ${pick(JOIN_KINDS)} { ${groupBody(2)} } ${pick(ON_CLAUSES)}${pick(WHERE_TAILS)}`)
}

function makeCrossGroup(): string {
  return casify(`SELECT * FROM ${pick(TABLES)} CROSS JOIN { ${groupBody(2)} }${pick(WHERE_TAILS)}`)
}

// Inputs that should decline: a comma list, an alias, a nested group, a brace with no OJ, or a brace elsewhere.
function makeDeclineLike(): string {
  const kind = Math.floor(rng() * 6)
  if (kind === 0) return casify(`SELECT * FROM { OJ ${pick(TABLES)}, ${pick(TABLES)} }`)
  if (kind === 1) return casify(`SELECT * FROM { OJ ${pick(TABLES)} AS x ${pick(JOIN_KINDS)} ${pick(TABLES)} ${pick(ON_CLAUSES)} }`)
  if (kind === 2) return casify(`SELECT * FROM { OJ ${pick(TABLES)} ${pick(JOIN_KINDS)} { OJ ${pick(TABLES)} ${pick(JOIN_KINDS)} ${pick(TABLES)} ${pick(ON_CLAUSES)} } ${pick(ON_CLAUSES)} }`)
  if (kind === 3) return casify(`SELECT * FROM { OJ ${pick(TABLES)} ${pick(JOIN_KINDS)} ${pick(TABLES)} }`)
  if (kind === 4) return casify(`SELECT ${pick(['a', 't.a', '1'])} {${pick(['a', 'b'])}} FROM ${pick(TABLES)}`)
  return casify(`SELECT * FROM { ${pick(['OJX', 'OJ', 'oj', 'X'])} ${pick(TABLES)} ${pick(JOIN_KINDS)} ${pick(TABLES)} ${pick(ON_CLAUSES)} }`)
}

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'sole-group', target: 500, make: makeSoleGroup },
  { name: 'leading-group', target: 450, make: makeLeadingGroup },
  { name: 'operand-group', target: 600, make: makeOperandGroup },
  { name: 'cross-group', target: 400, make: makeCrossGroup },
  { name: 'decline-like', target: 400, make: makeDeclineLike },
]

const ODBC_RE = /\{\s*(?:OJ|oj)\b/

const TOTAL_LIMIT = 2500
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b57-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b57-\d+\.json$/.test(name))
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
let odbcHits = 0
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
    if (ODBC_RE.test(sql)) odbcHits += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b57-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b57-${String(number).padStart(3, '0')}.json`)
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
console.log(`  odbc-group hits:   ${odbcHits}`)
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
if (odbcHits === 0) console.log('no fast hits for an ODBC group')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 && odbcHits > 0
process.exit(ok ? 0 : 1)
