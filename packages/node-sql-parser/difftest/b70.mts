import { referenceParser } from './nested-projection.mts'
// First-decline groups converted to fast-path hits (LIKE operands, CAST targets, UPDATE forms,
// DATE_ADD and DATE_SUB interval arguments). Each section compares every generated input and every
// corpus call of its group with frozen Peggy, using parse and astify, with default and trimQuery:false
// options. Encoding keeps key order and undefined-vs-missing. Thrown errors compare name, message,
// location, found and expected.
//
// For every input:
//   - a handled tryFast result must equal the baseline parse exactly, and its `ast` must equal the
//     baseline astify;
//   - tryFast must return UNSUPPORTED whenever the baseline throws;
//   - a success, a failure and the same success again on one candidate instance must give equal results.
// Controls: each section lists core shapes that must be handled, so a decline that is too broad fails.
//
// Mismatches are written to bench-results/mismatches/b70-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b70.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b70')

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
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const baseline = referenceParser(orCorrected(new BaseParser()))
assertOrAdapter(new BaseParser(), { database: 'mysql' })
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

interface Section {
  name: string
  inputs: { sql: string, kind: string }[]
  controls: string[]
}

// ---- Section 1: LIKE with a column, function, NULL or other non-literal pattern.
const likeSection: Section = { name: 'like-operand', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => likeSection.inputs.push({ sql, kind })
  const CORE = [
    'SELECT id, val LIKE pat AS result FROM t ORDER BY id',
    'SELECT id FROM t WHERE val LIKE pat',
    'SELECT id FROM t WHERE val NOT LIKE pat',
    "SELECT 'abc' LIKE CONCAT('a', '%') AS result",
    "SELECT id FROM t WHERE val LIKE CONCAT(pat, '')",
    'SELECT t.val LIKE t.pat AS r FROM t',
    'SELECT val LIKE NULL AS r FROM t',
    'SELECT NULL LIKE pat AS r FROM t',
    'SELECT a LIKE b + 1 AS r FROM t',
    'SELECT a LIKE b || c AS r FROM t',
    'SELECT a LIKE b, c FROM t',
    'SELECT a LIKE b AND c AS r FROM t',
    'SELECT a LIKE b OR c FROM t',
  ]
  for (const sql of CORE) {
    likeSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ LIKE /g, ' like '), 'mixed-case')
    add(sql.replace(/ /g, '  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT a LIKE b LIKE c AS r FROM t',
    'SELECT a LIKE b = c AS r FROM t',
    'SELECT a LIKE b IS NULL AS r FROM t',
    'SELECT a LIKE b BETWEEN 1 AND 2 AS r FROM t',
    'SELECT a LIKE b IN (1, 2) AS r FROM t',
    'SELECT a LIKE b REGEXP c AS r FROM t',
    'SELECT a LIKE b MEMBER OF (c) AS r FROM t',
    'SELECT a LIKE b COLLATE utf8mb4_bin AS r FROM t',
    'SELECT a LIKE b ESCAPE \'!\' AS r FROM t',
    'SELECT a LIKE NULL ESCAPE \'!\' AS r FROM t',
    'SELECT a LIKE CONCAT(b, \'%\') = 1 AS r FROM t',
    'SELECT a LIKE (b, c) AS r FROM t',
    'SELECT a LIKE (b) AS r FROM t',
    'SELECT a LIKE b * 2 AS r FROM t',
    'SELECT a LIKE b ^ c AS r FROM t',
    'SELECT a LIKE b & c AS r FROM t',
    'SELECT a LIKE b | c AS r FROM t',
    'SELECT a LIKE b << 1 AS r FROM t',
    'SELECT a LIKE b DIV 2 AS r FROM t',
    'SELECT a LIKE b; ',
    'SELECT a LIKE',
    'SELECT a LIKE b c d FROM t',
    'SELECT a LIKE b NOT FROM t',
    'SELECT a LIKE b LIKE',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}

// ---- Section 2: CAST targets BINARY, YEAR, REAL and FLOAT, bare or with a plain length.
const castSection: Section = { name: 'cast-target', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => castSection.inputs.push({ sql, kind })
  const CORE = [
    "SELECT CAST('abc' AS BINARY) AS r FROM t",
    'SELECT CAST(x AS BINARY(3)) AS r FROM t',
    'SELECT CAST(5 AS BINARY(4)) AS r FROM t',
    "SELECT CAST('12' AS BINARY) + 0 AS r FROM t",
    'SELECT CAST(2024 AS YEAR) AS r FROM t',
    "SELECT CAST('70' AS YEAR) AS r FROM t",
    'SELECT CAST(1.25 AS REAL) AS r FROM t',
    'SELECT CAST(1234567.89 AS FLOAT) AS r FROM t',
    'SELECT CAST(1.0000001 AS FLOAT(10)) AS r FROM t',
    'SELECT CAST(1.5 AS FLOAT(0)) AS r FROM t',
    'SELECT CAST(1.5 AS BINARY(0)) AS r FROM t',
    'SELECT CAST(CAST(x AS BINARY) AS SIGNED) AS r FROM t',
    'SELECT HEX(CAST(x AS BINARY)) AS r FROM t',
  ]
  for (const sql of CORE) {
    castSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, ' as '), 'mixed-case')
    add(sql.replace(/ /g, '  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT CAST(1.5 AS YEAR(4)) AS r FROM t',
    'SELECT CAST(1.5 AS REAL(10)) AS r FROM t',
    'SELECT CAST(1.5 AS FLOAT(5,2)) AS r FROM t',
    'SELECT CAST(x AS BINARY(-1)) AS r FROM t',
    'SELECT CAST(x AS BINARY(1.5)) AS r FROM t',
    'SELECT CAST(x AS FLOAT(1e2)) AS r FROM t',
    "SELECT CAST('a' AS CHAR CHARACTER SET utf8mb4) AS r FROM t",
    'SELECT CAST(x AS BINARY ARRAY) AS r FROM t',
    'SELECT CAST(x AS BINARY(3) ARRAY) AS r FROM t',
    'SELECT CAST(x AS YEAR ARRAY) AS r FROM t',
    'SELECT CAST(x AS FLOAT ARRAY) AS r FROM t',
    'SELECT CAST(x AS REAL ARRAY) AS r FROM t',
    'SELECT CAST(x AS BINARY ASCII) AS r FROM t',
    'SELECT CAST(x AS YEAR(2)) AS r FROM t',
    'SELECT CAST(x AS REAL()) AS r FROM t',
    'SELECT CAST(x AS FLOAT()) AS r FROM t',
    'SELECT CAST(x AS BINARY()) AS r FROM t',
    'SELECT CAST(x AS BINARY(3)',
    'SELECT CAST(x AS FLOAT(10',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}

// ---- Section 3: single-table UPDATE with an alias, with or without AS.
const updateSection: Section = { name: 'update-form', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => updateSection.inputs.push({ sql, kind })
  const CORE = [
    'UPDATE mt_a a SET a.v = 1 WHERE a.id = 2',
    'UPDATE mt_a AS a SET a.v = 1 WHERE a.id = 2',
    'UPDATE mt_a a SET a.v = a.w WHERE a.id = a.k',
    'UPDATE mt_a a SET a.v = 1, a.w = 2',
    'UPDATE mt_a a SET v = 1 WHERE a.id = 2',
    'UPDATE mt_a a SET a.v = mt_a.w',
    'UPDATE mt_a a SET v = 1 WHERE mt_a.id = 2',
    'UPDATE mt_a AS a SET v = 1 WHERE mt_a.id = 2',
    'UPDATE db1.mt_a a SET a.v = 1 WHERE a.id = 2 ORDER BY a.id LIMIT 1',
    'UPDATE mt_a a SET a.v = a.v + 1 WHERE a.id IN (1, 2)',
  ]
  for (const sql of CORE) {
    updateSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, ' as '), 'mixed-case')
    add(sql.replace(/ /g, '  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'UPDATE mt_a a SET b.v = 1 WHERE a.id = 2',
    'UPDATE mt_a a SET a.v.w = 1',
    'UPDATE mt_a a SET v = 1 WHERE b.id = 2',
    'UPDATE mt_a a SET a.v = b.w',
    'UPDATE mt_a a, mt_b b SET a.v = 1',
    'UPDATE mt_a a JOIN mt_b b ON a.id = b.id SET a.v = 1',
    'UPDATE mt_a a LOW_PRIORITY SET a.v = 1',
    'UPDATE mt_a a IGNORE SET a.v = 1',
    'UPDATE mt_a a SET',
    'UPDATE mt_a a SET a.v',
    'UPDATE mt_a a SET a.v = 1 WHERE',
    'UPDATE mt_a AS SET a.v = 1',
    'UPDATE mt_a SET a.v = 1',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}

// ---- Section 4: ADDDATE and SUBDATE with a non-INTERVAL second argument, which Peggy reads as a
// plain function call. DATE_ADD and DATE_SUB with such an argument throw in Peggy and must decline.
const dateSection: Section = { name: 'date-interval-argument', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => dateSection.inputs.push({ sql, kind })
  const CORE = [
    "SELECT ADDDATE('2020-01-02', 1) AS foo",
    "SELECT SUBDATE('2023-01-01', -1) AS foo",
    'SELECT ADDDATE(d, i) AS a5 FROM t',
    'SELECT ADDDATE(NULL, 1) AS foo',
    "SELECT ADDDATE('2023-01-01', NULL) AS foo",
    "SELECT COLLATION(ADDDATE('2024-01-01', 1)) AS a, COERCIBILITY(ADDDATE('2024-01-01', 1)) AS b",
    "SELECT ADDDATE('2020-01-02', INTERVAL 1 DAY) AS foo",
  ]
  for (const sql of CORE) {
    dateSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, ' as '), 'mixed-case')
    add(sql.replace(/ /g, '  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT DATE_ADD(NULL, NULL) AS result',
    'SELECT DATE_ADD(NOW(), NULL) AS ignore_seconds',
    'SELECT DATE_ADD(d, 1) AS x FROM t',
    "SELECT DATE_SUB('2023-01-01', 1) AS x",
    'SELECT ADDDATE(d) AS x',
    'SELECT ADDDATE(d, 1, 2) AS x',
    'SELECT ADDDATE(d, 1) OVER () AS x',
    'SELECT ADDDATE(d, 1',
    'SELECT ADDDATE(d, INTERVAL 1) AS x',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}

const SECTIONS: Section[] = [likeSection, castSection, updateSection, dateSection]

// Replay saved regressions first, so earlier failures stay visible.
interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []
let handled = 0
let declined = 0
let controlMisses = 0

function check(sql: string, kind: string): boolean {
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
  // Success, failure, then the same success again on one candidate instance: state must not leak.
  const first = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  run(() => candidate.parse('SELECT x FROM t WHERE a LIKE b =', OPTION_SETS[0].opts))
  const again = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  if (first !== again) problems.push({ sql, kind: 'reused-instance', detail: 'second parse after a failure differs' })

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

const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b70-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}

// Corpus calls for each section: every corpus call whose SQL contains the section's keyword.
const CORPUS_MATCH: Record<string, RegExp> = { 'like-operand': /\bLIKE\b/i, 'cast-target': /\bCAST\b/i, 'update-form': /^\s*UPDATE\b/i, 'date-interval-argument': /\b(ADDDATE|SUBDATE|DATE_ADD|DATE_SUB)\b/i }
const corpus = buildCorpusManifest().inputs.map((i) => i.sql)

for (const section of SECTIONS) {
  const pattern = CORPUS_MATCH[section.name]
  const corpusCalls = [...new Set(corpus.filter((sql) => pattern.test(sql)))]
  for (const sql of corpusCalls) section.inputs.push({ sql, kind: 'corpus' })
  let sectionHandled = 0
  const handledHere = new Set<string>()
  for (const { sql, kind } of section.inputs) {
    if (check(sql, kind)) {
      sectionHandled += 1
      handledHere.add(sql)
    }
  }
  for (const control of section.controls) {
    if (!handledHere.has(control)) {
      controlMisses += 1
      console.log(`[${section.name}] control declined: ${JSON.stringify(control)}`)
    }
  }
  console.log(`[${section.name}] inputs: ${section.inputs.length}, corpus calls: ${corpusCalls.length}, handled: ${sectionHandled}`)
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b70-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
