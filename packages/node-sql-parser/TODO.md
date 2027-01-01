# MySQL astify — construct the final AST directly

**This is an implementation task.** Build and benchmark two independent changes to the shared grammar. First eliminate the intermediate SELECT body on the existing AST-only route. Then remove repeated work in a shared expression or function reader. Measure each alone and together. A measured loss is useful. A profile, proposed patch or unrelated scanner speedup cannot complete either experiment.

Work on `fast-parser` under `packages/node-sql-parser/`, Node 24. Read the package instructions. Leave this file intact. Create a short `TODO_STATUS.md` when finished.

## Goal and constraints

Score public `Parser.astify(sql, { database: 'MySQL' })` on every frozen call. Measure improvement over `46c591a` and independently against the two targets, **100× vs `8764fcb`** and **5.5× vs `89e3dba`**. Last run reported 6,159.1 / 284.4 ms per pass = 21.66×. At that baseline, 100× means 61.59 ms per pass, about 2.19 µs per call. Recompute the budget on your host.

- Keep one grammar, byte codes, the two-level keyword index and scoped token buffers. Preserve the existing native routes and direct VALUES cursor. No SQL-shape dispatch, result caching, deferred ASTs, cross-call mutable output, new fallback paths, restarts or speculative reparsing.
- Keep the baseline, reference, Peggy grammar, manifest and expectations fixed. Preserve public `parse` metadata and both APIs' exact values, ordered keys, omitted vs undefined/null fields, array properties, exceptions, options and overrides. Validate new fixture SQL on MySQL 8.4.
- The previous run tested lazy arrays and several redundant reads. **Direct AST construction remains untested.** The 1.37% GC sample measures collection only. Allocation, field initialization, copying, validation and traversal also consume time in ordinary functions. Use working variants to measure the cost.

## 1. Freeze the control and validate the workload

Run from the package directory in Bash with matching dependencies or `npm ci`. Clear forced builds, traps and reference overrides. Reuse a verified `CORPUS` or extract the revision below. Its 688 SQL files reproduce the pinned identity. The old `3705605` instructions lose 56 calls due to combined DROP statements.

```bash
set -euo pipefail
mkdir -p bench-results
CONTROL_DIR="$(mktemp -d "$PWD/bench-results/control-46c591a.XXXXXX")"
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

Save the exports and hashes for later shells. Expect identity `114df6c9b652…`, 28,142 calls, 24,941 distinct and 1,722,059 bytes. Resolve drift before timing. Never refreeze. The prior release bundle hash starts with `58271e9cfb0c`. Investigate a mismatch and compare like-built bundles.

Generate the sole family partition from the manifest and cross-check the ID sequence against the tracked oracle. Keep route, query shape and restart breakdowns separate. Each family table must cover every occurrence exactly once, including rejects.

```bash
node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { assertManifestIdentity, readFrozenIdentity } from './bench/manifest.mjs'
const { records } = assertManifestIdentity(readFrozenIdentity().identitySha256)
const [header, ...rows] = gunzipSync(readFileSync('bench/reference/oracle.jsonl.gz'))
  .toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
assert.equal(header.manifestIdentitySha256, readFrozenIdentity().identitySha256)
assert.deepEqual(records.map(r => r.id), rows.map(r => r.id))
assert.equal(records.length, 28142)
assert.equal(rows.filter(r => r.ok).length, 28134)
const groups = Object.groupBy(records, r => r.file.split('/')[0])
const ids = Object.fromEntries(Object.entries(groups).map(([k, list]) => [k, list.map(r => r.id)]))
assert.equal(Object.values(ids).flat().length, records.length)
assert.equal(new Set(Object.values(ids).flat()).size, records.length)
writeFileSync(process.env.CONTROL_DIR + '/family-ids.json', JSON.stringify(ids))
console.table(Object.entries(ids).map(([family, list]) => ({ family, calls: list.length })))
NODE
```

## 2. Implement A — one SELECT node per accepted AST-only query block

1. Trace `src/mysql-fast.ts:astOnlyBody` → `select.ts:parseSelectAstOnly` → `parseSelectStatement` → `parseSelectBlock` → `ast.ts:selectAst`. Count both completed AST-only exits, temporary bodies, empty metadata lists and final node constructions. Record which objects escape into the result. Use counters only in scratch builds. The control previously completed about 15,133 AST-only calls.
2. At **both** completed top-level exits (early end after projection and normal tail), use the existing clause locals to create the final `SelectAst` directly. Return it through `parseSelectAstOnly` to the wrapper. Remove the intermediate body, dummy column/table arrays and second field-by-field construction on these successes. Do not hide a body allocation in a helper argument, clone, spread or wrapper. Keep the shared clause reader. Select the output by existing parse mode and completion state.
3. Use a typed success discriminator. Today `'columnList' in result` separates complete statements from unfinished branches. A missing list on a final AST must not cause RESTART. Keep derived and set-operation bodies distinct where their readers still require them. Preserve alias conflicts, prototype-name declines, stream drain and first failure, semicolon/comment handling and nested query metadata.
4. Follow `selectAst` key order. Normalize absent options and INTO, preserve sole leading join groups, attach hints after collate and before parentheses or set links, and handle pending tails in order. Give each returned tree fresh mutable children. Test SELECT with and without FROM, joins, subqueries, CTEs, set chains, CTAS, INSERT SELECT, hints and malformed tails.
5. Prove the old body allocation and conversion disappeared for every eligible success. Compare route and restart IDs to the control. Search `bench/` and `difftest/` for exact bundle anchors including `const ast = selectAst(body);`. Update affected probes to handle both control and new build. Preserve exact match counts and negative controls. Smoke-test the affected probes before the slow gate.

## 3. Implement B — less work per expression across statement families

Using the untouched control, count repeated reads and temporary nodes per expression through `parseExpression`, `parseUnary`, `parsePrimary`, `parseWordPrimaryAt`, `mayExtendAt`, `climbLoop` and function argument readers. Identify the highest-cost repeated operation shared by SELECT and writes. Implement a change there and demonstrate fewer operations on both workloads.

Start by passing an already-read head code down the operand path and a known continuation into the precedence loop. Invalidate on consumption, seek, rewind and compaction. If those reads are already eliminated, instead finish common literal, function or column nodes once after suffix parsing. Preserve precedence caps, grouping, NOT, INTERVAL, comparisons, signs, precision, COLLATE, nested SUBSTRING complexity and decline positions. Keep B independent of A. Avoid rerunning the archived E2/E3 patches unchanged. Save the scanner dispatch table idea for another round.

## 4. Compare and decide

Iterate with focused tests, a fixed mixed sample and separate held-out files. Keep scratch builds and logs in `bench-results/`. Verify caller mutation cannot affect later calls. Run `node --import tsx bench/lexer-check.mjs` on control and finalist.

Build clean control, A, B and A+B with identical tooling. Check each changed build with `node bench/mysql.mjs --compare --candidate-build "$BUNDLE" --corpus "$CORPUS"`. Fix mismatches before scoring. Worker totals alone cannot establish AST parity.

Time serially on an idle host. Rotate build order across fresh processes. Use at least six pairs of processes per comparison and a byte-identical control under another path. For small gains use 12 pairs and an inert source reorder to test layout sensitivity. Each arm in each pair gets one worker invocation. Set `PASSES` to at least max(4, ceil(750 / fastest pilot ms per pass)).

```bash
id=$(node -p "require('./bench/manifest.identity.json').identitySha256")
node bench/mysql.mjs --worker --manifest-identity "$id" --corpus "$CORPUS" \
  --build "${BUNDLE:?set input bundle}" --timed --expect reference \
  --warmup-passes 3 --samples 3 --passes-per-sample "${PASSES:?set from pilot}"
```

For the 5.5× comparison, run the same worker protocol against the saved `89e3dba` bundle (SHA-256 prefix `8eb99dbc6ee2`) or a separate build of that revision. Save raw worker JSON per arm and pair. Compute each pair's control ms divided by candidate ms, then report the median, range and wins. Average the two middle values for even counts. Label the ratio of separate medians separately. Generate tables from data. Report family time deltas, drift and any discrepancy between summed subsets and the full pass. Keep only repeatable gains above noise without material regressions. Remove losing changes and instrumentation. If neither wins, restore the starting parser and document both measurements.

## 5. Verify once and report

Freeze the finalist and run `npm run verify:mysql:exhaustive` once. Require all 30 stages, including lint, types and semantic variants. If timing-smoke would fall below 500 ms/sample, raise only its pass count. Run these supplemental checks once. On failure fix and rerun only failed or invalidated stages.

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

The previous 10k-row expression INSERT concern disappeared in 48 longer pairs. Recheck any apparent regression with identical SQL, 10 warmup calls, 50 timed calls per process, alternating order and same-file controls.

Keep the report under 100 lines. Include host, hashes, commands, A/B/combined measurements, before/after counts, release gate, remaining budget and one measured next opportunity. Include enough raw paired values to recompute claims without ignored files. Report unavailable controls explicitly. Never chain ratios across runs. Claim 100× only with a green gate and `target.met` true.
