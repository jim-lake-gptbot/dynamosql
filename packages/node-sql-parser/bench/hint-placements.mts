// Hint placement check over the shared pairs in bench/hint-fixtures.mts.
//
// Run from the package directory: node --import tsx bench/hint-placements.mts
//
// Builds: the candidate is the default production build (build/mysql.js, override HINT_CAND). The
// baseline is bench-results/baseline-build/mysql.js (override HINT_BASE). The reference is the Peggy-only
// build bench-results/peggy-build/mysql.mjs (override PEGGY_BUILD).
//
// For every pair and each API (astify, parse):
//   1. route: plain and hinted on the candidate, and plain on the baseline, with MYSQL_FAST_ONLY_TRAP=1.
//      Only FastOnlyTrap means fallback. Other exceptions are failures.
//   2. ownership, trap off: the hinted AST owners equal the Peggy reference owners of the hinted SQL, and
//      any explicit expectation from the pair holds. Generated pairs must have exactly one owner.
//   3. metadata: parse().tableList and columnList of the hinted SQL equal those of the plain SQL.
//   4. serialization: the input AST is not mutated by sqlify. The serialized text reparses, and the owners
//      and metadata of the reparse match. The second serialization is compared with the first, but a
//      stable second pass never passes alone.
//
// Failures (exit 1): unexpected exceptions, a plain control that was fast on the baseline and declines now,
// a fast candidate plain control whose hinted twin declines, owner or metadata mismatches, mutation,
// serialization changes or reparse errors. Plain round-trip instability is reported separately and
// does not fail.
//
// Writes bench-results/hint-placements.json.

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { allPairs, fixtureFiles, pairIdentity, type HintPair } from './hint-fixtures.mts'
import {
  APIS,
  PKG,
  type Api,
  type ApiParser,
  type Route,
  loadBuild,
  msg,
  OPTS,
  ownerProblems,
  referenceOwners,
  requireFile,
  rootOf,
  routeOf,
  serialize,
  sha256File,
} from './hint-checks.mts'

const OUT = path.join(PKG, 'bench-results', 'hint-placements.json')
const CAND_PATH = requireFile(process.env.HINT_CAND ?? path.join(PKG, 'build', 'mysql.js'), 'candidate build')
const BASE_PATH = requireFile(process.env.HINT_BASE ?? path.join(PKG, 'bench-results', 'baseline-build', 'mysql.js'), 'baseline build')
const PEGGY_PATH = requireFile(process.env.PEGGY_BUILD ?? path.join(PKG, 'bench-results', 'peggy-build', 'mysql.mjs'), 'Peggy reference build')

interface ApiStats {
  pairs: number
  generated: number
  prehinted: number
  extra: number
  plainFast: number
  plainFallback: number
  hintedFast: number
  hintedFallback: number
  baselineFastPlain: number
  failures: { id: string; kind: string; detail: string }[]
  unstablePlain: string[]
  preexistingMutation: string[]
}

async function main(): Promise<void> {
  const cand = await loadBuild(CAND_PATH)
  const base = await loadBuild(BASE_PATH)
  const ref = await loadBuild(PEGGY_PATH)
  const pairs = allPairs()
  const identity = pairIdentity(pairs)

  const stats: Record<Api, ApiStats> = {
    astify: emptyStats(),
    parse: emptyStats(),
  }

  for (const api of APIS) {
    const s = stats[api]
    for (const pair of pairs) {
      s.pairs++
      s[pair.kind]++
      const fail = (kind: string, detail: string): void => {
        s.failures.push({ id: pair.id, kind, detail })
      }
      check(pair, api, cand, base, ref, s, fail)
    }
  }

  const failed = APIS.some((api) => stats[api].failures.length > 0)
  const report = {
    candidate: { path: CAND_PATH, sha256: sha256File(CAND_PATH) },
    baseline: { path: BASE_PATH, sha256: sha256File(BASE_PATH) },
    reference: { path: PEGGY_PATH, sha256: sha256File(PEGGY_PATH) },
    fixtureFiles: fixtureFiles().length,
    pairs: identity,
    stats,
    exit: failed ? 1 : 0,
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n')
  for (const api of APIS) printStats(api, stats[api])
  console.log(`pairs ${identity.count} (generated ${identity.generated}, prehinted ${identity.prehinted}, extra ${identity.extra})`)
  console.log(`report ${OUT}`)
  console.log(`exit: ${failed ? 1 : 0}`)
  process.exitCode = failed ? 1 : 0
}

function emptyStats(): ApiStats {
  return {
    pairs: 0,
    generated: 0,
    prehinted: 0,
    extra: 0,
    plainFast: 0,
    plainFallback: 0,
    hintedFast: 0,
    hintedFallback: 0,
    baselineFastPlain: 0,
    failures: [],
    unstablePlain: [],
    preexistingMutation: [],
  }
}

function check(
  pair: HintPair,
  api: Api,
  cand: ApiParser,
  base: ApiParser,
  ref: ApiParser,
  s: ApiStats,
  fail: (kind: string, detail: string) => void,
): void {
  // 1. routes
  const plainCand = routeOf(cand, api, pair.plain)
  const hintedCand = routeOf(cand, api, pair.hinted)
  const plainBase = routeOf(base, api, pair.plain)
  for (const [label, r] of [['plain candidate', plainCand], ['hinted candidate', hintedCand], ['plain baseline', plainBase]] as const) {
    if (r.route === 'error') fail('unexpected-exception', `${label}: ${r.message ?? ''}`)
  }
  if (plainCand.route === 'fast') s.plainFast++
  else if (plainCand.route === 'peggy') s.plainFallback++
  if (hintedCand.route === 'fast') s.hintedFast++
  else if (hintedCand.route === 'peggy') s.hintedFallback++
  if (plainBase.route === 'fast') s.baselineFastPlain++
  if (plainBase.route === 'fast' && plainCand.route !== 'fast') fail('newly-declined', 'plain control fast on baseline, declined on candidate')
  if (plainCand.route === 'fast' && hintedCand.route !== 'fast') fail('hint-induced-fallback', `hinted twin declines: ${pair.hinted}`)
  if (plainCand.route === 'error' || hintedCand.route === 'error') return

  // 2 to 4 run with the trap off.
  let plainAst: unknown, hintedAst: unknown, refHinted: unknown
  try {
    plainAst = call(cand, api, pair.plain)
    hintedAst = call(cand, api, pair.hinted)
    refHinted = referenceOwners(ref, pair.hinted)
  } catch (e) {
    fail('unexpected-exception', msg(e))
    return
  }

  const expectOwners = referenceOwners(ref, pair.hinted)
  const problems = ownerProblems(hintedAst, expectOwners, pair)
  if (!isDeepStrictEqual(expectOwners, refHinted)) problems.push('reference owners unstable between calls')
  for (const p of problems) fail('ownership', p)

  // Metadata is parsed from the plain and hinted SQL. Hints must not add tables or columns.
  try {
    const p = cand.parse(pair.plain, OPTS)
    const h = cand.parse(pair.hinted, OPTS)
    if (!isDeepStrictEqual(h.tableList, p.tableList) || !isDeepStrictEqual(h.columnList, p.columnList)) {
      fail('metadata', `tableList ${JSON.stringify(h.tableList)} vs ${JSON.stringify(p.tableList)}; columnList ${JSON.stringify(h.columnList)} vs ${JSON.stringify(p.columnList)}`)
    }
  } catch (e) {
    fail('unexpected-exception', `metadata: ${msg(e)}`)
  }

  // Mutation: sqlify must leave the hinted AST exactly as it was. Some sqlify paths add fields to the
  // input (for example isDual on SELECT ... FROM DUAL) in the baseline too. Those count as pre-existing.
  const before = structuredClone(hintedAst)
  let text = ''
  try {
    text = cand.sqlify(hintedAst, OPTS)
  } catch (e) {
    fail('serialize', msg(e))
    return
  }
  if (!isDeepStrictEqual(hintedAst, before)) {
    const baseAst = call(base, api, pair.hinted)
    const baseBefore = structuredClone(baseAst)
    base.sqlify(baseAst, OPTS)
    if (isDeepStrictEqual(baseAst, baseBefore)) fail('mutation', 'sqlify changed the input AST (baseline does not)')
    else s.preexistingMutation.push(pair.id)
  }

  // Reparse the serialized text. The owners and metadata must match the original hinted parse.
  try {
    const again = call(cand, api, text)
    const owners = ownerProblems(again, expectOwners, { ...pair, owners: undefined })
    for (const p of owners) fail('serialized-ownership', p)
  } catch (e) {
    fail('reparse', `${msg(e)} | text: ${text.slice(0, 160)}`)
  }

  // Second serialization. A stable second pass alone is not a pass; the first pass was checked above.
  const plain = serialize(cand, plainAst)
  if (!plain.stable) s.unstablePlain.push(pair.id)
}

function call(p: ApiParser, api: Api, sql: string): unknown {
  return api === 'astify' ? rootOf(p.astify(sql, OPTS)) : rootOf(p.parse(sql, OPTS).ast)
}

function printStats(api: Api, s: ApiStats): void {
  console.log(`[${api}]`)
  console.log(`  pairs ${s.pairs} (generated ${s.generated}, prehinted ${s.prehinted}, extra ${s.extra})`)
  console.log(`  plain fast ${s.plainFast}, plain fallback ${s.plainFallback}`)
  console.log(`  hinted fast ${s.hintedFast}, hinted fallback ${s.hintedFallback}`)
  console.log(`  baseline fast plain ${s.baselineFastPlain}`)
  console.log(`  unstable plain (pre-existing, reported only) ${s.unstablePlain.length}`)
  console.log(`  failures ${s.failures.length}`)
  for (const f of s.failures.slice(0, 50)) console.log(`    ${f.id} ${f.kind}: ${f.detail}`)
}

await main()
