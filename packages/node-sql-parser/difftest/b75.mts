import { referenceParser } from './nested-projection.mts'
// Client wrapping groups for the fast path: leading and trailing comments, `;` terminators, hints,
// unclosed comments, delimiters inside quotes, empty statements, inline and `--`/`#` comments,
// placeholders and two-statement batches. Each group wraps a sample of corpus statements plus
// hand-written statements. Each input is compared with frozen Peggy, using parse and astify, with
// default and trimQuery:false options.
//
// For every input:
//   - the candidate public result (parse and astify) must equal Peggy's, including key order,
//     undefined and error fields;
//   - a tryFast result must not be returned when Peggy's parse throws.
// Each group is counted by fast-path hits (tryFast handled) and fallbacks (UNSUPPORTED).
//
// Mismatches are written to bench-results/mismatches/b75-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b75.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.dirname(HERE)
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b75')
const SAMPLE_SIZE = 300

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

// Corpus sample: an even stride across the manifest so the sample spans the whole corpus.
const manifest = buildCorpusManifest()
const stride = Math.max(1, Math.floor(manifest.inputs.length / SAMPLE_SIZE))
const corpus: string[] = []
for (let i = 0; i < manifest.inputs.length && corpus.length < SAMPLE_SIZE; i += stride) {
  corpus.push(manifest.inputs[i].sql)
}

// Hand-written statements used across groups.
const HAND = [
  'SELECT 1',
  'SELECT a FROM t WHERE b = 1',
  'SELECT ? FROM t',
  'SELECT a FROM t WHERE b = ?',
  'INSERT INTO t VALUES (?, ?)',
  "SELECT 'a;b' FROM t",
  'SELECT a FROM t LIMIT 1',
  'DROP TABLE t',
  'ALTER TABLE t ADD COLUMN c INT',
  'DESC t',
]

// Hand-written groups. Each entry is a full input, so these run as given.
const HAND_INPUTS: { group: string, sql: string }[] = []
const addHand = (group: string, sqls: string[]): void => {
  for (const sql of sqls) HAND_INPUTS.push({ group, sql })
}
addHand('hand/semicolon-in-quotes', [
  "SELECT ';' FROM t",
  "SELECT 'a;' FROM t;",
  'SELECT `a;` FROM t;',
  'SELECT "x;" FROM t ;',
  "SELECT 'a;b;' FROM t; ",
  "SELECT 'x' ; ",
  "SELECT ';;' ;",
  "SELECT 'a'; SELECT ';'",
])
addHand('hand/empty-and-double-semicolon', [
  ';',
  ';;',
  '; ;',
  'SELECT 1;;',
  'SELECT 1; ;',
  'SELECT 1 ; ;',
  'SELECT 1;\n;',
  ' ; ',
])
addHand('hand/trailing-comment-after-semicolon', [
  'SELECT 1; /* x */',
  'SELECT 1;-- x',
  'SELECT 1; # x',
  'SELECT 1; -- x\n',
  'SELECT 1;/* a */ /* b */',
  'SELECT 1; /* unclosed',
])
addHand('hand/hints-and-version-comments', [
  '/*! SELECT 1 */',
  '/*!40101 SELECT 1 */;',
  '/*+ MAX_EXECUTION_TIME(1000) */ SELECT 1',
  '/* c */ /*+ NO_INDEX */ SELECT 1 FROM t',
  'SELECT /*+ NO_INDEX(t) */ a FROM t;',
  '/*! SELECT 1 */; ',
  '/* c */ /*! SELECT 1 */',
])
addHand('hand/unclosed-comment', [
  '/* SELECT 1',
  '/* SELECT 1;',
  '/*',
  '/* c */ /* SELECT 1',
  'SELECT 1 /* open',
  'SELECT 1; /* open',
])
addHand('hand/inline-and-line-comments', [
  'SELECT /* x */ 1',
  'SELECT 1 /* x */',
  'SELECT 1 -- x',
  'SELECT 1 # x',
  '-- x\nSELECT 1',
  '# x\nSELECT 1',
  'SELECT 1 -- x\n;',
  '/* a */\n-- b\nSELECT 1;',
  'SELECT a FROM t WHERE b = 1 /* x */ AND c = 2',
  'SELECT /* a */ a /* b */ FROM /* c */ t /* d */',
])
addHand('hand/placeholders', [
  'SELECT ? FROM t',
  '/* c */ SELECT ? FROM t;',
  'SELECT a FROM t WHERE b = ? AND c = ?;',
  'INSERT INTO t VALUES (?, ?);',
  'UPDATE t SET a = ? WHERE b = ?',
  'SELECT ?',
  '?',
])
addHand('hand/two-statement-batches', [
  'SELECT 1; SELECT 2',
  'SELECT 1;SELECT 2;',
  'SELECT 1;\nSELECT 2;',
  '/* a */ SELECT 1; /* b */ SELECT 2;',
  'SELECT 1; DROP TABLE t',
  'DROP TABLE t; SELECT 1',
  'SELECT 1; ; SELECT 2',
])

// Generated groups wrap the corpus sample and the hand statements in the same way.
interface Group { name: string, inputs: string[] }
const GENERATED: { name: string, wrap: (sql: string) => string }[] = [
  { name: 'gen/combined-comment-semicolon', wrap: (s) => `/* c */ ${s};` },
  { name: 'gen/multiple-leading-comments', wrap: (s) => `/* a */ /* b */ ${s}` },
  { name: 'gen/comment-then-whitespace', wrap: (s) => `/* c */\n\n  ${s}` },
  { name: 'gen/version-comment-wrap', wrap: (s) => `/*! ${s} */` },
  { name: 'gen/hint-comment-wrap', wrap: (s) => `/*+ ${s} */` },
  { name: 'gen/unclosed-comment', wrap: (s) => `/* ${s}` },
  { name: 'gen/double-semicolon', wrap: (s) => `${s};;` },
  { name: 'gen/spaced-semicolons', wrap: (s) => `${s}; ;` },
  { name: 'gen/trailing-semicolon-comment', wrap: (s) => `${s}; /* x */` },
  { name: 'gen/trailing-dash-comment', wrap: (s) => `${s} -- x` },
  { name: 'gen/trailing-hash-comment', wrap: (s) => `${s} # x` },
  { name: 'gen/leading-dash-comment', wrap: (s) => `-- x\n${s}` },
  { name: 'gen/inline-comment-after-keyword', wrap: (s) => s.replace(' ', ' /* x */ ') },
  { name: 'gen/two-statement-batch', wrap: (s) => `${s}; ${s}` },
  { name: 'gen/two-statement-batch-newline', wrap: (s) => `${s};\n${s};` },
]

const groups: Group[] = []
for (const g of GENERATED) {
  groups.push({ name: g.name, inputs: [...corpus, ...HAND].map(g.wrap) })
}
const handGroups = new Map<string, string[]>()
for (const { group, sql } of HAND_INPUTS) {
  const list = handGroups.get(group) ?? []
  list.push(sql)
  handGroups.set(group, list)
}
for (const [name, inputs] of handGroups) groups.push({ name, inputs })

interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []
const stats = new Map<string, { calls: number, handled: number, declined: number, mismatches: number }>()

function check(group: string, sql: string): void {
  const st = stats.get(group) ?? { calls: 0, handled: 0, declined: 0, mismatches: 0 }
  stats.set(group, st)
  st.calls += 1
  let mismatched = false
  for (const { name, opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const base = run(() => baseline[api](sql, opts))
      const cand = run(() => candidate[api](sql, opts))
      if (encode(cand) !== encode(base)) {
        mismatched = true
        problems.push({ sql, kind: `${group} ${api}-${name}`, detail: 'candidate public result differs from baseline' })
      }
    }
  }
  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    mismatched = true
    problems.push({ sql, kind: `${group} tryFast-threw`, detail: String((fast.error as { message?: unknown }).message) })
  } else if (fast.value === UNSUPPORTED) {
    st.declined += 1
  } else {
    st.handled += 1
    const basParse = run(() => baseline.parse(sql, OPTION_SETS[0].opts))
    if (!basParse.ok) {
      mismatched = true
      problems.push({ sql, kind: `${group} fast-handled-peggy-rejects`, detail: 'tryFast returned a result for input Peggy rejects' })
    }
  }
  if (mismatched) st.mismatches += 1
}

const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b75-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check('regression', sql)
}

for (const group of groups) {
  for (const sql of group.inputs) check(group.name, sql)
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `b75-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log('group                                  calls  handled  declined  mismatches')
for (const [name, st] of stats) {
  console.log(`${name.padEnd(38)} ${String(st.calls).padStart(5)}  ${String(st.handled).padStart(7)}  ${String(st.declined).padStart(8)}  ${String(st.mismatches).padStart(10)}`)
}
console.log(`corpus sample: ${corpus.length} of ${manifest.inputs.length}`)
console.log(`problems: ${problems.length}`)
if (problems.length > 0) process.exit(1)
console.log('ok')
