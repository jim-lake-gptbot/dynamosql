# Speed up MySQL parsing on `fast-parser`

Use Node 24 and Bash in `packages/node-sql-parser/`. Capture the control before edits, then implement and measure the three tasks in order. Continue independent work if one experiment loses or the frozen corpus is unavailable.

Create `TODO_STATUS.md` alongside this file when you start the run. Update it as you go using the [report checklist](#report-the-results). Leave `TODO.md` unchanged during implementation. Keep logs, JSON and profiles in ignored `bench-results/`.

**Targets.** Reach 100× the original Peggy parser on 1,000 and 10,000 mixed INSERT rows with both APIs and on the full frozen `astify` workload. Preserve all 2,152 native DML fixture calls per API. At `3705605`, mixed inserts reached about 110× and 74× respectively. DML reached ~15.1× for `astify` and 11.65× for `parse`. The full pass reached 11.06×. Measure the new build against both the original and the saved control on this host.

## Capture the control once before edits

Use the same shell throughout. Keep the control separate from later rebuilds.

```sh
node -v
npm ci
unset MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD HINT_CAND PEGGY_BUILD NODE_SQL_PARSER_PEGGY_ONLY
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
control=$(mktemp -d "$PWD/bench-results/control-3705605.XXXXXX")
cp build/mysql.js build/mysql.mjs "$control/"
cp -R src "$control/src"
export INSERT_CONTROL="$control/mysql.mjs" HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
node bench/dml-routes.mjs --require-native > "$control/dml.json"
node --import tsx bench/roundtrip.mjs > "$control/roundtrip.log" 2>&1
```

The prior run reported ten pre-existing round-trip failures. Inspect the actual IDs and causes before editing. The quick test's fixture identity is stale. Use focused specs and the final checks below. Do not regenerate reference outputs to hide drift.

## 1. Fix two regressions while removing repeated dispatch work

Add focused tests on both APIs against a fresh standalone Peggy build before optimizing. These examples differed on the native source at `3705605`. The previous native reader declined them.

| Input | Required result |
| --- | --- |
| `SELECT 1 -- hi;` | One SELECT object. The semicolon is inside the line comment. |
| `INSERT INTO t VALUES (1) #;` | One INSERT object. Check `parse().ast` as well as `astify()`. |
| `/* application client */ SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1` | No optimizer hint on the SELECT. |
| `EXPLAIN FORMAT=JSON SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1` | No hint on the child SELECT. |

- In [mysql-fast.ts](src/mysql-fast.ts), `stripClientWrapping` removes the last semicolon before the scanner can see the line comment. Let lexical context decide whether it terminates SQL. Keep real terminators returning an array. Cover LF/CRLF before the delimiter, quoted markers, `1--2;`, ordinary block comments and multiple statements. Avoid a new full scan of every statement.
- [version-comments.js](src/version-comments.js) records marks in original coordinates. [TokenStream.readHints](src/mysql-fast/tokens.ts) consults them using offsets in sliced inputs. Preserve absolute offsets through leading comment removal and EXPLAIN slicing. Check short and long prefixes, skipped and executed version comments, a genuine hint, and a following clean call. A safe decline on a rare ambiguous boundary is preferable to attaching a wrong hint.
- `astOnly` already checks options, expands version comments, strips wrapping and finds the verb. Writes and restarted SELECTs do all of that again in `tryFastRoute`. Share the prepared input and verb, keep the untouched original for Peggy, and measure this change separately. Update affected bundle instrumentation anchors in both route reporters. Still require exactly one final route per call.

## 2. Close the 10,000-row INSERT gap

A prototype that scanned across rows helped at 1,000 rows but gave inconsistent results at 10,000. At the prior baseline, 10,000 rows need about 4.87 ms, down from 6.60 ms. Measure the actual budget on this host. Keep single-row writes, parameters, numeric-only rows and late expressions fast.

1. In [insert.ts](src/mysql-fast/insert.ts), try consuming a run of plain literal tuples directly across `), (`. Today every row still compacts with `splice`, calls `seekTo` and tokenizes the closing parenthesis, comma and next opening parenthesis. Start at the first known opening parenthesis. Commit each completed row once. On an uncertain delimiter or nonliteral, resume on that row or cell without rescanning earlier rows. Keep the general reader for ROW prefixes, comments, expressions and tails. Preserve the previous token context, scan failures and error offsets. Avoid changing standalone VALUES semantics.
2. Profile 10,000 rows again. Separately try removing temporary cursor result objects and avoiding slice/uppercase for NULL and DEFAULT with exact ASCII boundaries. Measure decimal conversion and string decoding before specializing either. The old mixed case repeats one decimal. Use `varied` as a second check. Retain exact numeric text, signed zero, bigint, quotes, Unicode and escapes.
3. Measure `expr`, which puts arithmetic near the front of **every** row. If costly, resume the literal cursor after the expression consumes a proven delimiter. Verify nested function commas, scalar subqueries, hints, aliases, ON DUPLICATE KEY UPDATE, REPLACE, width errors on the last row, invalid tails, AST independence and reuse after failure. Keep token memory bounded by one row. Report peak RSS separately from retained heap.

## 3. Reduce cost on common statements

The previous full pass took about 190 ms against a 21 ms target. Track DML alone and both APIs separately. Prioritize measured milliseconds saved per pass. Do not spend this round expanding the grammar or chasing a fixture count that is already green.

1. Profile warmed SELECTs and the mixed pass. Prior source samples point to `lexToken`, `TokenStream.at` and `parseSelectBlock`. In [select.ts](src/mysql-fast/select.ts) try a short path for the most frequent simple projection, FROM and predicate shapes observed. Share existing AST constructors and expression rules. Measure reducing repeated `current()`/`at()` calls, speculative branches, eager arrays and maps and unconditional token construction in [scanner.ts](src/mysql-fast/scanner.ts). Keep hidden metadata checks that affect acceptance. Avoid a second full parse for near misses. Compare simple and complex reads separately.
2. For `parse`, profile `finishColumnList`, `refreshEntries` and [publicColumnList](src/mysql-fast/ast.ts). Try no-escape paths before splitting strings, no-op qualifier rewrites and linear first-seen deduplication for wide projections. Preserve alias order, duplicate removal, escaped NUL, literal `::`, nested queries and exact list order. Keep `astify` free of unnecessary metadata work.
3. Classify the real Peggy calls by reason, API, family, acceptance and cost using an **untimed** trap pass. Optimize the most expensive valid DML groups. Avoid redundant SELECT/set-operation attempts where a decline is inevitable. Keep invalid SQL on its correct error path. Measure any early bypass on ordinary hits too. The old 144 declines overlap the 207 restarts. Do not count them twice. The 157 native UNION restarts alone cost little.
4. Reprofile after each meaningful win. Try the next largest shared cost, including non-DML when it materially limits the whole pass. Leave specialized DDL work behind the DML priorities. No result caching, benchmark-specific branches, weaker validation or API changes. Keep only repeatable wins with no material regression elsewhere.

## Short loop

Rebuild MySQL for native changes and standalone Peggy too for shared or grammar changes. Regenerate guards after type edits. Run the affected tests, including the new comment boundary tests. Use a disposable local MySQL 8.4 schema per the package instructions for new SQL. Keep diagnostics out of timed builds.

```sh
npm run build:mysql
node --import tsx --test test/types/mysql/fast-insert*.spec.ts
node bench/insert-values.mjs mixed 10000 astify 1 --vs-control
node bench/insert-values.mjs varied 1000 parse 1 --vs-control
node bench/insert-values.mjs expr 1000 astify 1 --vs-control
node bench/dml-routes.mjs --require-native > bench-results/dml.json
```

Pick one affected size and API while tuning. `--vs-control` skips timing the original parser and reports only improvement over the saved build. It still verifies the candidate against standalone Peggy and checks for fallback. Confirm promising changes with alternating fresh processes. One pair is diagnostic. Use a separate warmed CPU profile for attribution.

## Recover the frozen workload once

The working corpus has drifted. Use the same read-only git export as the prior run. This is input for the package benchmarks only. Leave the checkout and committed oracles alone. If the commit is absent, fetch that commit if available or use an existing verified export. Continue fixture and insert work independently.

```sh
set -o pipefail
export CORPUS="$control/test"
mkdir -p "$CORPUS"
git archive 87448e53951870fe256e79e238ea5eabed0a89e6:apps/dynamosql/test | tar -xf - -C "$CORPUS"
node bench/manifest.mjs verify --corpus "$CORPUS"
```

Proceed with corpus commands only after verification succeeds (28,142 calls, `114df6c9…`). Generate the baseline oracle once if a verified sidecar is absent. Build fixed subsets from the control so improvements cannot move hard cases out of a comparison.

```sh
node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"
npm run bench:routes -- --corpus "$CORPUS" --build "$INSERT_CONTROL" --out "$control/routes"
node bench/dml-subsets.mjs --corpus "$CORPUS" --route-subsets "$control/routes/subsets.json" --out "$control/families.json"
measure_subset() {
  node --import tsx difftest/subset-timing.mts --corpus "$CORPUS" \
    --build "$1" --ids "$2" --subsets "$3" --engine "$4" --out "$5"
}
measure_subset "$INSERT_CONTROL" "$control/families.json" dml astify "$control/dml-time.json"
measure_subset build/mysql.mjs "$control/families.json" dml astify bench-results/dml-time.json
```

Use `parse` for list work. For common SELECTs use `"$control/routes/subsets.json"` and `ast-only`. For the mixed pass use `all`. Compare outcome files as well as medians. Repeat with reversed order. Time the unchanged original `bench/baseline/mysql.mjs` on the same DML IDs once for original-to-final ratios. Isolated subsets overlap and timings do not sum to the full pass.

## Final checks and scoring

Run once when focused tests pass. Inspect failures. Require no new failing IDs, no new native declines or hint restarts, zero native differences and exact full-workload parity. Recheck both APIs on the saved and final bundles. Record every skipped or failed check.

```sh
npm run build
npm run build:mysql:peggy
npm run test:only
npm run test:types:mysql
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs > bench-results/roundtrip-final.log 2>&1
diff -u "$control/roundtrip.log" bench-results/roundtrip-final.log
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node bench/dml-routes.mjs --require-native > bench-results/dml-final.json
npm run bench:routes -- --corpus "$CORPUS" --out bench-results/routes-final
```

Run serially on an idle host. Keep the original baseline in final insert comparisons. Check the additional shapes against the control. Run the full timing once after checking the candidate time per pass. Increase passes per sample if needed to clear 500 ms.

```sh
for api in astify parse; do
  for rows in 1 1000 10000; do
    node bench/insert-values.mjs mixed "$rows" "$api" 5 > "bench-results/mixed-$rows-$api.json" || break
  done
  for shape in varied expr numbers params late; do
    node bench/insert-values.mjs "$shape" 1000 "$api" 3 --vs-control > "bench-results/$shape-$api.json" || break
  done
done
npm run bench:time -- --corpus "$CORPUS" --expect baseline --passes-per-sample 4 --out bench-results/full-final.json
```

## Report the results

Keep `TODO_STATUS.md` short and self-contained. Include enough detail to review the work without local logs.

- Record the starting revision, final changes, Node, CPU, MySQL version, build and manifest hashes, and any deviations from the commands.
- For each experiment give the hypothesis, comparable before/after medians and spread, correctness checks and keep/revert decision. Separate profile runs from timing. Explain any material regression.
- For mixed 1, 1,000 and 10,000 rows on each API, report original, starting and final ms, both ratios, ns/value and peak RSS. Record the control comparisons for varied, expr, late, numbers and params. Score 100× separately at each large size.
- Report frozen full astify and DML astify/parse timings, including the unchanged control, original and final builds. Compare the same IDs. Count fallbacks and restarts, their intersection and the largest remaining costs. Quantify the gap to 100×.
- Record the boundary regression results, native counts, differences, full comparison, type and unit tests, hint checks and round-trip failures by ID. List skipped checks, unverified syntax and remaining high-value work.
