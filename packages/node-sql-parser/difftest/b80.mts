import { referenceParser } from './nested-projection.mts'
// Regression test for LIKE and NOT LIKE with a signed 0x or 0b literal as the pattern (the 60 T26 LIKE
// cases). Frozen Peggy reads `-0x01` after LIKE as the number 0 with the alias `x01` when no alias
// follows, and rejects the forms with a following AND, OR or alias. MySQL 8.4 reads the whole signed
// literal as one unary operand, so the fast path keeps those forms (`unary_expr` with `-` over a
// `full_hex_string` or `bit_string`). MySQL rejects an arithmetic, bitwise, DIV, MOD or IN tail after the
// signed literal, so the fast path declines those and Peggy decides.
//
// Each case below states the MySQL 8.4 server result. Expected outcomes are written independently of
// Peggy. Signed hex and bit forms, `X'..'` and `b'..'`, and SOUNDS LIKE are checked as controls.
//
// Intentional corrections (the candidate differs from frozen Peggy, MySQL accepts the statement):
//   SELECT a LIKE -0x01 | the candidate tree is unary minus over full_hex_string 01, Peggy gives number 0.
// A case is a correction when its `exact` field is set (an object). Every correction carries the exact
// expectation (sign, literal type, digits, LIKE operator, outer operator, alias) written from the SQL text.
// Every other case has `exact: null` and must equal frozen Peggy exactly, or be declined and equal it.
//
// Checks per statement: parse and astify on both option sets, tryFast handled-or-declined, key order
// and undefined handling, a success then failure then success sequence, mutation isolation, and the
// shape guard for SELECT. Corrections also check the exact shape and the column and table lists on tryFast
// and on the public API for each public option set, and that the public result differs from frozen Peggy.
// Exit 1 on any mismatch or expectation failure.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b80.mts

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { assertOrAdapter, orCorrected } from './or-reference.mts'
import { eachAst, holdsForAll } from './guard-util.mts'
import { isSelect } from '../test/types/mysql/types.guard.ts'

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
// `||` inputs are compared with the OR-level grouping (T30 correction, see or-reference.mts).
const baseline = referenceParser(orCorrected(new BaseParser()))
assertOrAdapter(new BaseParser(), { database: 'mysql' })
const candidate = new CandParser()

const DEFAULT_OPTS = { database: 'mysql' }
const NOTRIM_OPTS = { database: 'mysql', trimQuery: false }
const PUBLIC_OPTS = { database: 'MySQL' }
// The public option sets on which every correction is pinned.
const PUBLIC_SETS = [PUBLIC_OPTS, DEFAULT_OPTS, NOTRIM_OPTS]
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

function mutate(value: unknown): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.push('mutated')
    return
  }
  const obj = value as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    const child = obj[key]
    if (Array.isArray(child)) child.push('mutated')
  }
  if (typeof obj.type === 'string') obj.type = 'mutated'
}

const failures: string[] = []
function fail(sql: string, what: string): void {
  failures.push(`${JSON.stringify(sql)}: ${what}`)
  console.log(`MISMATCH ${JSON.stringify(sql)}\n  ${what}`)
}

type Expect = 'handled' | 'declined'
// Expected shape of a correction, written from the SQL text. `like` is the LIKE operator, `outer` is the
// operator above it (null when LIKE is the root), and `alias` is the column alias (null when none).
interface Exact {
  sign: '-' | '+'
  type: 'full_hex_string' | 'bit_string'
  digits: '01' | '11'
  like: 'LIKE' | 'NOT LIKE'
  outer: 'AND' | 'OR' | 'XOR' | '&&' | '||' | null
  alias: 'x' | null
}
// `exact` is null for every case except a correction, where it holds the expected shape.
interface Case { sql: string, expect: Expect, note: string, exact: Exact | null }

// Expected fast-path outcome comes from MySQL 8.4 and the rule in expressions.ts. Handled cases equal
// frozen Peggy unless they carry an `exact` expectation (corrections).
const CASES: Case[] = [
  // Unsigned hex and bit patterns: the same tree in both parsers.
  { sql: 'SELECT a LIKE 0x01', expect: 'handled', note: 'unsigned hex, no tail', exact: null },
  { sql: 'SELECT a LIKE 0x01 AND b', expect: 'handled', note: 'unsigned hex, AND', exact: null },
  { sql: "SELECT a LIKE X'01' AND b", expect: 'handled', note: 'unsigned X literal, AND', exact: null },
  { sql: "SELECT a LIKE X'01' + 1", expect: 'declined', note: 'MySQL 1064 at + 1, unsigned X literal', exact: null },
  { sql: 'SELECT a LIKE 0x01 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, unsigned hex', exact: null },

  // Signed hex and bit patterns followed by a tail MySQL accepts. The candidate keeps the signed
  // literal as a unary minus; these are intentional corrections where Peggy splits off the alias.
  { sql: 'SELECT a LIKE -0x01', expect: 'handled', note: 'signed hex, no tail (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: null, alias: null } },
  { sql: 'SELECT a LIKE +0x01', expect: 'handled', note: 'plus-signed hex, no tail (correction)', exact: { sign: '+', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: null, alias: null } },
  { sql: 'SELECT a LIKE -0b11', expect: 'handled', note: 'signed bit, no tail (correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'LIKE', outer: null, alias: null } },
  { sql: 'SELECT a NOT LIKE -0x01', expect: 'handled', note: 'NOT LIKE signed hex (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'NOT LIKE', outer: null, alias: null } },
  { sql: 'SELECT a NOT LIKE +0x01', expect: 'handled', note: 'NOT LIKE plus-signed hex (correction)', exact: { sign: '+', type: 'full_hex_string', digits: '01', like: 'NOT LIKE', outer: null, alias: null } },
  { sql: 'SELECT a NOT LIKE -0b11', expect: 'handled', note: 'NOT LIKE signed bit (correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'NOT LIKE', outer: null, alias: null } },
  { sql: 'SELECT a LIKE -0x01 AND b', expect: 'handled', note: 'signed hex then AND (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: 'AND', alias: null } },
  { sql: 'SELECT a LIKE -0x01 OR 0', expect: 'handled', note: 'signed hex then OR (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: 'OR', alias: null } },
  { sql: 'SELECT a LIKE -0x01 AS x', expect: 'handled', note: 'signed hex with explicit alias (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: null, alias: 'x' } },
  { sql: 'SELECT a LIKE -0x01 x', expect: 'handled', note: 'signed hex with implicit alias, MySQL accepts (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: null, alias: 'x' } },
  { sql: 'SELECT a LIKE -0x01 || 1', expect: 'handled', note: '|| is OR in MySQL 8.4 default sql_mode, so it groups outside LIKE (T30 correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: '||', alias: null } },
  { sql: 'SELECT a LIKE -0x01 && 1', expect: 'handled', note: '&& tail MySQL accepts (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: '&&', alias: null } },
  { sql: 'SELECT a LIKE -0x01 XOR 0', expect: 'handled', note: 'XOR tail MySQL accepts (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: 'XOR', alias: null } },
  { sql: 'SELECT a NOT LIKE -0b11 XOR 0 AS x', expect: 'handled', note: 'NOT LIKE signed bit, XOR, alias (correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'NOT LIKE', outer: 'XOR', alias: 'x' } },
  { sql: 'SELECT a LIKE -0b11 || 1', expect: 'handled', note: '|| is OR, groups outside LIKE; frozen Peggy rejects this form (T30 correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'LIKE', outer: '||', alias: null } },

  // Signed hex and bit patterns with the remaining correction forms from the T26 LIKE replay: each one
  // differs from frozen Peggy and MySQL 8.4 accepts it.
  { sql: 'SELECT a LIKE -0b11 AND b', expect: 'handled', note: 'signed bit then AND (correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'LIKE', outer: 'AND', alias: null } },
  { sql: 'SELECT a LIKE -0b11 AS x', expect: 'handled', note: 'signed bit with explicit alias (correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'LIKE', outer: null, alias: 'x' } },
  { sql: 'SELECT a LIKE +0x01 AND b', expect: 'handled', note: 'plus-signed hex then AND (correction)', exact: { sign: '+', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: 'AND', alias: null } },
  { sql: 'SELECT a LIKE +0x01 AS x', expect: 'handled', note: 'plus-signed hex with explicit alias (correction)', exact: { sign: '+', type: 'full_hex_string', digits: '01', like: 'LIKE', outer: null, alias: 'x' } },
  { sql: 'SELECT a NOT LIKE -0x01 AND b', expect: 'handled', note: 'NOT LIKE signed hex then AND (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'NOT LIKE', outer: 'AND', alias: null } },
  { sql: 'SELECT a NOT LIKE -0x01 AS x', expect: 'handled', note: 'NOT LIKE signed hex with explicit alias (correction)', exact: { sign: '-', type: 'full_hex_string', digits: '01', like: 'NOT LIKE', outer: null, alias: 'x' } },
  { sql: 'SELECT a NOT LIKE -0b11 AND b', expect: 'handled', note: 'NOT LIKE signed bit then AND (correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'NOT LIKE', outer: 'AND', alias: null } },
  { sql: 'SELECT a NOT LIKE -0b11 AS x', expect: 'handled', note: 'NOT LIKE signed bit with explicit alias (correction)', exact: { sign: '-', type: 'bit_string', digits: '11', like: 'NOT LIKE', outer: null, alias: 'x' } },
  { sql: 'SELECT a NOT LIKE +0x01 AND b', expect: 'handled', note: 'NOT LIKE plus-signed hex then AND (correction)', exact: { sign: '+', type: 'full_hex_string', digits: '01', like: 'NOT LIKE', outer: 'AND', alias: null } },
  { sql: 'SELECT a NOT LIKE +0x01 AS x', expect: 'handled', note: 'NOT LIKE plus-signed hex with explicit alias (correction)', exact: { sign: '+', type: 'full_hex_string', digits: '01', like: 'NOT LIKE', outer: null, alias: 'x' } },

  // Signed hex and bit patterns followed by arithmetic, bitwise, DIV, MOD or IN tails. MySQL 8.4 gives
  // a syntax error for each one, so the fast path declines and frozen Peggy decides.
  { sql: 'SELECT a LIKE -0x01 + 1', expect: 'declined', note: 'MySQL 1064 at + 1', exact: null },
  { sql: 'SELECT a LIKE -0x01 - 1', expect: 'declined', note: 'MySQL 1064 at - 1', exact: null },
  { sql: 'SELECT a LIKE -0x01 * 2', expect: 'declined', note: 'MySQL 1064 at * 2', exact: null },
  { sql: 'SELECT a LIKE -0x01 / 2', expect: 'declined', note: 'MySQL 1064 at / 2', exact: null },
  { sql: 'SELECT a LIKE -0x01 DIV 2', expect: 'declined', note: 'MySQL 1064 at DIV 2', exact: null },
  { sql: 'SELECT a LIKE -0x01 MOD 2', expect: 'declined', note: 'MySQL 1064 at MOD 2', exact: null },
  { sql: 'SELECT a LIKE -0x01 | 3', expect: 'declined', note: 'MySQL 1064 at | 3', exact: null },
  { sql: 'SELECT a LIKE -0x01 & 1', expect: 'declined', note: 'MySQL 1064 at & 1', exact: null },
  { sql: 'SELECT a LIKE -0x01 ^ 1', expect: 'declined', note: 'MySQL 1064 at ^ 1', exact: null },
  { sql: 'SELECT a LIKE -0x01 << 1', expect: 'declined', note: 'MySQL 1064 at << 1', exact: null },
  { sql: 'SELECT a LIKE -0x01 IN (1, 2)', expect: 'declined', note: 'MySQL 1064 at IN', exact: null },
  { sql: 'SELECT a LIKE -0b11 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, bit literal', exact: null },
  { sql: 'SELECT a LIKE -0b11 DIV 2', expect: 'declined', note: 'MySQL 1064 at DIV 2, bit literal', exact: null },
  { sql: 'SELECT a LIKE +0x01 - 1', expect: 'declined', note: 'MySQL 1064 at - 1, plus-signed hex', exact: null },
  { sql: 'SELECT a NOT LIKE -0x01 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, NOT LIKE', exact: null },
  { sql: 'SELECT a NOT LIKE -0b11 DIV 2', expect: 'declined', note: 'MySQL 1064 at DIV 2, NOT LIKE bit', exact: null },

  // Parenthesized arithmetic: MySQL accepts these, and the signed literal is inside the parentheses.
  { sql: 'SELECT a LIKE (-0x01 + 1)', expect: 'declined', note: 'parenthesized operand, declined as before the change', exact: null },
  { sql: 'SELECT a LIKE (-0x01 + 1) AS x', expect: 'declined', note: 'parenthesized operand with alias, declined as before', exact: null },

  // SOUNDS LIKE takes the same operand, and MySQL accepts the arithmetic tail, so the fast path keeps it.
  { sql: 'SELECT a SOUNDS LIKE -0x01', expect: 'handled', note: 'SOUNDS LIKE signed hex (control)', exact: null },
  { sql: 'SELECT a SOUNDS LIKE -0x01 + 1', expect: 'handled', note: 'SOUNDS LIKE signed hex + tail, MySQL accepts (control)', exact: null },
  { sql: 'SELECT a SOUNDS LIKE -0b11 + 1', expect: 'handled', note: 'SOUNDS LIKE signed bit + tail, MySQL accepts (control)', exact: null },
  { sql: 'SELECT a SOUNDS LIKE -0x01 AND b', expect: 'handled', note: 'SOUNDS LIKE signed hex then AND (control)', exact: null },

  // Near controls that must stay on the fast path: a plain number, string and column pattern.
  { sql: 'SELECT a LIKE -1 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, signed decimal; Peggy rejects too', exact: null },
  { sql: "SELECT a LIKE 'x%' AS r FROM t", expect: 'handled', note: 'string pattern with alias (control)', exact: null },
  { sql: "SELECT a NOT LIKE 'x%' AND b FROM t", expect: 'handled', note: 'NOT LIKE string then AND (control)', exact: null },
  { sql: 'SELECT a LIKE b + 1 AS r FROM t', expect: 'handled', note: 'column pattern with arithmetic (control)', exact: null },
  { sql: "SELECT a LIKE -X'01' AND b", expect: 'handled', note: 'signed X literal then AND; both parsers agree (control)', exact: null },
  { sql: "SELECT a LIKE -b'11' || 1", expect: 'handled', note: 'signed b literal then ||; both parsers agree (control)', exact: null },
]

// Forms where the candidate and frozen Peggy are both expected to differ. Each entry is a deliberate
// correction backed by the MySQL result in the note above. Selection uses the `exact` field only.
const CORRECTIONS = new Map<string, Exact>()
for (const c of CASES) {
  if (c.exact === null) continue
  if (c.expect !== 'handled') throw new Error(`exact expectation on a declined case: ${c.sql}`)
  CORRECTIONS.set(c.sql, c.exact)
}
// 23 signed LIKE corrections (T27) plus the two `||` grouping corrections (T30).
if (CORRECTIONS.size !== 25) throw new Error(`expected 25 corrections, found ${CORRECTIONS.size}`)

// Expected ordered metadata for a correction, written independently of the parser. The statement has no
// FROM, so tableList is empty. The column a is always referenced. A trailing `AND b` adds column b.
function expectedMetadata(sql: string): { tableList: string[], columnList: string[] } {
  const columnList = ['select::null::a']
  if (sql.endsWith(' AND b')) columnList.push('select::null::b')
  return { tableList: [], columnList }
}

// Returns a message naming the first list that differs from the expectation, or undefined when both match.
function metadataProblem(
  where: string,
  actual: { tableList: unknown, columnList: unknown },
  want: { tableList: string[], columnList: string[] },
): string | undefined {
  for (const key of ['tableList', 'columnList'] as const) {
    const got = actual[key]
    const exp = want[key]
    const matches = Array.isArray(got) && got.length === exp.length && got.every((v, i) => v === exp[i])
    if (!matches) return `${where} ${key}: expected ${JSON.stringify(exp)}, got ${JSON.stringify(got)}`
  }
  return undefined
}

// Failing control inside this file: removing any one expected entry must make the metadata check fail.
// The unmodified expectation must pass.
let selfCheckCaught = 0
for (const sql of CORRECTIONS.keys()) {
  const want = expectedMetadata(sql)
  if (metadataProblem('self-check', want, want) !== undefined) {
    fail(sql, 'self-check: the metadata check reports a difference for the unmodified expectation')
  }
  for (let i = 0; i < want.columnList.length; i++) {
    const broken = { tableList: want.tableList, columnList: want.columnList.filter((_, j) => j !== i) }
    if (metadataProblem('self-check', broken, want) === undefined) {
      fail(sql, `self-check: deleting expected column ${want.columnList[i]} did not fail the metadata check`)
    } else {
      selfCheckCaught++
    }
  }
}

// Malformed tails after a signed 0x or 0b LIKE operand. MySQL 8.4 rejects each one. Frozen Peggy and the
// candidate both reject them, but frozen Peggy's expected-token list and error location differ from the new
// grammar, so the error objects are not compared. Signed-like.mts checks that both parsers throw.
// Empty: the forbidden-tail rule in mysql.pegjs makes these rejected tails match frozen Peggy exactly.
const REJECT_CORRECTIONS = new Set<string>([])

for (const { sql, expect, note } of CASES) {
  // Public API on both option sets. Frozen Peggy and the candidate must agree unless this is a correction.
  // Corrections are checked after tryFast, below.
  for (const opts of [DEFAULT_OPTS, NOTRIM_OPTS]) {
    for (const api of ['parse', 'astify'] as const) {
      const base = run(() => baseline[api](sql, opts))
      const cand = run(() => candidate[api](sql, opts))
      if (CORRECTIONS.has(sql)) continue
      if (REJECT_CORRECTIONS.has(sql)) {
        if (base.ok || cand.ok) fail(sql, `${api}: both parsers must reject this malformed tail (${note})`)
        continue
      }
      if (encode(cand) !== encode(base)) fail(sql, `${api} candidate result differs from baseline (${note})`)
    }
  }

  // Success, failure, then the same success on one candidate instance.
  const first = encode(run(() => candidate.parse(sql, DEFAULT_OPTS)))
  run(() => candidate.parse('SELECT x FROM t WHERE a LIKE b =', DEFAULT_OPTS))
  const again = encode(run(() => candidate.parse(sql, DEFAULT_OPTS)))
  if (first !== again) fail(sql, 'second parse after a failure differs')

  // Mutating a returned candidate object must not change the next parse.
  const mutated = run(() => candidate.parse(sql, NOTRIM_OPTS))
  if (mutated.ok) mutate(mutated.value)
  const afterMutation = encode(run(() => candidate.parse(sql, NOTRIM_OPTS)))
  if (!CORRECTIONS.has(sql) && !REJECT_CORRECTIONS.has(sql) && afterMutation !== encode(run(() => baseline.parse(sql, NOTRIM_OPTS)))) {
    fail(sql, 'parse after mutating a returned object differs from baseline')
  }
  if (CORRECTIONS.has(sql) && afterMutation !== encode(run(() => candidate.parse(sql, NOTRIM_OPTS)))) {
    fail(sql, 'candidate parse changed after mutating a returned object')
  }

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    fail(sql, `tryFast threw: ${String((fast.error as { message?: unknown }).message)}`)
    continue
  }
  const handled = fast.value !== UNSUPPORTED
  if (expect === 'declined' && handled) {
    fail(sql, `expected the fast path to decline, but it handled the input (${note})`)
    continue
  }
  if (expect === 'handled' && !handled) {
    fail(sql, `expected the fast path to handle the input, but it declined (${note})`)
    continue
  }
  if (!handled) continue

  // Handled results. A correction must match its exact expectation on tryFast and on the public API, and
  // its ordered table and column lists must match the independent expectation. A control must equal frozen Peggy.
  const fastResult = fast.value as { ast?: unknown, tableList?: unknown, columnList?: unknown }
  const ast = fastResult.ast
  const exact = CORRECTIONS.get(sql)
  if (exact !== undefined) {
    const problem = checkExact(sql, ast, exact, 'tryFast')
    if (problem !== undefined) fail(sql, problem)
    const metaProblem = metadataProblem('tryFast', fastResult, expectedMetadata(sql))
    if (metaProblem !== undefined) fail(sql, metaProblem)
    checkCorrectionPublic(sql, exact, ast)
  } else {
    const basePlain = run(() => baseline.parse(sql, NOTRIM_OPTS))
    if (!basePlain.ok) {
      fail(sql, 'fast path handled input that frozen Peggy rejects')
    } else if (encode(fast.value) !== encode(basePlain.value)) {
      fail(sql, 'fast parse value differs from baseline parse')
    }
  }

  if (isSelectStatement(sql) && ast !== undefined) {
    const ok = holdsForAll(eachAst(ast), isSelect)
    if (ok === false) fail(sql, 'fast ast fails the SELECT shape guard')
  }

  // Mutating a tryFast result must not leak into the next tryFast call.
  const fastEncoded = encode(fast.value)
  mutate(fast.value)
  const next = run(() => tryFast(sql, FAST_OPTS))
  if (!next.ok || encode(next.value) !== fastEncoded) fail(sql, 'tryFast result changed after mutating an earlier result')
}

// Compares the LIKE node, the outer operator and the alias of the first column with the exact expectation.
// Returns a message naming the first field that differs, or undefined when all fields match.
function checkExact(sql: string, stmt: unknown, exact: Exact, where: string): string | undefined {
  const col = (stmt as { columns?: { expr?: unknown, as?: unknown }[] } | undefined)?.columns?.[0]
  const root = col?.expr as { operator?: unknown } | undefined
  const like = findLikeNode(col?.expr)
  const right = like?.right as { type?: unknown, operator?: unknown, expr?: { type?: unknown, value?: unknown } } | undefined
  const outer = root !== undefined && root.operator !== 'LIKE' && root.operator !== 'NOT LIKE' ? root.operator : null
  const checks: [string, unknown, unknown][] = [
    ['sign', right?.operator, exact.sign],
    ['right node type', right?.type, 'unary_expr'],
    ['literal type', right?.expr?.type, exact.type],
    ['digits', right?.expr?.value, exact.digits],
    ['LIKE operator', like?.operator, exact.like],
    ['outer operator', outer, exact.outer],
    ['alias', col?.as ?? null, exact.alias],
  ]
  for (const [label, actual, expected] of checks) {
    if (actual !== expected) {
      return `${where} ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    }
  }
  return undefined
}

// For a correction, astify and parse on each public option set must return the tryFast ast, must show the
// exact shape on their own results, must return the expected table and column lists from parse, and must
// differ from frozen Peggy (which throws or returns another tree).
function checkCorrectionPublic(sql: string, exact: Exact, fastAst: unknown): void {
  const want = encode(fastAst)
  for (const opts of PUBLIC_SETS) {
    const astify = run(() => candidate.astify(sql, opts))
    if (!astify.ok) {
      fail(sql, `candidate astify threw on a correction: ${String(astify.error.message)}`)
    } else {
      if (encode(astify.value) !== want) fail(sql, 'candidate astify ast differs from the tryFast ast')
      const problem = checkExact(sql, astify.value, exact, 'astify')
      if (problem !== undefined) fail(sql, problem)
    }

    const parsed = run(() => candidate.parse(sql, opts))
    if (!parsed.ok) {
      fail(sql, `candidate parse threw on a correction: ${String(parsed.error.message)}`)
    } else {
      const parsedResult = parsed.value as { ast?: unknown, tableList?: unknown, columnList?: unknown }
      const parsedAst = parsedResult.ast
      if (encode(parsedAst) !== want) fail(sql, 'candidate parse(...).ast differs from the tryFast ast')
      const problem = checkExact(sql, parsedAst, exact, 'parse')
      if (problem !== undefined) fail(sql, problem)
      const metaProblem = metadataProblem(`parse ${JSON.stringify(opts)}`, parsedResult, expectedMetadata(sql))
      if (metaProblem !== undefined) fail(sql, metaProblem)
    }

    for (const api of ['parse', 'astify'] as const) {
      const base = run(() => baseline[api](sql, opts))
      const cand = run(() => candidate[api](sql, opts))
      if (base.ok && cand.ok && encode(base.value) === encode(cand.value)) {
        fail(sql, `candidate ${api} equals frozen Peggy, but this is a correction`)
      }
    }
  }
}

// The LIKE node is the root when there is no logical tail. With AND, OR, XOR, && or || the root is the
// tail operator and the LIKE node is on its left, so walk left until the LIKE node is found.
function findLikeNode(node: unknown): { operator?: unknown, right?: unknown } | undefined {
  const n = node as { type?: unknown, operator?: unknown, left?: unknown } | undefined
  if (n?.type !== 'binary_expr') return undefined
  if (n.operator === 'LIKE' || n.operator === 'NOT LIKE') return n as { operator?: unknown, right?: unknown }
  return findLikeNode(n.left)
}

function isSelectStatement(sql: string): boolean {
  return sql.trimStart().toUpperCase().startsWith('SELECT')
}

// Spot checks on the corrected tree shape, independent of Peggy: a signed hex literal after LIKE is one
// unary_expr whose operator is the sign and whose operand is the full_hex_string.
{
  const parsed = candidate.parse('SELECT a LIKE -0x01', DEFAULT_OPTS) as { ast: { columns: { expr: { right: unknown } }[] } }
  const ast = Array.isArray(parsed.ast) ? parsed.ast[0] : parsed.ast
  const right = ast.columns[0].expr.right as { type: string, operator: string, expr: { type: string, value: string } }
  try {
    assert.equal(right.type, 'unary_expr')
    assert.equal(right.operator, '-')
    assert.equal(right.expr.type, 'full_hex_string')
    assert.equal(right.expr.value, '01')
  } catch (err) {
    fail('SELECT a LIKE -0x01', `tree shape check: ${(err as Error).message}`)
  }
}

if (failures.length > 0) {
  console.log(`${failures.length} mismatch(es)`)
  process.exit(1)
}
console.log(`b80 ok: ${CASES.length} cases, ${CORRECTIONS.size} intentional corrections on ${PUBLIC_SETS.length} public option sets, ${selfCheckCaught} self-check deletions caught`)
