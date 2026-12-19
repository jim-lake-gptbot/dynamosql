import { referenceParser } from './nested-projection.mts'
// Differential check for increment B43 of the MySQL fast path: EXISTS and NOT EXISTS subqueries, and
// scalar subqueries `(SELECT ...)` used as an operand in the select list, in comparisons, in SET values
// and as function arguments.
//
// Covers one plain inner table with an optional WHERE, GROUP BY, HAVING, ORDER BY or LIMIT. The WHERE
// may correlate with the outer table, or name the same table as the outer query. Declines (inner alias,
// inner star, inner join, nested subquery, a second subquery in the statement, ANY, ALL, SOME, row
// subqueries, LATERAL, and UPDATE or DELETE positions for scalar subqueries) are checked as near misses.
//
// Seeded generated inputs (about 4,000 in all) mix the valid forms with near misses: casing, whitespace,
// comments, a missing open or close, EXISTS without parentheses, an empty inner select, and a trailing
// token.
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
// Each mismatch is minimized and written to bench-results/mismatches/b43-NNN.json. The script exits
// 1 on any mismatch, when a required control does not hit the fast path, or when no input hits.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b43.mts [--seed=N] from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b43')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260434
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

// Fixed controls: EXISTS, NOT EXISTS, scalar subquery and function-argument forms that must take the
// fast path.
const REQUIRED_CONTROLS = [
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.a)',
  'SELECT a FROM t WHERE NOT EXISTS (SELECT b FROM u)',
  'SELECT a FROM t WHERE a > 1 AND EXISTS (SELECT b FROM u WHERE u.a = t.a)',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM t WHERE t.a = 1)',
  'SELECT a FROM t JOIN v ON EXISTS (SELECT 1 FROM c WHERE z > 5)',
  'SELECT a FROM t JOIN v ON a = v.a AND NOT EXISTS (SELECT 1 FROM c WHERE z > 5)',
  'SELECT (SELECT MAX(b) FROM u) AS m, a FROM t',
  'SELECT a, (SELECT MAX(b) FROM u WHERE u.k = t.k) AS m FROM t WHERE a = 1',
  'SELECT a FROM t WHERE a = (SELECT b FROM u)',
  'SELECT a FROM t WHERE a = (SELECT b FROM u) AND c = 1',
  'SELECT a FROM t WHERE ABS((SELECT MAX(b) FROM u)) > 0',
]

// Fixed near misses and declines. Forms the fast path does not model decline, and Peggy's output is the
// expected result for any input here that it parses.
const FIXED_BOUNDARY = [
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u AS x)',
  'SELECT a FROM t WHERE EXISTS (SELECT * FROM u)',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u JOIN v ON u.k = v.k)',
  'SELECT a FROM t WHERE EXISTS SELECT 1 FROM u',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u',
  'SELECT a FROM t WHERE EXISTS (SELECT 1)',
  'SELECT a FROM t WHERE EXISTS ()',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) = 1',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) IS NULL',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) x',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) IN (1)',
  'SELECT a FROM t WHERE EXISTS ((SELECT 1 FROM u))',
  'SELECT a FROM t WHERE NOT (EXISTS (SELECT 1 FROM u))',
  'SELECT a FROM t WHERE NOT EXISTS (SELECT 1 FROM u) = 1',
  'SELECT a FROM t WHERE NOT EXISTS (SELECT 1 FROM u WHERE u.a = t.a) AND c = 1',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) LIMIT 1',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.a) ORDER BY 1',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) AND EXISTS (SELECT 1 FROM v)',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) AND a IN (SELECT b FROM v)',
  'SELECT a FROM t WHERE a = (SELECT b FROM u) AND b = (SELECT c FROM v)',
  'SELECT a FROM t WHERE a = (SELECT b FROM u) OR EXISTS (SELECT 1 FROM v)',
  'SELECT (SELECT b FROM u), (SELECT c FROM v) FROM t',
  'SELECT EXISTS (SELECT 1 FROM u) FROM t',
  'SELECT (SELECT 1)',
  'SELECT (SELECT b FROM u) FROM t WHERE a = 1',
  'SELECT a FROM t WHERE a = ((SELECT b FROM u))',
  'SELECT a FROM t WHERE a = (SELECT b FROM u;',
  'SELECT a FROM t WHERE a = (SELECT b FROM u',
  'SELECT a FROM t WHERE a = SELECT b FROM u',
  'SELECT a FROM t WHERE a = (SELECT b FROM u) ;',
  'SELECT a FROM t WHERE a = (SELECT b FROM u) + 1',
  'SELECT a FROM t WHERE 1 + (SELECT b FROM u) > 0',
  'SELECT a FROM t WHERE a = (SELECT b FROM u) IS NULL',
  'SELECT a FROM t WHERE a BETWEEN (SELECT 1 FROM u) AND 2',
  'SELECT a FROM t WHERE a LIKE (SELECT b FROM u)',
  'SELECT a FROM t WHERE (a, b) = (SELECT c, d FROM u)',
  'SELECT a FROM t WHERE a = (SELECT b FROM u UNION SELECT c FROM v)',
  'SELECT a FROM t WHERE a = ANY (SELECT b FROM u)',
  'SELECT a FROM t WHERE a > ALL (SELECT b FROM u)',
  'SELECT a FROM t WHERE a = SOME (SELECT b FROM u)',
  'SELECT a FROM t WHERE a = (SELECT b FROM u WHERE b IN (SELECT c FROM v))',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u WHERE EXISTS (SELECT 1 FROM v))',
  'SELECT a FROM t JOIN v ON EXISTS (SELECT 1 FROM u) JOIN w ON w.a = (SELECT b FROM u)',
  'SELECT a FROM t JOIN v ON a = (SELECT b FROM u) WHERE EXISTS (SELECT 1 FROM v)',
  'UPDATE t SET a = (SELECT MAX(b) FROM u) WHERE id = 1',
  'UPDATE t SET a = (SELECT b FROM u) WHERE EXISTS (SELECT 1 FROM v)',
  'DELETE FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.a)',
  'DELETE FROM t WHERE a = (SELECT b FROM u) AND b = (SELECT c FROM v)',
  'CREATE TABLE t2 AS (SELECT a, EXISTS (SELECT 1 FROM u) AS e FROM t1)',
  'CREATE TABLE t2 AS SELECT (SELECT MAX(b) FROM u) AS m FROM t1',
  'CREATE TABLE t2 AS (SELECT a FROM t1 WHERE EXISTS (SELECT 1 FROM u))',
]

// Generated inputs. The outer context, the inner select, the connective and the operator are drawn from
// pools.
const OUTER_COLS = ['a', 't.a', 'x.a', 'a + 1', 'ABS(a)', "'s'"]
const LHS = ['a', 't.a', 'a + 1', 'ABS(a)', '`x y`', 'tb.c']
const INNER_TABLES = ['u', 'v', 't', 'db1.w', '`z q`']
const INNER_COLS = ['b', 'u.b', 'b + 1', 'ABS(b)', 'b, c', '`y`', 'COUNT(*)']
const INNER_TAILS = [
  '', '', '', ' WHERE b > 1', ` WHERE b = ${pick(['1', '2'])} AND c > 0`, ' WHERE b IN (1, 2)',
  ' WHERE u.x = t.y', ' WHERE u.k = t.k', ' GROUP BY b', ' GROUP BY b HAVING COUNT(*) > 1', ' ORDER BY b',
  ' ORDER BY b DESC', ' WHERE b IS NULL', ' WHERE b BETWEEN 1 AND 3', " WHERE b LIKE 'a%'", ' WHERE b IN (SELECT c FROM v)',
]
const INNER_BAD = ['b AS x', 'b x', '*', 'b FROM u', 'b, c FROM u', 'b']
const CONNECTIVES = [' AND c = 1', ' OR c = 2', ' AND x IS NULL', ' AND ABS(c) > 0']
const NEAR = ['', '', '', ' ', '  ', ' ;', ' x', ' ORDER BY id', ' LIMIT 2']
const COMMENTS = ['', '', ' /* c */', ' -- c\n']
const SCALAR_OPS = ['=', '<', '>=', '<>']

function innerSelect(): string {
  const cols = rng() < 0.9 ? pick(INNER_COLS) : pick(INNER_BAD)
  const table = pick(INNER_TABLES)
  const tail = rng() < 0.8 ? pick(INNER_TAILS) : pick(['', ' JOIN v ON 1', ' LIMIT 1'])
  return `${kw('SELECT')} ${cols} ${kw('FROM')} ${table}${tail}`
}

function existsPredicate(): string {
  const not = rng() < 0.4 ? `${kw('NOT')} ` : ''
  const sep = pick([' ', '', pick(COMMENTS)])
  const open = rng() < 0.96 ? '(' : pick(['', '(('])
  const close = rng() < 0.96 ? ')' : pick(['', ') )'])
  const ws = pick([' ', '  ', '\n'])
  return `${not}${kw('EXISTS')}${sep}${open}${ws}${innerSelect()}${ws}${close}`
}

function scalarParen(): string {
  const open = rng() < 0.97 ? '(' : pick(['', '(('])
  const close = rng() < 0.97 ? ')' : pick(['', ') )'])
  const ws = pick([' ', '  ', '\n'])
  return `${open}${ws}${innerSelect()}${ws}${close}`
}

function scalarPredicate(): string {
  return `${pick(LHS)} ${pick(SCALAR_OPS)} ${scalarParen()}`
}

function generate(count: number): string[] {
  const out = new Set<string>()
  let attempts = 0
  while (out.size < count && attempts < count * 20) {
    attempts += 1
    const shape = rng()
    let sql: string
    if (shape < 0.1) {
      sql = `${kw('SELECT')} ${pick(OUTER_COLS)} ${kw('FROM')} t ${kw('WHERE')} ${existsPredicate()}`
    } else if (shape < 0.18) {
      sql = `${kw('SELECT')} ${pick(OUTER_COLS)} ${kw('FROM')} t ${kw('WHERE')} ${pick(['a = 1', 'x IS NULL'])}${pick(CONNECTIVES)} ${kw('AND')} ${existsPredicate()}`
    } else if (shape < 0.26) {
      sql = `${kw('SELECT')} ${scalarParen()}${pick([' AS m', '', ' m'])}, ${pick(OUTER_COLS)} ${kw('FROM')} t`
    } else if (shape < 0.34) {
      sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('WHERE')} ${scalarPredicate()}${pick(CONNECTIVES)}`
    } else if (shape < 0.4) {
      sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('WHERE')} ${pick(['a = 1', 'x IS NULL'])} ${kw('AND')} ${scalarPredicate()}`
    } else if (shape < 0.46) {
      sql = `${kw('SELECT')} ${pick(['ABS', 'ROUND', 'COALESCE'])}(${scalarParen()}) ${kw('FROM')} t`
    } else if (shape < 0.52) {
      sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('JOIN')} v ${kw('ON')} ${pick(['a = v.a AND ', ''])}${existsPredicate()}`
    } else if (shape < 0.58) {
      sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('WHERE')} ${existsPredicate()} ${kw('AND')} ${pick([existsPredicate(), scalarPredicate()])}`
    } else if (shape < 0.64) {
      sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('HAVING')} ${existsPredicate()}`
    } else if (shape < 0.7) {
      sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('WHERE')} ${pick(LHS)} = ${scalarParen()}`
    } else if (shape < 0.76) {
      sql = `${kw('UPDATE')} t ${kw('SET')} a = ${scalarParen()} ${kw('WHERE')} id = 1`
    } else if (shape < 0.82) {
      sql = `${kw('DELETE')} ${kw('FROM')} t ${kw('WHERE')} ${existsPredicate()}`
    } else if (shape < 0.9) {
      sql = `${kw('SELECT')} ${pick(OUTER_COLS)} ${kw('FROM')} t ${kw('WHERE')} ${existsPredicate()} ${pick(['ORDER BY id', 'GROUP BY a', 'LIMIT 2'])}`
    } else {
      sql = `${kw('SELECT')} a ${kw('FROM')} t ${kw('WHERE')} ${scalarPredicate()}`
    }
    out.add(`${sql}${pick(NEAR)}`)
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
  const file = path.join(OUT.dir(), `b43-${String(number).padStart(3, '0')}.json`)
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
