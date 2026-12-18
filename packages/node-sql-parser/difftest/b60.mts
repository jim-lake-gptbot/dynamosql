import { referenceParser } from './nested-projection.mts'
// JSON_TABLE as a FROM item on the top-level select, production 6 of the MySQL fast path.
//
// The fast path adds these shapes:
//   - FROM JSON_TABLE(json, path COLUMNS (cols)) with an optional AS and a required alias. json and
//     path are single-quoted strings. Columns are `name INT`, `name VARCHAR(n)` (n 1-255) with
//     PATH 'string', or `name FOR ORDINALITY`.
//   - A JSON_TABLE as the first FROM item, or as a LEFT, RIGHT or INNER JOIN operand with ON.
//   - Column references jt.col in the select list, WHERE and other clauses, as with any table.
// Still declined: NESTED PATH, EXISTS PATH, ON EMPTY, ON ERROR, DEFAULT, types other than INT and
// VARCHAR(n), a non-string json or path, a missing COLUMNS, alias or PATH, JSON_TABLE after a comma,
// a JSON_TABLE followed by another FROM item, USING, NATURAL and STRAIGHT_JOIN joins, JSON_TABLE in a
// derived table, a subquery, CREATE ... (SELECT ...), or a UNION chain of more than one branch.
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
// Mismatches are minimized and written to difftest/regressions/b60-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when a form is not hit at least once.
// Saved regressions (difftest/regressions/b60-*.json) replay as fixed inputs on every run.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b60.mts [--seed=N]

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
  tryFast: (sql: string, opts?: unknown, diag?: unknown) => unknown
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

// Corpus-shaped JSON_TABLE calls. Each one is a form the fast path must handle.
const REQUIRED_CONTROLS = [
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) AS jt",
  "SELECT jt.a FROM t LEFT JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt ON jt.a = t.a",
  "SELECT jt.a FROM t RIGHT JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt ON jt.a = t.a",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (n FOR ORDINALITY, a VARCHAR(10) PATH '$')) jt",
  "SELECT jt.a, jt.n FROM JSON_TABLE('[1]', '$[*]' COLUMNS (n FOR ORDINALITY, a INT PATH '$')) jt WHERE jt.a > 1",
  "select * from json_table('[1]', '$[*]' columns (a int path '$')) as JT",
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  "SELECT * FROM JSON_TABLE('[{\"a\":1,\"b\":\"x\"}]', '$[*]' COLUMNS (a INT PATH '$.a', b VARCHAR(3) PATH '$.b')) AS jt",
  "SELECT * FROM t JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) t ON t.a = t.a",
]

// Declined forms. Each must match the baseline (usually a SyntaxError) or decline.
const FIXED_BOUNDARY = [
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$'))",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]') jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT EXISTS PATH '$')) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$' DEFAULT '7' ON ERROR)) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$' ERROR ON ERROR)) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$' NULL ON EMPTY)) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT, NESTED PATH '$[*]' COLUMNS (b INT PATH '$'))) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a DATE PATH '$')) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a DECIMAL(4,1) PATH '$')) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a VARCHAR(256) PATH '$')) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a VARCHAR(0) PATH '$')) jt",
  "SELECT * FROM JSON_TABLE(123, '$[*]' COLUMNS (a INT PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE(NULL, '$[*]' COLUMNS (a INT PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE(@doc, '$[*]' COLUMNS (a INT PATH '$.a')) AS jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt, t2",
  "SELECT a.v, b.w FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (v INT PATH '$')) a, JSON_TABLE('[2,3]', '$[*]' COLUMNS (w INT PATH '$')) b",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt JOIN t ON t.a = jt.a",
  "SELECT jt.a FROM t INNER JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt USING (a)",
  "SELECT * FROM t NATURAL JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
  "SELECT * FROM t STRAIGHT_JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt ON jt.a = t.a",
  "SELECT * FROM t JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
  "SELECT * FROM t UNION SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt UNION SELECT * FROM t",
  "SELECT * FROM (SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt) d",
  "SELECT 1 AS a FROM (SELECT 1) x WHERE 3 = (SELECT MAX(v) FROM JSON_TABLE('[3,1,2]', '$[*]' COLUMNS (v INT PATH '$')) t)",
  "SELECT * FROM t WHERE a IN (SELECT v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) t)",
  "SELECT * FROM JSON_TABLEx('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
  "SELECT * FROM JSON_TABLE ('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (b INT PATH '$')) jt2 ON jt.a = jt2.b",
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) JOIN t ON t.a = a",
]

// Saved regressions (difftest/regressions/b60-*.json) replay as fixed inputs on every run.
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b60-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const JSON_DOCS = ["'[1]'", "'[{\"a\":1,\"b\":\"x\"}]'", "'[1,2,3]'", "'{\"a\":[1,2]}'", "'[]'", "'[[5,6]]'"]
const PATHS = ["'$[*]'", "'$'", "'$.a'", "'$.a[*]'"]
const COL_POOL = [
  "a INT PATH '$.a'",
  "a INT PATH '$'",
  "b INT PATH '$[1]'",
  "s VARCHAR(3) PATH '$.b'",
  "s VARCHAR(255) PATH '$'",
  "n FOR ORDINALITY",
  "v VARCHAR(1) PATH '$[0]'",
]
const ALIASES = ['jt', 'j', 'x_1', 'JT', 'alpha', 't2']
const TABLES = ['t', 't2', 'jt_mem.t', 'tb']
const JOIN_KINDS = ['LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'JOIN', 'left join', 'Right Join']
const ON_TAILS = ['jt.a = t.a', 'jt.a = tb.id', 'tb.id = jt.a', 'jt.n = t.a']

function makeColumns(): string {
  const count = 1 + Math.floor(rng() * 3)
  const picked: string[] = []
  const pool = [...COL_POOL]
  for (let i = 0; i < count && pool.length > 0; i += 1) {
    const idx = Math.floor(rng() * pool.length)
    picked.push(pool.splice(idx, 1)[0])
  }
  return picked.join(', ')
}

function makeJsonCall(): string {
  const alias = rng() < 0.2 ? '' : ` ${pick(ALIASES)}`
  const asWord = rng() < 0.4 ? ' AS' : ''
  return `JSON_TABLE(${pick(JSON_DOCS)}, ${pick(PATHS)} COLUMNS (${makeColumns()}))${asWord}${alias}`
}

function makeSimpleFrom(): string {
  const select = pick(['*', 'jt.a', 'jt.a, jt.n', 'jt.*'])
  const where = rng() < 0.3 ? ' WHERE jt.a > 1' : ''
  return commentify(casify(`SELECT ${select} FROM ${makeJsonCall()}${where}`))
}

function makeJoin(): string {
  const left = rng() < 0.5 ? 't' : 'tb'
  const kind = pick(JOIN_KINDS)
  const on = pick(ON_TAILS)
  const jtAlias = pick(['jt', 'j'])
  const json = makeJsonCall().replace(/ (jt|j|x_1|JT|alpha|t2)$/, ` ${jtAlias}`)
  return commentify(casify(`SELECT jt.a FROM ${left} ${kind} ${json} ON ${on}`))
}

function makeNearMiss(): string {
  return pick([
    "SELECT * FROM JSON_TABLEx('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$'))",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]') jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT)) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INTEGER PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATHx '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH \"$\")) jt",
    "SELECT * FROM JSON_TABLE(\"[1]\", '$[*]' COLUMNS (a INT PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) AS",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$'), ) jt",
    "SELECT * FROM JSON_TABLE('[1]' '$[*]' COLUMNS (a INT PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt WHERE jt.zz = 1",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$') jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS ()) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a VARCHAR PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a VARCHAR(0) PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$.a' ON ERROR)) jt",
    "SELECT * FROM t JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$'))",
    "SELECT * FROM t LEFT JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
  ])
}

function makeDeclined(): string {
  return pick([
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT EXISTS PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$' ON EMPTY)) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$' ERROR ON ERROR)) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$' DEFAULT '1' ON ERROR)) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT, NESTED PATH '$[*]' COLUMNS (b INT PATH '$'))) jt",
    "SELECT * FROM t, JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt, t",
    "SELECT * FROM t JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt USING (a)",
    "SELECT * FROM t NATURAL JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt ON jt.a = t.a",
    "SELECT * FROM (SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt) d",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt UNION ALL SELECT * FROM t",
    "SELECT * FROM t UNION SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
    "SELECT a FROM t WHERE a = (SELECT a FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt)",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt WHERE jt.a IN (SELECT a FROM t)",
    "SELECT * FROM t JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt ON jt.a = t.a JOIN t2 ON t2.a = jt.a",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt JOIN t ON t.a = jt.a",
  ])
}

// Alias collisions. A JSON alias that equals a FROM table name must match the baseline exactly.
function makeCollision(): string {
  const table = pick(TABLES)
  const alias = table.split('.').pop() as string
  return commentify(casify(`SELECT * FROM ${table} LEFT JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) ${alias} ON ${alias}.a = ${table}.a`))
}

function makeCommentForm(): string {
  return pick([
    "SELECT * /* c */ FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]' /* c */, '$[*]' COLUMNS (a INT PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT /* c */ PATH '$')) jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) /* c */ jt",
    "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) AS /* c */ jt",
    "SELECT jt.a FROM t LEFT /* c */ JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (a INT PATH '$')) jt ON jt.a = t.a",
  ])
}

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'json-from', target: 900, make: makeSimpleFrom },
  { name: 'json-join', target: 700, make: makeJoin },
  { name: 'near-miss', target: 250, make: makeNearMiss },
  { name: 'declined', target: 300, make: makeDeclined },
  { name: 'collision', target: 150, make: makeCollision },
  { name: 'comment', target: 100, make: makeCommentForm },
]
const JSON_RE = /\bJSON_TABLE\s*\(/i
const JOIN_RE = /\bJOIN\b/i
const COLLISION_TABLE_RE = /\bJOIN\s+JSON_TABLE\b/i

const TOTAL_LIMIT = 2600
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
const formHits = { jsonFrom: 0, join: 0, ordinality: 0, varchar: 0, typedCol: 0 }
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
    if (JSON_RE.test(sql)) formHits.jsonFrom += 1
    if (JOIN_RE.test(sql) && COLLISION_TABLE_RE.test(sql)) formHits.join += 1
    if (/FOR\s+ORDINALITY/i.test(sql)) formHits.ordinality += 1
    if (/VARCHAR\(/i.test(sql)) formHits.varchar += 1
    if (/\bINT\b/i.test(sql)) formHits.typedCol += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b60-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b60-${String(number).padStart(3, '0')}.json`)
  fs.writeFileSync(file, `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...GENERATORS.map((gen) => gen.name), 'control', 'fixed', 'saved']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
console.log(`  JSON_TABLE FROM:   ${formHits.jsonFrom}`)
console.log(`  JOIN operand:      ${formHits.join}`)
console.log(`  FOR ORDINALITY:    ${formHits.ordinality}`)
console.log(`  VARCHAR(n):        ${formHits.varchar}`)
console.log(`  INT column:        ${formHits.typedCol}`)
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
