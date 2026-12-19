import { referenceParser } from './nested-projection.mts'
// CREATE TABLE with a column list followed by [IGNORE | REPLACE] [AS] SELECT, and DEFAULT (literal),
// production 3 of the MySQL fast path.
//
// The fast path adds these shapes:
//   - CREATE [TEMPORARY] TABLE name (column definitions) [IGNORE | REPLACE] [AS] SELECT ..., where the
//     select is the plain select the select parser accepts and reads to the end of the statement;
//   - DEFAULT (literal) in a column definition, where the literal is a plain number, a signed
//     number, NULL, or a single-quoted string, in one pair of parentheses.
// Still declined: a subquery anywhere in the select tail, a table option before the select (ENGINE),
// a UNION or trailing clause after the tail, a parenthesized select after IGNORE or REPLACE, a
// DEFAULT expression that is not a single literal (for example 1+2, a column name, or a second pair
// of parentheses), and any keyword that runs into a suffix.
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
// Mismatches are minimized and written to bench-results/mismatches/b54-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when each form is not hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b54.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'
import { classifyCorrection, removable, type ErrorSide, type Expect, type Rule, type Side } from './ctas-empty-tail-classifier.mts'
import assert from 'node:assert/strict'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b54')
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

interface Judged { problem: Problem | null, rule: Rule | null }

function toSide(outcome: Outcome): Side {
  return outcome.ok ? { ok: true } : { ok: false, err: outcome.error as unknown as ErrorSide }
}

// Baseline against candidate. A difference is a problem unless the shared classifier accepts it as R1 or R2.
// R1 also needs the candidate error at end of input, measured on the trimmed SQL.
function judge(sql: string, label: string, base: Outcome, cand: Outcome): Judged {
  const problem = compareOutcomes(label, base, cand)
  if (problem === null) return { problem: null, rule: null }
  const rule = classifyCorrection(sql, toSide(base), toSide(cand))
  if (rule === null) return { problem, rule: null }
  if (rule === 'R1' && !cand.ok) {
    const trimmed = sql.replace(/[\s;]+$/, '')
    const offset = (cand.error.location as { start: { offset: number } }).start.offset
    if (offset !== trimmed.length) return { problem, rule: null }
  }
  return { problem: null, rule }
}

// Strict comparison, for candidate against candidate. No correction is allowed there.
function compareOutcomes(label: string, base: Outcome, cand: Outcome): Problem | null {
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

interface Correction { label: string, rule: Rule }

// Runs every check for one input. `deep` adds the sequence and mutation checks. Accepted corrections are
// returned apart from problems.
function check(sql: string, deep: boolean): { problems: Problem[], fastHit: boolean, corrections: Correction[] } {
  const problems: Problem[] = []
  const corrections: Correction[] = []
  const judgeInto = (text: string, label: string, base: Outcome, cand: Outcome) => {
    const judged = judge(text, label, base, cand)
    if (judged.problem) problems.push(judged.problem)
    if (judged.rule) corrections.push({ label, rule: judged.rule })
  }
  const strictInto = (label: string, base: Outcome, cand: Outcome) => {
    const problem = compareOutcomes(label, base, cand)
    if (problem) problems.push(problem)
  }

  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  const candParse = run(() => candParser.parse(sql, PARSE_OPTS))
  const candAstify = run(() => candParser.astify(sql, PARSE_OPTS))
  judgeInto(sql, 'parse', basParse, candParse)
  judgeInto(sql, 'astify', basAstify, candAstify)

  const fastOut = run(() => tryFast(sql, candOpts))
  if (!fastOut.ok) {
    problems.push({ kind: 'tryFast-threw', detail: String(fastOut.error.message) })
    return { problems, fastHit: false, corrections }
  }
  const fastHit = fastOut.value !== UNSUPPORTED
  const baselineOk = basParse.ok && basAstify.ok
  const candidateOk = candParse.ok && candAstify.ok
  if (!candidateOk && fastHit) {
    problems.push({ kind: 'fast-handled-candidate-throws', detail: 'tryFast returned a result' })
  }
  if (!baselineOk && fastHit) {
    problems.push({ kind: 'fast-handled-baseline-throws', detail: 'tryFast returned a result' })
  }
  if (baselineOk && fastHit) {
    const parseDiff = firstDiff(fastOut.value, basParse.ok ? basParse.value : undefined)
    if (parseDiff) problems.push({ kind: 'fast-parse-value', detail: parseDiff })
    const astDiff = firstDiff((fastOut.value as { ast: unknown }).ast, basAstify.ok ? basAstify.value : undefined)
    if (astDiff) problems.push({ kind: 'fast-astify-value', detail: `ast${astDiff.slice(1)}` })
  }

  if (deep && basParse.ok) {
    const first = run(() => candParser.parse(sql, PARSE_OPTS))
    judgeInto(sql, 'sequence-first', basParse, first)
    const suffixText = `${sql} FROM (`
    judgeInto(suffixText, 'suffix-parse', run(() => baseline.parse(suffixText, PARSE_OPTS)), run(() => candParser.parse(suffixText, PARSE_OPTS)))
    strictInto('sequence-second', first, run(() => candParser.parse(sql, PARSE_OPTS)))

    const victim = run(() => candParser.parse(sql, PARSE_OPTS))
    if (victim.ok) mutateParseResult(victim.value)
    judgeInto(sql, 'mutation-reparse', basParse, run(() => candParser.parse(sql, PARSE_OPTS)))
    if (fastHit) {
      const fastVictim = run(() => tryFast(sql, candOpts))
      if (fastVictim.ok) mutateParseResult(fastVictim.value)
      strictInto('fast-mutation-reparse', basParse, run(() => tryFast(sql, candOpts)))
    }
  }
  return { problems, fastHit, corrections }
}

// Self-check. The classifier must accept the real corrections and reject each mutated difference.
function selfCheck(): void {
  const r1Sql = 'CREATE TABLE t (id INT) IGNORE'
  const r1 = judge(r1Sql, 'parse', run(() => baseline.parse(r1Sql, PARSE_OPTS)), run(() => candParser.parse(r1Sql, PARSE_OPTS)))
  assert.equal(r1.rule, 'R1', 'real R1 sample must be accepted')

  const r2Sql = 'CREATE TABLE t (id INT) IGNORE X SELECT 1'
  const r2Base = run(() => baseline.parse(r2Sql, PARSE_OPTS))
  const r2Cand = run(() => candParser.parse(r2Sql, PARSE_OPTS))
  assert.equal(judge(r2Sql, 'parse', r2Base, r2Cand).rule, 'R2', 'real R2 sample must be accepted')
  assert.ok(!r2Cand.ok && (r2Cand.error.expected as Expect[]).some((e) => !removable(e)), 'R2 sample needs a non-removable expected entry')

  let mutations = 0
  const rejects = (label: string, sql: string, base: Outcome, cand: Outcome) => {
    const judged = judge(sql, 'parse', base, cand)
    assert.equal(judged.rule, null, `${label} must not be accepted`)
    assert.notEqual(judged.problem, null, `${label} must be reported as a problem`)
    mutations += 1
  }
  const mutatedR2 = (fn: (err: ErrorSide) => void): Outcome => {
    const copy = structuredClone(r2Cand) as { ok: false, error: Record<string, unknown> }
    fn(copy.error as unknown as ErrorSide)
    return copy
  }
  rejects('R2 with an added expected entry', r2Sql, r2Base, mutatedR2((err) => {
    err.expected.push({ type: 'literal', text: 'ZZZ' })
  }))
  rejects('R2 with a non-removable expected entry removed', r2Sql, r2Base, mutatedR2((err) => {
    err.expected.splice(err.expected.findIndex((e) => !removable(e)), 1)
  }))
  rejects('R2 with a moved location', r2Sql, r2Base, mutatedR2((err) => {
    err.location.start.offset += 1
  }))
  const plainSql = 'CREATE TABLE t (id INT)'
  rejects('accepted to rejected on a statement without an empty tail', plainSql, { ok: true, value: undefined }, {
    ok: false,
    error: {
      name: 'SyntaxError',
      message: 'mutated',
      location: { start: { offset: plainSql.length, line: 1, column: plainSql.length + 1 }, end: { offset: plainSql.length, line: 1, column: plainSql.length + 1 } },
      found: null,
      expected: [],
    },
  })
  console.log(`self-check passed: real R1 and R2 accepted, ${mutations} mutations rejected`)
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

// Fixed inputs. Controls must hit the fast path. Boundary inputs must match the baseline, or decline.
const REQUIRED_CONTROLS = [
  'CREATE TABLE t (id INT) IGNORE SELECT a.id FROM a',
  'CREATE TABLE t (id INT) REPLACE AS SELECT a.id FROM a',
  'CREATE TABLE t (id INT, x INT) SELECT id, x FROM a',
  'CREATE TABLE t (id INT DEFAULT (-1)) IGNORE SELECT 1',
  'CREATE TABLE t (id INT DEFAULT (NULL)) REPLACE SELECT 2',
  "CREATE TABLE t (id INT DEFAULT ('x')) AS SELECT 1",
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'CREATE TABLE t (id INT) AS SELECT a.id FROM a',
  'CREATE TABLE t (id INT) SELECT a.id FROM a JOIN b ON a.id = b.id',
  'CREATE TABLE t (id INT DEFAULT (1.5)) SELECT 1',
  'CREATE TABLE db.t (id INT) IGNORE SELECT id FROM a ORDER BY id LIMIT 1',
]
const FIXED_BOUNDARY = [
  'CREATE TABLE t (id INT) IGNORE (SELECT 1)',
  'CREATE TABLE t (id INT) SELECT 1 UNION SELECT 2',
  'CREATE TABLE t (id INT) ENGINE=InnoDB SELECT 1',
  'CREATE TABLE t (id INT) ENGINE=InnoDB IGNORE SELECT 1',
  'CREATE TABLE t (id INT DEFAULT (1)) ENGINE=InnoDB IGNORE SELECT 1',
  'CREATE TABLE t (id INT) SELECT a FROM (SELECT 1 AS a) b',
  'CREATE TABLE t (id INT) IGNORE SELECT a FROM b WHERE a IN (SELECT 1)',
  'CREATE TABLE t (id INT DEFAULT (1+2)) SELECT 1',
  'CREATE TABLE t (id INT DEFAULT ((1))) SELECT 1',
  'CREATE TABLE t (id INT DEFAULT (a)) SELECT 1',
  'CREATE TABLE t (id INT DEFAULT (1) NOT NULL) SELECT 1',
  'CREATE TABLE t (id INT) SELECT 1 ORDER BY 1',
  'CREATE TABLE t (id INT) IGNORE SELECT 1 FOR UPDATE',
  'CREATE TABLE t (id INT) IGNORE SELECT 1 LIMIT 1',
  'CREATE TABLE t (id INT) IGNORE AS (SELECT 1)',
  'CREATE TABLE t (id INT) IGNORE SELECT id FROM a, b',
  'CREATE TABLE t (id INT) IGNORE SELECT id FROM a JOIN (b JOIN c ON b.x = c.x) ON a.id = b.x',
  'CREATE TABLE t (id INT) IGNORE SELECT id AS x FROM a',
  'CREATE TABLE t (id INT) IGNORE SELECT 1 IGNORE',
  'CREATE TABLE t (id INT) SELECT 1 ENGINE=InnoDB',
  'CREATE TABLE t (id INT) IGNORE',
  'CREATE TABLE t (id INT) REPLACE',
  'CREATE TABLE t (id INT) AS',
  'CREATE TABLE t (id INT) IGNORE SELECT 1 WHERE',
  'CREATE TABLE t (id INT, id INT) SELECT 1',
  'CREATE TABLE t (id INT DEFAULT (1) DEFAULT (2)) SELECT 1',
  'CREATE TABLE t (id INT) IGNORE SELECT a.id FROM a JOIN b USING (id) ORDER BY a.id',
]

const COLUMN_DEFS = [
  'id INT',
  'x INT',
  'a INT UNSIGNED',
  'id INT NOT NULL',
  'k INT DEFAULT 1',
  "x VARCHAR(10) DEFAULT ('x')",
  'id INT DEFAULT (1)',
  'id INT DEFAULT (-1)',
  'id INT DEFAULT (1.5)',
  'id INT DEFAULT (NULL)',
  "id INT DEFAULT ('a b')",
]
const DEFAULT_LITERALS = ['1', '-1', '1.5', '0', 'NULL', "'x'", "'a b'"]
const DEFAULT_DECLINES = ['1+2', 'a', '(1)', '1 + 2', 'CURRENT_TIMESTAMP', "'x' 'y'", '-a']
const TAIL_HEADS = ['IGNORE', 'REPLACE', 'AS', 'IGNORE AS', 'REPLACE AS', '']
const TAIL_SELECTS = [
  'SELECT a.id FROM a',
  'SELECT id, x FROM a',
  'SELECT 1',
  'SELECT id FROM a WHERE id = 1',
  'SELECT a.id FROM a JOIN b ON a.id = b.id',
  'SELECT a.id FROM a LEFT JOIN b USING (id)',
  'SELECT id FROM a ORDER BY id LIMIT 1',
  'SELECT a.id FROM a CROSS JOIN b',
  'SELECT COUNT(*) FROM a',
  'SELECT a.id FROM a JOIN (b JOIN c ON b.x = c.x) ON a.id = b.x',
  'SELECT id FROM (SELECT id FROM ta) s',
  'SELECT id FROM a WHERE id IN (SELECT 1)',
  'SELECT 1 UNION SELECT 2',
  'SELECT id FROM a, b',
]
const TABLE_NAMES = ['t', 'db.t', '`t`']
const SUFFIX_TEMPLATES = [
  'CREATE TABLE t (id INT) IGNORE{s} SELECT 1',
  'CREATE TABLE t (id INT) REPLACE{s} SELECT 1',
  'CREATE TABLE t (id INT) AS{s} SELECT 1',
  'CREATE TABLE t (id INT) IGNORE SELECT{s} 1',
  'CREATE TABLE t (id INT DEFAULT{s} (1)) SELECT 1',
  'CREATE TABLE t (id INT DEFAULT ({s})) SELECT 1',
]
const SUFFIXES = ['X', '_x', '1', 'S', ' X', 'x']
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

// Column definitions, then an optional IGNORE or REPLACE, an optional AS, and the select.
function makeColumnTail(defs: string[]): string {
  const name = pick(TABLE_NAMES)
  const head = pick(TAIL_HEADS)
  const select = pick(TAIL_SELECTS)
  const words = [casify('CREATE'), casify('TABLE'), name, `(${defs.join(', ')})`]
  if (head !== '') for (const word of head.split(' ')) words.push(casify(word))
  words.push(casify('SELECT') + select.slice('SELECT'.length))
  return words.join(' ')
}
function makeColumnTailPlain(): string {
  const count = rng() < 0.3 ? 2 : 1
  const defs: string[] = []
  for (let i = 0; i < count; i += 1) defs.push(pick(COLUMN_DEFS))
  return makeColumnTail(defs)
}
function makeDefaultParen(): string {
  return makeColumnTail([`id INT ${casify('DEFAULT')} (${pick(DEFAULT_LITERALS)})`])
}
function makeDefaultDecline(): string {
  return makeColumnTail([`id INT ${casify('DEFAULT')} (${pick(DEFAULT_DECLINES)})`])
}
// ENGINE is a table option that Peggy reads before the select, which this path declines.
function makeEngineTail(): string {
  const name = pick(TABLE_NAMES)
  const head = pick(['IGNORE', 'REPLACE', ''])
  return `CREATE TABLE ${name} (id INT) ENGINE=${pick(['InnoDB', 'MyISAM'])} ${head} SELECT 1`.replace('  ', ' ')
}

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'col-tail', target: 1100, make: makeColumnTailPlain },
  { name: 'default-paren', target: 700, make: makeDefaultParen },
  { name: 'default-decline', target: 300, make: makeDefaultDecline },
  { name: 'engine-tail', target: 300, make: makeEngineTail },
]
const COL_TAIL_RE = /^CREATE\s+TABLE\b.*\)\s*(?:(?:IGNORE|REPLACE)\s+)?(?:AS\s+)?SELECT\b/i
const DEFAULT_PAREN_RE = /DEFAULT\s*\(\s*(?:-?\d|'|NULL\b)/i

const TOTAL_LIMIT = 3000
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b54-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b54-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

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
selfCheck()
const correctedByRule: Record<Rule, number> = { R1: 0, R2: 0 }
let correctedTotal = 0
const correctedSeen = new Map<string, Rule>()
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
let totalHits = 0
const formHits = { colTail: 0, defaultParen: 0 }
let deepChecked = 0
let index = 0
for (const [sql, context] of inputs) {
  const deep = index % 4 === 0
  index += 1
  if (deep) deepChecked += 1
  const { problems, fastHit, corrections } = check(sql, deep)
  for (const c of corrections) {
    correctedTotal += 1
    correctedByRule[c.rule] += 1
    correctedSeen.set(JSON.stringify(sql), c.rule)
  }
  const stat = stats.get(context) ?? { total: 0, hits: 0 }
  stat.total += 1
  if (fastHit) {
    stat.hits += 1
    totalHits += 1
    if (COL_TAIL_RE.test(sql)) formHits.colTail += 1
    if (DEFAULT_PAREN_RE.test(sql)) formHits.defaultParen += 1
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
for (const failure of failures.slice(0, 50)) {
  const minimal = minimize(failure.sql, failure.problems[0].kind)
  if (minimizedSeen.has(minimal) || SAVED.includes(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  let number = minimizedSeen.size + 1
  minimizedSeen.set(minimal, number)
  const file = path.join(OUT.dir(), `b54-${String(number).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({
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
console.log(`  column-list tail:  ${formHits.colTail}`)
console.log(`  DEFAULT (literal): ${formHits.defaultParen}`)
console.log('controls:')
for (const sql of CONTROLS) console.log(`  ${controlHit.get(sql) ? 'hit ' : 'miss'} ${sql}`)
console.log(`corrected: ${correctedTotal} (R1 ${correctedByRule.R1}, R2 ${correctedByRule.R2})`)
for (const [key, rule] of correctedSeen) console.log(`  ${rule} ${key}`)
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
if (formHits.colTail === 0) console.log('no fast hits for a column-list select tail')
if (formHits.defaultParen === 0) console.log('no fast hits for DEFAULT (literal)')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  formHits.colTail > 0 && formHits.defaultParen > 0
process.exit(ok ? 0 : 1)
