// Parity for parenthesized UNION chains in the fast parser (parseParenUnion in src/mysql-fast/select.ts).
// The candidate build is compared with the reference bench/reference/mysql.mjs for parse and astify, with and
// without includeLocations. Thrown errors are compared by message. The targets are the UNION
// occurrences in the fallback classes whose route is peggy in batch6-routes, and the paren forms
// among them. A counted copy of the candidate bundle must show a fast astify hit, and no Peggy call,
// for a parenthesized two-branch UNION.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { candidatePath } from '../bench/select.mjs'
import { loadReference, loadRelease } from '../bench/select.mjs'

const Peggy = await loadReference()
const Candidate = await loadRelease()

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

// Tracked inputs: bench/regressions/union-subquery.json (statements frozen from the ignored reports).
const REGRESSIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'regressions')
const targetSql = (JSON.parse(readFileSync(path.join(REGRESSIONS, 'union-subquery.json'), 'utf8')) as { statements: string[] }).statements
assert.equal(targetSql.length, 20, 'expected 20 peggy-route UNION targets')

const VARIANTS = [
  '(SELECT 1 AS a) UNION (SELECT 2)',
  '(SELECT 1 AS a) UNION ALL (SELECT 1)',
  '(SELECT 1 AS a) UNION DISTINCT (SELECT 2)',
  '(SELECT 1 AS a) UNION (SELECT 2) ORDER BY 1 DESC LIMIT 1',
  '(SELECT 1 AS a ORDER BY a LIMIT 1) UNION ALL (SELECT 2)',
  '(SELECT 1 AS a) UNION ALL (SELECT 1) ORDER BY a DESC',
  '(SELECT id FROM ua ORDER BY id LIMIT 3) UNION (SELECT id FROM ub ORDER BY id DESC LIMIT 2)',
  '(SELECT id FROM ua WHERE v IS NOT NULL ORDER BY id LIMIT 2) UNION (SELECT id FROM ub) ORDER BY id',
  '(SELECT a.id FROM ua a) UNION (SELECT b.id FROM ub b)',
  '(SELECT id FROM ua) UNION (SELECT id FROM ub) ORDER BY id LIMIT 1, 2',
  '(SELECT id FROM ua) UNION (SELECT id FROM ub) LIMIT 2 OFFSET 1',
  '(SELECT id FROM ua) UNION (SELECT id FROM ub) ORDER BY id, id DESC',
]

// Malformed neighbours and invalid final tokens: each must decline to Peggy and match its outcome.
const MALFORMED = [
  '(SELECT 1) UNION (SELECT 2) garbage',
  '(SELECT 1) UNION (SELECT 2) ORDER BY',
  '(SELECT 1) UNION (SELECT 2) LIMIT',
  '(SELECT 1) UNION (SELECT 2) ORDER BY 1 LIMIT 1 ORDER BY 1',
  '(SELECT 1) UNION SELECT 2',
  '(SELECT 1) UNION (SELECT 2',
  '(SELECT 1 UNION (SELECT 2)',
  '(SELECT 1) (SELECT 2)',
  '(SELECT 1) UNION (SELECT 2) UNION (SELECT 3)',
]

// Generated combinations: the two branches, the set operator, and the trailing clause are chosen in a
// fixed order. The first 100 that differ are checked.
const BRANCHES = ['(SELECT id FROM ua ORDER BY id LIMIT 2)', '(SELECT id FROM ub)', '(SELECT 1 AS x)', '(SELECT id FROM ua WHERE id > 1)']
const OPS = ['UNION', 'UNION ALL', 'UNION DISTINCT']
const TAILS = ['', ' ORDER BY 1', ' LIMIT 1', ' ORDER BY 1 DESC LIMIT 2', ' garbage', ' ORDER BY']
const GENERATED: string[] = []
for (const left of BRANCHES) for (const right of BRANCHES) for (const op of OPS) for (const tail of TAILS) {
  GENERATED.push(`${left} ${op} ${right}${tail}`)
}
const generated = GENERATED.slice(0, 100)
assert.equal(generated.length, 100, 'expected 100 generated statements')

const ALL = [...new Set([...targetSql, ...VARIANTS, ...MALFORMED, ...generated])]
const OPTIONS: Array<{ database: string, includeLocations?: boolean }> = [
  { database: 'MySQL' },
  { database: 'MySQL', includeLocations: true },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, message: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, name: (e as Error).name, message: String((e as Error).message) }
  }
}

const peggy = new (Peggy as unknown as new () => ParserLike)()
const candidate = new (Candidate as unknown as new () => ParserLike)()
let checks = 0
for (const sql of ALL) {
  for (const opt of OPTIONS) {
    for (const api of ['parse', 'astify'] as const) {
      const cand = outcome(() => candidate[api](sql, opt))
      const ref = outcome(() => peggy[api](sql, opt))
      const label = `${api} ${JSON.stringify(opt)} ${sql}`
      if (cand.ok && ref.ok) {
        assert.equal(
          JSON.stringify(cand.value),
          JSON.stringify(ref.value),
          `output differs from Peggy: ${label}`,
        )
      } else {
        assert.equal(cand.ok, ref.ok, `accept/reject differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.message, ref.ok ? '' : ref.message, `error differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.name, ref.ok ? '' : ref.name, `error class differs: ${label}`)
      }
      checks += 1
    }
  }
}

// Route check: a counted copy of the candidate bundle records the route for a parenthesized
// two-branch UNION. The input does not start with SELECT, so astOnly sends it through the prepared route. That
// call must give a fast hit, and Peggy must not run.
const bundle = readFileSync(candidatePath(), 'utf8')
const FAST_CALL = '      const fast = finishPrepared(prepared, void 0, false);\n      if (fast !== UNSUPPORTED) return fast.ast;'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);\n  return result && result.ast;'
assert.equal(bundle.split(FAST_CALL).length - 1, 1, 'one astOnly fast call expected')
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
const dir = mkdtempSync(path.join(os.tmpdir(), 'union-subquery-'))
const file = path.join(dir, 'union-subquery-counted.mjs')
writeFileSync(file, bundle
  .replace(FAST_CALL, `      const fast = finishPrepared(prepared, void 0, false);\n      globalThis.__us?.(fast !== UNSUPPORTED ? 'paren-union-fast' : 'paren-union-unsupported');\n      if (fast !== UNSUPPORTED) return fast.ast;`)
  .replace(PEGGY_ASTONLY, `  globalThis.__us?.('peggy-astify');\n${PEGGY_ASTONLY}`))
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
let events: string[] = []
;(globalThis as unknown as { __us?: (kind: string) => void }).__us = (kind) => { events.push(kind) }
const PAREN = '(SELECT id FROM ua ORDER BY id LIMIT 2) UNION ALL (SELECT id FROM ub ORDER BY id LIMIT 1) ORDER BY 1'
events = []
new mod.Parser().astify(PAREN, { database: 'MySQL' })
assert.ok(events.includes('paren-union-fast'), `paren UNION must take the fast path, saw ${events.join(',') || '(none)'}`)
assert.ok(!events.includes('peggy-astify'), `paren UNION must not call Peggy, saw ${events.join(',')}`)
checks += 2

console.log(`union-subquery checks passed: ${checks} (${ALL.length} statements, ${targetSql.length} targets)`)
