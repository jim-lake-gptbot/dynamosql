import { referenceParser } from './nested-projection.mts'
// Client wrapping on the MySQL fast path (BENCH_TODO 4z). A trailing `;` ends a single statement, and
// leading `/* ... */` comments are skipped at the start only. Everything else declines.
//
// Seeds are statements from the corpus manifest (three per supported leading keyword) and hand-written
// statements for each kind the fast path handles. Each seed runs with these prefixes and suffixes:
//   prefixes: none, `/* c */ `, `/**/`, `/* a */ /* b */ `, `/*!40101 */ `, `/*+ hint */ `, unterminated `/* c`,
//             `-- c\n`, a comment holding a quote, a comment holding `;`, a comment ending in `\n`
//   suffixes: none, `;`, ` ; `, `;;`, `; x`, `;\n`, ` /* c */`, ` /* c */;`, `;  `
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, with default
//     options and with trimQuery:false. Encoding keeps key order and undefined-vs-missing. Thrown errors
//     compare name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws on either option set.
//   - A handled tryFast result must equal the baseline parse and astify exactly.
// Required controls: for each seed the fast path handles bare, the `;`, ` ; `, `;\n`, `/* c */ ` and
// `/* a */ /* b */ ` forms must also be handled, so a decline that is too broad fails the run.
//
// Mismatches are written to bench-results/mismatches/b66-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b66.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b66')

const FAST_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
interface ParserLike {
  parse(sql: string, opts?: unknown): unknown
  astify(sql: string, opts?: unknown): unknown
}
const { Parser: BaseParser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const { buildCorpusManifest } = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as {
  buildCorpusManifest: () => { inputs: { id: string, sql: string }[] }
}
const baseline = referenceParser(new BaseParser())
const candidate = new CandParser()

const OPTION_SETS: { name: string, opts: Record<string, unknown> }[] = [
  { name: 'default', opts: { database: 'mysql' } },
  { name: 'notrim', opts: { database: 'mysql', trimQuery: false } },
]
const FAST_OPTS = { includeLocations: false }

// Key-order and undefined preserving encoder. JSON.stringify would drop undefined properties.
function encode(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).map((k) => `${JSON.stringify(k)}:${encode(obj[k])}`).join(',')}}`
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as { name?: unknown, message?: unknown, location?: unknown, found?: unknown, expected?: unknown }
    return { ok: false, error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected } }
  }
}

// Seeds: up to three corpus statements per supported leading keyword, plus hand-written statements.
const SUPPORTED_LEAD = /^(select|drop|alter|optimize|desc|describe|insert|replace|update|delete|create|show|use|set|start|begin|commit|rollback)\b/i
const perKeyword = new Map<string, number>()
const seeds: string[] = []
for (const { sql } of buildCorpusManifest().inputs) {
  const text = sql.trim()
  if (text === '' || text.endsWith(';') || /--|#|\/\*|\?/.test(text)) continue
  const m = SUPPORTED_LEAD.exec(text)
  if (m === null) continue
  const key = m[1].toLowerCase()
  const count = perKeyword.get(key) ?? 0
  if (count >= 3) continue
  perKeyword.set(key, count + 1)
  seeds.push(text)
}
const HAND_SEEDS = [
  'SELECT 1', 'SELECT a, b FROM t WHERE a = 1', 'INSERT INTO t VALUES (1)', 'REPLACE INTO t VALUES (1)',
  'UPDATE t SET a = 1', 'DELETE FROM t', 'DROP TABLE t', 'CREATE TABLE t AS SELECT 1',
  'ALTER TABLE t ADD c INT', 'OPTIMIZE TABLE t', 'DESC t', 'DESCRIBE t', 'SHOW TABLES', 'USE d',
  'SET a = 1', 'START TRANSACTION', 'BEGIN', 'COMMIT', 'ROLLBACK',
]
for (const sql of HAND_SEEDS) if (!seeds.includes(sql)) seeds.push(sql)

const PREFIXES = [
  '', '/* c */ ', '/**/', '/* a */ /* b */ ', '/*!40101 */ ', '/*+ hint */ ', '/* c', '-- c\n',
  "/* it's */ ", '/* ; */ ', '/* x */\n',
]
const SUFFIXES = ['', ';', ' ; ', ';;', '; x', ';\n', ' /* c */', ' /* c */;', ';  ']

// Forms that must be handled whenever the bare seed is handled.
const CONTROL_PREFIXES = ['', '/* c */ ', '/**/ ', '/* a */ /* b */ ']
const CONTROL_SUFFIXES = [';', ' ; ', ';\n']

const inputs: { sql: string, seed: string, prefix: string, suffix: string }[] = []
for (const seed of seeds) {
  for (const prefix of PREFIXES) {
    for (const suffix of SUFFIXES) {
      inputs.push({ sql: `${prefix}${seed}${suffix}`, seed, prefix, suffix })
    }
  }
}

interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []
const handledSeeds = new Set<string>()
let handled = 0
let declined = 0
let controlMisses = 0
const controlSet = new Set<string>()

function check(sql: string): boolean {
  let baselineThrew = false
  for (const { opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const basRes = run(() => baseline[api](sql, opts))
      const candRes = run(() => candidate[api](sql, opts))
      if (!basRes.ok) baselineThrew = true
      if (encode(candRes) !== encode(basRes)) {
        problems.push({ sql, kind: `${api}-${opts.trimQuery === false ? 'notrim' : 'default'}`, detail: 'candidate public result differs from baseline' })
      }
    }
  }
  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problems.push({ sql, kind: 'tryFast-threw', detail: String((fast.error as { message?: unknown }).message) })
    return false
  }
  if (fast.value === UNSUPPORTED) {
    declined += 1
    return false
  }
  handled += 1
  if (baselineThrew) {
    problems.push({ sql, kind: 'fast-handled-peggy-rejects', detail: 'tryFast returned a result for input Peggy rejects' })
    return true
  }
  const basParse = run(() => baseline.parse(sql, OPTION_SETS[1].opts))
  const basAstify = run(() => baseline.astify(sql, OPTION_SETS[1].opts))
  if (encode(fast.value) !== encode(basParse.ok ? basParse.value : undefined)) {
    problems.push({ sql, kind: 'fast-parse-value', detail: 'tryFast result differs from baseline parse' })
  }
  const ast = (fast.value as { ast?: unknown }).ast
  if (encode(ast) !== encode(basAstify.ok ? basAstify.value : undefined)) {
    problems.push({ sql, kind: 'fast-astify-value', detail: 'tryFast ast differs from baseline astify' })
  }
  return true
}

// Replay saved regressions first, so earlier failures stay visible.
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b66-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql)
}

console.log(`seeds: ${seeds.length}, inputs: ${inputs.length}, saved regressions: ${saved.length}`)
for (const { sql, seed, prefix, suffix } of inputs) {
  const hit = check(sql)
  if (hit) handledSeeds.add(seed)
  if (hit && CONTROL_PREFIXES.includes(prefix) && CONTROL_SUFFIXES.includes(suffix)) controlSet.add(sql)
}

// Controls: every seed that is handled bare must also be handled in the control forms.
for (const seed of handledSeeds) {
  for (const prefix of CONTROL_PREFIXES) {
    for (const suffix of CONTROL_SUFFIXES) {
      const sql = `${prefix}${seed}${suffix}`
      if (!controlSet.has(sql)) {
        const probe = run(() => tryFast(sql, FAST_OPTS))
        if (!probe.ok || probe.value === UNSUPPORTED) {
          controlMisses += 1
          console.log(`control declined: ${JSON.stringify(sql)}`)
        }
      }
    }
  }
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b66-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, seeds with a handled form: ${handledSeeds.size}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
