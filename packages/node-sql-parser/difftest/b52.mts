import { referenceParser } from './nested-projection.mts'
// NATURAL [INNER|LEFT|RIGHT] JOIN, STRAIGHT_JOIN and CROSS JOIN in a select's FROM list, production 1
// of the MySQL fast path.
//
// The fast path adds NATURAL [INNER] JOIN, NATURAL [LEFT|RIGHT] [OUTER] JOIN, STRAIGHT_JOIN and CROSS JOIN
// as plain FROM-list joins. NATURAL joins take no ON or USING, and the output has no `on` key. STRAIGHT_JOIN
// keeps its ON or has `on: null`. A NATURAL or STRAIGHT_JOIN inside a parenthesized group or as a derived
// operand declines, and so does a comma after a NATURAL join or after a join without ON.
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
// Mismatches are minimized and written to difftest/regressions/b52-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when each form is not hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b52.mts [--seed=N]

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
  if (text === "") return text
  const style = pick(['upper', 'lower', 'title', 'mixed'])
  if (style === 'upper') return text.toUpperCase()
  if (style === 'lower') return text.toLowerCase()
  if (style === 'title') return text[0].toUpperCase() + text.slice(1).toLowerCase()
  return [...text].map((ch) => (rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

const JOIN_OPS = [
  'NATURAL JOIN', 'NATURAL INNER JOIN', 'NATURAL LEFT JOIN', 'NATURAL LEFT OUTER JOIN',
  'NATURAL RIGHT JOIN', 'NATURAL RIGHT OUTER JOIN', 'STRAIGHT_JOIN', 'CROSS JOIN',
  'JOIN', 'INNER JOIN', 'LEFT JOIN', 'LEFT OUTER JOIN', 'RIGHT JOIN', 'CROSS JOIN',
]
const JOIN_TABLES = ['b', 'c', 'db.c', '`c`', 'u', 'dual_x', 'a']
const JOIN_TAILS = ['', '', '', ' ON a.x = b.x', ' ON a.x < b.x', ' USING (x)', ' USING (`x`, y)', ' ON TRUE']
const JOIN_SUFFIX = ['', '', '', ' ORDER BY a.x', ' WHERE a.x = 1', ' GROUP BY a.x', ' LIMIT 1', ' HAVING a.x > 0']
const SELECT_HEADS = ['SELECT *', 'SELECT a.x', 'SELECT a.x, b.y', 'SELECT COUNT(*)', 'SELECT b.y AS z']
const FROM_ALIASES = ['', '', '', ' q', ' AS q', ' b', ' AS c']

function makeJoinChain(): string {
  const count = 1 + Math.floor(rng() * 3)
  let sql = `${casify(pick(SELECT_HEADS))} ${casify('FROM')} ${pick(['a', 'db.a', '`a`'])}${pick(FROM_ALIASES)}`
  for (let idx = 0; idx < count; idx += 1) {
    if (rng() < 0.12) {
      sql += `, ${pick(JOIN_TABLES)}`
      continue
    }
    sql += ` ${casify(pick(JOIN_OPS))} ${pick(JOIN_TABLES)}${pick(FROM_ALIASES)}`
    sql += casify(pick(JOIN_TAILS))
  }
  return sql + pick(JOIN_SUFFIX)
}

// Alias and table-name collisions. The FROM list reuses the names a, b and c as tables and aliases.
const CLASH_TABLES = ['a', 'b', '`a`', 'db.a', 'c']
const CLASH_ALIASES = ['', '', ' a', ' x', ' A', ' AS b', ' c']
function makeJoinClash(): string {
  let sql = `${casify(pick(['SELECT a.x', 'SELECT b.x', 'SELECT *']))} ${casify('FROM')} ${pick(CLASH_TABLES)}${pick(CLASH_ALIASES)}`
  const count = 1 + Math.floor(rng() * 2)
  for (let idx = 0; idx < count; idx += 1) {
    sql += ` ${casify(pick(JOIN_OPS))} ${pick(CLASH_TABLES)}${pick(CLASH_ALIASES)}${casify(pick(JOIN_TAILS))}`
  }
  return sql + pick(JOIN_SUFFIX)
}

// Keyword-plus-letters and keyword-plus-digit suffixes after the new keywords.
const SUFFIX_TEMPLATES = [
  'SELECT * FROM a NATURAL{s} JOIN b',
  'SELECT * FROM a NATURAL JOIN{s} b',
  'SELECT * FROM a NATURAL LEFT{s} JOIN b',
  'SELECT * FROM a NATURAL RIGHT OUTER{s} JOIN b',
  'SELECT * FROM a STRAIGHT_JOIN{s} b',
  'SELECT * FROM a CROSS{s} JOIN b',
  'SELECT * FROM a CROSS JOIN{s} b',
  'SELECT * FROM a NATURAL JOIN b{s}',
  'SELECT * FROM a STRAIGHT_JOIN b{s}',
]
const SUFFIXES = ['X', '_x', '1', 'S', ' X', 'x']
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

// Fixed inputs. Controls must hit the fast path. Boundary inputs must match the baseline, or decline.
const REQUIRED_CONTROLS = [
  'SELECT * FROM a NATURAL JOIN b',
  'SELECT * FROM a NATURAL LEFT JOIN b',
  'SELECT * FROM a NATURAL RIGHT OUTER JOIN b',
  'SELECT * FROM a STRAIGHT_JOIN b ON a.x = b.x',
  'SELECT * FROM a STRAIGHT_JOIN b',
  'SELECT * FROM a CROSS JOIN b',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT * FROM a natural join b',
  'SELECT * FROM a NATURAL INNER JOIN b',
  'SELECT * FROM a NATURAL JOIN b NATURAL JOIN c',
  'SELECT * FROM a NATURAL JOIN b JOIN c ON b.x = c.x',
  'SELECT * FROM a CROSS JOIN b USING (x)',
  'SELECT * FROM a CROSS JOIN b ON a.x = b.x',
  'SELECT * FROM a NATURAL JOIN b c',
  'SELECT * FROM a NATURAL JOIN b AS c',
]
const FIXED_BOUNDARY = [
  'SELECT * FROM a NATURAL JOIN b ON a.x = b.x',
  'SELECT * FROM a NATURAL JOIN b USING (x)',
  'SELECT * FROM a NATURAL JOIN b, c',
  'SELECT * FROM a, b NATURAL JOIN c',
  'SELECT * FROM a NATURAL JOINX b',
  'SELECT * FROM a NATURALX JOIN b',
  'SELECT * FROM NATURAL JOIN b',
  'SELECT * FROM a NATURAL JOIN',
  'SELECT * FROM a NATURAL',
  'SELECT * FROM a NATURAL LEFT b',
  'SELECT * FROM a NATURAL OUTER JOIN b',
  'SELECT * FROM a NATURAL RIGHT JOIN (b)',
  'SELECT * FROM a NATURAL JOIN (b)',
  'SELECT * FROM a NATURAL JOIN (b JOIN c ON b.x = c.x)',
  'SELECT * FROM a NATURAL JOIN (SELECT 1) AS d',
  'SELECT * FROM a NATURAL JOIN b NATURAL JOIN c',
  'SELECT * FROM a NATURAL JOIN b WHERE a.x = 1',
  'SELECT * FROM a NATURAL JOIN b ORDER BY a.x',
  'SELECT * FROM a NATURAL JOIN b LIMIT 1',
  'SELECT * FROM a NATURAL JOIN b GROUP BY a.x',
  'SELECT * FROM a NATURAL JOIN b HAVING a.x > 0',
  'SELECT * FROM a NATURAL JOIN b ON TRUE',
  'SELECT * FROM a NATURAL JOIN b NATURAL LEFT JOIN c NATURAL RIGHT JOIN d',
  'SELECT * FROM a STRAIGHT_JOIN b USING (x)',
  'SELECT * FROM a STRAIGHT_JOIN b, c',
  'SELECT * FROM a, b STRAIGHT_JOIN c ON b.x = c.x',
  'SELECT * FROM a STRAIGHT_JOIN',
  'SELECT * FROM a STRAIGHT_JOIN b c',
  'SELECT * FROM a STRAIGHT_JOIN b ON',
  'SELECT * FROM a STRAIGHT_JOINS b',
  'SELECT * FROM a STRAIGHT_JOIN (b)',
  'SELECT * FROM a STRAIGHT_JOIN (b JOIN c ON b.x = c.x)',
  'SELECT * FROM a STRAIGHT_JOIN b JOIN c ON b.x = c.x',
  'SELECT * FROM a CROSS JOIN b, c',
  'SELECT * FROM a CROSS JOIN b, c ON a.x = b.x',
  'SELECT * FROM a CROSS JOIN',
  'SELECT * FROM a CROSS JOIN (b)',
  'SELECT * FROM a CROSS JOIN (b JOIN c ON b.x = c.x)',
  'SELECT * FROM a CROSS JOIN (SELECT 1) AS d',
  'SELECT * FROM a CROSS JOIN b CROSS JOIN c',
  'SELECT * FROM a CROSS JOINX b',
  'SELECT * FROM a CROSSX JOIN b',
  'SELECT * FROM a CROSS b',
  'SELECT * FROM a CROSS JOIN b c',
  'SELECT * FROM a CROSS JOIN b AS c',
  'SELECT * FROM a CROSS JOIN b ON',
  'SELECT * FROM a CROSS JOIN b ON a.x = b.x ON a.x = b.x',
  'SELECT * FROM a CROSS JOIN b USING ()',
  'SELECT * FROM a NATURAL JOIN b ON a.x = b.x NATURAL JOIN c',
  'SELECT * FROM a x NATURAL JOIN b x',
  'SELECT x.a FROM a x NATURAL JOIN b x',
  'SELECT b.a FROM a b STRAIGHT_JOIN b ON b.a = b.a',
  'SELECT a.a FROM b a CROSS JOIN a',
  'SELECT a.a FROM b a NATURAL JOIN a',
  'SELECT a.a FROM a NATURAL JOIN a',
  'SELECT a.a FROM a NATURAL JOIN a a',
  'SELECT a.a FROM a NATURAL JOIN a AS a',
  'SELECT a.a FROM a STRAIGHT_JOIN a ON a.a = a.a',
  'SELECT * FROM a NATURAL JOIN `b` `c`',
  'SELECT * FROM `a` NATURAL JOIN `b`',
  'SELECT * FROM db.a NATURAL JOIN db.b',
  'SELECT * FROM a.b.c NATURAL JOIN d',
  'SELECT * FROM a natural join B',
  'SELECT * FROM a Natural Left Outer Join b',
  'SELECT * FROM a cRoSs JoIn b',
  'SELECT * FROM a straight_join b',
  'SELECT * FROM a NATURAL /* c */ JOIN b',
  'SELECT * FROM a NATURAL JOIN b;',
  'SELECT * FROM a NATURAL JOIN b /* c */',
  'SELECT * FROM a NATURAL RIGHT OUTER JOIN b NATURAL LEFT OUTER JOIN c',
  'SELECT * FROM a NATURAL JOIN b NATURAL JOIN c NATURAL JOIN d',
  'SELECT * FROM a NATURAL INNER JOIN b NATURAL INNER JOIN c',
]

const TOTAL_LIMIT = 3000
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b52-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b52-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'join-chain', target: 1700, make: makeJoinChain },
  { name: 'join-clash', target: 800, make: makeJoinClash },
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
    if (/\bNATURAL\b/i.test(sql)) formHits.selectInsert += 1
    if (/\b(STRAIGHT_JOIN|CROSS)\b/i.test(sql)) formHits.defaultItem += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b52-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b52-${String(number).padStart(3, '0')}.json`)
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
console.log(`  NATURAL joins:     ${formHits.selectInsert}`)
console.log(`  STRAIGHT/CROSS:    ${formHits.defaultItem}`)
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
if (formHits.selectInsert === 0) console.log('no fast hits for NATURAL joins')
if (formHits.defaultItem === 0) console.log('no fast hits for STRAIGHT_JOIN or CROSS JOIN')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  formHits.selectInsert > 0 && formHits.defaultItem > 0
process.exit(ok ? 0 : 1)
