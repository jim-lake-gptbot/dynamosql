// Runs every manifest occurrence through the MySQL build under default options and checks each
// successful result with the generated guards (isAST, isTableColumnAst).
//
// Checks, per successful call:
//   astify result: isAST on each statement (array elements, or the single value).
//   parse result:  isTableColumnAst on the envelope { tableList, columnList, ast }, then isAST on each
//                  statement in ast, and the nested-list rule: a wrapper with a columnList or tableList key
//                  is accepted only when the key is a string array, never a bare undefined value.
//
// Usage (from the package directory): node --import tsx difftest/corpus-guards.mts
// Exits 1 when any successful call fails a guard. Mismatch examples go to bench-results/mismatches
// through mismatchWriter. Stdout shows counts and the first 10 failures.

import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCorpusManifest } from '../bench/manifest.mjs'
import { familyOf } from '../bench/corpus.mjs'
import { mismatchWriter } from './mismatch-output.mts'
import { isAST, isTableColumnAst } from '../test/types/mysql/types.guard.ts'
import { CANDIDATE_BUILD } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const { Parser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => {
    astify(sql: string, opts?: unknown): unknown
    parse(sql: string, opts?: unknown): unknown
  }
}

const SHOW = 10
const OPTS = undefined

interface Failure {
  id: string
  route: string
  api: 'astify' | 'parse'
  path: string
  sql: string
}

const parser = new Parser()
const manifest = buildCorpusManifest()
const writer = mismatchWriter('corpus-guards')
const failures: Failure[] = []
const counts = { inputs: 0, astifyOk: 0, parseOk: 0, astifyFail: 0, parseFail: 0 }
const failingIds = new Set<string>()
const byRoute = new Map<string, Set<string>>()

function recordFailure(f: Failure): void {
  failures.push(f)
  failingIds.add(f.id)
  const ids = byRoute.get(f.route) ?? new Set<string>()
  ids.add(f.id)
  byRoute.set(f.route, ids)
  writer.write(`${f.route.replace(/[^A-Za-z0-9_.-]/g, '_')}-${String(failures.length).padStart(5, '0')}.json`, `${JSON.stringify(f, null, 2)}\n`)
}

function checkStatements(value: unknown, at: string): string[] {
  const bad: string[] = []
  if (Array.isArray(value)) {
    value.forEach((stmt, i) => {
      if (!isAST(stmt)) bad.push(`${at}[${i}]`)
    })
  } else if (!isAST(value)) {
    bad.push(at)
  }
  return bad
}

function checkListKeys(envelope: Record<string, unknown>, at: string): string[] {
  const bad: string[] = []
  for (const key of ['tableList', 'columnList'] as const) {
    if (key in envelope && envelope[key] !== undefined && !Array.isArray(envelope[key])) bad.push(`${at}.${key}`)
  }
  return bad
}

for (const input of manifest.inputs) {
  counts.inputs += 1
  const { id, sql } = input
  const route = familyOf(id.slice(0, id.indexOf('#')))

  let astifyResult: unknown
  try {
    astifyResult = parser.astify(sql, OPTS)
    counts.astifyOk += 1
  } catch {
    counts.astifyFail += 1
    astifyResult = undefined
  }
  if (astifyResult !== undefined) {
    const bad = checkStatements(astifyResult, 'astify')
    for (const p of bad) recordFailure({ id, route, api: 'astify', path: p, sql })
  }

  let parseResult: unknown
  try {
    parseResult = parser.parse(sql, OPTS)
    counts.parseOk += 1
  } catch {
    counts.parseFail += 1
    parseResult = undefined
  }
  if (parseResult !== undefined) {
    if (!isTableColumnAst(parseResult)) {
      recordFailure({ id, route, api: 'parse', path: 'envelope', sql })
    }
    const env = parseResult as Record<string, unknown>
    for (const p of checkListKeys(env, 'envelope')) recordFailure({ id, route, api: 'parse', path: p, sql })
    for (const p of checkStatements(env.ast, 'envelope.ast')) recordFailure({ id, route, api: 'parse', path: p, sql })
  }
}

const routes = [...byRoute.entries()].map(([route, ids]) => [route, ids.size] as const).sort((a, b) => b[1] - a[1])
console.log(`inputs: ${counts.inputs}`)
console.log(`astify ok: ${counts.astifyOk}, rejected: ${counts.astifyFail}`)
console.log(`parse ok: ${counts.parseOk}, rejected: ${counts.parseFail}`)
console.log(`calls with a guard failure: ${failingIds.size} (${failures.length} failing paths) across ${routes.length} routes`)
for (const [route, n] of routes) console.log(`  ${route}: ${n} calls`)
for (const f of failures.slice(0, SHOW)) {
  console.log(`  ${f.id} ${f.api} ${f.path} :: ${f.sql.slice(0, 160).replace(/\s+/g, ' ')}`)
}
if (failures.length > 0) {
  const listFile = path.resolve(HERE, '..', 'bench-results', 'corpus-guards-failing-ids.txt')
  writeFileSync(listFile, `${[...failingIds].sort().join('\n')}\n`)
  console.log(`failing IDs listed in ${listFile}`)
  console.log(`examples written to ${writer.dir()}`)
  process.exit(1)
}
console.log('all successful results pass the guards')
