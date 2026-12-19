import { referenceParser } from './nested-projection.mts'
// Differential check for increment B35 of the MySQL fast path: UNION, UNION ALL and UNION DISTINCT
// chains of plain SELECTs at the top level, with an optional trailing ORDER BY and LIMIT on the
// last branch.
//
// Covers two to four branches, mixed operators, WHERE, GROUP BY, HAVING, IN lists, star and
// item lists, table aliases, the same table in several branches, and a trailing ORDER BY and
// LIMIT. Declines (INTERSECT, EXCEPT, parenthesized branches, a branch with its own ORDER BY or
// LIMIT, a derived table or IN subquery holding a UNION, UNION ALL ALL, a dangling UNION, and a
// qualifier on an aliased table) are checked as near misses.
//
// Seeded generated inputs (about 4,000 in all) mix the valid forms with near misses: casing,
// whitespace, a trailing semicolon or token, and the forms listed above.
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
// Each mismatch is minimized and written to bench-results/mismatches/b35-NNN.json. The script exits
// 1 on any mismatch, when a required control does not hit the fast path, or when no input hits.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b35.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b35')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260435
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

// Fixed controls: UNION forms that must take the fast path.
const REQUIRED_CONTROLS = [
  'SELECT 1 UNION SELECT 2',
  'SELECT id FROM ua UNION ALL SELECT id FROM ub',
  'SELECT id FROM ua UNION DISTINCT SELECT id FROM ub',
  'SELECT id FROM ua UNION SELECT id FROM ub UNION ALL SELECT id FROM uc UNION DISTINCT SELECT id FROM ud',
  'SELECT id FROM ua UNION SELECT id FROM ub ORDER BY id LIMIT 3',
  'SELECT id, v FROM ua WHERE id = 1 UNION ALL SELECT v, id FROM ub UNION SELECT id, v FROM ua ORDER BY id DESC LIMIT 2',
  'SELECT * FROM ua UNION SELECT id FROM ub',
  'SELECT id FROM ua WHERE id IN (1, 2) UNION SELECT id FROM ua WHERE v > 1 GROUP BY id',
]

// Fixed near misses and declines.
const FIXED_BOUNDARY = [
  'SELECT id FROM ua INTERSECT SELECT id FROM ub',
  'SELECT id FROM ua EXCEPT SELECT id FROM ub',
  'SELECT id FROM ua UNION ALL ALL SELECT id FROM ub',
  'SELECT id FROM ua UNION',
  'SELECT id FROM ua UNION SELECT id FROM ub UNION',
  'SELECT id FROM ua UNION (SELECT id FROM ub)',
  'SELECT 1 UNION (SELECT 2)',
  '(SELECT id FROM ua) UNION SELECT id FROM ub',
  'SELECT id FROM ua ORDER BY id UNION SELECT id FROM ub',
  'SELECT id FROM ua LIMIT 1 UNION SELECT id FROM ub',
  'SELECT id FROM ua UNION SELECT id FROM ub ORDER BY id UNION SELECT id FROM uc',
  'SELECT id FROM ua UNION SELECT id FROM ub LIMIT 1 UNION SELECT id FROM uc',
  'SELECT id FROM ua a UNION SELECT a.id FROM ub a',
  'SELECT a.id FROM ua a UNION SELECT id FROM ub',
  'SELECT a.id FROM ua a UNION SELECT a.id FROM ub b',
  'SELECT id FROM ua x UNION SELECT id FROM ub',
  'SELECT id FROM ua WHERE id IN (SELECT id FROM ub) UNION SELECT 1',
  'SELECT id FROM ua WHERE id IN (SELECT id FROM ub UNION SELECT id FROM uc)',
  'SELECT * FROM (SELECT id FROM ua UNION SELECT id FROM ub) d',
  'SELECT * FROM (SELECT id FROM ua UNION SELECT id FROM ub) d WHERE d.id > 1',
  'SELECT id FROM ua JOIN ub ON ua.id = ub.id UNION SELECT id FROM uc',
  'SELECT id FROM ua, ub UNION SELECT id FROM uc',
  'SELECT id FROM ua UNION SELECT id FROM ub, uc',
  'SELECT * FROM ua UNION SELECT id FROM ub ORDER BY id',
  'SELECT id FROM ua UNION SELECT *, id FROM ub',
  'SELECT id FROM ua UNION SELECT id FROM ub;',
  'SELECT id FROM ua UNION SELECT id FROM ub x y',
  'SELECT id FROM ua UNION SELECT id FROM ub FROM uc',
  'SELECT id FROM ua union select id from ub',
  'SELECT id FROM ua UnIoN DiStInCt SELECT id FROM ub',
  'SELECT id FROM ua /* c */ UNION /* c */ SELECT id FROM ub',
  'SELECT id FROM ua UNION -- c\nSELECT id FROM ub',
  'CREATE TABLE t2 AS SELECT id FROM ua UNION SELECT id FROM ub',
  'CREATE TABLE t2 AS (SELECT id FROM ua UNION SELECT id FROM ub)',
  'SELECT id FROM ua UNION SELECT id FROM ua UNION SELECT id FROM ua',
  'SELECT id FROM ua UNION SELECT id FROM ub WHERE id IN (SELECT id FROM uc)',
  'SELECT id FROM ua WHERE id IN (SELECT id FROM ub) UNION SELECT id FROM uc WHERE id IN (SELECT id FROM ud)',
  'SELECT id FROM ua UNION SELECT id FROM ub UNION SELECT id FROM uc LIMIT 1 OFFSET 2',
]

// Generated inputs. Each branch, connector, tail and the statement-level suffix are drawn from pools.
const TABLES = ['ua', 'ub', 'uc', 'db1.uw', '`z q`']
const COLS = ['id', 'v', 'id, v', '*', 'id AS k', 'ABS(id)', 'COUNT(*)', '1', "'s'", 'id + 1']
const BRANCH_TAILS = [
  '', '', '', '', ' WHERE id = 1', ' WHERE id > 1 AND v = 2', ' WHERE id IN (1, 2)', ' WHERE v IS NULL',
  ' GROUP BY id', ' GROUP BY id HAVING COUNT(*) > 1',
]
const LAST_TAILS = ['', '', '', ' ORDER BY id', ' ORDER BY id DESC LIMIT 2', ' LIMIT 3', ' ORDER BY 1 LIMIT 1']
const OWN_TAILS = [' ORDER BY id', ' LIMIT 1', ' ORDER BY id LIMIT 1']
const CONNECTORS = [' UNION ', ' UNION ALL ', ' UNION DISTINCT ', ' UNION ', ' UNION ALL ']
const BAD_CONNECTORS = [' INTERSECT ', ' EXCEPT ', ' UNION ALL ALL ', ' UNION DISTINCT ALL ', ' UNION ;', ' UNION x ']
const NEAR = ['', '', '', ' ', '  ', ' ;', ' x', '\n']

function branch(): string {
  const table = pick(TABLES)
  const alias = rng() < 0.15 ? ` ${pick(['x', 'a'])}` : ''
  const cols = rng() < 0.95 ? pick(COLS) : pick(['a.id', 'x.id', 'id AS'])
  const tail = rng() < 0.85 ? pick(BRANCH_TAILS) : pick(OWN_TAILS)
  const wrapped = rng() < 0.03 ? `(${kw('SELECT')} ${cols} ${kw('FROM')} ${table}${alias}${tail})` : null
  if (wrapped) return wrapped
  return `${kw('SELECT')} ${cols} ${kw('FROM')} ${table}${alias}${tail}`
}

function unionStatement(): string {
  const count = 2 + Math.floor(rng() * 3)
  let sql = branch()
  for (let idx = 1; idx < count; idx += 1) {
    const connector = rng() < 0.93 ? pick(CONNECTORS) : pick(BAD_CONNECTORS)
    const next = idx === count - 1 ? branch() : branch()
    sql += connector.replace(/UNION/, kw('UNION')).replace(/ALL|DISTINCT/, (word) => kw(word)) + next
  }
  sql += pick(LAST_TAILS)
  return `${sql}${pick(NEAR)}`
}

function wrappedUnion(): string {
  const inner = unionStatement().replace(/\s*(;|x|\n)$/, '')
  return pick([
    `${kw('SELECT')} * ${kw('FROM')} (${inner}) d`,
    `${kw('SELECT')} id ${kw('FROM')} ua ${kw('WHERE')} id ${kw('IN')} (${inner})`,
    `${kw('CREATE')} ${kw('TABLE')} t2 ${kw('AS')} ${inner}`,
    `${kw('CREATE')} ${kw('TABLE')} t2 ${kw('AS')} (${inner})`,
  ])
}

function generate(count: number): string[] {
  const out = new Set<string>()
  let attempts = 0
  while (out.size < count && attempts < count * 20) {
    attempts += 1
    out.add(rng() < 0.9 ? unionStatement() : wrappedUnion())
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
  const file = path.join(OUT.dir(), `b35-${String(number).padStart(3, '0')}.json`)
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
