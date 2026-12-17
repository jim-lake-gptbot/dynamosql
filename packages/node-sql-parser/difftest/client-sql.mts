// Client-SQL diagnostic (BENCH_TODO section 4z). Measurement only. Not wired into `npm run difftest`.
// Usage (from the package directory, after `npm run build`):
//   timeout 300 node_modules/.bin/tsx difftest/client-sql.mts > /tmp/cs.log 2>&1; echo exit=$?
//
// For every manifest occurrence it runs four independent transforms: unchanged, whitespace padding,
// a trailing `;`, and a leading `/* client */ `. It also runs hand-written groups as given.
// Each transformed input goes to the candidate build and to frozen Peggy (bench/baseline/mysql.mjs).
// Both `parse` and `astify` are compared. Outcomes are encoded with bench/oracle.mjs, so key order,
// undefined versus missing, and error name, message and location all count.
// Fast-path hits are decided by calling tryFast directly on the trimmed input, the same as the wrapper.
//
// Exit 1 only when the candidate differs from Peggy on the same input. Low hit counts do not fail.

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'

const PARSE_OPTIONS = { includeLocations: false } // what the wrapper receives from DEFAULT_OPT
const API_OPTIONS = { database: 'MySQL' }
const EXAMPLES_PER_GROUP = 5
const SNIPPET_WIDTH = 120
const TOP_REASONS = 5

interface ParserInstance {
  parse(sql: string, opt: unknown): unknown
  astify(sql: string, opt: unknown): unknown
}
type ParserCtor = new () => ParserInstance
interface Diag { reason?: string, pos?: number | null, token?: string | null }
interface ManifestModule { buildCorpusManifest: () => { inputs: { id: string, sql: string }[] } }
interface OracleModule {
  encodeValue: (value: unknown) => unknown
  decodeValue: (encoded: unknown) => unknown
  errorRecord: (err: unknown) => unknown
  diffValues: (a: unknown, b: unknown) => { path: string, baseline: unknown, candidate: unknown }[]
}

const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: ParserCtor }
const { Parser: BaseParser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: ParserCtor }
const FAST_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown, diag?: Diag) => unknown
  UNSUPPORTED: symbol
}
const { buildCorpusManifest } = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as ManifestModule
const oracle = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/oracle.mjs')).href)) as OracleModule

const candParser = new CandParser()
const baseParser = new BaseParser()

type Rec = { ok: true, value: unknown } | { ok: false, error: unknown }
const APIS: { name: string, call: (p: ParserInstance, sql: string) => unknown }[] = [
  { name: 'parse', call: (p, sql) => p.parse(sql, API_OPTIONS) },
  { name: 'astify', call: (p, sql) => p.astify(sql, API_OPTIONS) },
]

interface Example { sql: string, api: string, path: string }
interface GroupStat {
  name: string
  calls: number
  fastHits: number
  fallbacks: number
  mismatches: number
  candidateMs: number
  peggyMs: number
  declineReasons: Map<string, number>
  examples: Example[]
}

function newGroup(name: string): GroupStat {
  return { name, calls: 0, fastHits: 0, fallbacks: 0, mismatches: 0, candidateMs: 0, peggyMs: 0, declineReasons: new Map(), examples: [] }
}

// Runs one call and times it. Thrown values become the oracle's error record.
function run(fn: () => unknown): { ms: number, rec: Rec } {
  const t0 = process.hrtime.bigint()
  let rec: Rec
  try {
    rec = { ok: true, value: fn() }
  } catch (err) {
    rec = { ok: false, error: oracle.errorRecord(err) }
  }
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, rec }
}

function encodeRec(rec: Rec): string {
  return JSON.stringify(rec.ok ? { ok: true, result: oracle.encodeValue(rec.value) } : { ok: false, error: oracle.encodeValue(rec.error) })
}

// Returns null when the candidate outcome equals the Peggy outcome, otherwise the first differing path.
function compareRecs(base: Rec, cand: Rec): string | null {
  let a: string
  let b: string
  try {
    a = encodeRec(base)
    b = encodeRec(cand)
  } catch (err) {
    return `encode-failed: ${(err as Error).message}`
  }
  if (a === b) return null
  const decode = (text: string): { ok: boolean, value?: unknown, error?: unknown } => {
    const o = JSON.parse(text) as { ok: boolean, result?: unknown, error?: unknown }
    return o.ok ? { ok: true, value: oracle.decodeValue(o.result) } : { ok: false, error: oracle.decodeValue(o.error) }
  }
  const diffs = oracle.diffValues(decode(a), decode(b))
  if (diffs.length === 0) return '$ (encoded text differs, decoded values equal: key order)'
  const d = diffs[0]
  return `${d.path}: baseline=${String(d.baseline)} candidate=${String(d.candidate)}`
}

// Evaluates one input (already transformed) on both APIs and both builds, and updates the group.
function evaluate(group: GroupStat, sql: string): void {
  group.calls += 1
  const diag: Diag = {}
  const fast = tryFast(sql.trim(), PARSE_OPTIONS, diag) !== UNSUPPORTED
  if (fast) {
    group.fastHits += 1
  } else {
    group.fallbacks += 1
    const reason = diag.reason ?? 'unknown'
    group.declineReasons.set(reason, (group.declineReasons.get(reason) ?? 0) + 1)
  }
  let first: Example | null = null
  for (const api of APIS) {
    const cand = run(() => api.call(candParser, sql))
    const base = run(() => api.call(baseParser, sql))
    group.candidateMs += cand.ms
    group.peggyMs += base.ms
    const detail = compareRecs(base.rec, cand.rec)
    if (detail !== null && first === null) first = { sql, api: api.name, path: detail }
  }
  if (first !== null) {
    group.mismatches += 1
    if (group.examples.length < EXAMPLES_PER_GROUP) group.examples.push(first)
  }
}

const groups: GroupStat[] = []

// Manifest occurrences under four independent transforms.
const manifest = buildCorpusManifest()
const MANIFEST_TRANSFORMS: { name: string, apply: (sql: string) => string }[] = [
  { name: 'manifest/unchanged', apply: (sql) => sql },
  { name: 'manifest/padding', apply: (sql) => ` \n${sql}\n ` },
  { name: 'manifest/semicolon', apply: (sql) => `${sql};` },
  { name: 'manifest/client-comment', apply: (sql) => `/* client */ ${sql}` },
]
for (const transform of MANIFEST_TRANSFORMS) {
  const group = newGroup(transform.name)
  for (const input of manifest.inputs) evaluate(group, transform.apply(input.sql))
  groups.push(group)
  process.stderr.write(`done ${transform.name}\n`)
}

// Hand-written groups, each case run as given.
const HAND_GROUPS: [string, string[]][] = [
  ['hand/inline-comments', [
    'SELECT a -- trailing\nFROM t',
    'SELECT a FROM t -- end',
    'SELECT a # hash\nFROM t',
    'SELECT /* mid */ a FROM t',
    'SELECT a /* mid */ + 1 FROM t',
    'SELECT a FROM t WHERE b = 1 /* x */',
    'SELECT a FROM t WHERE b = 1 #x',
  ]],
  ['hand/placeholders', [
    'SELECT ? FROM t',
    'SELECT a FROM t WHERE b = ?',
    'INSERT INTO t VALUES (?, ?)',
    'SELECT a FROM t WHERE b IN (?, ?)',
    'UPDATE t SET a = ? WHERE b = ?',
  ]],
  ['hand/unicode', [
    "SELECT 'héllo' FROM t",
    'SELECT 名前 FROM t',
    'SELECT `ünï` FROM t',
    "SELECT 'emoji \u{1F600}' FROM t",
    "SELECT a FROM t WHERE b = '日本'",
  ]],
  ['hand/escapes', [
    "SELECT 'it''s' FROM t",
    "SELECT 'a\\'b' FROM t",
    'SELECT "say \\"hi\\"" FROM t',
    "SELECT 'tab\\there' FROM t",
    "SELECT 'nl\\nx' FROM t",
    "SELECT 'back\\\\slash' FROM t",
  ]],
  ['hand/delimiters', [
    "SELECT 'a;b' FROM t",
    'SELECT `a;b` FROM t',
    'SELECT "x;y" FROM t',
    "SELECT 'x -- y' FROM t",
    "SELECT '/* no */' FROM t",
    "SELECT 'a # b' FROM t",
  ]],
  ['hand/multi', [
    'SELECT 1; SELECT 2',
    'SELECT a FROM t; DROP TABLE t',
    'SELECT 1;',
    'SELECT 1;;',
    ';',
    'SELECT 1; ; SELECT 2',
  ]],
  ['hand/invalid', [
    "SELECT 'unterminated FROM t",
    'SELECT `unterminated FROM t',
    'SELECT FROM WHERE',
    'SELECT a FROM t WHERE',
    'SELEC 1',
    'SELECT 1 @@@',
    'SELECT 1 ~~ 2',
    'SELECT',
    '',
    '   ',
    'SELECT 1 FROM t )',
  ]],
]
for (const [name, cases] of HAND_GROUPS) {
  const group = newGroup(name)
  for (const sql of cases) evaluate(group, sql)
  groups.push(group)
}

const oneLine = (sql: string): string => {
  const flat = JSON.stringify(sql)
  return flat.length > SNIPPET_WIDTH ? `${flat.slice(0, SNIPPET_WIDTH - 3)}...` : flat
}
const topReasons = (group: GroupStat): { reason: string, count: number }[] =>
  [...group.declineReasons.entries()]
    .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
    .slice(0, TOP_REASONS)
    .map(([reason, count]) => ({ reason, count }))

const ms = (value: number): string => value.toFixed(1)
console.log('group                      calls  fastHits  fallbacks  mismatches  candidateMs    peggyMs')
for (const g of groups) {
  console.log(
    `${g.name.padEnd(26)} ${String(g.calls).padStart(5)}  ${String(g.fastHits).padStart(8)}  ${String(g.fallbacks).padStart(9)}  ` +
      `${String(g.mismatches).padStart(10)}  ${ms(g.candidateMs).padStart(11)}  ${ms(g.peggyMs).padStart(10)}`
  )
}
console.log('\nNotes: candidateMs and peggyMs each sum parse and astify calls. A fallback is a call where tryFast returned UNSUPPORTED.')

console.log('\nTop fast-path decline reasons per group:')
for (const g of groups) {
  const reasons = topReasons(g).map((r) => `${r.reason} (${r.count})`).join(', ')
  console.log(`  ${g.name}: ${reasons || '(none)'}`)
}

const withMismatch = groups.filter((g) => g.mismatches > 0)
if (withMismatch.length === 0) {
  console.log('\nNo mismatches: candidate matches Peggy on every transformed input.')
} else {
  console.log('\nMismatch examples (first 5 per group):')
  for (const g of withMismatch) {
    console.log(`  ${g.name} (${g.mismatches} total)`)
    for (const ex of g.examples) {
      console.log(`    sql=${oneLine(ex.sql)} api=${ex.api}`)
      console.log(`      first differing path: ${ex.path}`)
    }
  }
}

const totalMismatches = groups.reduce((sum, g) => sum + g.mismatches, 0)
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const outDir = path.join(PKG_DIR, 'bench-results')
const outPath = path.join(outDir, `client-sql-${stamp}.json`)
mkdirSync(outDir, { recursive: true })
writeFileSync(
  outPath,
  `${JSON.stringify(
    {
      schema: 'node-sql-parser-client-sql/v1',
      generatedAt: new Date().toISOString(),
      candidateBuild: CANDIDATE_BUILD,
      baselineBuild: BASELINE_BUILD,
      fastBundle: FAST_BUNDLE,
      totals: { groups: groups.length, mismatches: totalMismatches },
      groups: groups.map((g) => ({
        name: g.name,
        calls: g.calls,
        fastHits: g.fastHits,
        fallbacks: g.fallbacks,
        mismatches: g.mismatches,
        candidateMs: g.candidateMs,
        peggyMs: g.peggyMs,
        declineReasons: Object.fromEntries(g.declineReasons),
        examples: g.examples,
      })),
    },
    null,
    2
  )}\n`
)
console.log(`\nwrote ${outPath}`)
console.log(`total mismatches: ${totalMismatches}`)
process.exitCode = totalMismatches > 0 ? 1 : 0
