# MySQL astify after 679c056

Work in `packages/node-sql-parser/` on `fast-parser` with Node 24. Implement the steps below. Create a fresh `TODO_STATUS.md` and update it in place. Leave this plan unchanged. Follow the package rules for MySQL 8.4, types and generated files.

**Optimize only public `Parser.astify()`.** Preserve `parse()` correctness including metadata. Target 100× original Peggy on the frozen workload and large multi-row INSERTs, and native coverage across valid DML. The last ARM run measured 18.39× overall (332.4 vs 6,112.8 ms), 248.9× on 1,000 mixed rows and 224.0× on 10,000. General DML was flat. All 28,134 accepted frozen calls stayed native. Prioritize common DML and protect bulk writes. Skip DDL tuning and Peggy speed work.

## Run budget

- **Iterate in seconds.** Use one failing SQL statement, a replay ID, an affected spec or a short warmed sample. Prefer source tests. Rebuild only MySQL when required inputs change. Keep raw evidence under ignored `bench-results/`.
- **Batch edits first. Run each gate once at the end of its step.** Steps 1–3 have small gates. Step 4 owns all slow suites and scoring. No full baseline verification, full suite per fix, duplicate worker runs or repeated scoring.
- Save command, inputs, build hashes, exit, duration and log per gate. On failure isolate a small reproducer, batch repairs and rerun only failed or invalidated checks. Reuse unaffected evidence. A change to a tested build invalidates its old release evidence. A failed, skipped or blocked required check keeps the release red.

## Setup once

Use Bash. Save the unchanged starting bundle before edits. Save the paths and exports under `bench-results/` and restore them in each new shell. Reuse current dependencies if the lockfile matches, otherwise run `npm ci`.

```sh
unset BENCH_CORPUS_DIR COMBINATIONS_FAST_BUNDLE HINT_CAND PEGGY_BUILD MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD NODE_SQL_PARSER_PEGGY_ONLY VERIFY_CANDIDATE_BUILD CONTROL_DIR
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
mkdir -p bench-results
control=$(mktemp -d "$PWD/bench-results/control-679c056.XXXXXX")
cp build/mysql.js build/mysql.mjs "$control/"
cp -R src "$control/src"
export INSERT_CONTROL="$control/mysql.mjs" HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
node bench/verify.mjs --level exhaustive --plan
```

Find the frozen export (previously `bench-results/control-3705605.Dn469v/test`). Set `CORPUS` to its absolute path, `export BENCH_CORPUS_DIR="$CORPUS"` and run `node bench/manifest.mjs verify --corpus "$CORPUS"`. Require `114df6c9b652…`, 28,142 calls and 24,941 distinct SQL strings. The working tree differs. If unavailable, continue independent work and mark corpus gates blocked. Keep the original baseline and workload oracle frozen.

## 1. Bound work before fallback and fix UNION ordering

### SUBSTRING

Reproduce on the saved control first. Wrap the source parser with a counting fallback that throws a distinct sentinel. Leave `MYSQL_FAST_ONLY_TRAP` unset for visit counts because it runs a diagnostic retry. Reset `fastProbe.substringFirstArg` before each `astOnly` call.

```js
const sql = 'SELECT ' + 'SUBSTRING('.repeat(depth) + 'GROUPING(a)' +
  ',1)'.repeat(depth) + ' FROM t GROUP BY a WITH ROLLUP'
```

On 679c056, depths 4, 8, 10 and 12 cost 45, 765, 3,069 and 12,285 visits before Peggy. Stop the control early. The existing test only exercises native success.

- In [functions.ts](src/mysql-fast/functions.ts), `failToGeneric` rewinds into `parseSimpleCall`, repeating a whole subtree. Parse shared arguments once. Dispatch on the delimiter, reuse parsed arguments for generic forms and propagate a definitive decline without reparsing. Preserve first diagnostics, argument guards, COLLATE, OVER, aliases and subquery state. Audit other speculative expression retries with the same test pattern. Fix measured blowups. Avoid global caches and arbitrary depth cutoffs.
- Extend [substring-complexity.mts](difftest/substring-complexity.mts) in its timed child. Retain the native bound. Cross comma, FROM/FOR and genuinely alternating syntax with a literal, `GROUPING(a)`, `CONVERT(1, REAL)`, a malformed leaf and a late failure. Include nested one-argument calls as robustness inputs. Keep a guaranteed decline even if a valid leaf becomes native. Check depths 1, 2, 4, 8, 16, 32. Require positive first-argument visit counts bounded by a small fixed multiple of depth (e.g. 6× across retries), at most one fallback and successful parser reuse. Count actual argument work even if the implementation moves. No deep Peggy runs or timing thresholds.
- On shallow cases compare both public APIs with standalone Peggy including ordered keys, undefined vs absent, values, error class and position. Check routing separately under the trap. Verify new valid and negative SQL against MySQL 8.4 in a disposable schema. Distinguish server validity from Peggy compatibility.

### UNION

```sql
SELECT (SELECT MAX(id) FROM e)
FROM a JOIN (SELECT id FROM c) y USING(id)
UNION ALL SELECT 1
```

The AST matches, but `parse().tableList` orders tables `c,e,a` instead of `e,c,a`. In [select.ts](src/mysql-fast/select.ts), `chainTableList` loses the per-branch pre-FROM count. Preserve each branch's encounter order before global deduplication. Keep metadata work off the AST-only path.

Extend [combinations.mts](difftest/combinations.mts) with these shallow families, first/later UNION branches, repeated table names, ON/USING and rejected neighbors. Pin minimal examples in smoke with stable IDs. Keep existing cases. Require expected native cases to stay native since a decline alone does not fail the matrix.

**Gate 1** — run `node --import tsx difftest/substring-complexity.mts` and `node --import tsx difftest/combinations.mts --smoke` once after batching. Record before/after counts and exact UNION parity.

## 2. Repair the five failed release stages

679c056 passed 25/30. Reuse prior logs and `bench-results/mismatches/` when present. Extract the smallest failing assertions from the listed scripts if logs are missing. Do not start by running either group.

- `reference`, `difftest-refresh`, `reference-quick-selftest` — [identity.json](bench/reference/identity.json) pins fixture identity `044d2de9…` (3,862 calls), while the tracked fixture manifest reports `de5c283a…`. Trace the fixture changes. Use `buildFixtureManifest()` and `diffManifest()` from [fixture-manifest.mjs](bench/fixture-manifest.mjs) against the unchanged reference bundle (`1af061ff…`). Review input and expectation deltas against the previous matching fixture set. Keep new regression SQL in the generator or specs unless fixture coverage requires an addition. If adding fixtures, verify the starting manifest first, regenerate it with the same Peggy bundle and review the exact new entries. Once fresh and tracked agree and the changes are explained, regenerate only the stale fixture binding in `identity.json` from those verified fields, including call count. Check that all other identity fields, the bundle, workload oracle and baseline remain byte-identical. If evidence conflicts, report it and keep the gate red. Never copy a hash just to pass or accept an unreviewed refresh.
- `difftest-a` — b3, b30, b31, b39. Start with `SELECT CONVERT(CAST(x AS CHAR)USING n)` and compare the column list.
- `difftest-b` — b43, b46, b47, b50, b65, b79, b80, b81, b83, b84, peggy-recover, union-derived, json-table, json-table-more, alter-scanner, grouped-derived, derived-more.

For each failure compare control, candidate and independent Peggy. Fix genuine parser or harness errors at their source. Replace stale expected declines only with explicit native assertions and exact parity on both APIs. Keep negative controls meaningful. Never drop cases, broaden tolerances, hide failures behind Peggy or classify an existing failure as a pass.

**Gate 2** — run only the minimized assertions and `node bench/reference.mjs verify --quick` once. Save a disposition per failed suite. Leave full refresh and differential groups to step 4.

## 3. Improve common DML astify throughput

1. Freeze a small representative sample from the verified corpus before tuning. Include SELECT with/without FROM, joins, expressions, UPDATE, DELETE, INSERT and REPLACE. Record IDs and weights. Compare warm control and candidate on identical SQL, consume results and exclude generation, loading, diagnostics and comparisons. Profile CPU and allocations separately. Rank costs by total time across calls.
2. Implement and measure a structural experiment on the hottest family. First choice if token costs dominate is a fused scanner and parser for common identifier projections, qualified names and simple comparisons. Read ordinary spans directly, materialize the final nodes once and resume the existing parser at a safe boundary. Preserve quoting, escapes, Unicode, offsets, hints, precedence, lookahead and aliases. Decide eligibility cheaply, avoid duplicate work on misses, and measure hit rate, miss cost and total savings. Compare with a second approach targeting the next largest measured cost if the first loses. No SQL-specific routing, result caching, shared mutable nodes or public AST changes.
3. Protect the inlined `literalTupleRun` in [insert.ts](src/mysql-fast/insert.ts). Target expression-heavy VALUES where the previous gain was only 1%. Measure resumption after a general cell and transitions back to literal scanning. Check numeric precision, signed decimals, placeholders, escaping, independent rows, late errors and bounded buffering. Preserve native coverage and add paired tests for the inlined and general paths. Avoid retrying the failed quote jump, token memoization and dispatch-only edits without new evidence.

**Gate 3** — batch affected specs and one alternating control/candidate comparison on the fixed sample, mixed 1k/10k and expression-heavy 10k. Use `node bench/insert-values.mjs mixed 10000 astify 3 --vs-control` and the equivalent for other shapes. Keep only repeatable improvements above noise without material regressions. Revert losing experiments individually and retain correctness fixes. Record measured limits even if neither experiment wins.

## 4. Release gate and score

**Gate 4** — run `npm run verify:mysql:exhaustive` on the final tree including the full combination matrix. Require every stage to pass, including the five above. Verify 124,705 variants (5 × 24,941), no new mismatches, exceptions or lost native cases, and inspect actual matrix decline counts. Do not separately run standard verification, the entire fast spec glob, type tests, mocha, differential groups or route reports already covered. Run only missing checks below, once each. Fail on new round-trip IDs beyond `alter-partition-ops.sql#47–49`, `alter.sql#420` and `set.sql#214`. Check actual output even when a script exits zero.

```sh
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs > "$control/roundtrip-final.log" 2>&1
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node bench/dml-routes.mjs --require-native > "$control/dml-final.json"
node bench/dml-audit.mjs --corpus "$CORPUS" --out "$control/audit-final"
```

Require all 2,373 existing DML fixtures and new supported DML cases to run natively. Require exact workload parity and zero fallback on accepted workload calls. Verify that `audit.json` names the final bundle hash and that `unexpectedReleaseThrows`, `parityDiffs` and `peggyNondet` are empty. Compare trapped IDs with the eight rejected IDs. Do not infer universal coverage from these totals.

**Score once after correctness passes.** Run serially on an idle host. Use a verified baseline sidecar or create it once with `node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"`. Use the same fixed audit IDs for both builds. Record any failed command and mark its score missing. The insert harness includes the saved control via `INSERT_CONTROL`.

```sh
for rows in 1000 10000; do
  node bench/insert-values.mjs mixed "$rows" astify 5 > "$control/mixed-$rows.json" || break
done
for shape in varied expr numbers params late; do
  node bench/insert-values.mjs "$shape" 10000 astify 3 --vs-control > "$control/$shape.json" || break
done
for side in control final; do
  bundle="$INSERT_CONTROL"
  if [ "$side" = final ]; then bundle=build/mysql.mjs; fi
  node --import tsx difftest/subset-timing.mts --corpus "$CORPUS" --build "$bundle" \
    --ids "$control/audit-final/audit-families.json" --subsets all,dml --engine astify --out "$control/$side.json"
done
npm run bench:time -- --corpus "$CORPUS" --expect baseline --passes-per-sample 4 --out "$control/full-final.json"
```

Keep `TODO_STATUS.md` short. Report revision and hashes, host, gate results and elapsed time, minimized failures, native misses, experiments kept/reverted, `astify` medians and spread, control deltas, original speedups and remaining gap to 100×. Distinguish subset timings from the paired full benchmark. List blocked checks and the largest remaining measured costs. Give an explicit release verdict and list outstanding failures. No repeated progress logs.
