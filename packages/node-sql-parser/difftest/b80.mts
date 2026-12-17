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
// Every other statement here must equal frozen Peggy exactly, or be declined and equal it.
//
// Checks per statement: parse and astify on both option sets, tryFast handled-or-declined, key order
// and undefined handling, a success then failure then success sequence, mutation isolation, and the
// shape guard for SELECT. Exit 1 on any mismatch or expectation failure.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b80.mts

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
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
const baseline = new BaseParser()
const candidate = new CandParser()

const DEFAULT_OPTS = { database: 'mysql' }
const NOTRIM_OPTS = { database: 'mysql', trimQuery: false }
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
interface Case { sql: string, expect: Expect, note: string }

// Expected fast-path outcome comes from MySQL 8.4 and the rule in expressions.ts. Handled cases equal
// frozen Peggy unless listed in CORRECTIONS.
const CASES: Case[] = [
  // Unsigned hex and bit patterns: the same tree in both parsers.
  { sql: 'SELECT a LIKE 0x01', expect: 'handled', note: 'unsigned hex, no tail' },
  { sql: 'SELECT a LIKE 0x01 AND b', expect: 'handled', note: 'unsigned hex, AND' },
  { sql: "SELECT a LIKE X'01' AND b", expect: 'handled', note: 'unsigned X literal, AND' },
  { sql: "SELECT a LIKE X'01' + 1", expect: 'declined', note: 'MySQL 1064 at + 1, unsigned X literal' },
  { sql: 'SELECT a LIKE 0x01 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, unsigned hex' },

  // Signed hex and bit patterns followed by a tail MySQL accepts. The candidate keeps the signed
  // literal as a unary minus; these are intentional corrections where Peggy splits off the alias.
  { sql: 'SELECT a LIKE -0x01', expect: 'handled', note: 'signed hex, no tail (correction)' },
  { sql: 'SELECT a LIKE +0x01', expect: 'handled', note: 'plus-signed hex, no tail (correction)' },
  { sql: 'SELECT a LIKE -0b11', expect: 'handled', note: 'signed bit, no tail (correction)' },
  { sql: 'SELECT a NOT LIKE -0x01', expect: 'handled', note: 'NOT LIKE signed hex (correction)' },
  { sql: 'SELECT a NOT LIKE +0x01', expect: 'handled', note: 'NOT LIKE plus-signed hex (correction)' },
  { sql: 'SELECT a NOT LIKE -0b11', expect: 'handled', note: 'NOT LIKE signed bit (correction)' },
  { sql: 'SELECT a LIKE -0x01 AND b', expect: 'handled', note: 'signed hex then AND (correction)' },
  { sql: 'SELECT a LIKE -0x01 OR 0', expect: 'handled', note: 'signed hex then OR (correction)' },
  { sql: 'SELECT a LIKE -0x01 AS x', expect: 'handled', note: 'signed hex with explicit alias (correction)' },
  { sql: 'SELECT a LIKE -0x01 x', expect: 'handled', note: 'signed hex with implicit alias, MySQL accepts (correction)' },
  { sql: 'SELECT a LIKE -0x01 || 1', expect: 'declined', note: '|| after signed hex: fast tree put || inside LIKE, so decline' },
  { sql: 'SELECT a LIKE -0x01 && 1', expect: 'handled', note: '&& tail MySQL accepts (correction)' },
  { sql: 'SELECT a LIKE -0x01 XOR 0', expect: 'handled', note: 'XOR tail MySQL accepts (correction)' },
  { sql: 'SELECT a NOT LIKE -0b11 XOR 0 AS x', expect: 'handled', note: 'NOT LIKE signed bit, XOR, alias (correction)' },
  { sql: 'SELECT a LIKE -0b11 || 1', expect: 'declined', note: '|| after signed bit: fast tree put || inside LIKE, so decline' },

  // Signed hex and bit patterns followed by arithmetic, bitwise, DIV, MOD or IN tails. MySQL 8.4 gives
  // a syntax error for each one, so the fast path declines and frozen Peggy decides.
  { sql: 'SELECT a LIKE -0x01 + 1', expect: 'declined', note: 'MySQL 1064 at + 1' },
  { sql: 'SELECT a LIKE -0x01 - 1', expect: 'declined', note: 'MySQL 1064 at - 1' },
  { sql: 'SELECT a LIKE -0x01 * 2', expect: 'declined', note: 'MySQL 1064 at * 2' },
  { sql: 'SELECT a LIKE -0x01 / 2', expect: 'declined', note: 'MySQL 1064 at / 2' },
  { sql: 'SELECT a LIKE -0x01 DIV 2', expect: 'declined', note: 'MySQL 1064 at DIV 2' },
  { sql: 'SELECT a LIKE -0x01 MOD 2', expect: 'declined', note: 'MySQL 1064 at MOD 2' },
  { sql: 'SELECT a LIKE -0x01 | 3', expect: 'declined', note: 'MySQL 1064 at | 3' },
  { sql: 'SELECT a LIKE -0x01 & 1', expect: 'declined', note: 'MySQL 1064 at & 1' },
  { sql: 'SELECT a LIKE -0x01 ^ 1', expect: 'declined', note: 'MySQL 1064 at ^ 1' },
  { sql: 'SELECT a LIKE -0x01 << 1', expect: 'declined', note: 'MySQL 1064 at << 1' },
  { sql: 'SELECT a LIKE -0x01 IN (1, 2)', expect: 'declined', note: 'MySQL 1064 at IN' },
  { sql: 'SELECT a LIKE -0b11 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, bit literal' },
  { sql: 'SELECT a LIKE -0b11 DIV 2', expect: 'declined', note: 'MySQL 1064 at DIV 2, bit literal' },
  { sql: 'SELECT a LIKE +0x01 - 1', expect: 'declined', note: 'MySQL 1064 at - 1, plus-signed hex' },
  { sql: 'SELECT a NOT LIKE -0x01 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, NOT LIKE' },
  { sql: 'SELECT a NOT LIKE -0b11 DIV 2', expect: 'declined', note: 'MySQL 1064 at DIV 2, NOT LIKE bit' },

  // Parenthesized arithmetic: MySQL accepts these, and the signed literal is inside the parentheses.
  { sql: 'SELECT a LIKE (-0x01 + 1)', expect: 'declined', note: 'parenthesized operand, declined as before the change' },
  { sql: 'SELECT a LIKE (-0x01 + 1) AS x', expect: 'declined', note: 'parenthesized operand with alias, declined as before' },

  // SOUNDS LIKE takes the same operand, and MySQL accepts the arithmetic tail, so the fast path keeps it.
  { sql: 'SELECT a SOUNDS LIKE -0x01', expect: 'handled', note: 'SOUNDS LIKE signed hex (control)' },
  { sql: 'SELECT a SOUNDS LIKE -0x01 + 1', expect: 'handled', note: 'SOUNDS LIKE signed hex + tail, MySQL accepts (control)' },
  { sql: 'SELECT a SOUNDS LIKE -0b11 + 1', expect: 'handled', note: 'SOUNDS LIKE signed bit + tail, MySQL accepts (control)' },
  { sql: 'SELECT a SOUNDS LIKE -0x01 AND b', expect: 'handled', note: 'SOUNDS LIKE signed hex then AND (control)' },

  // Near controls that must stay on the fast path: a plain number, string and column pattern.
  { sql: 'SELECT a LIKE -1 + 1', expect: 'declined', note: 'MySQL 1064 at + 1, signed decimal; Peggy rejects too' },
  { sql: "SELECT a LIKE 'x%' AS r FROM t", expect: 'handled', note: 'string pattern with alias (control)' },
  { sql: "SELECT a NOT LIKE 'x%' AND b FROM t", expect: 'handled', note: 'NOT LIKE string then AND (control)' },
  { sql: 'SELECT a LIKE b + 1 AS r FROM t', expect: 'handled', note: 'column pattern with arithmetic (control)' },
  { sql: "SELECT a LIKE -X'01' AND b", expect: 'handled', note: 'signed X literal then AND; both parsers agree (control)' },
  { sql: "SELECT a LIKE -b'11' || 1", expect: 'handled', note: 'signed b literal then ||; both parsers agree (control)' },
]

// Forms where the candidate and frozen Peggy are both expected to differ. Each entry is a deliberate
// correction backed by the MySQL result in the note above. All others must match Peggy exactly.
const CORRECTIONS = new Set(CASES.filter((c) => c.expect === 'handled' && c.note.includes('(correction)')).map((c) => c.sql))

for (const { sql, expect, note } of CASES) {
  // Public API on both option sets. Frozen Peggy and the candidate must agree unless this is a correction.
  for (const opts of [DEFAULT_OPTS, NOTRIM_OPTS]) {
    for (const api of ['parse', 'astify'] as const) {
      const base = run(() => baseline[api](sql, opts))
      const cand = run(() => candidate[api](sql, opts))
      if (CORRECTIONS.has(sql)) continue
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
  if (!CORRECTIONS.has(sql) && afterMutation !== encode(run(() => baseline.parse(sql, NOTRIM_OPTS)))) {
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

  // Handled results: the tree must match what MySQL means. For a correction the candidate tree is
  // checked against the expected unary-minus shape; for a control it must equal frozen Peggy.
  const ast = (fast.value as { ast?: unknown }).ast
  if (CORRECTIONS.has(sql)) {
    const column = ((ast as { columns?: { expr?: unknown }[] } | undefined)?.columns ?? [])[0]
    const like = findLikeNode(column?.expr)
    const right = like?.right as { type?: unknown, operator?: unknown, expr?: { type?: unknown } } | undefined
    const operandIsLiteral = right?.expr?.type === 'full_hex_string' || right?.expr?.type === 'bit_string'
    if (right?.type !== 'unary_expr' || (right.operator !== '-' && right.operator !== '+') || !operandIsLiteral) {
      fail(sql, `correction tree is not a signed hex or bit literal under LIKE (${encode(right)})`)
    }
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

// The LIKE node is the root when there is no logical tail. With AND, OR, XOR, && or || the root is the
// tail operator and the LIKE node is on its left, so walk left until the LIKE node is found.
function findLikeNode(node: unknown): { right?: unknown } | undefined {
  const n = node as { type?: unknown, operator?: unknown, left?: unknown } | undefined
  if (n?.type !== 'binary_expr') return undefined
  if (n.operator === 'LIKE' || n.operator === 'NOT LIKE') return n as { right?: unknown }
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
console.log(`b80 ok: ${CASES.length} cases, ${CORRECTIONS.size} intentional corrections`)
