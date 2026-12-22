// Route and ownership checks shared by bench/hint-placements.mts and bench/hint-overhead.mts.
//
// A route is decided only by the default production build: `fast` when the call completes with
// MYSQL_FAST_ONLY_TRAP=1, `peggy` when it throws FastOnlyTrap, and `error` for any other exception.
// Trap use stays out of timing. Ownership is checked on the owner paths from the standalone Peggy
// build, which is the reference for where each hint belongs.

import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import type { HintPair } from './hint-fixtures.mts'
import { checkGuards } from './corpus-guards.mts'

export const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const OPTS = { database: 'MySQL' }
export const TRAP = 'MYSQL_FAST_ONLY_TRAP'
export type Api = 'astify' | 'parse'
export const APIS: Api[] = ['astify', 'parse']
export type Route = 'fast' | 'peggy' | 'error'

export interface ApiParser {
  astify(sql: string, opts: object): unknown
  parse(sql: string, opts: object): { ast: unknown; tableList: string[]; columnList: string[] }
  sqlify(ast: unknown, opts: object): string
}

export interface Owner {
  path: string
  hints: unknown
}

const require = createRequire(import.meta.url)

// Loads a build. .mjs bundles are imported, .js bundles are required.
export async function loadBuild(file: string): Promise<ApiParser> {
  const abs = path.resolve(file)
  if (!existsSync(abs)) throw new Error(`missing build: ${abs}`)
  const mod = abs.endsWith('.mjs') ? await import(pathToFileURL(abs).href) : require(abs)
  return new mod.Parser() as ApiParser
}

export function requireFile(file: string, what: string): string {
  const abs = path.resolve(file)
  if (!existsSync(abs)) throw new Error(`${what} not found at ${abs}`)
  return abs
}

export function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export const msg = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0] : String(e))

function call(p: ApiParser, api: Api, sql: string): unknown {
  return api === 'astify' ? p.astify(sql, OPTS) : p.parse(sql, OPTS).ast
}

// Runs one call with the fast-only trap on. The trap is set only for this call.
export function routeOf(p: ApiParser, api: Api, sql: string): { route: Route; message?: string } {
  process.env[TRAP] = '1'
  try {
    call(p, api, sql)
    return { route: 'fast' }
  } catch (e) {
    if (e instanceof Error && e.name === 'FastOnlyTrap') return { route: 'peggy' }
    return { route: 'error', message: msg(e) }
  } finally {
    delete process.env[TRAP]
  }
}

// The statement node. A single statement comes back as an object, and a one-element list is unwrapped.
export function rootOf(value: unknown): unknown {
  return Array.isArray(value) && value.length === 1 ? value[0] : value
}

// Every node that owns an own optimizer_hints property, sorted by path.
export function hintOwners(value: unknown, at = ''): Owner[] {
  const out: Owner[] = []
  const walk = (v: unknown, p: string): void => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, p ? `${p}.${i}` : String(i)))
    } else if (v !== null && typeof v === 'object') {
      const rec = v as Record<string, unknown>
      if (Object.prototype.hasOwnProperty.call(rec, 'optimizer_hints')) out.push({ path: p, hints: rec.optimizer_hints })
      for (const [k, x] of Object.entries(rec)) if (k !== 'optimizer_hints') walk(x, p ? `${p}.${k}` : k)
    }
  }
  walk(value, at)
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function nodeAt(root: unknown, p: string): unknown {
  let cur: unknown = root
  if (p !== '') for (const k of p.split('.')) cur = (cur as Record<string, unknown> | undefined)?.[k]
  return cur
}

// Owners of the statement as the Peggy reference sees them. The reference is independent of the fast
// parser, so a mismatch means the fast parser placed the hint differently.
export function referenceOwners(ref: ApiParser, sql: string): Owner[] {
  return hintOwners(rootOf(ref.astify(sql, OPTS)))
}

export interface Meta {
  tableList: string[]
  columnList: string[]
}

export const metaOf = (r: Meta): Meta => ({ tableList: r.tableList, columnList: r.columnList })

// One Peggy parse per case: owners, metadata and the AST come from the same call.
export interface RefParse extends Meta {
  owners: Owner[]
  ast: unknown
}

export function referenceParse(ref: ApiParser, sql: string): RefParse {
  const r = ref.parse(sql, OPTS)
  return { owners: hintOwners(rootOf(r.ast)), tableList: r.tableList, columnList: r.columnList, ast: r.ast }
}

// Public guard check through the shared helper (bench/corpus-guards.mts). `full` is the whole result of
// astify() or parse(). parse() must pass the table/column wrapper guard as well as each statement.
export function guardProblems(api: Api, full: unknown, label: string): string[] {
  const { count, failures } = checkGuards(api, full)
  if (failures.length === 0) return []
  return failures.map((f) => `${label}: ${f.kind}${f.index !== undefined ? ` at statement ${f.index}` : ''} of ${count}`)
}

// Compares the owners in an AST against the reference and against the explicit expectations of the pair.
// Returns a list of problems. An empty list means the owners, their hints and the absence of any other
// hint-carrying node all match.
export function ownerProblems(ast: unknown, expected: Owner[], pair: HintPair): string[] {
  const problems: string[] = []
  const got = hintOwners(rootOf(ast))
  if (!isDeepStrictEqual(got, expected)) {
    problems.push(`owners ${JSON.stringify(got)} expected ${JSON.stringify(expected)}`)
  }
  const explicit = pair.owners ?? []
  for (const o of explicit) {
    if (o.path === undefined) {
      if (!got.some((g) => isDeepStrictEqual(g.hints, o.hints))) problems.push(`no owner with ${JSON.stringify(o.hints)}`)
      continue
    }
    const node = nodeAt(rootOf(ast), o.path) as { optimizer_hints?: unknown } | undefined
    if (!isDeepStrictEqual(node?.optimizer_hints, o.hints)) {
      problems.push(`path "${o.path}" hints ${JSON.stringify(node?.optimizer_hints)} expected ${JSON.stringify(o.hints)}`)
    }
  }
  if (pair.kind === 'generated' && pair.owners) {
    if (got.length !== 1) problems.push(`generated pair has ${got.length} owners, expected 1`)
  }
  return problems
}

// Round-trip helper: sqlify, astify, sqlify. Returns the first text and whether a second pass repeats it.
export function serialize(p: ApiParser, ast: unknown): { text: string; stable: boolean } {
  const text = p.sqlify(ast, OPTS)
  const again = p.sqlify(p.astify(text, OPTS), OPTS)
  return { text, stable: again === text }
}
