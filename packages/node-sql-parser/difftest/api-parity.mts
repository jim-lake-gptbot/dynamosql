// Parser API parity: candidate build (build/mysql.mjs) against the frozen Peggy reference
// (bench/baseline/mysql.mjs, projected with nested-projection.mts on the reference side only).
//
// Run from the package dir: node --import tsx difftest/api-parity.mts
//
// (a) Every manifest occurrence: candidate astify() must deep-equal candidate parse().ast (same
//     keys in the same order, holes and undefined included), and success or failure must agree.
//     Candidate parse() is compared with the projected frozen parse(), envelope included.
// (b) The six AST-only hits that full parsing declines: both outcomes are locked explicitly.
// (c) Successful SELECT occurrences: ordered tableList and columnList from the helpers must equal
//     the parse() envelope lists. The envelope itself is compared with the frozen reference in (a).
// (d) Fixtures: list helpers, whitelist, locations, comments, semicolons, multiple statements,
//     trimQuery, option forms, mutation, reuse after an error, and full error fields.
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { pathToFileURL } from 'node:url'
import { buildCorpusManifest, readFrozenIdentity } from '../bench/manifest.mjs'
import { BASELINE_BUILD, CANDIDATE_BUILD } from './build-candidate.mts'
import { referenceParser } from './nested-projection.mts'
import { classifyTrim, type TrimRule } from './trim-classifier.mts'
import type { ErrorSide, Side } from './ctas-empty-tail-classifier.mts'

interface ParserLike {
  parse(sql: string, opt?: unknown): unknown
  astify(sql: string, opt?: unknown): unknown
  tableList(sql: string, opt?: unknown): unknown
  columnList(sql: string, opt?: unknown): unknown
  whiteListCheck(sql: string, whiteList?: string[], opt?: unknown): unknown
}
type ParserCtor = new () => ParserLike

const Candidate = ((await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: ParserCtor }).Parser
const Reference = ((await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: ParserCtor }).Parser

interface ErrorFields { name: string, message: string, expected: unknown, found: unknown, location: unknown }
type Outcome = { ok: true, value: unknown } | { ok: false, error: ErrorFields }

const OPT = { database: 'MySQL' }
const SELECT_RE = /^\s*(\(\s*)*select\b/i

function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as { name?: unknown, message?: unknown, expected?: unknown, found?: unknown, location?: unknown }
    return {
      ok: false,
      error: { name: String(e.name), message: String(e.message), expected: e.expected, found: e.found, location: e.location },
    }
  }
}

function show(value: unknown): string {
  return inspect(value, { depth: 2, breakLength: Infinity }).slice(0, 200)
}

// Returns the first difference, or null. Checks prototype, array-ness, own keys in order (holes and
// undefined values included), enumerability, and values recursively.
function strictDiff(a: unknown, b: unknown, at = '$'): string | null {
  if (Object.is(a, b)) return null
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return `${at}: ${show(a)} != ${show(b)}`
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${at}: prototype differs`
  if (Array.isArray(a) !== Array.isArray(b)) return `${at}: array-ness differs`
  const ka = Reflect.ownKeys(a)
  const kb = Reflect.ownKeys(b)
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) {
    return `${at}: keys ${show(ka.map(String))} != ${show(kb.map(String))}`
  }
  for (const k of ka) {
    const da = Object.getOwnPropertyDescriptor(a, k)
    const db = Object.getOwnPropertyDescriptor(b, k)
    if (da?.enumerable !== db?.enumerable) return `${at}.${String(k)}: enumerability differs`
    const diff = strictDiff(Reflect.get(a, k), Reflect.get(b, k), `${at}.${String(k)}`)
    if (diff !== null) return diff
  }
  return null
}

function compareOutcome(candidate: Outcome, reference: Outcome): string | null {
  if (candidate.ok !== reference.ok) return `candidate ok=${candidate.ok} reference ok=${reference.ok}`
  if (candidate.ok && reference.ok) return strictDiff(candidate.value, reference.value)
  if (!candidate.ok && !reference.ok) return strictDiff(candidate.error, reference.error)
  return 'unreachable'
}

interface Mismatch { id: string, check: string, detail: string }
const mismatches: Mismatch[] = []
// The only known structural difference from the frozen reference. MySQL 8.4 gives && higher
// precedence than || (`SELECT 1 || 0 && 0` returns 1, which is 0 under || first). The candidate
// tree (1 && 0) || 1 follows that rule, and the frozen tree 1 && (0 || 1) does not. The frozen
// reference is not repinned. Any other difference fails the run, and so does this one going missing.
const KNOWN_REFERENCE_DIFF = {
  id: 'expression/operator_logical_alias.sql#15',
  check: 'parse-vs-frozen',
  detail: "$.ast.columns.0.expr.operator: '||' != '&&'",
}
const knownSeen = new Set<string>()

// TRIM correction, rule T1 only (baseline accepts, candidate rejects an empty or comma argument list).
// A difference is accepted only when the classifier matches it. Every other difference is recorded.
const trimCorrected: Record<TrimRule, number> = { T1: 0 }
const trimCorrectedSql = new Set<string>()
function toSide(outcome: Outcome): Side {
  return outcome.ok ? { ok: true } : { ok: false, err: outcome.error as unknown as ErrorSide }
}
function trimRuleFor(sql: string, cand: Outcome, ref: Outcome): TrimRule | null {
  return classifyTrim(sql, toSide(ref), toSide(cand))
}
function recordParse(id: string, sql: string, cand: Outcome, ref: Outcome): void {
  const detail = compareOutcome(cand, ref)
  if (detail === null) return
  const rule = trimRuleFor(sql, cand, ref)
  if (rule === null) {
    record(id, 'parse-vs-frozen', detail)
    return
  }
  trimCorrected[rule] += 1
  trimCorrectedSql.add(sql)
}
function record(id: string, check: string, detail: string | null): void {
  if (detail === null) return
  if (id === KNOWN_REFERENCE_DIFF.id && check === KNOWN_REFERENCE_DIFF.check && detail === KNOWN_REFERENCE_DIFF.detail) {
    knownSeen.add(id)
    return
  }
  mismatches.push({ id, check, detail })
}

const cand = new Candidate()
// Reference is projected on every parse() and astify() result. Used read-only.
const ref = referenceParser(new Reference()) as unknown as ParserLike
const refParseCache = new Map<string, Outcome>()
function refParse(sql: string): Outcome {
  let out = refParseCache.get(sql)
  if (out === undefined) {
    out = run(() => ref.parse(sql, OPT))
    refParseCache.set(sql, out)
  }
  return out
}

// Pure function of the SQL text, so results are cached per distinct statement. Every occurrence
// is still compared.
const frozen = readFrozenIdentity()
const manifest = buildCorpusManifest()
assert.equal(manifest.identitySha256, frozen.identitySha256, 'manifest identity drift')

const counts = { occurrences: 0, successes: 0, rejections: 0, selectSuccesses: 0, listChecks: 0 }

// (a) and (c)
for (const { id, sql } of manifest.inputs) {
  counts.occurrences += 1
  const astOut = run(() => cand.astify(sql, OPT))
  const parseOut = run(() => cand.parse(sql, OPT))
  if (astOut.ok !== parseOut.ok) {
    record(id, 'astify-vs-parse success', `astify ok=${astOut.ok} parse ok=${parseOut.ok}`)
    continue
  }
  if (astOut.ok && parseOut.ok) {
    counts.successes += 1
    record(id, 'astify-vs-parse.ast', strictDiff(astOut.value, (parseOut.value as { ast: unknown }).ast))
  } else if (!astOut.ok && !parseOut.ok) {
    counts.rejections += 1
    record(id, 'astify-vs-parse error', strictDiff(astOut.error, parseOut.error))
  }
  recordParse(id, sql, parseOut, refParse(sql))

  if (parseOut.ok && SELECT_RE.test(sql)) {
    counts.selectSuccesses += 1
    const envelope = parseOut.value as { tableList: unknown, columnList: unknown }
    counts.listChecks += 1
    record(id, 'tableList helper vs envelope', strictDiff(cand.tableList(sql, OPT), envelope.tableList))
    record(id, 'columnList helper vs envelope', strictDiff(cand.columnList(sql, OPT), envelope.columnList))
  }
}

// (b) Six AST-only hits that full parsing declines. Both outcomes are asserted explicitly.
const AST_ONLY_DECLINED = [
  'join/join_on_subquery.sql#36',
  'join/join_on_subquery.sql#37',
  'select/derived_table.sql#32',
  'select/select_list_subquery.sql#11',
  'select/subquery.sql#43',
  'select/subquery.sql#44',
]

// The TRIM correction case, checked by hand. The candidate must reject it, and parse() and astify()
// must return the same error (name, message, location).
const TRIM_EMPTY_ID = 'expression/function_edge_cases_error.sql#8'
const trimEmptySql = manifest.inputs.find((x) => x.id === TRIM_EMPTY_ID)?.sql
assert.equal(trimEmptySql, 'SELECT TRIM("", "") AS result', `${TRIM_EMPTY_ID} text changed`)
{
  const candParse = run(() => cand.parse(trimEmptySql, OPT))
  const candAst = run(() => cand.astify(trimEmptySql, OPT))
  assert.equal(candParse.ok, false, 'candidate parse must reject TRIM("", "")')
  assert.equal(candAst.ok, false, 'candidate astify must reject TRIM("", "")')
  assert.equal(candAst.error.name, candParse.error.name)
  assert.equal(candAst.error.message, candParse.error.message)
  assert.deepEqual(candAst.error.location, candParse.error.location)
  assert.equal(trimRuleFor(trimEmptySql, candParse, refParse(trimEmptySql)), 'T1', 'TRIM("", "") must classify as T1')
}

// Self-check: mutated differences that the classifier must reject.
{
  const acceptedRef: Outcome = { ok: true, value: {} }
  const rejectedCand: Outcome = {
    ok: false,
    error: { name: 'SyntaxError', message: 'x', expected: [], found: null, location: { start: { offset: 12, line: 1, column: 13 }, end: { offset: 12, line: 1, column: 13 } } },
  }
  assert.equal(trimRuleFor('SELECT ABS("", "") AS result', rejectedCand, acceptedRef), null, 'non-TRIM SQL must not be accepted')
  assert.equal(trimRuleFor('SELECT TRIM(a) AS result', rejectedCand, acceptedRef), null, 'TRIM(a) reject must not be accepted')
  assert.equal(trimRuleFor('SELECT TRIM("", "") AS result', { ok: true, value: {} }, acceptedRef), null, 'accept to accept must not be accepted')
}

const sqlById = new Map<string, string>(manifest.inputs.map((x) => [x.id, x.sql]))
for (const id of AST_ONLY_DECLINED) {
  const sql = sqlById.get(id)
  assert.ok(sql !== undefined, `missing manifest id ${id}`)
  const astOut = run(() => cand.astify(sql, OPT))
  const parseOut = run(() => cand.parse(sql, OPT))
  assert.equal(astOut.ok, true, `${id}: candidate astify must succeed`)
  assert.equal(parseOut.ok, true, `${id}: candidate parse must succeed`)
  const refAst = run(() => ref.astify(sql, OPT))
  record(id, 'AST-only astify vs frozen', compareOutcome(astOut, refAst))
  record(id, 'AST-only parse vs frozen', compareOutcome(parseOut, refParse(sql)))
}

// (d) Fixtures. Each check runs one call on candidate and on the projected reference.
function checkBoth(label: string, call: (p: ParserLike) => unknown): void {
  const diff = compareOutcome(run(() => call(cand)), run(() => call(ref)))
  record(`fixture:${label}`, 'candidate vs frozen', diff)
}

const LIST_SQL = [
  'SELECT a, (SELECT c FROM u) FROM t AS f',
  'SELECT a FROM t WHERE b IN (SELECT e FROM z) AND b IN (SELECT c FROM u)',
  'SELECT x.a FROM db.t AS x JOIN (SELECT id FROM v) AS d ON x.id = d.id',
  'SELECT a FROM t UNION SELECT b FROM u ORDER BY 1',
  'SELECT a FROM (SELECT b AS a FROM t1 UNION ALL SELECT c FROM t2) AS dt',
]
for (const sql of LIST_SQL) {
  checkBoth(`tableList ${sql}`, (p) => p.tableList(sql, OPT))
  checkBoth(`columnList ${sql}`, (p) => p.columnList(sql, OPT))
  checkBoth(`parse ${sql}`, (p) => p.parse(sql, OPT))
  checkBoth(`astify ${sql}`, (p) => p.astify(sql, OPT))
}

// Whitelist denial for inner references. The check returns undefined on success.
const WL_SQL = 'SELECT a, (SELECT c FROM u) FROM t AS f'
const WL_CASES: Array<[string, string[]]> = [
  ['denied inner table', ['select::null::a', 'select::null::c', 'select::null::t']],
  ['allowed inner table', ['select::null::a', 'select::null::c', 'select::null::t', 'select::null::u']],
  ['wildcard table', ['select::(.*)::(.*)']],
  ['empty list', []],
]
for (const [label, wl] of WL_CASES) {
  checkBoth(`whiteList ${label}`, (p) => p.whiteListCheck(WL_SQL, wl, OPT))
}
checkBoth('whiteList no list', (p) => p.whiteListCheck(WL_SQL, undefined, OPT))

// Options and input-shape fixtures.
const LOC_OPT = { database: 'MySQL', parseOptions: { includeLocations: true } }
const LOC_OPT_OFF = { database: 'MySQL', parseOptions: { includeLocations: false } }
const TRIM_OFF = { database: 'MySQL', trimQuery: false }
const SHAPE_SQL = [
  'SELECT a /* client comment */ FROM t',
  '/* lead */ SELECT 1',
  'SELECT a FROM t -- trailing\n',
  'SELECT 1 # hash comment\n',
  'SELECT 1;',
  'SELECT 1; ',
  'SELECT 1;;',
  'SELECT 1 ;',
  'SELECT 1; SELECT 2;',
  'SELECT a FROM t; SELECT b FROM u',
  '  SELECT 1  ',
  '\nSELECT a FROM t\n',
]
const OPTION_FORMS: Array<[string, unknown]> = [
  ['undefined', undefined],
  ['database', OPT],
  ['locations', LOC_OPT],
  ['locations off', LOC_OPT_OFF],
  ['trimQuery false', TRIM_OFF],
]
for (const sql of SHAPE_SQL) {
  for (const [label, opt] of OPTION_FORMS) {
    checkBoth(`parse ${label} ${JSON.stringify(sql)}`, (p) => p.parse(sql, opt))
    checkBoth(`astify ${label} ${JSON.stringify(sql)}`, (p) => p.astify(sql, opt))
  }
}

// Mutation of returned values must not change later calls.
const MUT_SQL = 'SELECT a, (SELECT c FROM u) FROM t AS f'
{
  const first = cand.parse(MUT_SQL, OPT) as { tableList: string[], columnList: string[], ast: { type: string } }
  first.tableList.push('mutated')
  first.columnList.length = 0
  first.ast.type = 'mutated'
  record('fixture:mutation parse', 'later call vs frozen', compareOutcome(run(() => cand.parse(MUT_SQL, OPT)), refParse(MUT_SQL)))
  const astFirst = cand.astify(MUT_SQL, OPT) as { type: string }
  astFirst.type = 'mutated'
  checkBoth('mutation astify (after mutation)', (p) => p.astify(MUT_SQL, OPT))
  const astAgain = run(() => cand.astify(MUT_SQL, OPT))
  record('fixture:mutation astify', 'later call vs frozen', compareOutcome(astAgain, run(() => ref.astify(MUT_SQL, OPT))))
}

// Malformed inputs: full error fields must match the frozen reference, including ordered expected
// entries with duplicates.
const BAD_SQL = [
  '',
  '   ',
  'SELECT FROM',
  'SELECT a FROM',
  'SELECT a FROM t WHERE',
  'SELECT (SELECT 1',
  'SELECT a FROM t WHERE b IN (1,',
  'SELECT 1 +',
  'SELECT a FROM t JOIN',
  'SELECT * FROM t LIMIT',
  'SELECT a,, b FROM t',
  'SELECT CASE WHEN 1 THEN 2 FROM t',
  'SELECT a FROM t ORDER BY',
  'SELECT 1 FROM t UNION',
  'SELECT a FROM t GROUP BY a HAVING',
  'SELECT a FROM t WHERE b = 1 AND',
  'SELECT 1; SELECT FROM',
  'SELECT 1 WHERE 1 = = 2',
]
for (const sql of BAD_SQL) {
  for (const [label, opt] of OPTION_FORMS.slice(0, 3)) {
    checkBoth(`error parse ${label} ${JSON.stringify(sql)}`, (p) => p.parse(sql, opt))
    checkBoth(`error astify ${label} ${JSON.stringify(sql)}`, (p) => p.astify(sql, opt))
  }
}

// Reuse after an error: the bad call's error repeats, and the next valid call matches the reference.
{
  const bad = 'SELECT FROM'
  const good = 'SELECT a FROM t'
  const e1 = run(() => cand.parse(bad, OPT))
  const v = run(() => cand.parse(good, OPT))
  const e2 = run(() => cand.parse(bad, OPT))
  record('fixture:reuse after error', 'repeat error', compareOutcome(e2, e1))
  record('fixture:reuse after error', 'valid after error', compareOutcome(v, refParse(good)))
  record('fixture:reuse after error', 'error vs frozen', compareOutcome(e1, refParse(bad)))
}

// Report.
console.log(
  `api-parity: occurrences=${counts.occurrences} successes=${counts.successes} rejections=${counts.rejections} ` +
  `selectSuccesses=${counts.selectSuccesses} listChecks=${counts.listChecks} ` +
  `distinctReferenceParses=${refParseCache.size} mismatches=${mismatches.length}`,
)
for (const m of mismatches.slice(0, 50)) {
  console.log(`MISMATCH ${m.id} [${m.check}]: ${m.detail.slice(0, 200)}`)
}
if (!knownSeen.has(KNOWN_REFERENCE_DIFF.id)) {
  mismatches.push({ id: KNOWN_REFERENCE_DIFF.id, check: 'known difference missing', detail: 'expected frozen diff not seen' })
}
console.log(`api-parity: known frozen difference seen=${knownSeen.size}`)
console.log(`corrected: ${trimCorrectedSql.size} (T1 ${trimCorrected.T1})`)
if (mismatches.length > 0) {
  process.exitCode = 1
} else {
  console.log('api-parity: all checks passed')
}
