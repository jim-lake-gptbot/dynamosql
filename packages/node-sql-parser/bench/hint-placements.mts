// Hint placement check over the shared pairs in bench/hint-fixtures.mts.
//
// Run from the package directory: node --import tsx bench/hint-placements.mts
//
// Builds: the candidate is the default production build (build/mysql.js, override HINT_CAND). The
// baseline is bench-results/baseline-build/mysql.js (override HINT_BASE). The reference is the Peggy-only
// build bench-results/peggy-build/mysql.mjs (override PEGGY_BUILD).
//
// Pairs are compact (` /*+ QB_NAME(q_N) */`), padded (` /*+ QB_NAME( q_N) */` at the same offset, ID
// suffixed `:padded`), prehinted and extra. For every pair and each API (astify, parse):
//   1. route: plain and hinted on the candidate, and plain on the baseline, with MYSQL_FAST_ONLY_TRAP=1.
//      Only FastOnlyTrap means fallback. Other exceptions are failures.
//   2. guards: the public results of the candidate for plain and hinted SQL pass the shared guards
//      (bench/corpus-guards.mts checkGuards). parse() must also pass the table/column wrapper guard.
//   3. reference: one Peggy parse of the hinted SQL supplies the owners, metadata and AST for the case.
//   4. ownership, trap off: the hinted AST owners equal the reference owners, and any explicit expectation
//      from the pair holds. Generated pairs must have exactly one owner. The plain control has no owners.
//   5. padded vs compact: a padded pair's route and hinted owners equal those of its compact twin.
//   6. metadata: parse().tableList and columnList of the hinted SQL equal the plain SQL and the reference.
//   7. hinted serialization: sqlify the hinted AST (first text), reparse that text, check owners against the
//      reference and the reparsed metadata against the hinted metadata, then sqlify the reparsed AST (second
//      text). The two texts must match. A serialized-metadata mismatch fails only when the Peggy reference
//      build is self-consistent on the same texts: when the reference parse of the hinted text and of the
//      serialized text returns the exact same pair of metadata values the candidate returns, the grammar
//      itself is reparse-inconsistent on this form and the case is counted as `grammar-relative (suppressed)`
//      instead (reported only, never a failure).
//   8. plain serialization: sqlify the plain AST and check it reparses. A non-repeating second pass is
//      reported only.
//   9. mutation: every sqlify call must leave its input equal to a structuredClone taken before the call
//      (strict deep equality, so new undefined keys count).
//
// Failures (exit 1): unexpected exceptions, a plain control that was fast on the baseline and declines now,
// a fast candidate plain control whose hinted twin declines, guard, owner, metadata, padded-vs-compact,
// mutation, serialization, reparse or hinted instability failures. Plain round-trip instability is
// reported separately and does not fail.
//
// Writes bench-results/hint-placements.json.

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deepStrictEqual } from 'node:assert/strict'
import { allPairs, fixtureFiles, pairIdentity, pairVariant, type HintPair, type PairVariant } from './hint-fixtures.mts'
import {
  APIS,
  PKG,
  type Api,
  type ApiParser,
  type Owner,
  type Route,
  guardProblems,
  hintOwners,
  loadBuild,
  metaOf,
  type Meta,
  msg,
  OPTS,
  ownerProblems,
  referenceParse,
  requireFile,
  rootOf,
  routeOf,
  sha256File,
} from './hint-checks.mts'

const OUT = path.join(PKG, 'bench-results', 'hint-placements.json')
const CAND_PATH = requireFile(process.env.HINT_CAND ?? path.join(PKG, 'build', 'mysql.js'), 'candidate build')
const BASE_PATH = requireFile(process.env.HINT_BASE ?? path.join(PKG, 'bench-results', 'baseline-build', 'mysql.js'), 'baseline build')
const PEGGY_PATH = requireFile(process.env.PEGGY_BUILD ?? path.join(PKG, 'bench-results', 'peggy-build', 'mysql.mjs'), 'Peggy reference build')

const PADDED_SUFFIX = ':padded'

interface ApiStats {
  pairs: number
  compact: number
  padded: number
  prehinted: number
  extra: number
  plainFast: number
  plainFallback: number
  hintedFast: number
  hintedFallback: number
  baselineFastPlain: number
  failures: { id: string; kind: string; detail: string }[]
  unstablePlain: string[]
  // Serialized-metadata mismatches the Peggy grammar reproduces exactly on the same texts. Reported only.
  grammarRelative: string[]
}

// Result of a checked compact case, kept so its padded twin can be compared with it.
interface CaseResult {
  route: Route
  owners: Owner[]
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
    const compact = new Map<string, CaseResult>()
    for (const pair of pairs) {
      s.pairs++
      const variant: PairVariant = pairVariant(pair)
      s[variant]++
      const fail = (kind: string, detail: string): void => {
        s.failures.push({ id: pair.id, kind, detail })
      }
      const result = check(pair, api, cand, base, ref, s, fail)
      if (!result) continue
      if (variant === 'compact') {
        compact.set(pair.id, result)
      } else if (variant === 'padded') {
        const twin = compact.get(pair.id.slice(0, -PADDED_SUFFIX.length))
        if (!twin) {
          fail('padded-control-missing', 'compact twin was not checked before this padded pair')
        } else {
          if (result.route !== twin.route) fail('padded-route', `padded hinted ${result.route}, compact hinted ${twin.route}`)
          if (!isDeepStrictEqual(result.owners, twin.owners)) {
            fail('padded-owners', `padded ${JSON.stringify(result.owners)} vs compact ${JSON.stringify(twin.owners)}`)
          }
        }
      }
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
  console.log(`pairs ${identity.count} (compact ${identity.compact}, padded ${identity.padded}, prehinted ${identity.prehinted}, extra ${identity.extra})`)
  console.log(`report ${OUT}`)
  console.log(`exit: ${failed ? 1 : 0}`)
  process.exitCode = failed ? 1 : 0
}

function emptyStats(): ApiStats {
  return {
    pairs: 0,
    compact: 0,
    padded: 0,
    prehinted: 0,
    extra: 0,
    plainFast: 0,
    plainFallback: 0,
    hintedFast: 0,
    hintedFallback: 0,
    baselineFastPlain: 0,
    failures: [],
    unstablePlain: [],
    grammarRelative: [],
  }
}

// One call of the public API, returning the full result (parse() keeps its wrapper).
function callFull(p: ApiParser, api: Api, sql: string): unknown {
  return api === 'astify' ? p.astify(sql, OPTS) : p.parse(sql, OPTS)
}

// Statement node of a full result. For parse() the AST is under `ast`.
function astOf(api: Api, full: unknown): unknown {
  return rootOf(api === 'astify' ? full : (full as { ast: unknown }).ast)
}

// sqlify with the mutation check. The input must still deep-equal a structuredClone taken before the call.
function sqlifyChecked(p: ApiParser, ast: unknown, label: string, fail: (kind: string, detail: string) => void): string | undefined {
  const before = structuredClone(ast)
  let text: string
  try {
    text = p.sqlify(ast, OPTS)
  } catch (e) {
    fail('serialize', `${label}: ${msg(e)}`)
    return undefined
  }
  try {
    deepStrictEqual(ast, before)
  } catch (e) {
    fail('mutation', `${label}: sqlify changed the input AST: ${String((e as Error).message).split('\n')[0].slice(0, 160)}`)
  }
  return text
}

function check(
  pair: HintPair,
  api: Api,
  cand: ApiParser,
  base: ApiParser,
  ref: ApiParser,
  s: ApiStats,
  fail: (kind: string, detail: string) => void,
): CaseResult | undefined {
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
  if (plainCand.route === 'error' || hintedCand.route === 'error') return undefined

  // 2 to 9 run with the trap off.
  let plainFull: unknown, hintedFull: unknown, ref1: ReturnType<typeof referenceParse>
  try {
    ref1 = referenceParse(ref, pair.hinted)
    plainFull = callFull(cand, api, pair.plain)
    hintedFull = callFull(cand, api, pair.hinted)
  } catch (e) {
    fail('unexpected-exception', msg(e))
    return undefined
  }
  const plainAst = astOf(api, plainFull)
  const hintedAst = astOf(api, hintedFull)

  // 2. guards on the public result of each call.
  for (const p of guardProblems(api, plainFull, 'plain')) fail('guard', p)
  for (const p of guardProblems(api, hintedFull, 'hinted')) fail('guard', p)

  // 4. ownership against the reference and the pair's literal expectations. The plain control has none.
  for (const p of ownerProblems(hintedAst, ref1.owners, pair)) fail('ownership', p)
  const plainOwners = hintOwners(plainAst)
  if (plainOwners.length > 0) fail('sibling-leak', `plain control has owners ${JSON.stringify(plainOwners)}`)

  // 6. metadata: the hinted SQL must match the plain SQL and the reference.
  let plainMeta: ReturnType<typeof metaOf>, hintedMeta: ReturnType<typeof metaOf>
  try {
    plainMeta = metaOf(cand.parse(pair.plain, OPTS))
    hintedMeta = metaOf(cand.parse(pair.hinted, OPTS))
  } catch (e) {
    fail('unexpected-exception', `metadata: ${msg(e)}`)
    return undefined
  }
  if (!isDeepStrictEqual(hintedMeta, plainMeta)) {
    fail('metadata', `hinted ${JSON.stringify(hintedMeta)} vs plain ${JSON.stringify(plainMeta)}`)
  }
  if (!isDeepStrictEqual(hintedMeta, metaOf(ref1))) {
    fail('metadata-reference', `candidate ${JSON.stringify(hintedMeta)} vs reference ${JSON.stringify(metaOf(ref1))}`)
  }

  // 7. hinted serialization: first text, reparse, second text.
  const text1 = sqlifyChecked(cand, hintedAst, 'hinted first serialization', fail)
  if (text1 !== undefined) {
    try {
      const reFull = callFull(cand, api, text1)
      const reAst = astOf(api, reFull)
      for (const p of guardProblems(api, reFull, 'hinted reparse')) fail('guard', p)
      for (const p of ownerProblems(reAst, ref1.owners, { ...pair, owners: undefined })) fail('serialized-ownership', p)
      const reMeta = metaOf(cand.parse(text1, OPTS))
      if (!isDeepStrictEqual(reMeta, hintedMeta)) {
        // The grammar itself is reparse-inconsistent on some forms (e.g. TABLE inside a quantified
        // subquery: its serialized SELECT * form parses with an extra (.*) column). Suppress the failure
        // only when the reference build shows the identical mismatch on the same two texts, compared by
        // exact metadata values: a candidate that differs differently, or a reference that is consistent
        // here, still fails.
        const refMeta = metaOf(ref1)
        let refReMeta: Meta | undefined
        try {
          refReMeta = metaOf(ref.parse(text1, OPTS))
        } catch {
          refReMeta = undefined
        }
        if (refReMeta !== undefined && isDeepStrictEqual(hintedMeta, refMeta) && isDeepStrictEqual(reMeta, refReMeta)) {
          s.grammarRelative.push(pair.id)
        } else {
          fail('serialized-metadata', `reparse ${JSON.stringify(reMeta)} vs ${JSON.stringify(hintedMeta)} | text: ${text1.slice(0, 160)}`)
        }
      }
      const text2 = sqlifyChecked(cand, reAst, 'hinted second serialization', fail)
      if (text2 !== undefined && text2 !== text1) {
        fail('unstable-hinted', `second text differs | first: ${text1.slice(0, 160)} | second: ${text2.slice(0, 160)}`)
      }
    } catch (e) {
      fail('reparse', `${msg(e)} | text: ${text1.slice(0, 160)}`)
    }
  }

  // 8. plain serialization: reparse must succeed. A second pass that differs is reported only.
  const plainText = sqlifyChecked(cand, plainAst, 'plain serialization', fail)
  if (plainText !== undefined) {
    try {
      const again = cand.sqlify(astOf(api, callFull(cand, api, plainText)), OPTS)
      if (again !== plainText) s.unstablePlain.push(pair.id)
    } catch (e) {
      fail('reparse', `plain: ${msg(e)} | text: ${plainText.slice(0, 160)}`)
    }
  }

  return { route: hintedCand.route, owners: hintOwners(hintedAst) }
}

function printStats(api: Api, s: ApiStats): void {
  console.log(`[${api}]`)
  console.log(`  pairs ${s.pairs} (compact ${s.compact}, padded ${s.padded}, prehinted ${s.prehinted}, extra ${s.extra})`)
  console.log(`  plain fast ${s.plainFast}, plain fallback ${s.plainFallback}`)
  console.log(`  hinted fast ${s.hintedFast}, hinted fallback ${s.hintedFallback}`)
  console.log(`  baseline fast plain ${s.baselineFastPlain}`)
  console.log(`  unstable plain (reported only) ${s.unstablePlain.length}`)
  console.log(`  grammar-relative (suppressed) ${s.grammarRelative.length}`)
  console.log(`  failures ${s.failures.length}`)
  for (const f of s.failures.slice(0, 50)) console.log(`    ${f.id} ${f.kind}: ${f.detail}`)
}

await main()
