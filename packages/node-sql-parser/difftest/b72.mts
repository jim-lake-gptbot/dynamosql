import { referenceParser } from './nested-projection.mts'
// First-decline groups converted to fast-path hits, one section per group. Section function-not covers
// `NOT (expr)` as a generic function named NOT, which Peggy parses as a primary, so it can take
// OVER, COLLATE and a comparison or predicate after it. Each section compares every generated input and
// every corpus call of its group with frozen Peggy, using parse and astify, with default and trimQuery:false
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
// Mismatches are written to bench-results/mismatches/b72-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b72.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'
import { classifyCorrection, type ErrorSide, type Rule, type Side } from './ctas-empty-tail-classifier.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b72')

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

type RunResult = { ok: true, value: unknown } | { ok: false, error: unknown }
function run(fn: () => unknown): RunResult {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    const e = error as { name?: unknown, message?: unknown, location?: unknown, found?: unknown, expected?: unknown }
    return { ok: false, error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected } }
  }
}

interface Section {
  name: string
  inputs: { sql: string, kind: string }[]
  controls: string[]
}

const SECTIONS: Section[] = []

// function-not: `NOT (args)` as a primary, with the input spelling of NOT kept as the function name.
const functionNotSection: Section = { name: 'function-not', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => functionNotSection.inputs.push({ sql, kind })
  const CORE = [
    'SELECT a FROM t WHERE id LIKE "nsafe%" AND NOT (other <=> NULL)',
    'SELECT a FROM t WHERE NOT (a = 1)',
    'SELECT a FROM t WHERE NOT (a = 1) AND b = 2',
    'SELECT a FROM t WHERE a = 1 OR NOT (b = 2) AND c = 3',
    'SELECT a FROM t WHERE NOT (a) = 1',
    'SELECT a FROM t WHERE NOT (a) COLLATE utf8mb4_bin = 1',
    'SELECT a FROM t WHERE NOT (a = 1) IS TRUE',
    'SELECT a FROM t WHERE NOT (a = 1) OR NOT (b = 2)',
    'SELECT a FROM t WHERE NOT (a = 1, 2)',
    'SELECT a FROM t WHERE NOT ((a = 1))',
    'SELECT a FROM t WHERE NOT (a = 1) BETWEEN 1 AND 2',
    'SELECT NOT (a = 1) AS x FROM t',
    'SELECT a FROM t WHERE not (a = 1)',
    'SELECT a FROM t WHERE NOT(a = 1)',
    'SELECT a FROM t WHERE NOT (a) OVER (ORDER BY a) = 1',
  ]
  for (const sql of CORE) {
    functionNotSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AND /g, '  and  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT a FROM t WHERE NOT ()',
    'SELECT a FROM t WHERE NOT (a = 1',
    'SELECT a FROM t WHERE NOT (a = 1))',
    'SELECT a FROM t WHERE NOT (SELECT 1, 2)',
    'SELECT a FROM t WHERE NOT (SELECT a FROM t)',
    'SELECT a FROM t WHERE NOT (a = 1) = (b = 2) = 1',
    'SELECT a FROM t WHERE NOT NOT (a = 1)',
    'SELECT a FROM t WHERE NOT EXISTS (SELECT 1 FROM t)',
    'SELECT a FROM t WHERE NOT (a = 1) COLLATE utf8mb4_bin COLLATE utf8mb4_bin',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(functionNotSection)

// modifier: `UPDATE [LOW_PRIORITY ...] [IGNORE] tbl`. Peggy keeps every LOW_PRIORITY in `priority`
// (lowercased, repeats allowed), IGNORE becomes `ignore: 'ignore'`, and both are rejected in the other order.
const modifierSection: Section = { name: 'modifier', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => modifierSection.inputs.push({ sql, kind })
  const CORE = [
    'UPDATE IGNORE t SET a = 1',
    'UPDATE LOW_PRIORITY t SET a = 1',
    'UPDATE LOW_PRIORITY IGNORE t SET a = 1',
    'UPDATE LOW_PRIORITY LOW_PRIORITY t SET a = 1',
    'UPDATE LOW_PRIORITY LOW_PRIORITY IGNORE t SET a = 1',
    'UPDATE IGNORE db.t SET a = 1 WHERE b = 2 ORDER BY a LIMIT 2',
    'UPDATE IGNORE t AS x SET x.a = 1',
    'UPDATE low_priority t SET a = 1',
    'UPDATE Ignore t SET a = 1',
    'UPDATE LOW_PRIORITY ignore t SET a = 1',
  ]
  for (const sql of CORE) {
    modifierSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ SET /g, '  set  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'UPDATE IGNORE IGNORE t SET a = 1',
    'UPDATE IGNORE LOW_PRIORITY t SET a = 1',
    'UPDATE LOW_PRIORITY IGNORE LOW_PRIORITY t SET a = 1',
    'UPDATE LOW_PRIORITY IGNORE IGNORE t SET a = 1',
    'UPDATE IGNORE SET a = 1',
    'UPDATE LOW_PRIORITY SET a = 1',
    'UPDATE QUICK t SET a = 1',
    'UPDATE LOW_PRIORITY t SET LOW_PRIORITY = 1',
    'UPDATE LOW_PRIORITY QUICK t SET a = 1',
    'UPDATE LOW_PRIORITY t SET a = 1 IGNORE',
    'UPDATE LOW_PRIORITY IGNORE t',
    'UPDATE IGNORE t SET a = 1 LOW_PRIORITY',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(modifierSection)

// table-option: table options before a select tail, `CREATE TABLE t (cols) ENGINE=x [IGNORE|REPLACE] AS SELECT`,
// and the COMMENT table option. Peggy keeps the options on table_options after create_definitions, and
// rejects a comma before the select tail. A double-quoted COMMENT and a backslash in it decline.
const tableOptionSection: Section = { name: 'table-option', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => tableOptionSection.inputs.push({ sql, kind })
  const CORE = [
    'CREATE TABLE t (a INT) ENGINE=MEMORY AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY IGNORE AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY REPLACE SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE MEMORY AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY SELECT 1 AS x',
    'CREATE TABLE t (a INT) AUTO_INCREMENT=5 IGNORE AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY ENGINE=INNODB AS SELECT 1 AS x',
    "CREATE TABLE t (a INT) COMMENT='hi' AS SELECT 1 AS x",
    "CREATE TABLE t (a INT) COMMENT 'hi' AS SELECT 1 AS x",
    "CREATE TABLE t (a INT) COMMENT='' AS SELECT 1 AS x",
    "CREATE TABLE t (a INT) COMMENT='hi'",
    "CREATE TABLE t (a INT) ENGINE=MEMORY COMMENT='hi'",
    "CREATE TABLE t (a INT) ENGINE=MEMORY, COMMENT='hi' AS SELECT 1 AS x",
    "CREATE TABLE t (a INT) COMMENT='hi' IGNORE SELECT 1 AS x",
  ]
  for (const sql of CORE) {
    tableOptionSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, '  as  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'CREATE TABLE t (a INT) ENGINE=MEMORY, AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY, IGNORE AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY, SELECT 1 AS x',
    'CREATE TABLE t (a INT) IGNORE ENGINE=MEMORY AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY IGNORE IGNORE AS SELECT 1 AS x',
    'CREATE TABLE t (a INT) COMMENT="hi" AS SELECT 1 AS x',
    "CREATE TABLE t (a INT) COMMENT='it''s' AS SELECT 1 AS x",
    'CREATE TABLE t (a INT) COMMENT=\'a\\b\' AS SELECT 1 AS x',
    "CREATE TABLE t (a INT) COMMENT= AS SELECT 1 AS x",
    "CREATE TABLE t (a INT) COMMENT 'a' 'b' AS SELECT 1 AS x",
    "CREATE TABLE t (a INT) COMMENT=5 AS SELECT 1 AS x",
    "CREATE TABLE t (a INT) COMMENT 'hi' COMMENT 'ho' AS SELECT 1 AS x",
    'CREATE TABLE t (a INT) ENGINE=MEMORY AS SELECT 1 AS x UNION SELECT 2 AS y',
    'CREATE TABLE t (a INT) ENGINE=MEMORY AS SELECT a FROM (SELECT 1 AS a) AS d',
    'CREATE TABLE t (a INT) ENGINE=MEMORY AS SELECT (SELECT 1) AS x',
    'CREATE TABLE t (a INT) ENGINE=MEMORY AS (SELECT 1 AS x)',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(tableOptionSection)

// Replay saved regressions first, so earlier failures stay visible.
interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []
let handled = 0
let declined = 0
let controlMisses = 0

const corrected: Record<Rule, number> = { R1: 0, R2: 0 }
function toSide(result: RunResult): Side {
  return result.ok ? { ok: true } : { ok: false, err: result.error as unknown as ErrorSide }
}

function check(sql: string, kind: string): boolean {
  let baselineThrew = false
  for (const { opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const basRes = run(() => baseline[api](sql, opts))
      const candRes = run(() => candidate[api](sql, opts))
      if (!basRes.ok) baselineThrew = true
      if (encode(candRes) !== encode(basRes)) {
        // The CREATE TABLE empty-tail correction (R1, R2) is accepted only when the shared classifier matches it.
        const rule = classifyCorrection(sql, toSide(basRes), toSide(candRes))
        if (rule !== null) {
          corrected[rule] += 1
        } else {
          problems.push({ sql, kind: `${api}-${opts.trimQuery === false ? 'notrim' : 'default'}`, detail: 'candidate public result differs from baseline' })
        }
      }
    }
  }
  // Success, failure, then the same success again on one candidate instance: state must not leak.
  const first = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  run(() => candidate.parse('CREATE TABLE x (a INT DEFAULT (', OPTION_SETS[0].opts))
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

const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b72-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}

// Corpus calls for each section: every corpus call whose SQL contains the section's keyword.
// window: frame bounds in OVER (...) and named windows. Peggy accepts FOLLOWING as the start bound
// of BETWEEN, and rejects a single FOLLOWING bound. Named windows (OVER w with a WINDOW clause) decline.
const windowSection: Section = { name: 'window', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => windowSection.inputs.push({ sql, kind })
  const CORE = [
    'SELECT id, SUM(v) OVER (ORDER BY id ROWS BETWEEN 1 FOLLOWING AND 2 FOLLOWING) AS s FROM t',
    'SELECT id, SUM(v) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS s FROM t',
    'SELECT id, SUM(v) OVER (ROWS BETWEEN UNBOUNDED FOLLOWING AND 1 FOLLOWING) AS s FROM t',
    'SELECT id, SUM(v) OVER (PARTITION BY g ORDER BY id RANGE BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) AS s FROM t',
    'SELECT id, SUM(v) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS s FROM t',
    'SELECT id, LAST_VALUE(v) OVER (PARTITION BY grp ORDER BY id ROWS BETWEEN 1 FOLLOWING AND 2 FOLLOWING) AS l FROM t',
  ]
  for (const sql of CORE) {
    windowSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT SUM(v) OVER (ORDER BY id ROWS 1 FOLLOWING) FROM t',
    'SELECT SUM(v) OVER (ROWS 1 FOLLOWING) FROM t',
    'SELECT SUM(v) OVER (ROWS BETWEEN 1 FOLLOWING AND 1 PRECEDING) FROM t',
    'SELECT SUM(v) OVER (ROWS BETWEEN 2 FOLLOWING AND UNBOUNDED PRECEDING) FROM t',
    'SELECT SUM(v) OVER (ROWS BETWEEN CURRENT ROW AND 1 PRECEDING) FROM t',
    'SELECT SUM(v) OVER (ROWS BETWEEN 1 FOLLOWING AND CURRENT ROW) FROM t',
    'SELECT SUM(v) OVER (ROWS BETWEEN 1 FOLLOWING AND 2 FOLLOWING EXCLUDE CURRENT ROW) FROM t',
    'SELECT SUM(v) OVER (GROUPS BETWEEN 1 FOLLOWING AND 2 FOLLOWING) FROM t',
    'SELECT SUM(v) OVER w FROM t WINDOW w AS (ORDER BY id) ORDER BY id',
    'SELECT SUM(v) OVER W FROM t WINDOW w AS (ORDER BY id) ORDER BY id',
    'SELECT SUM(v) OVER missing FROM t',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(windowSection)

const CORPUS_MATCH: Record<string, RegExp> ={ 'default-value': /\bDEFAULT\b/i, 'sounds-like': /\bSOUNDS\s+LIKE\b/i, 'function-collate': /\)\s*COLLATE\s/i, 'from-dual': /\bFROM\s+DUAL\b/i, 'unary-binary': /\bBINARY\b/i, 'function-not': /\bNOT\s*\(/i, 'modifier': /\bUPDATE\s+(LOW_PRIORITY|IGNORE)\b/i, 'table-option': /\bCREATE\s+TABLE\b[^;]*\)\s*(ENGINE|AUTO_INCREMENT|COMMENT|IGNORE|REPLACE|AS|SELECT)\b/i, 'window': /\bOVER\b|\bWINDOW\s+\w+\s+AS\b/i, 'row-function': /\b(ROW|CURRENT_ROLE)\b/i, 'niladic-time': /\b(CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP|LOCALTIME|LOCALTIMESTAMP)\b/i, 'delete-alias': /^\s*DELETE\s+FROM\s+(`[^`]+`|\w+)(\.(`[^`]+`|\w+))?\s+(AS\s+)?(?!WHERE\b|ORDER\b|LIMIT\b)\w+(?!\.)\b/i }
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
    const file = path.join(OUT.dir(), `b72-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`corrected: ${corrected.R1 + corrected.R2} (R1 ${corrected.R1}, R2 ${corrected.R2})`)
console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
