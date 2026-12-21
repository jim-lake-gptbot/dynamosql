// Hint placement sweep over the MySQL statement fixtures.
//
// For each statement in test/types/mysql/*.sql that starts with select, update, insert, replace or
// delete, the hinted form inserts " /*+ QB_NAME(q_test) */" right after the leading keyword. Each
// case runs on the release build through astify and parse:
//   (a) route of the plain and hinted SQL, from the MYSQL_FAST_ONLY_TRAP fast-only check
//   (b) hinted SQL without the trap: the owner statement has optimizer_hints deep-equal to
//       [{ name: 'QB_NAME', args: 'q_test' }], and no other node has optimizer_hints
//   (c) round trip: sqlify the hinted AST, astify again, and the owner still has the hint
//   (d) parse().tableList and columnList equal those of the plain statement
//
// Round-trip loss counts as a failure only when the plain statement is stable under
// astify, sqlify, astify, sqlify. Unstable plain statements are pre-existing failures.
//
// Run from the package directory: node --import tsx bench/hint-placements.mts
// Writes bench-results/hint-placements.json and exits 1 on fast-to-peggy, hint missing, metadata
// diff, or a hinted round-trip loss where the plain statement is stable.

import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { FIXTURE_DIR, splitFixture } from './fixture-manifest.mjs'

const require = createRequire(import.meta.url)
const { Parser } = require('../build/mysql.js') as { Parser: new () => ApiParser }

interface ApiParser {
  astify(sql: string, opts: { database: string }): unknown
  parse(sql: string): { ast: unknown; tableList: unknown; columnList: unknown }
  sqlify(ast: unknown, opts: { database: string }): string
}

const parser = new Parser()
const OPTS = { database: 'MySQL' }
const TRAP = 'MYSQL_FAST_ONLY_TRAP'
const HINT = ' /*+ QB_NAME(q_test) */'
const WANT = [{ name: 'QB_NAME', args: 'q_test' }]
const STATEMENT = /^\s*(select|update|insert|replace|delete)\b/i
const LEADING = /^(\s*(?:select|update|insert|replace|delete))\b/i
const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url))
const OUT_PATH = path.join(BENCH_DIR, '..', 'bench-results', 'hint-placements.json')

type Api = 'astify' | 'parse'
type Route = 'fast' | 'peggy' | 'error'
const API_NAMES: Api[] = ['astify', 'parse']

function astOf(api: Api, sql: string): unknown {
  return api === 'astify' ? parser.astify(sql, OPTS) : parser.parse(sql).ast
}

function route(fn: () => unknown): Route {
  process.env[TRAP] = '1'
  try {
    fn()
    return 'fast'
  } catch (e) {
    return e instanceof Error && e.name === 'FastOnlyTrap' ? 'peggy' : 'error'
  } finally {
    delete process.env[TRAP]
  }
}

function ownerOf(ast: unknown): Record<string, unknown> | undefined {
  let node: unknown = Array.isArray(ast) ? ast[0] : ast
  if (node !== null && typeof node === 'object' && (node as Record<string, unknown>).type === 'explain') {
    node = (node as Record<string, unknown>).expr
  }
  return node !== null && typeof node === 'object' ? (node as Record<string, unknown>) : undefined
}

function countHintKeys(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + countHintKeys(v), 0)
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    let n = Object.prototype.hasOwnProperty.call(rec, 'optimizer_hints') ? 1 : 0
    for (const [k, v] of Object.entries(rec)) if (k !== 'optimizer_hints') n += countHintKeys(v)
    return n
  }
  return 0
}

// The owner must carry exactly the new hint. Fixtures that already hold hints keep those hints on
// other nodes, so the expected total is the plain count, plus one when the owner had no hint.
function hintOnOwnerOnly(ast: unknown, expectedTotal: number): string | undefined {
  const owner = ownerOf(ast)
  if (!owner) return 'no owner node'
  try {
    assert.deepStrictEqual(owner.optimizer_hints, WANT)
  } catch {
    return `owner optimizer_hints is ${JSON.stringify(owner.optimizer_hints)}`
  }
  const total = countHintKeys(ast)
  if (total !== expectedTotal) return `${total} nodes have optimizer_hints, expected ${expectedTotal}`
  return undefined
}

function expectedHintTotal(plainAst: unknown): number {
  const owner = ownerOf(plainAst)
  const ownerHasHint = owner !== undefined && Object.prototype.hasOwnProperty.call(owner, 'optimizer_hints')
  return countHintKeys(plainAst) + (ownerHasHint ? 0 : 1)
}

function roundTripStable(ast: unknown): boolean {
  const first = parser.sqlify(ast, OPTS)
  const second = parser.sqlify(parser.astify(first, OPTS), OPTS)
  return first === second
}

interface Bucket {
  plainFastHintedFast: number
  fastToPeggy: string[]
  plainPeggy: number
  plainError: string[]
  hintMissing: { id: string; detail: string }[]
  roundTripLostStablePlain: { id: string; detail: string }[]
  roundTripLostUnstablePlain: string[]
  metadataDiff: { id: string; detail: string }[]
  errors: { id: string; detail: string }[]
}

const newBucket = (): Bucket => ({
  plainFastHintedFast: 0,
  fastToPeggy: [],
  plainPeggy: 0,
  plainError: [],
  hintMissing: [],
  roundTripLostStablePlain: [],
  roundTripLostUnstablePlain: [],
  metadataDiff: [],
  errors: [],
})

const msg = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0] : String(e))

const started = Date.now()
const files = readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.sql')).sort()
const buckets: Record<Api, Bucket> = { astify: newBucket(), parse: newBucket() }
let total = 0

for (const file of files) {
  const content = readFileSync(path.join(FIXTURE_DIR, file), 'utf8')
  splitFixture(content).forEach((sql, index) => {
    if (!STATEMENT.test(sql)) return
    total++
    const id = `${file}#${index + 1}`
    const hinted = sql.replace(LEADING, (_m, keyword: string) => keyword + HINT)

    for (const api of API_NAMES) {
      const b = buckets[api]
      const plainRoute = route(() => astOf(api, sql))
      const hintedRoute = route(() => astOf(api, hinted))
      if (plainRoute === 'error') {
        b.plainError.push(id)
        continue
      }
      if (plainRoute === 'peggy') b.plainPeggy++
      if (plainRoute === 'fast' && hintedRoute === 'fast') b.plainFastHintedFast++
      if (plainRoute === 'fast' && hintedRoute === 'peggy') b.fastToPeggy.push(id)
      if (hintedRoute === 'error') b.errors.push({ id, detail: 'hinted SQL throws on the fast-only route' })

      let plainAst: unknown
      try {
        plainAst = astOf(api, sql)
      } catch (e) {
        b.plainError.push(id)
        continue
      }

      // (b) hinted without trap
      let hintedAst: unknown
      const expected = expectedHintTotal(plainAst)
      try {
        hintedAst = astOf(api, hinted)
        const problem = hintOnOwnerOnly(hintedAst, expected)
        if (problem) b.hintMissing.push({ id, detail: problem })
      } catch (e) {
        b.hintMissing.push({ id, detail: msg(e) })
        b.errors.push({ id, detail: msg(e) })
        continue
      }

      // (c) round trip of the hinted AST
      const plainStable = (() => {
        try {
          return roundTripStable(plainAst)
        } catch {
          return false
        }
      })()
      try {
        const again = parser.astify(parser.sqlify(hintedAst, OPTS), OPTS)
        const problem = hintOnOwnerOnly(again, expected)
        if (problem) {
          const entry = { id, detail: problem }
          if (plainStable) b.roundTripLostStablePlain.push(entry)
          else b.roundTripLostUnstablePlain.push(id)
        }
      } catch (e) {
        const entry = { id, detail: msg(e) }
        if (plainStable) b.roundTripLostStablePlain.push(entry)
        else b.roundTripLostUnstablePlain.push(id)
      }

      // (d) metadata from parse()
      try {
        const p = parser.parse(sql)
        const h = parser.parse(hinted)
        assert.deepStrictEqual(h.tableList, p.tableList)
        assert.deepStrictEqual(h.columnList, p.columnList)
      } catch (e) {
        b.metadataDiff.push({ id, detail: msg(e) })
      }
    }
  })
}

const ms = Date.now() - started
const exitFail = API_NAMES.some((api) => {
  const b = buckets[api]
  return b.fastToPeggy.length > 0 || b.hintMissing.length > 0 || b.metadataDiff.length > 0 || b.roundTripLostStablePlain.length > 0
})

const report = {
  total,
  fixtureFiles: files.length,
  elapsedMs: ms,
  apis: Object.fromEntries(
    API_NAMES.map((api) => {
      const b = buckets[api]
      return [
        api,
        {
          plainFastHintedFast: b.plainFastHintedFast,
          fastToPeggy: b.fastToPeggy,
          plainPeggy: b.plainPeggy,
          plainError: b.plainError,
          hintMissing: b.hintMissing.length,
          roundTripLostPlainStable: b.roundTripLostStablePlain.length,
          roundTripLostPlainUnstable: b.roundTripLostUnstablePlain.length,
          metadataDiff: b.metadataDiff.length,
          errors: b.errors.length,
          failures: {
            hintMissing: b.hintMissing,
            roundTripLostPlainStable: b.roundTripLostStablePlain,
            roundTripLostPlainUnstable: b.roundTripLostUnstablePlain,
            metadataDiff: b.metadataDiff,
            errors: b.errors,
          },
        },
      ]
    }),
  ),
  exitFail,
}

mkdirSync(path.dirname(OUT_PATH), { recursive: true })
writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + '\n')

console.log(`cases: ${total} (fixture files: ${files.length}), elapsed ${ms} ms`)
for (const api of API_NAMES) {
  const r = report.apis[api]
  console.log(`[${api}]`)
  console.log(`  plain fast -> hinted fast: ${r.plainFastHintedFast}`)
  console.log(`  plain fast -> hinted peggy: ${r.fastToPeggy.length}${r.fastToPeggy.length ? ' ' + r.fastToPeggy.join(', ') : ''}`)
  console.log(`  plain peggy: ${r.plainPeggy}`)
  console.log(`  plain error: ${r.plainError.length}`)
  console.log(`  hint missing: ${r.hintMissing}`)
  console.log(`  round-trip lost, plain stable (fails exit): ${r.roundTripLostPlainStable}`)
  console.log(`  round-trip lost, plain unstable (pre-existing): ${r.roundTripLostPlainUnstable}`)
  console.log(`  metadata diff: ${r.metadataDiff}`)
  console.log(`  errors: ${r.errors}`)
}
console.log(`exit: ${exitFail ? 1 : 0}`)
process.exitCode = exitFail ? 1 : 0
