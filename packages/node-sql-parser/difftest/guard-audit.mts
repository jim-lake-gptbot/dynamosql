// Guard audit for the MySQL release build. Visits the final `inputs` arrays of b1..b24 in
// numeric order, dedupes exact SQL strings (first suite wins), and runs each string through
// the release parser. Each parsed statement is checked with isAST from
// test/types/mysql/types.guard.ts (via eachAst).
//
// Outcomes per distinct SQL string:
//   - rejected: the parser throws a SyntaxError (a parse error).
//   - accepted: the parser returns. A SQL counts as a guard failure once if any of its
//     statements fails isAST.
//   - any other exception is unexpected. The audit stops and exits 2.
//
// Failures are grouped by statement type, path and shape. The generated guards return a
// boolean, so the path is always "(root)" and the shape lists the top-level keys of the
// failing statement. Each group keeps its smallest SQL.
//
// Output: summary table on stdout, full JSON in bench-results/guard-audit.json.
//
// Usage (from the package dir):
//   npm run audit:guards:mysql
//   npm run audit:guards:mysql -- --suite b5                 rerun one suite's inputs
//   npm run audit:guards:mysql -- --sql "SELECT 1"            rerun one SQL string
//   npm run audit:guards:mysql -- --peggy                     also compare with the Peggy-only build
//
// Requires build/mysql.mjs (npm run build:mysql) and, for --peggy,
// bench-results/peggy-build/mysql.mjs (npm run build:mysql:peggy).

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as guards from '../test/types/mysql/types.guard.ts'
import { isAST } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { candidatePath } from '../bench/select.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, '..')
// The release under test. candidatePath() honours VERIFY_CANDIDATE_BUILD and DIFFTEST_CANDIDATE,
// and falls back to build/mysql.mjs.
const RELEASE = candidatePath()
const PEGGY = path.join(PKG, 'bench-results', 'peggy-build', 'mysql.mjs')
const OUT_DIR = path.join(PKG, 'bench-results')
// GUARD_AUDIT_OUT redirects the JSON report. The selftest uses it so it never overwrites the real report.
const OUT = process.env.GUARD_AUDIT_OUT ? path.resolve(process.env.GUARD_AUDIT_OUT) : path.join(OUT_DIR, 'guard-audit.json')
const SUITE_NAMES = Array.from({ length: 24 }, (_, idx) => `b${idx + 1}`)
const PARSE_OPTS = { database: 'MySQL' }

type Args = { suite: string | null, sql: string | null, peggy: boolean }

function parseArgs(argv: string[]): Args {
  const args: Args = { suite: null, sql: null, peggy: false }
  for (let idx = 0; idx < argv.length; idx += 1) {
    const flag = argv[idx]
    if (flag === '--peggy') args.peggy = true
    else if (flag === '--suite' || flag === '--sql') {
      const value = argv[idx + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`)
      if (flag === '--suite') {
        if (!SUITE_NAMES.includes(value)) throw new Error(`--suite must be one of b1..b24, got ${value}`)
        args.suite = value
      } else args.sql = value
      idx += 1
    } else throw new Error(`unknown argument: ${flag}`)
  }
  return args
}

// Returns the Map of distinct SQL -> first suite containing it, in numeric suite order.
async function collectInputs(args: Args): Promise<Map<string, string>> {
  const seen = new Map<string, string>()
  const names = args.suite ? [args.suite] : SUITE_NAMES
  for (const name of names) {
    const mod = (await import(pathToFileURL(path.join(HERE, `${name}.mts`)).href)) as { inputs?: unknown }
    if (!Array.isArray(mod.inputs) || !mod.inputs.every((sql) => typeof sql === 'string')) {
      throw new Error(`${name}.mts does not export a string[] named inputs`)
    }
    for (const sql of mod.inputs as string[]) {
      if (!seen.has(sql)) seen.set(sql, name)
    }
  }
  if (args.sql !== null) {
    const only = new Map<string, string>()
    if (seen.has(args.sql)) only.set(args.sql, seen.get(args.sql) as string)
    else only.set(args.sql, args.suite ?? 'cli')
    return only
  }
  return seen
}

// rejected-syntax: the parser raised a SyntaxError (Peggy's error for an input it cannot match).
// rejected-grammar: the parser threw a plain Error from a grammar action, such as
// "invalid column clause with select statement". Both builds throw the same error for these.
// Both count as parse rejections. Runtime errors (TypeError, ReferenceError, RangeError) and
// non-Error values are unexpected exceptions.
export type Outcome =
  | { status: 'accepted', ast: unknown }
  | { status: 'rejected-syntax', message: string }
  | { status: 'rejected-grammar', message: string }

const RUNTIME_ERRORS = new Set(['TypeError', 'ReferenceError', 'RangeError'])

// Runs one SQL. Returns the outcome, or throws for an unexpected exception.
export function run(parser: { astify: (sql: string, opts: unknown) => unknown }, sql: string): Outcome {
  try {
    return { status: 'accepted', ast: parser.astify(sql, PARSE_OPTS) }
  } catch (err) {
    if (!(err instanceof Error) || RUNTIME_ERRORS.has(err.name)) throw err
    if (err.name === 'SyntaxError') return { status: 'rejected-syntax', message: err.message }
    return { status: 'rejected-grammar', message: err.message }
  }
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

// Top-level key summary of a statement, for example "{columns:array,distinct:null,type:string}".
function shapeOf(node: unknown): string {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return describeValue(node)
  const obj = node as Record<string, unknown>
  const parts = Object.keys(obj).sort().map((key) => `${key}:${describeValue(obj[key])}`)
  return `{${parts.join(',')}}`
}

function statementType(node: unknown): string {
  if (node !== null && typeof node === 'object' && typeof (node as { type?: unknown }).type === 'string') {
    return (node as { type: string }).type
  }
  return describeValue(node)
}

type Failure = { sql: string, suite: string, statementType: string, path: string, shape: string }
type Group = { statementType: string, path: string, shape: string, count: number, minimalSql: string, peggy?: { status: string, identical: boolean } }

type Guard = (obj: unknown) => boolean

// Exported guards by normalized name: "isInsert_Replace" -> "insertreplace".
const GUARDS = new Map<string, Guard>()
for (const [name, value] of Object.entries(guards)) {
  if (typeof value === 'function' && name.startsWith('is')) {
    GUARDS.set(name.slice(2).replace(/_/g, '').toLowerCase(), value as Guard)
  }
}
// Discriminator values whose guard name differs from the type string.
const TYPE_ALIASES: Record<string, string> = { insert: 'insertreplace', replace: 'insertreplace' }

// The per-node guard for an object with a string `type` discriminator, or null when none exists.
function guardFor(node: object): Guard | null {
  const t = (node as { type?: unknown }).type
  if (typeof t !== 'string') return null
  const key = t.replace(/_/g, '').toLowerCase()
  return GUARDS.get(TYPE_ALIASES[key] ?? key) ?? null
}

type Located = { path: string, node: object }

// Finds the deepest node whose own guard fails while every guarded child passes. Children are
// searched before the node itself, in key order, so the result is deterministic. Returns null
// when no node below `node` (inclusive) is located.
function locate(node: object, path: string): Located | null {
  const entries: [string, unknown][] = Array.isArray(node)
    ? node.map((value, idx): [string, unknown] => [`[${idx}]`, value])
    : Object.keys(node).sort().map((key): [string, unknown] => [key, (node as Record<string, unknown>)[key]])
  for (const [seg, value] of entries) {
    if (value === null || typeof value !== 'object') continue
    const childPath = Array.isArray(node) ? `${path}${seg}` : (path ? `${path}.${seg}` : seg)
    const hit = locate(value, childPath)
    if (hit) return hit
  }
  if (Array.isArray(node)) return null
  const guard = guardFor(node)
  if (guard && !guard(node)) {
    // No child is at fault. Look for a direct property whose replacement with null makes this
    // node pass. Keys are tried in sorted order, and the first match is reported.
    const keys = Object.keys(node).sort()
    for (const key of keys) {
      const probe = { ...(node as Record<string, unknown>), [key]: null }
      if (guard(probe)) return { path: path ? `${path}.${key}` : key, node }
    }
    return { path: path || '(root)', node }
  }
  return null
}

// Returns the first failing statement of a SQL, or null when every statement passes isAST.
export function firstGuardFailure(ast: unknown): { statementType: string, path: string, shape: string } | null {
  for (const stmt of eachAst(ast)) {
    if (isAST(stmt)) continue
    const hit = stmt !== null && typeof stmt === 'object' ? locate(stmt, '') : null
    const failing = hit ? hit.node : stmt
    return {
      statementType: statementType(stmt),
      path: hit ? hit.path : '(root)',
      shape: shapeOf(failing),
    }
  }
  return null
}

function groupKey(f: { statementType: string, path: string, shape: string }): string {
  return `${f.statementType}\u0000${f.path}\u0000${f.shape}`
}

function smaller(a: string, b: string): boolean {
  return a.length !== b.length ? a.length < b.length : a < b
}

function pad(value: string | number, width: number): string {
  return String(value).padEnd(width)
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  if (!fs.existsSync(RELEASE)) throw new Error(`missing ${RELEASE}; run npm run build:mysql`)
  if (args.peggy && !fs.existsSync(PEGGY)) throw new Error(`missing ${PEGGY}; run npm run build:mysql:peggy`)

  const inputs = await collectInputs(args)
  const releaseMod = (await import(pathToFileURL(RELEASE).href)) as { Parser: new () => { astify: (sql: string, opts: unknown) => unknown } }
  const release = new releaseMod.Parser()
  const peggyParser = args.peggy
    ? new ((await import(pathToFileURL(PEGGY).href)) as { Parser: new () => { astify: (sql: string, opts: unknown) => unknown } }).Parser()
    : null

  let accepted = 0
  let rejected = 0
  let rejectedSyntax = 0
  let rejectedGrammar = 0
  const failures: Failure[] = []
  for (const [sql, suite] of inputs) {
    let outcome: Outcome
    try {
      outcome = run(release, sql)
    } catch (err) {
      const message = err instanceof Error ? err.stack ?? err.message : String(err)
      console.error(`unexpected exception from release parser\n  sql: ${JSON.stringify(sql)}\n  suite: ${suite}\n${message}`)
      return 2
    }
    if (outcome.status !== 'accepted') {
      rejected += 1
      if (outcome.status === 'rejected-syntax') rejectedSyntax += 1
      else rejectedGrammar += 1
      continue
    }
    accepted += 1
    const bad = firstGuardFailure(outcome.ast)
    if (bad) failures.push({ sql, suite, statementType: bad.statementType, path: bad.path, shape: bad.shape })
  }

  const groupMap = new Map<string, Group>()
  for (const f of failures) {
    const key = groupKey(f)
    const existing = groupMap.get(key)
    if (existing) {
      existing.count += 1
      if (smaller(f.sql, existing.minimalSql)) existing.minimalSql = f.sql
    } else {
      groupMap.set(key, { statementType: f.statementType, path: f.path, shape: f.shape, count: 1, minimalSql: f.sql })
    }
  }
  const groups = [...groupMap.values()].sort((a, b) => b.count - a.count || (a.statementType + a.shape < b.statementType + b.shape ? -1 : 1))

  if (peggyParser) {
    for (const group of groups) {
      let peggyOutcome: Outcome
      try {
        peggyOutcome = run(peggyParser, group.minimalSql)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new Error(`Peggy build threw an unexpected exception for ${JSON.stringify(group.minimalSql)}: ${message}`)
      }
      const releaseOutcome = run(release, group.minimalSql)
      const identical = JSON.stringify(releaseOutcome) === JSON.stringify(peggyOutcome)
      group.peggy = { status: peggyOutcome.status, identical }
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    filter: { suite: args.suite, sql: args.sql, peggy: args.peggy },
    totals: {
      distinctInputs: inputs.size,
      accepted,
      rejected,
      rejectedSyntax,
      rejectedGrammar,
      acceptedWithFailingGuard: failures.length,
      groups: groups.length,
    },
    groups,
    failures,
  }
  fs.mkdirSync(OUT_DIR, { recursive: true })
  fs.writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`)

  console.log(`distinct inputs:            ${inputs.size}`)
  console.log(`accepted:                   ${accepted}`)
  console.log(`rejected:                   ${rejected} (syntax ${rejectedSyntax}, grammar ${rejectedGrammar})`)
  console.log(`accepted, failing guard:    ${failures.length}`)
  console.log(`groups:                     ${groups.length}`)
  console.log(`json:                       ${OUT}`)
  if (groups.length > 0) {
    const cols = args.peggy ? ['count', 'statement', 'path', 'shape', 'peggy', 'minimal SQL'] : ['count', 'statement', 'path', 'shape', 'minimal SQL']
    console.log(cols.join('  '))
    for (const g of groups.slice(0, 30)) {
      const row = [pad(g.count, 5), pad(g.statementType, 12), pad(g.path, 8), pad(g.shape, 60)]
      if (g.peggy) row.push(pad(g.peggy.identical ? 'identical' : 'differs', 10))
      row.push(JSON.stringify(g.minimalSql))
      console.log(row.join('  '))
    }
  }
  if (failures.length > 0) {
    const first = groups[0]
    console.error(`\n${failures.length} SQL string(s) have a guard failure in ${groups.length} group(s).`)
    console.error(`Rerun one group's smallest SQL: npm run audit:guards:mysql -- --sql ${JSON.stringify(first.minimalSql)}`)
    console.error(`Rerun a suite: npm run audit:guards:mysql -- --suite ${failures.find((f) => f.sql === first.minimalSql)?.suite}`)
    return 1
  }
  return 0
}

// Run main only as the entry script, so an import (difftest/guard-audit-selftest.mts) has no side effects.
const isEntry = process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
if (isEntry) process.exitCode = await main()
