import { referenceParser } from './nested-projection.mts'
// First-decline groups converted to fast-path hits, one section per group. Section default-value covers
// column DEFAULT options in CREATE TABLE and ALTER TABLE ... ADD COLUMN: literals, CURRENT_TIMESTAMP
// with and without precision, and DEFAULT (expr). Each section compares every generated input and every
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
// Mismatches are written to bench-results/mismatches/b71-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b71.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b71')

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

// default-value: column DEFAULT options in CREATE TABLE and ALTER TABLE ... ADD COLUMN.
const defaultSection: Section = { name: 'default-value', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => defaultSection.inputs.push({ sql, kind })
  const CORE = [
    'CREATE TABLE t (a INT DEFAULT 1)',
    'CREATE TABLE t (a BOOL DEFAULT TRUE)',
    'CREATE TABLE t (a BOOL DEFAULT FALSE)',
    'CREATE TABLE t (a VARCHAR(10) DEFAULT "dq")',
    "CREATE TABLE t (a VARCHAR(10) DEFAULT 'sq')",
    "CREATE TABLE t (a BIT(1) DEFAULT b'1')",
    'CREATE TABLE t (a DATETIME DEFAULT CURRENT_TIMESTAMP)',
    'CREATE TABLE t (a DATETIME(2) DEFAULT CURRENT_TIMESTAMP(2))',
    'CREATE TABLE t (a DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6))',
    'CREATE TABLE t (a DATETIME DEFAULT NOW())',
    'CREATE TABLE t (a DATETIME DEFAULT LOCALTIMESTAMP)',
    'CREATE TABLE t (a INT, b INT DEFAULT (a + 1))',
    'CREATE TABLE t (a INT DEFAULT (1 + 2))',
    'CREATE TABLE t (a INT DEFAULT (UUID()))',
    'CREATE TABLE t (a VARCHAR(20), b VARCHAR(40) DEFAULT (CONCAT(\'x\', a)))',
    'CREATE TABLE t (a INT DEFAULT (a))',
    'ALTER TABLE t ADD COLUMN e INT DEFAULT (1 + 2)',
    'ALTER TABLE t ADD COLUMN e INT DEFAULT 1',
    'ALTER TABLE t ADD COLUMN e BOOL DEFAULT TRUE',
    'ALTER TABLE t ADD COLUMN e DATETIME DEFAULT CURRENT_TIMESTAMP',
  ]
  for (const sql of CORE) {
    defaultSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ DEFAULT /g, ' default '), 'mixed-case')
    add(sql.replace(/ /g, '  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'CREATE TABLE t (a INT DEFAULT "a" "b")',
    'CREATE TABLE t (a INT DEFAULT (1 + 1)',
    'CREATE TABLE t (a INT DEFAULT (SELECT 1))',
    'CREATE TABLE t (a INT DEFAULT (1, 2))',
    'CREATE TABLE t (a INT DEFAULT (nosuchcol + 1))',
    'CREATE TABLE t (a INT DEFAULT (b + 1), b INT)',
    'CREATE TABLE t (a INT DEFAULT (@v))',
    'CREATE TABLE t (a INT DEFAULT (no_such_fn(1)))',
    'CREATE TABLE t (a DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3.5))',
    'CREATE TABLE t (a DATETIME DEFAULT CURRENT_TIMESTAMP(-1))',
    'CREATE TABLE t (a INT DEFAULT CURRENT_TIMESTAMP(3) COLLATE utf8mb4_bin)',
    'CREATE TABLE t (a INT DEFAULT (1) COLLATE utf8mb4_bin)',
    'CREATE TABLE t (a INT DEFAULT -1)',
    'CREATE TABLE t (a INT DEFAULT +1)',
    'CREATE TABLE t (a INT DEFAULT @v)',
    'CREATE TABLE t (a TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)',
    'ALTER TABLE t ADD COLUMN e INT DEFAULT (1 + 1)',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(defaultSection)

// sounds-like: `a SOUNDS LIKE pattern`, a binary comparison with the same operand rules as LIKE.
const soundsSection: Section = { name: 'sounds-like', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => soundsSection.inputs.push({ sql, kind })
  const CORE = [
    "SELECT a FROM t WHERE a SOUNDS LIKE 'x'",
    'SELECT a FROM t WHERE a SOUNDS LIKE b',
    'SELECT a FROM t WHERE a SOUNDS LIKE "x"',
    "SELECT 'Robert' SOUNDS LIKE 'Rupert' AS sounds_match",
    'SELECT a FROM t WHERE a SOUNDS LIKE NULL',
    'SELECT a FROM t WHERE a SOUNDS LIKE 1',
    "SELECT a FROM t WHERE a SOUNDS LIKE 'x' AND b = 1",
    'SELECT a FROM t WHERE a = b SOUNDS LIKE c',
    "SELECT a FROM t WHERE a SOUNDS LIKE 'x' COLLATE utf8mb4_bin",
    "SELECT a FROM t WHERE a LIKE 'x' SOUNDS LIKE 'y'",
    'SELECT SUM(s SOUNDS LIKE "Robert") AS sounds_sum FROM operator_s',
  ]
  for (const sql of CORE) {
    soundsSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ SOUNDS LIKE /g, ' sounds   like '), 'spacing')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    "SELECT a FROM t WHERE a NOT SOUNDS LIKE 'x'",
    "SELECT a FROM t WHERE a SOUNDS 'x'",
    "SELECT a FROM t WHERE a SOUNDS LIKE 'x' 'y'",
    "SELECT a FROM t WHERE a SOUNDS LIKE 'x' ESCAPE '!'",
    "SELECT a FROM t WHERE a SOUNDS LIKE 'x' COLLATE utf8mb4_bin COLLATE utf8mb4_bin",
    'SELECT a FROM t WHERE a SOUNDS LIKE (1, 2)',
    'SELECT a FROM t WHERE a SOUNDS LIKE b = c',
    'SELECT a FROM t WHERE a SOUNDS LIKE',
    'SELECT a FROM t WHERE a SOUNDSLIKE b',
    "SELECT a FROM t WHERE a SOUNDS LIKE 'x' SOUNDS LIKE 'y'",
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(soundsSection)

// function-collate: `name(args) COLLATE name` on an ordinary function call, where Peggy puts the
// collate node on the function node itself, after `over`.
const functionCollateSection: Section = { name: 'function-collate', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => functionCollateSection.inputs.push({ sql, kind })
  const CORE = [
    'SELECT JSON_QUOTE(s) COLLATE utf8mb4_bin FROM t',
    'SELECT ABS(a) COLLATE utf8mb4_bin AS x FROM t',
    'SELECT CONCAT(a, b) COLLATE utf8mb4_bin FROM t',
    'SELECT ABS(a) collate utf8mb4_bin FROM t',
    'SELECT UPPER(a) COLLATE utf8mb4_bin = b FROM t',
    'SELECT ABS(a) COLLATE utf8mb4_bin FROM t WHERE ABS(b) COLLATE latin1_bin = 1',
    'SELECT JSON_QUOTE(NULL) COLLATE utf8mb4_0900_bin AS quote2',
  ]
  for (const sql of CORE) {
    functionCollateSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ COLLATE /gi, '  COLLATE  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT ABS(a) COLLATE utf8mb4_bin COLLATE utf8mb4_bin FROM t',
    'SELECT ABS(a) COLLATE =x FROM t',
    "SELECT ABS(a) COLLATE 'utf8mb4_bin' FROM t",
    'SELECT ABS(a) COLLATE binary FROM t',
    'SELECT ABS(a) COLLATE FROM t',
    'SELECT COUNT(a) COLLATE utf8mb4_bin FROM t',
    'SELECT ABS(a) OVER () COLLATE utf8mb4_bin FROM t',
    'SELECT ROW_NUMBER() OVER () COLLATE utf8mb4_bin FROM t',
    'SELECT ABS(a) COLLATE t.utf8 FROM t',
    'SELECT ABS(a) COLLATE utf8mb4_bin(1) FROM t',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(functionCollateSection)

// delete-alias: `DELETE FROM tbl [AS] alias`, with the alias as the table and from alias and the
// alias accepted as a column qualifier.
const deleteAliasSection: Section = { name: 'delete-alias', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => deleteAliasSection.inputs.push({ sql, kind })
  const CORE = [
    'DELETE FROM jobs AS j',
    'DELETE FROM jobs j',
    'DELETE FROM jobs AS j WHERE j.id = 1',
    'DELETE FROM jobs j WHERE j.id = 1',
    'DELETE FROM jobs AS j WHERE jobs.id = 1',
    'DELETE FROM jobs AS j WHERE id = 1',
    'DELETE FROM jobs AS j WHERE j.id = 1 ORDER BY j.id',
    'DELETE FROM jobs AS j LIMIT 1',
    'DELETE FROM db.jobs AS j WHERE j.id = 1',
  ]
  for (const sql of CORE) {
    deleteAliasSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, '  as  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'DELETE FROM jobs AS j WHERE k.id = 1',
    'DELETE FROM jobs AS j WHERE db.j.id = 1',
    'DELETE FROM jobs AS j WHERE j.id = 1 AND jobs.id = 2',
    'DELETE FROM jobs AS j WHERE x.id = 1 AND j.id = 2',
    'DELETE FROM jobs AS j AS k',
    'DELETE FROM jobs AS WHERE id = 1',
    'DELETE FROM jobs AS `j` WHERE j.id = 1',
    'DELETE FROM jobs AS j PARTITION (p0)',
    'DELETE FROM jobs AS j, other',
    'DELETE FROM jobs AS j USING jobs',
    'DELETE FROM jobs AS j WHERE j.id = 1 OR id = 2',
    'DELETE FROM jobs AS SELECT',
    'DELETE FROM jobs AS j WHERE j.id = 1;',
    'DELETE FROM jobs AS j IGNORE',
    'DELETE FROM jobs AS j WHERE id IN (SELECT 1)',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(deleteAliasSection)

// from-dual: a bare unquoted DUAL as the whole FROM list. Peggy emits { type: 'dual' } with no table
// names, so tableList is empty and only column references appear in columnList.
const fromDualSection: Section = { name: 'from-dual', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => fromDualSection.inputs.push({ sql, kind })
  const CORE = [
    'SELECT 1 AS a FROM DUAL',
    'SELECT 1 + 1 AS a, \'x\' AS b FROM DUAL',
    'SELECT 1 AS a FROM DUAL WHERE 1 = 1',
    'SELECT COUNT(*) AS c FROM DUAL',
    'SELECT 2 AS a FROM DUAL ORDER BY a LIMIT 1',
    'SELECT 1 FROM DUAL',
    'SELECT a FROM DUAL',
    'SELECT t.a FROM DUAL',
    'SELECT 1 FROM DUAL GROUP BY 1 HAVING 1',
  ]
  for (const sql of CORE) {
    fromDualSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ FROM /g, '  from  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT 1 FROM dual',
    'SELECT 1 FROM `DUAL`',
    'SELECT 1 FROM DUAL AS d',
    'SELECT 1 FROM DUAL d',
    'SELECT 1 FROM DUAL, t',
    'SELECT 1 FROM t, DUAL',
    'SELECT 1 FROM DUAL JOIN t ON 1',
    'SELECT 1 FROM DUAL FOR UPDATE',
    'SELECT 1 FROM DUAL WINDOW w AS ()',
    'SELECT 1 FROM DUAL INTO @x',
    'SELECT 1 FROM DUAL.x',
    'SELECT 1 FROM db.DUAL',
    'SELECT 1 FROM DUAL WHERE a IN (SELECT 1 FROM DUAL)',
    'SELECT * FROM DUAL',
    'SELECT 1 FROM DUALX',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(fromDualSection)

// unary-binary: the BINARY prefix on an expression. Peggy emits unary_expr with operator 'BINARY'
// (uppercased) around the whole unary operand, so BINARY binds tighter than comparison and
// arithmetic operators: `BINARY a = b` is `(BINARY a) = b`.
const unaryBinarySection: Section = { name: 'unary-binary', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => unaryBinarySection.inputs.push({ sql, kind })
  const CORE = [
    "SELECT BINARY 'a' AS b_str",
    "SELECT BINARY 'abc' = 'ABC' AS b_cmp",
    'SELECT BINARY 12 AS b_int',
    'SELECT BINARY NULL AS b_null',
    'SELECT BINARY s AS b_col FROM bin_t',
    "SELECT id FROM bin_t WHERE BINARY s = 'abc' ORDER BY id",
    'SELECT BINARY a + b AS c',
    'SELECT BINARY BINARY a AS c',
    'SELECT BINARY a IS NULL AS c',
    'SELECT BINARY a LIKE b AS c',
    'SELECT BINARY a IN (1) AS c',
    "SELECT BINARY 'a' = BINARY 'b' AS c",
    'SELECT - BINARY a AS c',
    'SELECT ! BINARY a AS c',
    'SELECT BINARY !a AS c',
    'SELECT BINARY ~a AS c',
    'SELECT BINARY -1 AS c',
    'SELECT BINARY t.a AS c FROM t',
    'SELECT BINARY @v AS c',
    'SELECT BINARY a, b AS c',
    "SELECT BINARY 'a' AND 2 AS c",
    'SELECT BINARY s FROM t GROUP BY BINARY s',
    'SELECT BINARY s FROM t ORDER BY BINARY s',
    "SELECT BINARY 'a' COLLATE utf8mb4_bin AS c",
    'SELECT BINARY a COLLATE utf8mb4_bin AS c',
    "SELECT BINARY a -> '$.x' AS c FROM t",
    "SELECT BINARY a ->> '$.x' AS c FROM t",
    'SELECT BINARY CAST(1.5 AS CHAR) AS b_cast',
    "SELECT BINARY CAST('2024-01-02' AS DATE) AS b_date",
    'SELECT BINARY IF(0, 1, 2) AS b_if',
    "SELECT BINARY 'a' || 'b' AS c",
    'SELECT BINARY (a) AS c',
    "SELECT LENGTH(BINARY 'é') AS b_len",
    "SELECT CHAR_LENGTH(BINARY 'é') AS b_clen",
    "SELECT HEX(BINARY 'ab') AS b_hex",
    'SELECT MAX(LENGTH(BINARY s)) AS b_max FROM bin_t',
    'SELECT id, SUM(LENGTH(BINARY s)) OVER () AS b_win FROM bin_t ORDER BY id',
  ]
  for (const sql of CORE) {
    unaryBinarySection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, '  as  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT BINARY',
    'SELECT BINARY NOT a AS c',
    "SELECT BINARY 'a' 'b' AS c",
    'SELECT BINARY FROM t',
    'SELECT BINARY AS c',
    'SELECT BINARY(a, b) AS c',
    'SELECT BINARY s AS c FROM t WHERE BINARY',
    'SELECT BINARY a = ',
    'SELECT BINARY a b AS c',
    'SELECT BINARYa AS c',
    'SELECT BINARY_x AS c',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(unaryBinarySection)

// niladic-time: CURRENT_DATE, CURRENT_TIME, CURRENT_TIMESTAMP, LOCALTIME and LOCALTIMESTAMP.
// Without parentheses Peggy gives an `origin` name node, uppercased, and no `args` key. With
// parentheses it gives a `default` name node that keeps the input spelling, and an args list.
const niladicTimeSection: Section = { name: 'niladic-time', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => niladicTimeSection.inputs.push({ sql, kind })
  const CORE = [
    'SELECT CURRENT_TIMESTAMP AS a',
    'SELECT CURRENT_TIMESTAMP() AS a',
    'SELECT CURRENT_TIMESTAMP(3) AS a',
    'SELECT CURRENT_DATE AS a',
    'SELECT CURRENT_DATE() AS a',
    'SELECT CURRENT_TIME AS a',
    'SELECT CURRENT_TIME(2) AS a',
    'SELECT LOCALTIME AS a',
    'SELECT LOCALTIME(3) AS a',
    'SELECT LOCALTIMESTAMP AS a',
    'SELECT LOCALTIMESTAMP(1) AS a',
    'SELECT CURRENT_TIME COLLATE utf8mb4_bin AS a',
    'SELECT CURRENT_TIMESTAMP IS NOT NULL AS r',
    'SELECT CURRENT_DATE = CURDATE() AS r',
    'SELECT CURRENT_TIMESTAMP(6), CURRENT_DATE AS a FROM t',
  ]
  for (const sql of CORE) {
    niladicTimeSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, '  as  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT CURRENT_TIMESTAMP OVER () AS a',
    'SELECT CURRENT_DATE OVER () AS a',
    'SELECT CURRENT_TIMESTAMP AS',
    'SELECT CURRENT_TIMESTAMP(3, 4) AS a',
    'SELECT CURRENT_DATE_x AS a',
    'SELECT CURRENT_TIMESTAMP a b',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(niladicTimeSection)

// row-function: ROW(...) as a call, and CURRENT_ROLE(). Peggy gives both a `default` name node
// that keeps the input spelling. Bare CURRENT_ROLE is a column reference and is not covered here.
const rowFunctionSection: Section = { name: 'row-function', inputs: [], controls: [] }
{
  const add = (sql: string, kind: string) => rowFunctionSection.inputs.push({ sql, kind })
  const CORE = [
    'SELECT ROW(1, 2) = ROW(1, 2) AS a',
    'SELECT ROW(1) AS a',
    'SELECT ROW(1, 2) <=> ROW(1, NULL) AS a',
    'SELECT ROW(1, 2) = ROW(1, 3) AS a FROM t',
    'SELECT CURRENT_ROLE() AS a',
    'SELECT LENGTH(CURRENT_ROLE()) AS a',
    'SELECT CURRENT_ROLE() = 1 AS a',
  ]
  for (const sql of CORE) {
    rowFunctionSection.controls.push(sql)
    add(sql, 'core')
    add(sql.toLowerCase(), 'lowercase')
    add(sql.replace(/ AS /g, '  as  '), 'double-space')
    add(`${sql};`, 'semicolon')
    add(`/* c */ ${sql}`, 'comment-prefix')
  }
  const NEAR = [
    'SELECT ROW() AS a',
    'SELECT ROW(1, 2 AS a',
    'SELECT ROW(1, 2) = (1, 3) AS a',
    'SELECT CURRENT_ROLE(1) AS a',
    'SELECT ROWX(1) AS a',
  ]
  for (const sql of NEAR) add(sql, 'near-miss')
}
SECTIONS.push(rowFunctionSection)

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

const saved = fs.readdirSync(REGRESSIONS).filter((f) => /^b71-\d+\.json$/.test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}

// Corpus calls for each section: every corpus call whose SQL contains the section's keyword.
const CORPUS_MATCH: Record<string, RegExp> = { 'default-value': /\bDEFAULT\b/i, 'sounds-like': /\bSOUNDS\s+LIKE\b/i, 'function-collate': /\)\s*COLLATE\s/i, 'from-dual': /\bFROM\s+DUAL\b/i, 'unary-binary': /\bBINARY\b/i, 'row-function': /\b(ROW|CURRENT_ROLE)\b/i, 'niladic-time': /\b(CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP|LOCALTIME|LOCALTIMESTAMP)\b/i, 'delete-alias': /^\s*DELETE\s+FROM\s+(`[^`]+`|\w+)(\.(`[^`]+`|\w+))?\s+(AS\s+)?(?!WHERE\b|ORDER\b|LIMIT\b)\w+(?!\.)\b/i }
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
    const file = path.join(OUT.dir(), `b71-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')
