// Differential check for SLICE 1 of the MySQL fast path.
//
// Compares candidate tryFast against the baseline Peggy parser on:
//   1. deterministic generated SELECT-without-FROM inputs (valid and near-miss),
//   2. every SELECT-without-FROM statement harvested from the corpus, using the
//      same parser-input rewrites as bench/manifest.mjs.
//
// Rules checked for each input:
//   - tryFast result !== UNSUPPORTED must deep-equal the Peggy result, with key
//     order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Every handled result must pass isSelect (types/mysql.d.ts guard) and
//     tableList/columnList must be string arrays.
//
// Usage: npm run difftest (or tsx difftest/slice1.mts from the package dir)
// The fast path is bundled from src/mysql-fast.ts by buildFastBundle() (build-candidate.mts),
// so this check never runs a stale bundle.
// and the committed baseline build at bench/baseline/mysql.mjs (BASELINE_BUILD).

import path from 'node:path'
import { BASELINE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { projectReference } from './nested-projection.mts'
import { recordTypesIssue, typesIssueTotals, writeTypesIssues } from './types-issue.mts'

const MIN_GENERATED = 3000

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(CAND_BUNDLE)) as {
  tryFast: (sql: string, opts?: unknown, diag?: Record<string, unknown>) => unknown
  UNSUPPORTED: symbol
}
const { Parser } = (await import(BASELINE_BUILD)) as { Parser: new () => { parse(sql: string, opts?: unknown): { ast: unknown } } & Record<string, any> }
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const baselineParser = orCorrected(new Parser())
assertOrAdapter(new Parser(), { database: 'mysql' })
const { loadCorpus } = (await import(path.join(PKG_DIR, 'bench/corpus.mjs'))) as { loadCorpus: () => { files: { relPath: string, statements: string[] }[] } }

const baseline = baselineParser
const peggyParse = (sql: string) => baseline.parse(sql, { database: 'mysql' })

// Stable JSON with key order and undefined-vs-missing kept. Returns a list of
// [path, token] pairs that a mismatch can point at. Two results are equal when
// their encodings match exactly.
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

// Returns the first path where a and b differ, or null.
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

// Generators for valid and near-miss SELECT-without-FROM inputs.
// A seeded PRNG keeps the output the same on every run.
function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

const LITERALS = [
  '0', '1', '42', '007', '9007199254740992', '9007199254740993', '-9007199254740993',
  '1.', '.5', '0.5', '.5e1', '1.e2', '1e5', '1E+2', '1e-2', '3.0e0', '1.50', '0.10',
  '-0', '-0.0', '1e400', '0.0000001', '2', '-5', '- 5', '+.5', '-.5',
  "'a'", "''", "'a''b'", "'x' 'y'", 'NULL', 'TRUE', 'FALSE', 'null', 'true', 'false',
  "'hi'", "'long string value'",
]
const UNARY = ['-', '+', '!', '~', 'NOT ', 'NOT NOT ']
const BINARY = [
  '+', '-', '*', '/', '%', 'DIV', 'MOD', '||', '&', '|', '^', '<<', '>>',
  '=', '<', '>', '<=', '>=', '<>', '!=', '<=>', 'AND', 'OR', 'XOR', '&&',
  // Near-misses. These must decline or match Peggy.
  '<<<', '==', '=>', '->', '--', '#',
]
const FUNCTIONS = ['ABS', 'ceil', 'Concat', 'floor', 'LENGTH', 'lower', 'ROUND', 'sqrt', 'UPPER', 'GREATEST', 'LEAST', 'POWER', 'CEILING']
const NAMES = ['x', 'a1', 'col', 'AS', 'FROM', 'NULL', 'select', 'divx', 'mod_', 'value', 'date', 'user', 'count', 'MOD', 'DIV']
const JUNK = [',', ')', '(', ';', ' ;', '\'', '"', '`', '\\', ' FROM t', ' WHERE 1', ' AS', ' 1 2', '$', '@v', '?', '!', '#c', ' /*c*/', ' -- c']
const SPACINGS = [' ', '  ', '\t', '\n', '/**/', '\r\n']

function buildExpr(rng: () => number, depth: number): string {
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const roll = rng()
  if (depth <= 0 || roll < 0.3) return pick(LITERALS)
  if (roll < 0.45) return `${pick(UNARY)}${buildExpr(rng, depth - 1)}`
  if (roll < 0.6) return `(${buildExpr(rng, depth - 1)})`
  if (roll < 0.75) {
    const fn = pick(FUNCTIONS)
    const argCount = Math.floor(rng() * 3)
    const args = []
    for (let idx = 0; idx < argCount; idx += 1) args.push(buildExpr(rng, depth - 1))
    return `${fn}(${args.join(', ')})`
  }
  if (roll < 0.9) return `${buildExpr(rng, depth - 1)} ${pick(BINARY)} ${buildExpr(rng, depth - 1)}`
  return pick(NAMES)
}

function buildItem(rng: () => number): string {
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const expr = buildExpr(rng, 1 + Math.floor(rng() * 4))
  const aliasRoll = rng()
  if (aliasRoll < 0.3) return expr
  if (aliasRoll < 0.6) return `${expr} AS ${pick(['x', 'alias_1', 'Total', 'a b', 'FROM', 'select', 'mod'])}`
  return `${expr} ${pick(['y', 'zz', 'DIV', 'mod', 'name'])}`
}

function generateInputs(count: number): string[] {
  const rng = makeRng(20260101)
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const out: string[] = []
  const seen = new Set<string>()
  const add = (sql: string) => {
    if (!seen.has(sql)) {
      seen.add(sql)
      out.push(sql)
    }
  }
  // Fixed cases.
  for (const literal of LITERALS) add(`SELECT ${literal}`)
  for (const item of ['1', "'a' 'b'", '1 AS x', '1 x', '1 AS']) add(`SELECT ${item}`)
  // Random combinations until the target count is reached.
  let guard = 0
  while (out.length < count && guard < count * 50) {
    guard += 1
    const keyword = pick(['SELECT', 'select', 'Select', 'SELECT', 'SELECT', 'SELECT'])
    const spacing = pick(SPACINGS)
    const itemCount = 1 + Math.floor(rng() * 3)
    const items = []
    for (let idx = 0; idx < itemCount; idx += 1) items.push(buildItem(rng))
    let sql = `${keyword}${spacing}${items.join(`,${pick(SPACINGS)}`)}`
    const mutate = rng()
    if (mutate < 0.08) sql += pick(JUNK)
    else if (mutate < 0.12) sql = sql.slice(0, Math.floor(rng() * sql.length))
    else if (mutate < 0.14) sql = `${sql};`
    else if (mutate < 0.16) sql = `${pick(['SELEC', 'SELECTX', 'SELECTED', 'SELECT_'])}${sql.slice(6)}`
    add(sql)
  }
  return out
}

// Rewrites from bench/manifest.mjs, applied to corpus statements before parsing.
function applyBenchRewrite(relPath: string, sql: string): string {
  if (relPath === 'setup/setup.sql' || relPath === 'setup/setup_mvcc.sql') {
    return sql.replace(/^INSERT IGNORE INTO/, 'INSERT INTO')
  }
  return sql
}

// Matches the bench's "SELECT without FROM" category: the baseline AST is a select
// with no from and no top-level with or _next (UNION forms are a separate group).
function isSelectWithoutFrom(sql: string): boolean {
  let ast: any
  try {
    ast = baselineParser.parse(sql, { database: 'mysql' }).ast
  } catch {
    return false
  }
  const root = Array.isArray(ast) ? ast[0] : ast
  return Boolean(root) && root.type === 'select' && root.from == null && root.with == null && root._next == null
}

const stats = {
  generated: 0,
  corpusHarvest: 0,
  handled: 0,
  fellBack: 0,
  peggyRejectedAndFellBack: 0,
  mismatches: 0,
  peggyThrewButHandled: 0,
  throwsByFastPath: 0,
  guardChecked: 0,
  guardViolations: 0,
}
const firstMismatch: { source: string, sql: string, path: string, detail: string }[] = []
const fallbackReasons = new Map<string, { count: number, tokens: Map<string, number> }>()

function check(sql: string, source: string): void {
  const diag: Record<string, unknown> = {}
  let fast: any
  try {
    fast = tryFast(sql, undefined, diag)
  } catch (error) {
    stats.throwsByFastPath += 1
    firstMismatch.push({ source, sql, path: 'tryFast threw', detail: String(error) })
    stats.mismatches += 1
    return
  }
  let peggy: any
  let peggyThrew = false
  try {
    peggy = projectReference('parse', peggyParse(sql))
  } catch {
    peggyThrew = true
  }
  if (peggyThrew) {
    if (fast !== UNSUPPORTED) {
      stats.peggyThrewButHandled += 1
      stats.mismatches += 1
      if (firstMismatch.length < 5) firstMismatch.push({ source, sql, path: 'peggy threw, fast handled', detail: encode(fast) })
    } else {
      stats.peggyRejectedAndFellBack += 1
      stats.fellBack += 1
      recordFallback(diag)
    }
    return
  }
  if (fast === UNSUPPORTED) {
    stats.fellBack += 1
    recordFallback(diag)
    return
  }
  const diff = firstDiff(fast, peggy)
  if (diff) {
    stats.mismatches += 1
    if (firstMismatch.length < 5) firstMismatch.push({ source, sql, path: diff, detail: `fast=${encode(fast)} peggy=${encode(peggy)}` })
  } else {
    stats.handled += 1
    // Peggy's own output failing the guard is a types issue, recorded and not counted here.
    if (!recordTypesIssue('slice1', sql, peggy.ast)) checkGuard(fast, sql, source)
  }
}

// Shape gate from types/mysql.d.ts. Peggy equality already passed; the guard must
// also accept the fast-path AST and the tableList/columnList arrays.
function checkGuard(fast, sql, source) {
  stats.guardChecked += 1
  const ok = eachAst(fast.ast).every(isSelect) && Array.isArray(fast.tableList) && fast.tableList.every((v) => typeof v === 'string')
    && Array.isArray(fast.columnList) && fast.columnList.every((v) => typeof v === 'string')
  if (!ok) {
    stats.guardViolations += 1
    if (firstMismatch.length < 5) firstMismatch.push({ source, sql, path: 'guard isSelect', detail: encode(fast.ast) })
  }
}

function recordFallback(diag: Record<string, unknown>): void {
  const key = String(diag.reason ?? 'none')
  const entry = fallbackReasons.get(key) ?? { count: 0, tokens: new Map() }
  entry.count += 1
  const token = String(diag.token ?? '(none)')
  entry.tokens.set(token, (entry.tokens.get(token) ?? 0) + 1)
  fallbackReasons.set(key, entry)
}

const generated = generateInputs(MIN_GENERATED)
if (generated.length < MIN_GENERATED) {
  console.error(`generated only ${generated.length} inputs, need ${MIN_GENERATED}`)
  process.exit(1)
}
for (const sql of generated) {
  stats.generated += 1
  check(sql, 'generated')
}

const corpus = loadCorpus()
let corpusInputs = 0
let corpusFastHandled = 0
const corpusSelectWithoutFrom: { file: string, sql: string }[] = []
for (const file of corpus.files) {
  file.statements.forEach((raw) => {
    corpusInputs += 1
    const sql = applyBenchRewrite(file.relPath, raw)
    if (tryFast(sql, undefined, {}) !== UNSUPPORTED) corpusFastHandled += 1
    if (isSelectWithoutFrom(sql)) corpusSelectWithoutFrom.push({ file: file.relPath, sql })
  })
}
for (const item of corpusSelectWithoutFrom) {
  stats.corpusHarvest += 1
  check(item.sql, `corpus:${item.file}`)
}

console.log(`generated inputs:        ${stats.generated}`)
console.log(`corpus input calls:      ${corpusInputs}`)
console.log(`corpus fast-path handled: ${corpusFastHandled} of ${corpusInputs} calls (no peggy check, bench coverage only)`)
console.log(`corpus SELECT w/o FROM:  ${stats.corpusHarvest}`)
console.log(`handled (identical):     ${stats.handled}`)
console.log(`fell back:               ${stats.fellBack}`)
console.log(`  of which Peggy threw:  ${stats.peggyRejectedAndFellBack}`)
console.log(`mismatches:              ${stats.mismatches}`)
console.log('top fallback reasons (count; first-unsupported tokens):')
const ranked = [...fallbackReasons.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 15)
for (const [reason, entry] of ranked) {
  const tokens = [...entry.tokens.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([token, n]) => `${JSON.stringify(token)}x${n}`).join(' ')
  console.log(`  ${reason}: ${entry.count}  ${tokens}`)
}
console.log(`tryFast threw:           ${stats.throwsByFastPath}`)
console.log(`guard checked:           ${stats.guardChecked}`)
console.log(`guard violations:        ${stats.guardViolations}`)
if (firstMismatch.length > 0) {
  console.log('first mismatches:')
  for (const mismatch of firstMismatch) {
    console.log(`  [${mismatch.source}] path=${mismatch.path}`)
    console.log(`    sql: ${JSON.stringify(mismatch.sql)}`)
    console.log(`    ${mismatch.detail}`)
  }
}
const issues = typesIssueTotals('slice1')
console.log(`types-issue cases:         ${issues.cases} (guard skipped for these)`)
console.log(`types-issue shapes:        ${issues.shapes} distinct`)
writeTypesIssues()
process.exit(stats.mismatches > 0 || stats.guardViolations > 0 ? 1 : 0)
