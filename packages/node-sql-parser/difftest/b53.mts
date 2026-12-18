import { referenceParser } from './nested-projection.mts'
// Join groups nested in a join group, and a join after a leading derived table, production 2 of the
// MySQL fast path.
//
// The fast path adds these shapes in a select's FROM list:
//   - a parenthesized join group whose members are plain tables or further nested groups, to a depth
//     of MAX_GROUP_DEPTH, joined by JOIN, INNER, LEFT, RIGHT or CROSS joins with ON or USING;
//   - a join (plain table, group, or derived operand with an alias) after a leading derived table.
// Still declined: a comma after a nested group, a NATURAL or STRAIGHT_JOIN inside a group, an alias
// inside a group, a second derived JOIN operand, a derived table that follows a group, and a
// derived table as a group member.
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
// Mismatches are minimized and written to difftest/regressions/b53-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when each form is not hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b53.mts [--seed=N]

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

const GROUP_JOINS = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'LEFT OUTER JOIN', 'RIGHT JOIN', 'CROSS JOIN']
const MEMBER_TABLES = ['b', 'c', 'd', 'db.c', '`c`']
const MEMBER_TAILS = [' ON b.x = c.x', ' ON TRUE', ' ON c.x < d.x', ' USING (x)', '', ' ON b.x = c.x']
const TOP_TABLES = ['a', 'db.a', '`a`']
const TOP_JOIN = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'CROSS JOIN', 'LEFT OUTER JOIN']
const TOP_TAILS = [' ON a.x = b.x', ' ON TRUE', ' USING (x)', '', ' ON a.x = b.x', '']
const TOP_HEADS = ['SELECT *', 'SELECT a.x', 'SELECT a.x, b.x', 'SELECT b.x AS z', 'SELECT COUNT(*)']
const TAIL_SUFFIX = ['', '', '', ' ORDER BY a.x', ' WHERE a.x = 1', ' LIMIT 1']
const DERIVED_LEADS = ['(SELECT id FROM ta) s', '(SELECT id FROM ta) AS s', '(SELECT id AS k FROM ta) s', '(SELECT id FROM ta) x']
const CLASH_NAMES = ['a', 'b', 'c', 'x']

// A group member is a plain table, or at shallow depth a nested group. Nested groups have no alias.
function makeMember(depth: number, names: readonly string[]): string {
  if (depth < 2 && rng() < 0.3) return `(${makeGroupBody(depth + 1, names)})`
  return pick(names)
}

// The inside of one join group: a first member, then 1-3 more joined by a join keyword or a comma.
// Each joined member gets a random ON, USING or nothing, so the grammar's checks are exercised.
function makeGroupBody(depth: number, names: readonly string[] = MEMBER_TABLES): string {
  const count = 1 + Math.floor(rng() * 3)
  let sql = makeMember(depth, names)
  for (let idx = 0; idx < count; idx += 1) {
    if (rng() < 0.08) {
      sql += `, ${pick(names)}`
      continue
    }
    const op = rng() < 0.05 ? pick(['NATURAL JOIN', 'STRAIGHT_JOIN']) : pick(GROUP_JOINS)
    sql += ` ${casify(op)} ${makeMember(depth, names)}${casify(pick(MEMBER_TAILS))}`
  }
  return sql
}

// A plain FROM list whose later joins are join groups, possibly nested.
function makeGroupJoinChain(): string {
  let sql = `${casify(pick(TOP_HEADS))} ${casify('FROM')} ${pick(TOP_TABLES)}`
  const count = 1 + Math.floor(rng() * 2)
  for (let idx = 0; idx < count; idx += 1) {
    const operand = rng() < 0.55 ? `(${makeGroupBody(1)})` : pick(MEMBER_TABLES)
    sql += ` ${casify(pick(TOP_JOIN))} ${operand}${casify(pick(TOP_TAILS))}`
  }
  return sql + pick(TAIL_SUFFIX)
}

// A leading derived table followed by joins. Some operands are groups, plain tables, or a second
// derived table, which declines.
function makeDerivedLead(): string {
  let sql = `${casify('SELECT s.id')} ${casify('FROM')} ${pick(DERIVED_LEADS)}`
  const count = 1 + Math.floor(rng() * 2)
  for (let idx = 0; idx < count; idx += 1) {
    if (rng() < 0.08) {
      sql += `, ${pick(MEMBER_TABLES)}`
      continue
    }
    const roll = rng()
    let operand: string
    if (roll < 0.4) operand = `(${makeGroupBody(1)})`
    else if (roll < 0.5) operand = '(SELECT id FROM tb) t'
    else operand = `${pick(MEMBER_TABLES)}${rng() < 0.2 ? ' q' : ''}`
    sql += ` ${casify(pick(TOP_JOIN))} ${operand}${casify(pick(TOP_TAILS))}`
  }
  return sql + pick(TAIL_SUFFIX)
}

// Group members that reuse the outer FROM names a, b, c and x, with an outer alias. The alias map
// and the flattened tableList must follow the grammar in these cases.
function makeGroupClash(): string {
  let sql = `${casify(pick(['SELECT a.x', 'SELECT b.x', 'SELECT *']))} ${casify('FROM')} ${pick(CLASH_NAMES)}${pick(['', ' a', ' b', ' c', ' x'])}`
  sql += ` ${casify(pick(TOP_JOIN))} (${makeGroupBody(1, CLASH_NAMES)})${casify(pick(TOP_TAILS))}`
  return sql + pick(TAIL_SUFFIX)
}

const GROUP_RE = /JOIN\s*\(\s*(?!SELECT)/i
const DERIVED_LEAD_RE = /FROM\s*\(\s*SELECT[^]*\)\s*(?:AS\s+)?\w+\s+(?:\w+\s+)?(?:INNER\s+|LEFT\s+|RIGHT\s+|CROSS\s+|STRAIGHT_)?JOIN\b/i

// Keyword-plus-letters and keyword-plus-digit suffixes after the new group and derived-lead forms.
const SUFFIX_TEMPLATES = [
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x){s} ON a.x = b.x',
  'SELECT * FROM a JOIN ({s}b JOIN c ON b.x = c.x) ON a.x = b.x',
  'SELECT * FROM a LEFT JOIN (b LEFT JOIN (c JOIN d ON c.x = d.x) ON b.x = c.x) ON a.x = b.x{s}',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN{s} f ON f.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s LEFT JOIN f ON f.id = s.id{s}',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN (b JOIN c ON b.x = c.x){s} ON b.x = s.id',
]
const SUFFIXES = ['X', '_x', '1', 'S', ' X', 'x']
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

// Fixed inputs. Controls must hit the fast path. Boundary inputs must match the baseline, or decline.
const REQUIRED_CONTROLS = [
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x) ON a.x = b.x',
  'SELECT * FROM a LEFT JOIN (b LEFT JOIN (c JOIN d ON c.x = d.x) ON b.x = c.x) ON a.x = b.x',
  'SELECT * FROM a JOIN ((b JOIN c ON b.x = c.x) JOIN d ON d.x = c.x) ON a.x = b.x',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f ON f.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s LEFT JOIN f ON f.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f ON f.id = s.id JOIN g ON g.id = f.id',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'SELECT * FROM a JOIN ((b JOIN c ON b.x = c.x) JOIN d ON d.x = c.x)',
  'SELECT * FROM a CROSS JOIN ((b JOIN c USING (id)) JOIN d ON d.x = b.x) JOIN v ON v.x = a.x',
  'SELECT * FROM a JOIN (b, c) ON a.x = b.x',
  'SELECT s.id FROM (SELECT id FROM ta) s STRAIGHT_JOIN f ON f.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s CROSS JOIN f',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN (b JOIN c ON b.x = c.x) ON b.x = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f USING (id)',
]
const FIXED_BOUNDARY = [
  'SELECT * FROM a JOIN ((b JOIN c ON b.x = c.x))',
  'SELECT * FROM a JOIN (((b JOIN c ON b.x = c.x))) ON a.x = b.x',
  'SELECT * FROM a JOIN (b (c JOIN d ON c.x = d.x) ON b.x = c.x) ON a.x = b.x',
  'SELECT * FROM a JOIN (b, (c JOIN d ON c.x = d.x)) ON a.x = b.x',
  'SELECT * FROM a JOIN (b JOIN (c JOIN d ON c.x = d.x)) ON a.x = b.x',
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x) JOIN d ON d.x = c.x',
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x) ON a.x = b.x, d',
  'SELECT * FROM a LEFT JOIN (b LEFT JOIN (c JOIN d ON c.x = d.x)) ON a.x = b.x',
  'SELECT * FROM a JOIN (((b JOIN c ON b.x = c.x) JOIN d ON d.x = c.x) JOIN e ON e.x = d.x) ON a.x = b.x',
  'SELECT * FROM a JOIN (b NATURAL JOIN c) ON a.x = b.x',
  'SELECT * FROM a JOIN (b STRAIGHT_JOIN c ON b.x = c.x) ON a.x = b.x',
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x) AS g ON g.x = a.x',
  'SELECT * FROM a JOIN (b c JOIN d ON d.x = c.x) ON a.x = b.x',
  'SELECT * FROM a JOIN (b JOINX c ON b.x = c.x) ON a.x = b.x',
  'SELECT * FROM a JOIN ( b JOIN c ON b.x = c.x ) ON a.x = b.x',
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x) /* c */ ON a.x = b.x',
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x) ON a.x = b.x ORDER BY a.x',
  'SELECT a.x FROM a JOIN (b JOIN a ON a.x = b.x) ON a.x = b.x',
  'SELECT a.x FROM a JOIN (b JOIN (a JOIN c ON a.x = c.x) ON b.x = a.x) ON a.x = b.x',
  'SELECT * FROM a JOIN (SELECT id FROM tb) t JOIN (b JOIN c ON b.x = c.x) ON b.x = t.id',
  'SELECT * FROM a JOIN (b JOIN c ON b.x = c.x) ON a.x = b.x JOIN (d JOIN e ON d.x = e.x) ON d.x = a.x',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f JOIN g',
  'SELECT s.id FROM (SELECT id FROM ta) s, f',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f ON f.id = s.id, g',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN (SELECT id FROM tb) t ON t.id = s.id JOIN g ON g.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN (SELECT id FROM tb) t ON t.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN (b JOIN c ON b.x = c.x) ON b.x = s.id JOIN d ON d.x = b.x',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN (b JOIN c ON b.x = c.x) AS g ON g.x = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f WHERE f.id = 1',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f ORDER BY s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f ON f.id = s.id UNION SELECT 1',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f AS g ON g.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s NATURAL JOIN f',
  'SELECT s.id FROM (SELECT id FROM ta) s JOIN f ON f.id = s.id JOIN (SELECT id FROM tb) t ON t.id = s.id',
  'SELECT s.id FROM (SELECT id FROM s) s JOIN s ON s.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s JOINX f ON f.id = s.id',
  'SELECT s.id FROM (SELECT id FROM ta) s LEFT JOIN (b JOIN c ON b.x = c.x) ON b.x = s.id',
]

const TOTAL_LIMIT = 3000
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b53-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b53-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'group-chain', target: 1100, make: makeGroupJoinChain },
  { name: 'derived-lead', target: 800, make: makeDerivedLead },
  { name: 'group-clash', target: 400, make: makeGroupClash },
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
const formHits = { group: 0, derivedLead: 0 }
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
    if (GROUP_RE.test(sql)) formHits.group += 1
    if (DERIVED_LEAD_RE.test(sql)) formHits.derivedLead += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b53-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b53-${String(number).padStart(3, '0')}.json`)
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
console.log(`  group operands:    ${formHits.group}`)
console.log(`  derived-lead JOIN: ${formHits.derivedLead}`)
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
if (formHits.group === 0) console.log('no fast hits for join groups')
if (formHits.derivedLead === 0) console.log('no fast hits for a join after a derived table')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  formHits.group > 0 && formHits.derivedLead > 0
process.exit(ok ? 0 : 1)
