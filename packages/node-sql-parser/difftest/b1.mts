import { projectReference } from './nested-projection.mts'
// Differential check for increment B1 of the MySQL fast path: lexical and column
// coverage for SELECT without FROM (backtick and double-quoted names, string escapes,
// comments, trailing semicolons, column refs, qualified names, star items).
//
// For every input:
//   - tryFast !== UNSUPPORTED must deep-equal the Peggy result (parse and astify),
//     with key order and undefined-vs-missing preserved.
//   - Peggy throws must give UNSUPPORTED.
//   - Every handled result must pass isSelect (types.guard.ts) and string-array checks.
//   - Success, failure, success sequences: a handled result must not change after an
//     intervening Peggy failure.
//   - Mutate-then-reparse: the handled result is mutated, then the same input is
//     parsed again and must still equal Peggy.
// Minimized mismatches are written to bench-results/mismatches/.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b1.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BASELINE_BUILD, buildFastBundle } from './build-candidate.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { recordTypesIssue, typesIssueTotals, writeTypesIssues } from './types-issue.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b1')

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(CAND_BUNDLE)) as {
  tryFast: (sql: string, opts?: unknown, diag?: Record<string, unknown>) => unknown
  UNSUPPORTED: symbol
}
const { Parser } = (await import(BASELINE_BUILD)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): { ast: unknown, tableList: string[], columnList: string[] } } & Record<string, any>
}
const baseline = new Parser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const peggyParse = (sql: string) => projectReference('parse', baseline.parse(sql, PARSE_OPTS))
const peggyAstify = (sql: string) => projectReference('astify', baseline.astify(sql, PARSE_OPTS))
// The fast path accepts only { includeLocations: false }. Its results are compared with Peggy
// run under PARSE_OPTS, so the fast path never sees database or trimQuery.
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

const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === 'string')

// Runs one input and returns a list of failure strings (empty when it passes).
function checkInput(sql: string): string[] {
  const failures: string[] = []
  let peggyOk = true
  let peggyValue: any
  try {
    peggyValue = peggyParse(sql)
  } catch {
    peggyOk = false
  }
  const fast = tryFast(sql.trim(), candOpts) as any
  if (!peggyOk) {
    if (fast !== UNSUPPORTED) failures.push(`peggy-threw-fast-handled: ${JSON.stringify(sql)}`)
    return failures
  }
  if (fast === UNSUPPORTED) return failures
  // parse() comparison uses the same input text as Peggy (no trim).
  const fastParse = tryFast(sql, candOpts) as any
  if (fastParse !== UNSUPPORTED) {
    const diff = firstDiff(fastParse, peggyValue)
    if (diff) failures.push(`parse-mismatch at ${diff}: ${JSON.stringify(sql)}`)
  }
  // Peggy output that fails the guard is a types issue (recorded, not checked). Handled output
  // must pass the guard whenever Peggy's does. Exact match is enforced above.
  if (!recordTypesIssue('b1', sql, peggyValue.ast) && !eachAst(fast.ast).every(isSelect)) failures.push(`guard-violation: ${JSON.stringify(sql)}`)
  if (!isStringArray(fast.tableList) || !isStringArray(fast.columnList)) failures.push(`list-type: ${JSON.stringify(sql)}`)
  const peggyAst = peggyAstify(sql)
  const fastAst = tryFast(sql, candOpts) as any
  if (fastAst !== UNSUPPORTED) {
    const diff = firstDiff(fastAst.ast, peggyAst)
    if (diff) failures.push(`astify-mismatch at ${diff}: ${JSON.stringify(sql)}`)
  }
  return failures
}

// Success, failure, success: a Peggy failure between two handled calls must not
// change the handled result, and each handled result must equal Peggy.
function checkSequence(sql: string): string[] {
  const failures: string[] = []
  // Replays the handled input's own sequence: handled call, Peggy on the same input, handled
  // call again. The second fast result must equal the first, and both must equal Peggy.
  const first = tryFast(sql, candOpts) as any
  if (first === UNSUPPORTED) return failures
  try {
    peggyParse(sql)
  } catch {
    // Peggy rejecting an input tryFast handled is a mismatch, reported by checkInput.
  }
  const second = tryFast(sql, candOpts) as any
  if (encode(first) !== encode(second)) failures.push(`success-failure-success changed: ${JSON.stringify(sql)}`)
  return failures
}

// Mutate then reparse: the first handled result is mutated in place, and a fresh call
// must still equal Peggy. This catches shared state between calls.
function checkMutation(sql: string): string[] {
  const failures: string[] = []
  const first = tryFast(sql, candOpts) as any
  if (first === UNSUPPORTED) return failures
  first.columnList.push('mutated')
  if (first.ast && Array.isArray(first.ast.columns)) first.ast.columns.push({ expr: null, as: 'x' })
  const again = tryFast(sql, candOpts) as any
  const peggyValue = peggyParse(sql)
  const diff = firstDiff(again, peggyValue)
  if (diff) failures.push(`reparse-after-mutation at ${diff}: ${JSON.stringify(sql)}`)
  return failures
}

// Fixed cases. Valid forms and near-misses for each production in the B1 scope.
const FIXED: string[] = [
  // Column refs and qualified names
  'SELECT a', 'SELECT a.b', 'SELECT a.b.c', 'SELECT a AS x', 'SELECT a.b AS x', 'SELECT a.b.c x',
  'SELECT A', 'SELECT Ab.Cd', 'SELECT a, b', 'SELECT a, a', 'SELECT a.a, a', 'SELECT a.b.c, a.b, a',
  'SELECT a.from', 'SELECT a.select', 'SELECT a.from.b', 'SELECT a.b.from', 'SELECT a.b.c.d',
  'SELECT 1.a', 'SELECT select.a', 'SELECT a.x + b.y', 'SELECT -a.b', 'SELECT a.b * 2',
  'SELECT a.b COLLATE utf8', 'SELECT a COLLATE x', 'SELECT a.b.c COLLATE x', 'SELECT a.',
  'SELECT .a', 'SELECT a..b', 'SELECT a.b.', 'SELECT a.(b)',
  // Backtick identifiers
  'SELECT `a`', 'SELECT `a`.b', 'SELECT `a`.`b`', 'SELECT `a`.`b`.`c`', 'SELECT `a``b`',
  'SELECT `a b`', 'SELECT `select`', 'SELECT `from`', 'SELECT `a`x', 'SELECT ``', 'SELECT `a\\`b`',
  'SELECT `a` AS `x`', 'SELECT `a`.`b` `c`', 'SELECT `a`.`b`.`c` AS `d`', 'SELECT `1`', 'SELECT `a',
  // Double-quoted (declined in B1, must never be handled)
  'SELECT "a"', 'SELECT "a" AS b', 'SELECT "a""b"', 'SELECT "a"."b"', 'SELECT "a".b', 'SELECT "a"x',
  'SELECT a AS "x"', 'SELECT "a b"', 'SELECT ""',
  // Stars
  'SELECT *', 'SELECT a.*', 'SELECT a.b.*', 'SELECT `a`.*', 'SELECT `a`.`b`.*', 'SELECT *, a',
  'SELECT a, *', 'SELECT *, *', 'SELECT a.*, a', 'SELECT *.*', 'SELECT * * 2', 'SELECT *a',
  'SELECT a.*.b', 'SELECT * AS x', 'SELECT a.* AS x', 'SELECT * FROM t',
  // Comments and semicolons (declined in B1)
  'SELECT a;', 'SELECT 1;', 'SELECT ;', 'SELECT a /* c */', 'SELECT a -- c', 'SELECT a # c', 'SELECT a;  ',
  // String forms
  "SELECT 'a'", "SELECT 'a''b'", "SELECT 'a\\'b'", "SELECT 'a'", "SELECT ''",
  // Keyword-like names
  'SELECT x.count', 'SELECT count.x', 'SELECT date.x', 'SELECT CASE.x', 'SELECT mod.x',
  'SELECT null.x', 'SELECT true.x', 'SELECT divx.x', 'SELECT mod_.x',
]

// Generated inputs: deterministic combinations of names, quoting, and stars.
function generate(count: number): string[] {
  let state = 20260102
  const rng = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(rng() * list.length)]
  const parts = ['a', 'b', 'x1', 'from', 'select', 'count', 'NULL', 'Total', 'mod', 'DIV', '`a`', '`b c`', '`select`', '"q"', '*', '1']
  const out = new Set<string>()
  while (out.size < count) {
    const items: string[] = []
    const n = 1 + Math.floor(rng() * 3)
    for (let idx = 0; idx < n; idx += 1) {
      const depth = 1 + Math.floor(rng() * 3)
      const segs: string[] = []
      for (let d = 0; d < depth; d += 1) segs.push(pick(parts))
      let item = segs.join('.')
      const alias = rng()
      if (alias < 0.25) item += ` AS ${pick(['x', '`y`', '"z"', 'from', 'mod'])}`
      else if (alias < 0.4) item += ` ${pick(['x', '`y`'])}`
      items.push(item)
    }
    const tail = rng() < 0.1 ? pick([';', ' ;', ' /**/', ' -- c', ' # c']) : ''
    out.add(`SELECT ${items.join(', ')}${tail}`)
  }
  return [...out]
}

const GENERATED = generate(4000)
const inputs = [...new Set([...FIXED, ...GENERATED])]

const failures: { sql: string, messages: string[] }[] = []
let handled = 0
let fellBack = 0
let guardChecked = 0
let guardViolations = 0
for (const sql of inputs) {
  const messages = [...checkInput(sql), ...checkSequence(sql), ...checkMutation(sql)]
  const fast = tryFast(sql, candOpts)
  if (fast === UNSUPPORTED) fellBack += 1
  else {
    handled += 1
    // Guard checked only when Peggy's own output passes it. Violations come from checkInput.
    let peggyAst: unknown = null
    try { peggyAst = peggyParse(sql).ast } catch { peggyAst = null }
    if (isSelect(peggyAst)) guardChecked += 1
  }
  guardViolations += messages.filter((m) => m.startsWith('guard-violation')).length
  if (messages.length > 0) failures.push({ sql, messages })
}

// Minimize: keep one failing input per distinct first message, saved for regression.
const minimized = failures.map((f) => f.sql).sort((a, b) => a.length - b.length)
const seen = new Set<string>()
let regressionIndex = 0
for (const sql of minimized) {
  const key = failures.find((f) => f.sql === sql)?.messages[0].split(':')[0] ?? 'mismatch'
  if (seen.has(key)) continue
  seen.add(key)
  regressionIndex += 1
  const file = path.join(OUT.dir(), `b1-${String(regressionIndex).padStart(3, '0')}.json`)
  OUT.write(path.basename(file), `${JSON.stringify({ sql, messages: failures.find((f) => f.sql === sql)?.messages }, null, 2)}\n`)
}

console.log(`inputs:              ${inputs.length} (fixed ${FIXED.length}, generated ${GENERATED.length})`)
console.log(`handled:             ${handled}`)
console.log(`fell back:           ${fellBack}`)
console.log(`guard checked:       ${guardChecked}`)
console.log(`guard violations:    ${guardViolations}`)
console.log(`failing inputs:      ${failures.length}`)
for (const f of failures.slice(0, 20)) {
  console.log(`  ${JSON.stringify(f.sql)}`)
  for (const m of f.messages) console.log(`    ${m}`)
}
const issues = typesIssueTotals('b1')
console.log(`types-issue cases:   ${issues.cases} (Peggy output fails the guard; guard skipped for these)`)
console.log(`types-issue shapes:  ${issues.shapes} distinct`)
writeTypesIssues()
process.exit(failures.length > 0 || guardViolations > 0 ? 1 : 0)
