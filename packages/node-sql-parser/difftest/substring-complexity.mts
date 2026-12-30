// Complexity gate for the MySQL fast parser's SUBSTRING first-argument handling.
//
// The unified site in src/mysql-fast/functions.ts (tryParseSubstringCall) parses a SUBSTRING call's
// first argument EXACTLY ONCE and then dispatches on the delimiter. A shape it does not build itself
// (the comma form, the single-argument form, every non-FROM tail, and a FROM form that turns out to
// be malformed) is produced by REUSING the already-parsed first argument (genericCallTail) instead of
// rewinding and re-parsing the whole call. Before the fix, a SUBSTRING whose leaf forces a decline
// (for example the reserved word GROUPING) re-parsed each enclosing call's inner subtree on the way
// back out, costing 2^depth first-argument visits; a nested one-argument chain cost 2^depth even with
// a literal leaf. This script pins the linear behavior with the test-only probe fastProbe.substringFirstArg.
//
// For every nesting of depths 1, 2, 4, 8, 16, 32 it asserts, per case:
//   - AT MOST ONE fallback (Peggy entry) per astOnly call;
//   - the pinned route: a native case (fast path handles it) has 0 fallbacks, a forced-decline case
//     has exactly 1 — so a case that was supposed to force fallback fails the gate if it ever stops
//     declining (the guaranteed-decline requirement for GROUPING-under-ROLLUP and the row/malformed/
//     convert-real leaves);
//   - positive first-argument work, non-decreasing across depth;
//   - a linear bound: native nesting parses the shared argument once per level, so it asserts
//     visits === depth (the parser-reuse proof — a re-parse would double it); a forced-decline
//     nesting runs the select through the astOnly pass machinery (at most 3 passes), so it asserts
//     visits <= 6 * depth. Either bound rejects a regression to exponential (2^depth) by construction,
//     and the timed child below additionally catches a blowup that would hang.
//
// The `wrap` cases (ADDDATE/SUBDATE nesting) invert the nesting shape: non-SUBSTRING calls enclose
// ONE SUBSTRING leaf, so the counter means visits of that single leaf, and the linear bound becomes
// a CONSTANT one. Native wrap must visit the leaf exactly once IN TOTAL at every depth — an enclosing
// ADDDATE/SUBDATE level that rewound and re-parsed its first argument on the way out (the pre-fix
// parseSimpleCall rewind, measured at 2^depth visits) would grow the count with depth. A forced
// decline with a wrap nesting visits the leaf once per select pass, so it stays constant in depth
// too (measured: 3 passes -> 3 visits). There are no timing thresholds and no deep Peggy runs: the
// fake Peggy only counts entries and throws.
//
// Usage (from the package dir):
//   node --import tsx difftest/substring-complexity.mts   (exits nonzero on failure)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const CHILD_ENV = 'SUBSTR_COMPLEXITY_CHILD'
const CHILD_TIMEOUT_MS = 30_000
// A forced-decline nesting may be parsed through up to 3 select passes; visits stay within this
// multiple of depth. The pre-fix exponential path (2^depth) exceeds it from depth 8 upward.
// Wrap decline cases (one leaf under ADDDATE/SUBDATE levels) reuse the same constant as a
// DEPTH-INDEPENDENT bound: 3 passes x 1 site = 3 visits measured, so 6 leaves room for one extra
// pass, and a per-level argument re-parse (3 * 2^depth = 12 already at depth 2) breaks it there.
const DECLINE_BOUND = 6

if (process.env[CHILD_ENV] !== '1') {
  // Parent: run this file again as a child with a hard timeout. A killed child means a superlinear
  // regression that did not finish in time; that is a failure.
  const child = spawnSync(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url)],
    { stdio: 'inherit', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, [CHILD_ENV]: '1' } },
  )
  if (child.error) {
    console.error(`child run failed: ${child.error.message}`)
    process.exit(1)
  }
  if (child.signal !== null || child.status === null) {
    console.error(`child killed (${child.signal ?? 'no status'}) after ${CHILD_TIMEOUT_MS}ms — possible superlinear parsing regression`)
    process.exit(1)
  }
  process.exit(child.status)
}

// Child: import the CURRENT source directly through tsx. The counter lives in the same module
// instance the parser graph uses (same resolved file path).
const fastMod = await import('../src/mysql-fast.ts')
const { fastProbe } = await import('../src/mysql-fast/functions.ts')
const rawDefault = (fastMod as { default?: unknown }).default
const wrapMysql = (typeof rawDefault === 'function' ? rawDefault : (rawDefault as { default: unknown }).default) as
  (fallback: () => never) => { astOnly(sql: string, opts?: unknown): unknown }

// The DISTINCT sentinel doubles as the fallback counter: a fast-path decline to Peggy throws it, and
// each astOnly call can enter Peggy at most once (astOnly has a single fallback call site).
class Declined extends Error {}
let fallbacks = 0
const fast = wrapMysql(() => { fallbacks += 1; throw new Declined() })

const DEPTHS = [1, 2, 4, 8, 16, 32]
const SUFFIX = 'FROM t GROUP BY a WITH ROLLUP'
const PLAIN = 'FROM t'

// Per-level form wrappers. `x` is the already-built inner expression; `i` is the level index.
const comma = (_i: number, x: string): string => `SUBSTRING(${x}, 1)`
const from = (_i: number, x: string): string => `SUBSTRING(${x} FROM 1)`
const forr = (_i: number, x: string): string => `SUBSTRING(${x} FROM 1 FOR 2)`
const single = (_i: number, x: string): string => `SUBSTRING(${x})`
const mixedCollate = (_i: number, x: string): string => `SUBSTRING(${x}, 1 COLLATE utf8mb4_bin)`
const alt2 = (i: number, x: string): string => (i % 2 === 0 ? comma(i, x) : from(i, x))
const alt3 = (i: number, x: string): string => (i % 3 === 0 ? comma(i, x) : i % 3 === 1 ? from(i, x) : forr(i, x))
// Enclosing non-SUBSTRING wrappers: they nest AROUND a single SUBSTRING leaf (the `wrap` cases).
// The numeric second-argument form runs the ADDDATE/SUBDATE genericCallTail reuse path; the
// INTERVAL form runs the dedicated date-interval rule. All forms verified on MySQL 8.4: the plain
// ones are accepted (`ADDDATE(SUBSTRING('abc', 1), 1)` yields NULL with a warning, syntax fine),
// and GROUPING only appears under the WITH ROLLUP tail (the server rejects it without, 1054).
const adddate = (_i: number, x: string): string => `ADDDATE(${x}, 1)`
const subdate = (_i: number, x: string): string => `SUBDATE(${x}, 1)`
const adddateInt = (_i: number, x: string): string => `ADDDATE(${x}, INTERVAL 1 DAY)`
const subdateInt = (_i: number, x: string): string => `SUBDATE(${x}, INTERVAL 1 DAY)`
const altAddSub = (i: number, x: string): string => (i % 2 === 0 ? adddate(i, x) : subdate(i, x))

// nest builds a SUBSTRING chain of the given depth around `leaf`, applying `at` at each level.
function nest(depth: number, leaf: string, at: (i: number, x: string) => string, tail: string): string {
  let x = leaf
  for (let i = 0; i < depth; i += 1) x = at(i, x)
  return `SELECT ${x} ${tail}`
}
// lateFail: an inner literal chain that parses natively, wrapped by an OUTER call whose second
// argument (GROUPING) is what forces the decline — the failure happens only at the outermost level.
function lateFail(depth: number, tail: string): string {
  const inner = nest(depth, "'abc'", comma, '')
  return `SELECT SUBSTRING(${inner.slice('SELECT '.length)}, GROUPING(a)) ${tail}`
}
// lateAdddateFail: same "inner native, only the outermost declines" shape as lateFail, but the
// chain is ADDDATE levels around one SUBSTRING leaf and the outermost ADDDATE's second argument
// (GROUPING) is what declines. On the way out, the outermost level must abandon its ALREADY
// parsed first argument (which contains the leaf); a rewind-and-reparse of it would re-visit the
// leaf once per enclosing level.
function lateAdddateFail(depth: number, tail: string): string {
  const inner = nest(depth, "SUBSTRING('abc', 1)", adddate, '')
  return `SELECT ADDDATE(${inner.slice('SELECT '.length)}, GROUPING(a)) ${tail}`
}

interface GateCase { label: string, route: 'native' | 'decline', wrap?: boolean, build: (depth: number) => string }
const CASES: GateCase[] = [
  // ---- Native nesting (fast path handles it; every level parses its shared argument once). ----
  // The three cases that anchored the pre-existing gate, kept with the same shapes.
  { label: 'comma/literal', route: 'native', build: (d) => nest(d, "'abc'", comma, PLAIN) },
  { label: 'from/literal', route: 'native', build: (d) => nest(d, "'abc'", from, PLAIN) },
  { label: 'collate/literal', route: 'native', build: (d) => nest(d, "'abc'", mixedCollate, PLAIN) },
  // Extended native forms.
  { label: 'for/literal', route: 'native', build: (d) => nest(d, "'abc'", forr, PLAIN) },
  { label: 'alt-comma-from/literal', route: 'native', build: (d) => nest(d, "'abc'", alt2, PLAIN) },
  { label: 'alt-comma-from-for/literal', route: 'native', build: (d) => nest(d, "'abc'", alt3, PLAIN) },
  // Nested one-argument SUBSTRING calls: on the pre-fix code this chain cost 2^depth visits.
  { label: 'one-arg/literal', route: 'native', build: (d) => nest(d, "'abc'", single, PLAIN) },
  // A CONVERT(1, SIGNED) leaf parses natively as the first argument; the chain stays native.
  { label: 'comma/convert-signed', route: 'native', build: (d) => nest(d, 'CONVERT(1, SIGNED)', comma, PLAIN) },
  // The FROM form accepts a parenthesized-row first argument (Peggy does), so this is native.
  { label: 'from/row', route: 'native', build: (d) => nest(d, '(a, b)', from, PLAIN) },

  // ---- ADDDATE/SUBDATE wrap around ONE SUBSTRING leaf (route MEASURED, not assumed: every form
  // below falls back 0 times, i.e. the fast path really handles it, and the leaf visits once total
  // at every depth — the enclosing calls reuse the already-parsed first argument). ----
  { label: 'wrap/adddate-num', route: 'native', wrap: true, build: (d) => nest(d, "SUBSTRING('abc', 1)", adddate, PLAIN) },
  { label: 'wrap/subdate-num', route: 'native', wrap: true, build: (d) => nest(d, "SUBSTRING('abc', 1)", subdate, PLAIN) },
  { label: 'wrap/adddate-interval', route: 'native', wrap: true, build: (d) => nest(d, "SUBSTRING('abc', 1)", adddateInt, PLAIN) },
  // A FROM-form leaf under the enclosing calls, to pin the reuse through that shape too.
  { label: 'wrap/subdate-interval/from-leaf', route: 'native', wrap: true, build: (d) => nest(d, "SUBSTRING('abc' FROM 1 FOR 2)", subdateInt, PLAIN) },
  // Alternating ADDDATE/SUBDATE levels (MySQL accepts both spellings and mixes them freely).
  { label: 'wrap/alt-adddate-subdate', route: 'native', wrap: true, build: (d) => nest(d, "SUBSTRING('abc', 1)", altAddSub, PLAIN) },

  // ---- Forced-decline nesting (leaf makes every level decline; must fall back, at most once). ----
  // The reproduction: GROUPING is a reserved word that only has meaning under WITH ROLLUP, which the
  // fast path declines. The "guaranteed decline" assertion below pins that this keeps declining.
  { label: 'comma/GROUPING', route: 'decline', build: (d) => nest(d, 'GROUPING(a)', comma, SUFFIX) },
  { label: 'from/GROUPING', route: 'decline', build: (d) => nest(d, 'GROUPING(a)', from, SUFFIX) },
  { label: 'one-arg/GROUPING', route: 'decline', build: (d) => nest(d, 'GROUPING(a)', single, SUFFIX) },
  { label: 'alt/GROUPING', route: 'decline', build: (d) => nest(d, 'GROUPING(a)', alt2, SUFFIX) },
  // CONVERT(1, REAL): REAL is not a fast-path CONVERT target, so the leaf declines.
  { label: 'comma/convert-real', route: 'decline', build: (d) => nest(d, 'CONVERT(1, REAL)', comma, SUFFIX) },
  // A parenthesized row as the first argument of the comma/single form declines (row guard).
  { label: 'comma/row', route: 'decline', build: (d) => nest(d, '(a, b)', comma, SUFFIX) },
  // A malformed leaf (`1 +` is an incomplete binary expression; MySQL 8.4 rejects it with error 1064)
  // makes the first argument fail to parse, so every level declines.
  { label: 'comma/malformed', route: 'decline', build: (d) => nest(d, '1 +', comma, SUFFIX) },
  // Late failure: the inner chain is native, only the outermost call declines.
  { label: 'late/outermost', route: 'decline', build: (d) => lateFail(d, SUFFIX) },

  // ---- ADDDATE/SUBDATE wrap with a forced decline (route MEASURED: fallbacks 1 at every depth,
  // leaf visits constant 3 = 3 select passes x the one site). These are the pre-fix reproduction
  // shapes: on the way out, each enclosing level had to re-run its first-argument parse, so the
  // leaf cost 2^depth per pass. The assertions bound that (see the wrap branch of the loop and
  // the DECLINE_BOUND note above): a constant 6 rejects per-level re-parse from depth 2 up
  // (3 * 2^2 = 12), where the SUBSTRING-in-SUBSTRING per-depth bound would not bite until depth 8. ----
  // Declining GROUPING leaf, wrapped by the numeric-form ADDDATE reuse path.
  { label: 'wrap/adddate/GROUPING-leaf', route: 'decline', wrap: true, build: (d) => nest(d, 'SUBSTRING(GROUPING(a), 1)', adddate, SUFFIX) },
  // Declining CONVERT(1, REAL) leaf (REAL is not a fast-path CONVERT target) under the same wrap.
  { label: 'wrap/adddate/convert-real-leaf', route: 'decline', wrap: true, build: (d) => nest(d, 'SUBSTRING(CONVERT(1, REAL), 1)', adddate, SUFFIX) },
  // GROUPING in a FROM-form leaf, wrapped by the SUBDATE INTERVAL branch.
  { label: 'wrap/subdate-interval/GROUPING-from-leaf', route: 'decline', wrap: true, build: (d) => nest(d, 'SUBSTRING(GROUPING(a) FROM 1)', subdateInt, SUFFIX) },
  // Wrap analog of late/outermost: the ADDDATE chain and its leaf are native; only the OUTERMOST
  // ADDDATE declines, on its second argument, abandoning an already-parsed first argument.
  { label: 'wrap/late/adddate-outer-grouping', route: 'decline', wrap: true, build: (d) => lateAdddateFail(d, SUFFIX) },
]

let checks = 0
const summary: string[] = []
for (const { label, route, wrap, build } of CASES) {
  const visits: number[] = []
  const fbs: number[] = []
  for (const depth of DEPTHS) {
    fastProbe.substringFirstArg = 0
    fallbacks = 0
    try {
      fast.astOnly(build(depth), { includeLocations: false })
    } catch (e) {
      if (!(e instanceof Declined)) throw e
    }
    visits.push(fastProbe.substringFirstArg)
    fbs.push(fallbacks)
    const v = fastProbe.substringFirstArg

    // At most one Peggy entry per astOnly call.
    assert.ok(fallbacks <= 1, `${label} depth ${depth}: ${fallbacks} fallbacks, expected at most 1`)
    // Pinned route. A 'decline' case that stops declining (fallbacks 0) means a leaf became natively
    // handled — the guaranteed-decline contract, so fail loudly rather than let it pass silently.
    if (route === 'decline') assert.equal(fallbacks, 1, `${label} depth ${depth}: expected a forced fallback to Peggy, got none (case stopped declining)`)
    else assert.equal(fallbacks, 0, `${label} depth ${depth}: expected native handling, but the fast path declined`)
    // Positive first-argument work at the shared site.
    assert.ok(v > 0, `${label} depth ${depth}: zero first-argument visits`)

    if (route === 'native') {
      if (wrap) {
        // Wrap proof: ONE SUBSTRING leaf under `depth` enclosing ADDDATE/SUBDATE levels is visited
        // exactly once IN TOTAL (measured 1 at every depth, for both the numeric-argument reuse
        // path and the INTERVAL path). This is not `v === depth`: an enclosing non-SUBSTRING call
        // must not re-parse its argument, so depth adds nothing. A level that rewound and re-ran
        // the argument parse would grow the count with depth and fail here from depth 2 on.
        assert.equal(v, 1, `${label} depth ${depth}: expected exactly 1 visit (single leaf, enclosing calls must not re-parse it), got ${v}`)
      } else {
        // Parser-reuse proof: one nested level costs exactly one shared-site visit, so visits === depth.
        assert.equal(v, depth, `${label} depth ${depth}: expected ${depth} visits (argument parsed once per level), got ${v}`)
        assert.ok(v <= 2 * depth, `${label} depth ${depth}: native bound 2*depth violated`)
      }
    } else if (wrap) {
      // Wrap-decline bound, constant in depth (measured 3 = 3 passes x the one site). If the leaf's
      // argument were re-parsed once per enclosing level, each pass would cost 2^depth visits and
      // the total 3 * 2^depth — 12 at depth 2, already past this bound; the SUBSTRING-in-SUBSTRING
      // case above only rejects its 2^depth from depth 8.
      assert.ok(v <= DECLINE_BOUND, `${label} depth ${depth}: visits ${v} exceeds the constant wrap-decline bound ${DECLINE_BOUND}`)
    } else {
      assert.ok(v <= DECLINE_BOUND * depth, `${label} depth ${depth}: visits ${v} exceeds ${DECLINE_BOUND} * ${depth}`)
    }
    checks += 3
  }
  // Non-decreasing across depth: each level adds at least one SUBSTRING first-argument parse —
  // for wrap cases every level adds none, so this holds as flatness (a wrap count growing with
  // depth is caught by the per-depth wrap assertions above).
  for (let i = 1; i < DEPTHS.length; i += 1) {
    assert.ok(visits[i] >= visits[i - 1], `${label}: visits decreased from depth ${DEPTHS[i - 1]} to ${DEPTHS[i]}`)
    checks += 1
  }
  // Ceiling at the deepest native case: a regression to 2^depth would blow past this long before depth 32.
  assert.ok(visits[DEPTHS.length - 1] <= (route === 'native' ? 2 * 32 : DECLINE_BOUND * 32),
    `${label}: visits(32) = ${visits[DEPTHS.length - 1]} exceeds the depth-32 ceiling`)
  summary.push(`${label}=${visits.join(',')}`)
}

console.log(summary.join('\n'))
console.log(`substring-complexity: ok (${CASES.length} cases, ${DEPTHS.length} depths, ${checks} checks)`)
process.exit(0)
