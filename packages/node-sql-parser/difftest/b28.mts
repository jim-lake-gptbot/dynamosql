import { referenceParser } from './nested-projection.mts'
// LIKE and NOT LIKE differential check for increment B28 of the MySQL fast path.
//
// Patterns are single-quoted or double-quoted literals, in SELECT WHERE, SELECT list, and
// SHOW COLUMNS forms. Near misses cover adjacent literals, COLLATE and ESCAPE after the pattern,
// invalid suffixes, empty patterns, escapes inside the text, newlines, mixed quotes, chains with
// AND, OR, = and IS, a leading NOT, and casing, whitespace and comment variations.
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the
//     frozen baseline (bench/baseline/mysql.mjs), including error name, message, location,
//     found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order
//     and undefined-vs-missing preserved.
// On every 4th input (a deterministic sample), it also runs success -> failure -> success on
// one candidate Parser instance, and checks that mutating a returned object does not change
// a later parse.
//
// Fast hits are counted per context. Each mismatch is minimized and written to
// difftest/regressions/b28-NNN.json. The script exits 1 on any mismatch, when a required
// control does not hit the fast path, or when no input hits it at all.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b28.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b28')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260417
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

// Raw text between the quotes, as typed. Each body is valid or near-valid for its quote kind.
const SQ_BODIES = ['dis%', 'x_', '', "a''b", 'a\\%', 'a"b', 'a\\\'b', 'é', 'a\\nb', '%', '_']
const DQ_BODIES = ['dis%', 'x_', '', 'a""b', 'a\\"b', 'a\\\\%', "a'b", 'é', 'a""""b', '%', '_']
const DQ_BAD_BODIES = ['a\nb', 'a"', 'a"b"']
const SINGLE_PATTERN = (body: string) => `'${body}'`
const DOUBLE_PATTERN = (body: string) => `"${body}"`
const SEPARATORS = [' ', ' ', ' ', '  ', ' /* c */ ', '/* c */', ' -- x\n', '\n', '\t']
const LHS = ['id', 'a.id', '`id`', 'name', '1', "'s'", '"s"', 'NULL', '(id)', 'b + 1', 'order_id']
const TAILS = [
  '', '', '', '', '',
  ' ESCAPE "!"', " ESCAPE '!'", ' ESCAPE "!" AND b = 1',
  " COLLATE utf8mb4_bin", ' COLLATE utf8mb4_bin',
  ' AND b = 1', ' OR b = 1', ' = 1', ' IS NULL', ' IS NOT NULL', ' IN (1)',
  ' LIKE "y"', " LIKE 'y'", ' BETWEEN 1 AND 2',
  ';', ' ;', ' -- c', '/*c*/', ' LIMIT 1', ' ORDER BY a', ' GROUP BY a',
  ' "x"', " 'x'", ' 1', ' x', ' AS y', ' AND', ' OR', ' FROM (',
]
const MARK = '\u0001P'

// Context templates. MARK is the pattern position, the lhs and tail are filled in per input.
const CONTEXTS: { name: string, tokens: string[] }[] = [
  { name: 'select-where-like', tokens: ['SELECT', 'a', 'FROM', 't', 'WHERE', 'id', 'LIKE', MARK] },
  { name: 'select-where-not-like', tokens: ['SELECT', 'a', 'FROM', 't', 'WHERE', 'id', 'NOT', 'LIKE', MARK] },
  { name: 'select-where-prefix-not', tokens: ['SELECT', 'a', 'FROM', 't', 'WHERE', 'NOT', 'id', 'LIKE', MARK] },
  { name: 'select-list-like', tokens: ['SELECT', 'id', 'LIKE', MARK, 'AS', 'x', 'FROM', 't'] },
  { name: 'select-list-not-like', tokens: ['SELECT', 'id', 'NOT', 'LIKE', MARK, 'FROM', 't'] },
  { name: 'select-and-chain', tokens: ['SELECT', 'a', 'FROM', 't', 'WHERE', 'b', '=', '1', 'AND', 'id', 'LIKE', MARK] },
  { name: 'select-or-chain', tokens: ['SELECT', 'a', 'FROM', 't', 'WHERE', 'id', 'LIKE', MARK, 'OR', 'b', '=', '1'] },
  { name: 'show-like', tokens: ['SHOW', 'COLUMNS', 'FROM', 't', 'LIKE', MARK] },
  { name: 'show-not-like', tokens: ['SHOW', 'FULL', 'FIELDS', 'FROM', 't', 'NOT', 'LIKE', MARK] },
  { name: 'show-from-db-like', tokens: ['SHOW', 'COLUMNS', 'FROM', 't', 'IN', 'd', 'LIKE', MARK] },
]

interface Pieces { lhs: string, pattern: string, tail: string }

// Builds a pattern run: one literal, sometimes two adjacent literals, sometimes with a raw
// newline or other near-miss body.
function makePattern(): string {
  const roll = rng()
  const quote = pick(['single', 'double', 'double', 'single', 'mixed'] as const)
  const literal = (kind: 'single' | 'double'): string => {
    if (kind === 'single') return SINGLE_PATTERN(pick(SQ_BODIES))
    if (rng() < 0.08) return DOUBLE_PATTERN(pick(DQ_BAD_BODIES))
    return DOUBLE_PATTERN(pick(DQ_BODIES))
  }
  const first = quote === 'mixed' ? literal(rng() < 0.5 ? 'single' : 'double') : literal(quote)
  if (roll < 0.10) {
    // Adjacent literal, same or mixed quotes.
    return `${first}${pick(SEPARATORS)}${literal(rng() < 0.5 ? 'single' : 'double')}`
  }
  return first
}

function makeLhs(): string {
  return casify(pick(LHS))
}

function makeTail(): string {
  return pick(TAILS)
}

function renderTemplate(template: string[], pattern: string, lhs: string, tail: string): string {
  const tokens = template.map((tok) => {
    if (tok === MARK) return pattern
    if (tok === 'id') return lhs
    if (/^[A-Za-z]+$/.test(tok) && rng() < 0.5) return casify(tok)
    return tok
  })
  let out = tokens[0]
  for (let idx = 1; idx < tokens.length; idx += 1) {
    // About 4% of gaps get no separator, so words can run into neighbouring tokens.
    out += rng() < 0.04 ? '' : pick(SEPARATORS)
    out += tokens[idx]
  }
  return out + tail
}

// Fixed cases. Controls are supported statements that must hit the fast path.
const CONTROLS = [
  'SELECT a FROM t WHERE id LIKE "dis%"',
  'SELECT a FROM t WHERE id NOT LIKE "x_"',
  "SELECT a FROM t WHERE id LIKE 'dis%'",
  "SELECT a FROM t WHERE id NOT LIKE 'x_'",
  'SELECT a FROM t WHERE id LIKE ""',
  'SELECT a FROM t WHERE NOT id LIKE "p"',
  'SELECT a FROM t WHERE id LIKE "p" AND b = 1',
  'SELECT a FROM t WHERE b = 1 OR id LIKE "p"',
  'SELECT id LIKE "p" AS x FROM t',
  'SHOW COLUMNS FROM t LIKE "p%"',
  'SHOW COLUMNS FROM t NOT LIKE "p%"',
  "SHOW COLUMNS FROM t LIKE 'p%'",
  'SELECT a FROM t WHERE id LIKE "a""b"',
  'SELECT a FROM t WHERE id LIKE "a\\\\%"',
]
// Controls that must take the fast path. The double-quoted forms are the target of this increment.
const REQUIRED_CONTROLS = [
  'SELECT a FROM t WHERE id LIKE "dis%"',
  'SELECT a FROM t WHERE id NOT LIKE "x_"',
  "SELECT a FROM t WHERE id LIKE 'dis%'",
  'SHOW COLUMNS FROM t LIKE "p%"',
  'SELECT a FROM t WHERE id LIKE ""',
]
// Near misses the baseline handles or rejects, and the fast path must not claim wrongly.
const FIXED_BOUNDARY = [
  'SELECT a FROM t WHERE id LIKE "a" "b"',
  'SELECT a FROM t WHERE id LIKE "a" \'b\'',
  'SELECT a FROM t WHERE id LIKE \'a\' "b"',
  'SELECT a FROM t WHERE id LIKE "x" COLLATE utf8mb4_bin',
  "SELECT a FROM t WHERE id LIKE 'x' COLLATE utf8mb4_bin",
  'SELECT a FROM t WHERE id LIKE "x" ESCAPE "!"',
  "SELECT a FROM t WHERE id LIKE 'x' ESCAPE '!'",
  'SELECT a FROM t WHERE id LIKE "x" ESCAPE \'!\'',
  'SELECT a FROM t WHERE id LIKE "a\\"b"',
  'SELECT a FROM t WHERE id LIKE "a\\\\%"',
  'SELECT a FROM t WHERE id LIKE "a\nb"',
  'SELECT a FROM t WHERE id LIKE "a\'',
  'SELECT a FROM t WHERE id LIKE "a"b"',
  'SELECT a FROM t WHERE id LIKE "a""',
  'SELECT a FROM t WHERE id LIKE "x";',
  'SELECT a FROM t WHERE id LIKE "x"/*c*/',
  'SELECT a FROM t WHERE id LIKE "x" -- c',
  'SELECT a FROM t WHERE id LIKE "x" = 1',
  'SELECT a FROM t WHERE id LIKE "x" LIKE "y"',
  'SELECT a FROM t WHERE id LIKE "x" IS NULL',
  'SELECT a FROM t WHERE id LIKE "x" IN (1)',
  'SELECT a FROM t WHERE id LIKE "é"',
  'SELECT a FROM t WHERE id LIKE "x"ESCAPE',
  'SELECT a FROM t WHERE id LIKE "x" ',
  'SELECT a FROM t WHERE id LIKE ""',
  'SELECT a FROM t WHERE id LIKE """a"',
  'select a from t where id like "x"',
  'SELECT a FROM t WHERE id NOT LIKE "x"',
  'SELECT a FROM t WHERE NOT id LIKE "p" AND b = 1',
  'SHOW COLUMNS FROM t LIKE "p" ESCAPE "!"',
  'SHOW COLUMNS FROM t LIKE "p" COLLATE utf8mb4_bin',
  'SHOW COLUMNS FROM t LIKE "x";',
  'SHOW COLUMNS FROM t LIKE "p" "q"',
  'SHOW COLUMNS FROM t LIKE "a\\"b"',
  'SHOW FULL COLUMNS FROM t LIKE "p"',
  'SHOW COLUMNS FROM t FROM d LIKE "p"',
  'SHOW COLUMNS FROM t LIKE "p" -- c',
  'SHOW COLUMNS FROM t LIKE "a\nb"',
  'SHOW COLUMNS FROM t LIKE "p',
  'SHOW COLUMNS FROM t LIKE',
]

const PER_CONTEXT = 450
const TOTAL_LIMIT = 5000
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const ctx of CONTEXTS) {
  let added = 0
  for (let attempt = 0; added < PER_CONTEXT && attempt < PER_CONTEXT * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const pieces: Pieces = { lhs: makeLhs(), pattern: makePattern(), tail: makeTail() }
    const sql = renderTemplate(ctx.tokens, pieces.pattern, pieces.lhs, pieces.tail)
    if (inputs.has(sql)) continue
    inputs.set(sql, ctx.name)
    added += 1
  }
  generatedPerContext.set(ctx.name, added)
}
const generatedCount = [...generatedPerContext.values()].reduce((sum, n) => sum + n, 0)

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
let totalHits = 0
let dqFastHits = 0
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
    if (/\bLIKE\s*"/i.test(sql)) dqFastHits += 1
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
  if (minimizedSeen.has(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  const number = minimizedSeen.size + 1
  minimizedSeen.set(minimal, number)
  const file = path.join(OUT.dir(), `b28-${String(number).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...CONTEXTS.map((ctx) => ctx.name), 'control', 'fixed']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
const controlSummary = CONTROLS.map((sql) => `${controlHit.get(sql) ? 'hit ' : 'miss'} ${sql}`)
console.log('controls:')
for (const line of controlSummary) console.log(`  ${line}`)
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
console.log(`double-quoted LIKE fast hits: ${dqFastHits}`)
if (dqFastHits === 0) console.log('no fast hits on a double-quoted LIKE pattern')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 && dqFastHits > 0
process.exit(ok ? 0 : 1)
