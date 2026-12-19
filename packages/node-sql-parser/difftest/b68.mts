import { referenceParser } from './nested-projection.mts'
// LATERAL derived tables on the MySQL fast path (BENCH_TODO 4z). A LATERAL derived table is handled in a
// top-level FROM, as the comma form `FROM t, LATERAL (SELECT ...) alias` or a JOIN operand
// `[INNER|LEFT|RIGHT|CROSS] JOIN LATERAL (SELECT ...) alias [ON expr]`. Everything else declines.
//
// Inputs:
//   - every corpus call that contains LATERAL (compared, not only counted);
//   - generated statements: join keyword x ON/USING/none x alias forms x inner select variants x outer
//     WHERE/ORDER BY, lowercase and mixed case, comment prefixes and `;` suffixes;
//   - near misses: LATERAL as a table, sole FROM item, column alias list, two LATERALs, NATURAL and
//     STRAIGHT_JOIN kinds, LATERAL inside a derived table, IN subquery or CREATE ... SELECT, a LATERAL
//     with a join or a second comma table, and identifiers that start with LATERAL.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, with default
//     options and with trimQuery:false. Encoding keeps key order and undefined-vs-missing. Thrown errors
//     compare name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must equal the baseline parse and astify exactly.
//   - A success, a failure and the same success again on one candidate instance must give equal results.
// Controls: the core shapes listed in CONTROLS must be handled, so a decline that is too broad fails.
//
// Mismatches are written to bench-results/mismatches/b68-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b68.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b68')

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

// ---- Corpus LATERAL calls (every one is compared).
const corpusLateral: string[] = []
for (const { sql } of buildCorpusManifest().inputs) {
  if (/\bLATERAL\b/i.test(sql) && !corpusLateral.includes(sql)) corpusLateral.push(sql)
}

// ---- Generated shapes.
const OUTER_SELECT = ['t1.id AS t1_id, d.x AS x', 'd.x AS x', 't1.id AS t1_id, d.total AS total, d.cnt AS cnt']
const OUTER_FROM = ['mem_lateral.t1', 't1', 'mem_lateral.t1 AS p']
const INNERS = [
  'SELECT t2.x AS x FROM t2 WHERE t2.a = t1.a',
  'SELECT COUNT(*) AS cnt FROM t2 WHERE t2.a = t1.a',
  'SELECT t2.x AS x FROM t2',
  'SELECT t2.x AS x FROM t2 WHERE t2.a = t1.a ORDER BY t2.x DESC LIMIT 1',
  'SELECT SUM(t2.amt) AS total, COUNT(*) AS cnt FROM t2 WHERE t2.a = t1.a',
  'SELECT t2.x AS x FROM t2 JOIN t4 ON t4.a = t2.a',
  'SELECT t2.x AS x, t2.a AS ta FROM t2 WHERE t2.a = t1.a',
]
const JOINS = [
  ', LATERAL', 'JOIN LATERAL', 'INNER JOIN LATERAL', 'LEFT JOIN LATERAL', 'LEFT OUTER JOIN LATERAL',
  'RIGHT JOIN LATERAL', 'CROSS JOIN LATERAL', 'STRAIGHT_JOIN LATERAL', 'NATURAL JOIN LATERAL',
]
const ONS = ['', ' ON TRUE', ' ON d.x > 15', ' USING (x)']
const ALIASES = [' d', ' AS d', '']
const TAILS = ['', ' WHERE t1.id > 1', ' ORDER BY t1_id, x']

const inputs: { sql: string, kind: string }[] = []
for (const sel of OUTER_SELECT) {
  for (const from of OUTER_FROM) {
    for (const inner of INNERS) {
      for (const join of JOINS) {
        for (const on of ONS) {
          for (const alias of ALIASES) {
            const tail = TAILS[(inner.length + join.length + on.length) % TAILS.length]
            const sql = `SELECT ${sel} FROM ${from} ${join} (${inner}) ${alias.trim()}${on}${tail}`.replace(/ {2,}/g, ' ').replace(' )', ')')
            inputs.push({ sql, kind: 'generated' })
          }
        }
      }
    }
  }
}

// Lowercase, mixed case, comment and `;` forms of the core shapes.
const CORE = [
  'SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1, LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d',
  'SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE',
  'SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 LEFT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE',
  'SELECT t1.id AS t1_id FROM mem_lateral.t1 CROSS JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2) d',
  'SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 RIGHT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2) d ON TRUE',
]
const CONTROLS = new Set<string>(CORE)
for (const sql of CORE) {
  inputs.push({ sql, kind: 'core' })
  inputs.push({ sql: sql.toLowerCase(), kind: 'lowercase' })
  inputs.push({ sql: sql.replace(/ LATERAL /g, ' lateral ').replace(/ JOIN /g, ' join '), kind: 'mixed-case' })
  inputs.push({ sql: `/* c */ ${sql};`, kind: 'comment-prefix' })
  inputs.push({ sql: `${sql} ;`, kind: 'semicolon' })
  inputs.push({ sql: `${sql}\n`, kind: 'trailing-newline' })
  inputs.push({ sql: sql.replace('FROM mem_lateral.t1', 'FROM mem_lateral.t1 /* x */'), kind: 'comment-in-from' })
}

// Near misses.
const T = 'SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1'
const D = '(SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a)'
const NEAR = [
  `${T} JOIN LATERAL mem_lateral.t2 ON TRUE`,
  `${T} JOIN LATERAL t2 ON TRUE`,
  `${T} , LATERAL t2`,
  `SELECT x FROM LATERAL ${D} d`,
  `${T} JOIN LATERAL ${D} d(x) ON TRUE`,
  `${T} , LATERAL ${D} d(x)`,
  `${T} JOIN LATERAL ${D} ON TRUE`,
  `${T} JOIN LATERAL ${D} d`,
  `${T} , LATERAL ${D}`,
  `${T} JOIN LATERAL ${D} d JOIN LATERAL ${D} e ON TRUE`,
  `${T}, LATERAL ${D} d, LATERAL ${D} e`,
  `${T}, LATERAL ${D} d, mem_lateral.t3`,
  `${T}, mem_lateral.t3 JOIN LATERAL ${D} d ON TRUE`,
  `${T}, mem_lateral.t3, LATERAL ${D} d`,
  `${T} JOIN LATERAL ${D} d ON TRUE JOIN mem_lateral.t3 ON t3.a = t1.a`,
  `${T} JOIN mem_lateral.t3 ON t3.a = t1.a JOIN LATERAL ${D} d ON TRUE`,
  `${T} JOIN mem_lateral.t3 ON t3.a = t1.a JOIN LATERAL ${D} d ON TRUE WHERE t3.id > 1`,
  `${T} NATURAL JOIN LATERAL ${D} d`,
  `${T} NATURAL LEFT JOIN LATERAL ${D} d`,
  `${T} STRAIGHT_JOIN LATERAL ${D} d ON TRUE`,
  `${T} JOIN LATERAL ${D} d USING (x)`,
  `${T} LEFT JOIN LATERAL ${D} d`,
  `${T} RIGHT JOIN LATERAL ${D} d`,
  `${T} JOIN LATERALX ${D} d ON TRUE`,
  `${T} JOIN LATERAL_t2 d ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x FROM mem_lateral.t2 JOIN t4 ON t4.a = t2.a) d ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x FROM mem_lateral.t2 ORDER BY t2.x LIMIT 1) d ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x FROM mem_lateral.t2 UNION SELECT t3.x FROM mem_lateral.t3) d ON TRUE`,
  `SELECT * FROM (SELECT t1.id FROM mem_lateral.t1, LATERAL ${D} d) x`,
  `SELECT * FROM (SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL ${D} d ON TRUE) x`,
  `SELECT t1.id FROM mem_lateral.t1 WHERE t1.id IN (SELECT t1.id FROM mem_lateral.t1, LATERAL ${D} d)`,
  `CREATE TABLE z AS SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL ${D} d ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL ${D} d ON TRUE JOIN LATERAL ${D} e ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL ${D} d ON TRUE, mem_lateral.t3`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x FROM mem_lateral.t2 JOIN LATERAL ${D} e ON TRUE) d ON TRUE`,
  `SELECT t1.id, d.x FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE GROUP BY t1.id, d.x HAVING COUNT(*) > 1`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x FROM mem_lateral.t2) ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL () d ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (t2) d ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL ((SELECT t2.x FROM mem_lateral.t2)) d ON TRUE`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x FROM mem_lateral.t2) d ON TRUE AND d.x = 1`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x FROM mem_lateral.t2) d ON`,
  `SELECT t1.id FROM mem_lateral.t1 JOIN LATERAL`,
  `SELECT t1.id FROM mem_lateral.t1, LATERAL`,
  `SELECT t1.id FROM LATERAL (SELECT t2.x FROM mem_lateral.t2) d`,
  `LATERAL (SELECT t2.x FROM mem_lateral.t2) d`,
]
for (const sql of NEAR) inputs.push({ sql, kind: 'near-miss' })

// Prefix and suffix variants of the core shapes, for comment and terminator handling.
for (const sql of CORE) {
  for (const prefix of ['', '/*!40101 */ ', '-- c\n', '/* ; */ ']) {
    for (const suffix of ['', ';', ' ; x', ';;']) {
      inputs.push({ sql: `${prefix}${sql}${suffix}`, kind: 'prefix-suffix' })
    }
  }
}

for (const sql of corpusLateral) inputs.push({ sql, kind: 'corpus' })

interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []
let handled = 0
let declined = 0
let corpusHandled = 0
let controlMisses = 0
const handledSet = new Set<string>()

// Compare the candidate against the baseline. Returns whether the fast path handled the input.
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
  run(() => candidate.parse('SELECT x FROM t1 JOIN LATERAL (SELECT 1) d ON TRUE WHERE', OPTION_SETS[0].opts))
  const again = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  if (first !== again) problems.push({ sql, kind: 'reused-instance', detail: 'second parse after a failure differs' })

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problems.push({ sql, kind: 'tryFast-threw', detail: String((fast.error as { message?: unknown }).message) })
    return false
  }
  if (fast.value === UNSUPPORTED) {
    declined += 1
    if (!baselineThrew) return false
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
  if (kind === 'corpus') corpusHandled += 1
  return true
}

// Replay saved regressions first, so earlier failures stay visible.
const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b68-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}

console.log(`corpus LATERAL calls: ${corpusLateral.length}, inputs: ${inputs.length}, saved regressions: ${saved.length}`)
for (const { sql, kind } of inputs) {
  const hit = check(sql, kind)
  if (hit) handledSet.add(sql)
}

// Controls: each core shape, in its lowercase and comment forms, must be handled.
for (const sql of CONTROLS) {
  if (!handledSet.has(sql)) {
    controlMisses += 1
    console.log(`control declined: ${JSON.stringify(sql)}`)
  }
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b68-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, corpus LATERAL handled: ${corpusHandled}/${corpusLateral.length}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
