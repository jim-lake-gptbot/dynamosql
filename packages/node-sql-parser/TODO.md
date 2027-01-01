# MySQL astify — measure the cost of each stage and implement the best change

Work on `fast-parser` in `packages/node-sql-parser/` with Node 24. **Deliver a working optimization experiment across the grammar.** Fix the route probes, measure three costs, implement the most promising change, then test it against the unmodified parser. A profile, a cache toggle or a new benchmark alone is incomplete. Keep a losing experiment in scratch and report the result.

Score only public `Parser.astify(sql, { database: 'MySQL' })`. The control is `e5e0cee`. Its last run took 264.20 ms for 28,142 calls vs 6,206.76 ms for `8764fcb` (23.49×). At those speeds **100× requires 62.07 ms/pass**, or 2.21 µs/call. We need to save 202.13 ms (76.5%). Recompute on this host. Separately measure progress toward **5.5× vs `89e3dba`** (last measured 1.2948×). Never multiply results from different runs.

## 1. Establish a trustworthy control

Keep the frozen workload, oracle, baseline, Peggy grammar, public types and semantics fixed. Keep one grammar with the existing native routes, scoped buffers and direct VALUES cursor. No SQL shape matching, new fallbacks, extra restarts, result caches, shared mutable output or deferred public ASTs. All diagnostic shortcuts stay in `bench-results/`. Read the package instructions. Leave `TODO.md` intact.

Run from the package directory in Bash with matching dependencies or `npm ci`. Clear forced builds, traps and reference overrides. Reuse a verified `CORPUS` or extract the revision below. Its 688 SQL files reproduce the pinned identity. The old `3705605` instructions lose 56 calls due to combined DROP statements.

```bash
set -euo pipefail
mkdir -p bench-results
CONTROL_DIR="$(mktemp -d "$PWD/bench-results/control-e5e0cee.XXXXXX")"
export CONTROL_DIR
c="$CONTROL_DIR"
if [[ -z ${CORPUS:-} ]]; then
  mkdir "$c/test"
  git -C "$(git rev-parse --show-toplevel)" archive 87448e53951870fe256e79e238ea5eabed0a89e6:apps/dynamosql/test | tar -x -C "$c/test"
  CORPUS="$c/test"
fi
CORPUS="$(realpath "$CORPUS")"
export CORPUS
export BENCH_CORPUS_DIR="$CORPUS"
node bench/manifest.mjs verify --corpus "$CORPUS"
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
cp build/mysql.{js,mjs} "$c/"
cp -R src "$c/src"
export INSERT_CONTROL="$c/mysql.mjs" HINT_BASE="$c/mysql.js" HINT_BASE_SRC="$c/src"
node --import tsx bench/route-report.mts --build "$INSERT_CONTROL" --corpus "$CORPUS" --out "$c/routes"
node bench/dml-subsets.mjs --corpus "$CORPUS" --route-subsets "$c/routes/subsets.json" --out "$c/families.json"
node bench/verify.mjs --level exhaustive --plan
sha256sum "$c"/mysql.{js,mjs}
```

Save `c=$CONTROL_DIR`, the exports and hashes for later shells. Expect identity `114df6c9b652…`, 28,142 calls, 24,941 distinct and 1,722,059 bytes. Resolve drift before timing. Never refreeze. Expect `mysql.mjs` starting `6d831a9cb3c3` and `mysql.js` starting `4b13465b`. Investigate a mismatch and compare like-built bundles.

Generate the sole family partition from the manifest and cross-check the ID sequence against the tracked oracle. Reserve `families.json` for the DML audit. Keep route, query shape and restart breakdowns separate. Each family table must cover every occurrence exactly once, including rejects.

```bash
node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { assertManifestIdentity, readFrozenIdentity } from './bench/manifest.mjs'
const { records } = assertManifestIdentity(readFrozenIdentity().identitySha256, process.env.CORPUS)
const [header, ...rows] = gunzipSync(readFileSync('bench/reference/oracle.jsonl.gz'))
  .toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
assert.equal(header.manifestIdentitySha256, readFrozenIdentity().identitySha256)
assert.deepEqual(records.map(r => r.id), rows.map(r => r.id))
assert.equal(records.length, 28142)
assert.equal(rows.filter(r => r.ok).length, 28134)
const groups = Object.groupBy(records, r => r.file.split('/')[0])
const ids = Object.fromEntries(Object.entries(groups).map(([k, list]) => [k, list.map(r => r.id)]))
assert.equal(Object.keys(ids).length, 18)
assert.equal(Object.values(ids).flat().length, records.length)
assert.equal(new Set(Object.values(ids).flat()).size, records.length)
writeFileSync(process.env.CONTROL_DIR + '/family-ids.json', JSON.stringify(ids))
console.table(Object.entries(ids).map(([family, list]) => ({ family, calls: list.length })))
NODE
```

## 2. Fix measurement errors before drawing conclusions

- In `bench/route-report.mts` and `bench/fixture-routes.mts`, count both SELECT entry anchors (`SHARED` and `SHARED_DIRECT`). Require exactly one match **in total**. Keep the selected patch checks. Add a regression test for both probes. Accept each valid shape alone. Reject neither, both, duplicates and a missing matching success block. Test real `46c591a` and `e5e0cee` bundles. Confirm the control still has 15,133 AST-only, 13,001 full, eight Peggy rejects and 167 restarts. Restarts overlap final routes.
- Isolate the last change with three scratch builds made from the same source and tools. **C** is stock `e5e0cee`. **T** restores only `src/mysql-fast/tokens.ts` from `46c591a` (code passing retained, memo removed). **A** restores both `tokens.ts` and `expressions.ts` from `46c591a` (direct SELECT AST only, expected bundle `986966fa…`). Use `git show` into scratch copies. Never overwrite working edits.
- Measure A/T, T/C and A/C directly using §5. Rotate through all six orders of the three builds, one order per block. This tests passing codes, then the extra cache, then both together. The previous 1.059× and 1.069× used separate comparisons. A one-entry cache saving reads may still cost more than it saves. Keep C as the fixed control throughout. Only remove the memo from production if a direct comparison justifies it and the integrated build passes.

## 3. Measure three costs independently

Capture a warmed CPU profile of C and count calls, bytes, tokens and nodes in separate runs. Use the 18 families from §1 for time and coverage. Include rejects. Report the sum and its difference from the full pass. Treat INSERT shapes and routes as separate views. Use a fixed mixed sample to develop the probes, then measure the frozen workload.

Build **three separate diagnostic variants** off C. For each, measure a matched version with the same hooks doing real work and one bypassing just the chosen work. Record traces before timing, indexed by occurrence and invocation order. Keep the driver, SQL order, warmup and consumption identical. Verify traces outside timing. No per-token clocks, JSON work or trace capture in timed loops.

1. **Scanning.** At `TokenStream.fillOne` replay the raw result of `scanRaw` including flags, start/end offsets, EOF and failure data. Check input position and event count. Keep contextual DIV/MOD resolution, buffer writes, lazy payloads and the parser live. Account separately for direct VALUES and any other scanner callers outside this hook. This measures raw scanning at that boundary.
2. **Expression parsing.** Trace outermost `parseExpression` calls, including consumed spans, stop code, return shape, failure and context effects. Skip a complete recorded expression only when the caller can consume the same result and state. Preserve scanner work by driving the same token fills through the recorded high-water mark. Use fresh replay data where callers mutate nodes. Count skipped and uncovered calls. Nested expressions are part of their outer call.
3. **AST construction.** Keep the grammar running. At measured high-volume sites (`binaryNode`, `unaryNode`, literal, column, projection and statement builders), replace construction with prebuilt results in scratch. Preserve any fields the parser inspects or changes. Use separate instances per live node and reset between passes outside timing. Count constructions actually removed, including arrays. Track temporary and returned objects separately.

For stateful sites where replay diverges, narrow the boundary to a verified subset and run the rest normally. Report coverage and excluded work. Check end positions, failures, routes, restarts and result digests against C. Discard divergent comparisons. If replay overhead masks the signal, time the isolated operation on the recorded inputs against a traversal-only loop and label that result separately.

For each variant show stock, hooked and bypass ms/pass, paired delta and spread. Report any hook overhead or residual work. These are sensitivity tests. Expression parsing includes AST work, and replay changes allocation and memory traffic. **Never add these deltas, extrapolate uncovered calls or use a bypass for the release score.** Rank opportunities by recoverable milliseconds and independent profile evidence. Neither call counts nor GC samples measure time saved.

## 4. Implement a real change

Choose the strongest shared opportunity. State the expected saving in ms/pass and the operation that will disappear. Implement it in `src/mysql-fast/`. Use one of these starting points or a better supported one.

- **Scanner** — fuse classification and emission into the existing code/span buffers. Compare against the current `RAW` scratch record. Keep source offsets for user text, lazy decoding, safe growth, comments, hints, multibyte text, lexical errors, seek and compaction. Byte codes and reusable buffers already exist.
- **Expressions** — keep the current ordinal and next code through `parseUnary`, `arrowChain` and `climbLoop` so a consumed operand leaves a usable continuation. Avoid allocating a result tuple per operation. Preserve precedence caps, NOT, INTERVAL, comparisons, JSON arrows, grouping, COLLATE and first decline positions.
- **Construction** — remove measured temporary structures before building final nodes. For example, `parseColumnRef` still builds a parts array and objects for qualified or quoted names. Use up to three local spans, build only the final fields and preserve qualified function calls, quoting, quoted stars, aliases, key order and metadata. Broaden to other measured builders if that site alone is small.

Prove the operation count dropped on SELECT and writes. Exercise multi-row INSERT, UPDATE, DELETE, nested queries and held-out files before full timing. If the first approach loses or ties, try the next independently supported design. Remove losing production changes. Never ship diagnostic hooks. Keep the probe fixes and regression tests even if no parser variant wins.

## 5. Decide with paired measurements

Use focused tests in the loop. For each real contender build cleanly and run `node bench/mysql.mjs --compare --candidate-build "$BUNDLE" --corpus "$CORPUS" --candidate-out "$c/$LABEL.jsonl"` with a unique label. Require zero differences. Compare both APIs to C by occurrence, including `parse` metadata, key order, absent vs undefined/null fields, array properties, options, overrides and errors. Compare exact route and restart ID sets. Test mutation across repeated calls. Add permanent assertions for touched edge cases, including direct SELECT exits, hints and pending tail keys. Validate new fixture SQL on MySQL 8.4.

Time on an idle host, serially in fresh processes. Rotate order. Pilot the fastest eligible build, set `PASSES=max(4, ceil(750 / msPerPass))`, then use the same value for every timed worker. Save JSON per build and replicate under `bench-results/`. Run this once per build per block with `BUNDLE` set to its absolute path.

```bash
id=$(node -p "require('./bench/manifest.identity.json').identitySha256")
node bench/mysql.mjs --worker --manifest-identity "$id" --corpus "$CORPUS" \
  --build "${BUNDLE:?set input bundle}" --timed --expect reference \
  --warmup-passes 3 --samples 3 --passes-per-sample "${PASSES:?set from pilot}"
```

Use six blocks minimum. Include a byte-identical copy of C at another path. For small deltas (≤3% or within control spread), use 12 balanced blocks and an inert source reorder to test layout sensitivity. Use the process median ms/pass. Compute each ratio within a block (first time divided by second), then median, range and wins. Average the two middle values for even counts.

Test **C vs finalist** directly and **`89e3dba` vs finalist** using the saved `8eb99dbc6ee2…` bundle or a verified rebuild. If combining changes, compare the combination directly with the strongest single change. Keep repeatable improvements above noise without material regressions. Treat unresolved ties as inconclusive. If none wins, restore C and report the losses.

## 6. Verify once and report

If the lexer changed, run `node --import tsx bench/lexer-check.mjs` in each source tree. Freeze the finalist and run `npm run verify:mysql:exhaustive` once. Require all 30 stages, including lint, types and semantic variants. If timing-smoke would fall below 500 ms/sample, raise only its pass count. Run these supplemental checks once. On failure fix and rerun only failed or invalidated stages.

```bash
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node bench/dml-routes.mjs --require-native > "$c/dml.json"
node bench/dml-audit.mjs --corpus "$CORPUS" --control "$c" --out "$c/audit"
```

Require 4,351 fixture round trips per API, 2,373 native DML fixtures, 28,134 native accepts and the same eight trapped rejects per API. Check zero parity differences, unexpected throws and Peggy nondeterminism. Verify release and control hashes, no skipped checks and no control substitution. Score the verified build serially.

```bash
node bench/mysql.mjs --corpus "$CORPUS" --pairs 6 --expect baseline \
  --passes-per-sample "${PASSES:?set from pilot}" --out "$c/full.json"
for rows in 1000 10000; do
  node bench/insert-values.mjs mixed "$rows" astify 6 > "$c/mixed-$rows.json"
done
node bench/insert-values.mjs expr 10000 astify 6 > "$c/expr.json"
for shape in varied numbers params late; do
  node bench/insert-values.mjs "$shape" 10000 astify 6 --vs-control > "$c/$shape.json"
done
```

Recheck apparent INSERT regressions with identical SQL, 10 warmup and 50 timed calls per process, alternating order and same-file controls. Use control time divided by candidate time consistently. Values above 1 mean faster.

Write `TODO_STATUS.md` once at the end, under 100 lines. Include host, build hashes, exact commands or script paths, raw per-block process medians for the real comparisons, the three diagnostic deltas and coverage, the 18-family timing table, the production change and counters, verification and both targets. Generate compact tables from results so the claims can be recomputed without ignored files. Include the remaining time budget and one measured next step. State any unavailable comparison. Claim 100× only with a green gate and `target.met` true.
