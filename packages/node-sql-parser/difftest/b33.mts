import { referenceParser } from './nested-projection.mts'
// Differential check for increment B33 of the MySQL fast path: window functions with OVER.
//
// Covers OVER () and OVER (PARTITION BY ... [ORDER BY ...]) with inline specifications, on the
// aggregates COUNT, SUM, AVG, MIN and MAX, the window-only names (ROW_NUMBER, RANK, DENSE_RANK,
// PERCENT_RANK, CUME_DIST, LAG, LEAD, FIRST_VALUE, LAST_VALUE, NTH_VALUE, NTILE), and generic
// functions such as ABS. Declines (named windows, frame clauses, JSON_VALUE, DATE_ADD and
// TIMESTAMPDIFF with OVER, and nested windows) are checked as near misses.
//
// Seeded generated inputs (about 4,000 in all) mix the valid forms with near misses: casing,
// whitespace, comments, OVER without parens, empty PARTITION BY, missing BY, bad ORDER BY,
// trailing tokens, nested windows, and OVER on non-window functions.
//
// For every input:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must equal the
//     frozen baseline (bench/baseline/mysql.mjs), including error name, message, location,
//     found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order
//     and undefined-vs-missing preserved. It must also pass isSelect, unless Peggy's own
//     output fails the guard too (logged to bench-results/mismatches/).
// On every 4th input (a deterministic sample), it also runs success -> failure -> success on
// one candidate Parser instance, and checks that mutating a returned object does not change
// a later parse.
//
// Each mismatch is minimized and written to bench-results/mismatches/b33-NNN.json. The script exits
// 1 on any mismatch, when a required control does not hit the fast path, or when no input hits.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b33.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b33')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260433
if (!Number.isInteger(SEED)) {
  console.error(`invalid --seed: ${seedArg}`)
  process.exit(2)
}
console.log(`seed: ${SEED}`)

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: { reason?: string, token?: string | null }) => unknown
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

const typeIssueLog: string[] = []
const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === 'string')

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
    const fast = fastOut.value as { ast: unknown, tableList: unknown, columnList: unknown }
    if (!eachAst(fast.ast).every(isSelect)) {
      const peggyAst = basParse.ok ? (basParse.value as { ast: unknown }).ast : undefined
      if (isSelect(peggyAst)) {
        add({ kind: 'guard-violation', detail: 'handled SELECT fails isSelect' })
      } else {
        typeIssueLog.push(sql)
      }
    }
    if (!isStringArray(fast.tableList) || !isStringArray(fast.columnList)) {
      add({ kind: 'list-type', detail: 'tableList or columnList is not a string array' })
    }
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

// Mulberry32 PRNG. The seed is logged above.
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
function kw(word: string): string {
  return pick([word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase(), word.toUpperCase()])
}

// Fixed controls: window forms that must take the fast path.
const REQUIRED_CONTROLS = [
  'SELECT SUM(a) OVER () FROM t',
  'SELECT ROW_NUMBER() OVER (ORDER BY i) FROM t',
  'SELECT SUM(a) OVER (PARTITION BY p ORDER BY o) AS s FROM t',
  'SELECT COUNT(*) OVER () FROM t',
  'SELECT LAG(n, 1) OVER (ORDER BY i) FROM t',
  'SELECT SUM(a) OVER (ORDER BY o DESC, p ASC) FROM t',
  'SELECT SUM(a) OVER (PARTITION BY p+1, q) FROM t',
  'SELECT ABS(a) OVER () FROM t',
  'SELECT SUM(a) OVER (ORDER BY i) + 1 FROM t',
  'SELECT NTILE(4) OVER (ORDER BY i) FROM t WHERE a > 1 ORDER BY i LIMIT 2',
  'SELECT SUM(DISTINCT a) OVER (PARTITION BY p) FROM t',
  'SELECT MAX(a) OVER (ORDER BY i) FROM t',
  'SELECT FIRST_VALUE(a) OVER (ORDER BY i) FROM t',
  'SELECT NTH_VALUE(a, 2) OVER (ORDER BY i) FROM t',
  'SELECT CUME_DIST() OVER () FROM t',
]

// Fixed near misses and declines, including the forms Peggy rejects or shapes differently.
const FIXED_BOUNDARY = [
  'SELECT SUM(a) OVER w FROM t', 'SELECT SUM(a) OVER (w ORDER BY i) FROM t',
  'SELECT SUM(a) OVER (ORDER BY i ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) FROM t',
  'SELECT SUM(a) OVER (PARTITION BY ) FROM t', 'SELECT SUM(a) OVER (ORDER BY) FROM t',
  'SELECT SUM(a) OVER ORDER BY i FROM t', 'SELECT SUM(a) OVER PARTITION BY p FROM t',
  'SELECT SUM(a) OVER (PARTITION p) FROM t', 'SELECT SUM(a) OVER (ORDER i) FROM t',
  'SELECT SUM(a) OVER (ORDER BY i FROM t', 'SELECT SUM(a) OVER (ORDER BY i)) FROM t',
  'SELECT SUM(a) OVER (ORDER BY i, ) FROM t', 'SELECT SUM(a) OVER (ORDER BY i NULLS FIRST) FROM t',
  'SELECT ROW_NUMBER() FROM t', 'SELECT RANK() FROM t', 'SELECT LAG(a) FROM t',
  'SELECT SUM(SUM(a) OVER ()) OVER () FROM t', "SELECT JSON_VALUE(d, '$.a') OVER () FROM t",
  'SELECT DATE_ADD(a, INTERVAL 1 DAY) OVER () FROM t', 'SELECT TIMESTAMPDIFF(DAY, a, b) OVER () FROM t',
  'SELECT sum(a) over () FROM t', 'SELECT SUM(a) OVER (partition by p order by o) FROM t',
  'SELECT SUM(a) OVER/*c*/(ORDER BY i) FROM t', 'SELECT SUM(a) OVER (/*c*/ORDER BY i) FROM t',
  'SELECT SUM(a) OVER () x y FROM t', 'SELECT SUM(a) OVER () FROM t;', 'SELECT SUM(a) OVER ( ) FROM t',
  'SELECT row_number() over (order by i) FROM t', 'SELECT SUM(a) OVER (ORDER BY i) OVER () FROM t',
  'SELECT COUNT(a, b) OVER () FROM t', 'SELECT NTILE() OVER () FROM t',
  'SELECT SUM(a) OVER (PARTITION BY p ORDER BY o ROWS UNBOUNDED PRECEDING) FROM t',
  'SELECT SUM(a) OVER (ORDER BY i RANGE CURRENT ROW) FROM t',
]

// Generated inputs. A window call is drawn from the function, argument and OVER pools below,
// placed in a SELECT list, WHERE, ORDER BY, arithmetic or derived-table context.
const WINDOW_AGG = ['SUM', 'AVG', 'MIN', 'MAX', 'COUNT']
const WINDOW_RANK = ['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'PERCENT_RANK', 'CUME_DIST']
const WINDOW_VALUE = ['FIRST_VALUE', 'LAST_VALUE']
const GENERIC_FNS = ['ABS', 'CONCAT']
const ARG_EXPRS = ['a', 'n', 'd', 'p+1', 'a + 1', 'tb.c', '`x y`', '1', "'s'", 'ABS(a)', 'SUM(a)']
const PART_ITEMS = ['p', 'p+1', 'p, q', 'tb.rid', '`p x`', 'comment']
const ORDER_ITEMS = ['o', 'o DESC', 'o ASC', 'o+1', 'id', 'tb.id', '`o x`', 'o DESC, p ASC', 'o, p DESC']
const NEAR_OVER = [
  'OVER w', 'OVER (w)', 'OVER (w ORDER BY i)', 'OVER (PARTITION BY )', 'OVER (ORDER BY)', 'OVER ORDER BY i',
  'OVER (PARTITION p)', 'OVER (ORDER i)', 'OVER (ORDER BY i', 'OVER (ORDER BY i,)', 'OVER (ORDER BY i ROWS 1 PRECEDING)',
  'OVER', 'OVER ()) x', 'OVER (ORDER BY i) OVER ()', 'OVER ( ORDER BY i NULLS LAST )',
]
const WHITESPACE = [' ', ' ', '  ', '\n', '\t']
const COMMENTS = ['', '', '', '/*c*/', ' -- c\n']

function windowName(): string {
  return pick([...WINDOW_AGG, ...WINDOW_RANK, ...WINDOW_VALUE, 'LAG', 'LEAD', 'NTH_VALUE', 'NTILE', ...GENERIC_FNS])
}

function windowArgs(name: string): string {
  if (name === 'COUNT' && rng() < 0.3) return '*'
  if (WINDOW_RANK.includes(name) && name !== 'PERCENT_RANK' && name !== 'CUME_DIST') return rng() < 0.9 ? '' : pick(ARG_EXPRS)
  if (name === 'PERCENT_RANK' || name === 'CUME_DIST') return ''
  if (name === 'NTILE') return rng() < 0.9 ? pick(['4', '1', '3']) : ''
  if (name === 'LAG' || name === 'LEAD') return pick([pick(ARG_EXPRS), `${pick(ARG_EXPRS)}, 1`, `${pick(ARG_EXPRS)}, 1, 0`, ''])
  if (name === 'NTH_VALUE') return `${pick(ARG_EXPRS)}, ${pick(['2', '1'])}`
  const distinct = name !== 'COUNT' && rng() < 0.2 ? `${kw('DISTINCT')} ` : ''
  const args = name === 'COUNT' || WINDOW_AGG.includes(name) ? pick(ARG_EXPRS) : `${pick(ARG_EXPRS)}${rng() < 0.3 ? `, ${pick(ARG_EXPRS)}` : ''}`
  return `${distinct}${args}`
}

function overSpec(): string {
  const r = rng()
  const ws = pick(WHITESPACE)
  if (r < 0.1) return pick(NEAR_OVER)
  const parts: string[] = []
  if (r < 0.35) return `${kw('OVER')}${pick(['', ' '])}(${ws}${ws})`
  if (r < 0.6 || r < 0.75) {
    parts.push(`${kw('PARTITION')} ${kw('BY')} ${pick(PART_ITEMS)}`)
  }
  if (r >= 0.6 || rng() < 0.4) {
    parts.push(`${kw('ORDER')} ${kw('BY')} ${pick(ORDER_ITEMS)}`)
  }
  const cm = pick(COMMENTS)
  return `${kw('OVER')}${pick(['', ' ', ws])}(${cm}${parts.join(ws)}${ws})`
}

function windowCall(): string {
  const name = windowName()
  const args = windowArgs(name)
  return `${name}(${args})${pick([' ', '  ', '\n'])}${overSpec()}`
}

function generate(count: number): string[] {
  const out = new Set<string>()
  let attempts = 0
  while (out.size < count && attempts < count * 20) {
    attempts += 1
    const call = windowCall()
    const alias = rng() < 0.5 ? ` ${pick(['s', 'w', 'AS x'])}` : ''
    const shape = rng()
    let sql: string
    if (shape < 0.45) sql = `${kw('SELECT')} ${call}${alias} ${kw('FROM')} t`
    else if (shape < 0.6) sql = `${kw('SELECT')} a, ${call}${alias} ${kw('FROM')} t ${kw('ORDER')} ${kw('BY')} id`
    else if (shape < 0.7) sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('WHERE')} ${call} > 1`
    else if (shape < 0.8) sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('ORDER')} ${kw('BY')} ${call}`
    else if (shape < 0.9) sql = `${kw('SELECT')} ${call} + 1 ${kw('FROM')} t`
    else sql = `${kw('SELECT')} ${call} ${kw('FROM')} (${kw('SELECT')} a ${kw('FROM')} t) d`
    if (rng() < 0.05) sql = `${sql} ${pick(['x', ';', 'OVER', 'AS'])}`
    out.add(sql)
  }
  return [...out]
}

const GENERATED = generate(3960)
const inputs = [...new Set([...REQUIRED_CONTROLS, ...FIXED_BOUNDARY, ...GENERATED])]

interface Failure { sql: string, problems: Problem[] }
const failures: Failure[] = []
let totalHits = 0
let controlHits = 0
let deepChecked = 0
const controlHit = new Map<string, boolean>()
for (let index = 0; index < inputs.length; index += 1) {
  const sql = inputs[index]
  const deep = index % 4 === 0
  if (deep) deepChecked += 1
  const { problems, fastHit } = check(sql, deep)
  if (fastHit) totalHits += 1
  if (REQUIRED_CONTROLS.includes(sql)) controlHit.set(sql, fastHit)
  if (problems.length > 0) failures.push({ sql, problems })
}
for (const sql of REQUIRED_CONTROLS) if (controlHit.get(sql) === true) controlHits += 1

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
  const kind = failure.problems[0].kind
  const minimal = minimize(failure.sql, kind)
  if (minimizedSeen.has(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  const number = minimizedSeen.size + 1
  minimizedSeen.set(minimal, number)
  const file = path.join(OUT.dir(), `b33-${String(number).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({
    seed: SEED,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

console.log(`inputs:              ${inputs.length} (controls ${REQUIRED_CONTROLS.length}, fixed ${FIXED_BOUNDARY.length}, generated ${GENERATED.length})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log(`fast hits:           ${totalHits}`)
console.log(`required controls on fast path: ${controlHits} / ${REQUIRED_CONTROLS.length}`)
console.log(`type-guard misses:   ${typeIssueLog.length} (Peggy output fails the guard too; logged to bench-results/mismatches/)`)
console.log(`mismatching inputs:  ${failures.length}`)
console.log(`distinct minimized:  ${minimizedSeen.size}`)
for (const failure of failures.slice(0, 20)) {
  const first = failure.problems[0]
  console.log(`FAIL seed=${SEED} ${first.kind} at ${first.detail}`)
  console.log(`  sql: ${JSON.stringify(failure.sql)}`)
}
for (const file of writtenFiles) console.log(`wrote ${file}`)
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const missingControls = REQUIRED_CONTROLS.filter((sql) => controlHit.get(sql) !== true)
if (missingControls.length > 0) console.log(`required controls not on fast path: ${JSON.stringify(missingControls)}`)
const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0
process.exit(ok ? 0 : 1)
