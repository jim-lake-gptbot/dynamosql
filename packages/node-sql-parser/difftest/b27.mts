import { referenceParser } from './nested-projection.mts'
// Keyword-boundary differential check for increment B27 of the MySQL fast path.
//
// Keywords and ordinary words are placed in contexts where the grammar decides whether a
// word is a keyword or a name. Words get suffixes (digits, $, _, letters, _foo), mixed case,
// backtick quoting, comments and whitespace between tokens, and adjacent literals.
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
// Fast hits (tryFast handled) are counted per context. Each mismatch is minimized and
// written to bench-results/mismatches/b27-NNN.json. The script exits 1 on any mismatch, when a
// required supported control does not hit the fast path, or when no input hits it at all.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b27.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b27')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260416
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

const KEYWORD_WORDS = ['TRUE', 'FALSE', 'NULL', 'AND', 'OR', 'NOT', 'XOR', 'IS', 'LIKE', 'AS', 'ALL',
  'DISTINCT', 'DISTINCTROW', 'BINARY', 'GLOBAL', 'SESSION', 'LOCAL', 'PERSIST', 'SAVEPOINT', 'WORK',
  'CURRENT_DATE', 'NOW', 'IF', 'CASE', 'INTERVAL', 'DIV', 'MOD']
const ORDINARY_WORDS = ['order_id', 'a', 'b', 't', 'x', 'foo', 'total', 'name', 'from_x', 'Ab']
const BASES = [...KEYWORD_WORDS, ...ORDINARY_WORDS]
const SUFFIXES = ['', '', '', '1', '$', '_', 'x', '_foo', 'a1', '9z']
const LITERALS = ['1', '0', "'s'", '0x1F', '1e2', '.5', "X'1'", 'NULL']
const SEPARATORS = [' ', ' ', ' ', '  ', ' /* c */ ', '/* c */', ' -- x\n', '\n', '\t']

// Marks where the generated word goes inside a context template.
const MARK = '\u0001W'

const CONTEXTS: { name: string, tokens: string[] }[] = [
  { name: 'projection', tokens: ['SELECT', MARK] },
  { name: 'alias', tokens: ['SELECT', '1', MARK] },
  { name: 'alias-as', tokens: ['SELECT', 'a', 'AS', MARK] },
  { name: 'predicate-infix', tokens: ['SELECT', '1', 'FROM', 't', 'WHERE', 'a', MARK, 'b'] },
  { name: 'predicate-tail', tokens: ['SELECT', '1', 'FROM', 't', 'WHERE', 'a', MARK, '1'] },
  { name: 'update-set', tokens: ['UPDATE', 't', 'SET', 'x', '=', MARK] },
  { name: 'set-name', tokens: ['SET', MARK, '=', '1'] },
  { name: 'set-user-var', tokens: ['SET', '@x', '=', MARK] },
  { name: 'rollback-to', tokens: ['ROLLBACK', 'TO', MARK] },
  { name: 'rollback-to-savepoint', tokens: ['ROLLBACK', 'TO', 'SAVEPOINT', MARK] },
  { name: 'start-transaction', tokens: ['START', 'TRANSACTION', MARK] },
  { name: 'begin', tokens: ['BEGIN', MARK] },
  { name: 'commit', tokens: ['COMMIT', MARK] },
  { name: 'select-from', tokens: ['SELECT', MARK, 'FROM', 't'] },
  { name: 'insert-values', tokens: ['INSERT', 'INTO', 't', 'VALUES', '(', MARK, ')'] },
  { name: 'order-by', tokens: ['SELECT', 'a', 'FROM', 't', 'ORDER', 'BY', MARK] },
  { name: 'group-by', tokens: ['SELECT', 'a', 'FROM', 't', 'GROUP', 'BY', MARK] },
]

function makeWord(): string {
  let word = casify(pick(BASES)) + pick(SUFFIXES)
  if (rng() < 0.15) word = `\`${word}\``
  return word
}

function renderTemplate(template: string[], word: string): string {
  const markIdx = template.indexOf(MARK)
  const tokens = template.map((tok) => {
    if (tok === MARK) return word
    return /^[A-Za-z]+$/.test(tok) && rng() < 0.5 ? casify(tok) : tok
  })
  // Sometimes put a literal right next to the word, with or without a separator.
  if (rng() < 0.12) {
    tokens.splice(rng() < 0.5 ? markIdx : markIdx + 1, 0, pick(LITERALS))
  }
  let out = tokens[0]
  for (let idx = 1; idx < tokens.length; idx += 1) {
    // About 4% of gaps get no separator, so words can run into neighbouring tokens.
    out += rng() < 0.04 ? '' : pick(SEPARATORS)
    out += tokens[idx]
  }
  return out
}

// Fixed cases. Controls are supported statements that must keep hitting the fast path.
const CONTROLS = [
  'SELECT a FROM t WHERE order_id = 1',
  'SELECT a FROM t WHERE order_id = 1 AND b = 2',
  'SELECT a FROM t WHERE a = 1',
  'SELECT a, b FROM t',
  'SELECT a AS total FROM t',
  'SELECT COUNT(*) FROM t',
  'SELECT a FROM t WHERE a IS NULL',
  "SELECT a FROM t WHERE a LIKE 'x%'",
  'SELECT 1 FROM t',
  'SELECT a FROM t ORDER BY a',
  'SELECT a FROM t GROUP BY a',
  'UPDATE t SET x = 1',
  'SET @x = 1',
  'ROLLBACK',
  'ROLLBACK TO SAVEPOINT sp1',
  'START TRANSACTION',
  'BEGIN',
  'COMMIT',
  'INSERT INTO t VALUES (1)',
]
const REQUIRED_CONTROLS = ['SELECT a FROM t WHERE order_id = 1', 'SELECT a FROM t WHERE a = 1']
const FIXED_BOUNDARY = [
  'SELECT TRUE1', 'SELECT NULL_foo', 'SELECT TRUE$', 'SELECT a AS `TRUE`', 'SELECT 1 TRUE',
  'SELECT 1TRUE', 'SELECT 1 DIV 2', 'SELECT a DIV b', 'SELECT a MOD b', 'SELECT a XOR b',
  'SELECT NOT a', 'SELECT a IS NOT NULL', 'SELECT DISTINCTROW a FROM t', 'SELECT ALL a FROM t',
  'SELECT BINARY a', 'SET GLOBAL x = 1', 'SET SESSION x = 1', 'SET LOCAL x = 1', 'SET PERSIST x = 1',
  'ROLLBACK WORK TO SAVEPOINT sp1', 'ROLLBACK TO SAVEPOINT WORK', 'COMMIT WORK', 'BEGIN WORK',
  'START TRANSACTION WORK', 'SELECT CURRENT_DATE', 'SELECT NOW() AS now', 'SELECT IF(1, 2, 3)',
  'SELECT CASE WHEN a THEN 1 END', 'SELECT INTERVAL 1 DAY', 'SELECT a FROM t ORDER BY order_id',
  'SELECT a FROM t WHERE a = 1 AND order_id = 2', 'SELECT a FROM t WHERE order_id', 'SELECT a order FROM t',
]

const PER_CONTEXT = 1000
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
const fixedCount = inputs.size

const generatedPerContext = new Map<string, number>()
for (const ctx of CONTEXTS) {
  let added = 0
  for (let attempt = 0; added < PER_CONTEXT && attempt < PER_CONTEXT * 20; attempt += 1) {
    const sql = renderTemplate(ctx.tokens, makeWord())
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
  const file = path.join(OUT.dir(), `b27-${String(number).padStart(3, '0')}.json`)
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
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0
process.exit(ok ? 0 : 1)
