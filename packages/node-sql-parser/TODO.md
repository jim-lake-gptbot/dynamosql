# MySQL fast parser after c3df2f9

Work in `packages/node-sql-parser/` on `fast-parser` with Node 24 and Bash. Implement and measure the tasks below in order. Create `TODO_STATUS.md` here at the start, update it as you go, and leave `TODO.md` unchanged. Keep raw results under ignored `bench-results/`. Follow the package instructions for MySQL 8.4 validation and generated files.

**Goals** — native handling of every supported DML form on both APIs, 100× the original Peggy speed for 1,000 and 10,000 mixed INSERT rows on each API, and 100× on the frozen `astify` workload. Score each separately. No SQL/result caches, benchmark-specific dispatch, weaker validation or public API changes.

The last ARM release run measured 211×/203× at 1,000 rows and 184×/170× at 10,000 (`astify`/`parse`). An x86 source-adapter check measured 91×/89× at 10,000. Measure release bundles on the same machine. Full `astify` took 446.5 ms vs 6,107 ms original (13.68×). Its 61 ms target is smaller than the estimated 63–65 ms spent in Peggy alone. Token handling accounted for about 105 ms. Both areas need work.

## Save the starting build once

Use one shell. Compare against the unchanged control for incremental gains and `bench/baseline/mysql.mjs` for 100×. Use standalone Peggy for correctness.

```sh
node -v
npm ci
unset MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD HINT_CAND PEGGY_BUILD NODE_SQL_PARSER_PEGGY_ONLY
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
control=$(mktemp -d "$PWD/bench-results/control-c3df2f9.XXXXXX")
cp build/mysql.js build/mysql.mjs "$control/"
cp -R src "$control/src"
export INSERT_CONTROL="$control/mysql.mjs" HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
node bench/dml-routes.mjs --require-native > "$control/dml.json"
node --import tsx bench/roundtrip.mjs > "$control/roundtrip.log" 2>&1
```

Inspect the expected round-trip failures before continuing. The prior IDs were `alter-partition-ops.sql#47–49`, `alter.sql#420` and `set.sql#214` on both APIs. Require no new failures.

## 1. Fix two reproducible regressions first

- [mysql-fast.ts](src/mysql-fast.ts) caches `isDefaultOptions` by object identity. For each of `astify` and `parse`, call `SELECT a FROM t` with `const opt = { database: 'MySQL', parseOptions: { includeLocations: false } }`. Set `opt.parseOptions.includeLocations = true` on that same object and parse again. The column expression now lacks `loc`. Assert the second result matches a fresh true-options call, including offsets. Flip back to false and require the native route under `MYSQL_FAST_ONLY_TRAP=1`. Also add/remove a non-default key and exercise reuse across parser instances. Remove the identity cache for caller objects. Keep the original eligibility check and measure the cost.
- The three new specs (`fast-comment-boundaries`, `fast-insert-tuple-run`, `fast-list-mirrors`) import ignored `bench-results/peggy-build/mysql.mjs` at module load. In a fresh package checkout, `npm ci && npm run build:mysql && npm run test:types:mysql` must work without a manual Peggy build. Make the suite prepare its oracle or use the committed reference where parity is verified. Keep the comparisons active. Verify the clean sequence in isolation so existing artifacts cannot mask the bug, then run against fresh standalone Peggy too.

## 2. Measure and eliminate valid DML fallbacks

Recover the frozen benchmark inputs once. Use this read-only export only for package benchmarks. If the commit is unavailable, try an existing verified export. If verification fails, report that limitation and continue the fixture, INSERT and scanner work. Never refresh the frozen manifest or oracle to accept a difference.

```sh
set -o pipefail
export CORPUS="$control/test"
mkdir -p "$CORPUS"
git archive '87448e53951870fe256e79e238ea5eabed0a89e6^{tree}:apps/dynamosql/test' | tar -xf - -C "$CORPUS"
node bench/manifest.mjs verify --corpus "$CORPUS"
```

Only after verification (28,142 calls, identity `114df6c9…`), build fixed ID sets from the saved control. Skip oracle generation if the verified baseline sidecar already exists.

```sh
node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"
npm run bench:routes -- --corpus "$CORPUS" --build "$INSERT_CONTROL" --out "$control/routes"
node bench/dml-subsets.mjs --corpus "$CORPUS" --route-subsets "$control/routes/subsets.json" --out "$control/families.json"
measure_subset() {
  node --import tsx difftest/subset-timing.mts --corpus "$CORPUS" \
    --build "$1" --ids "$control/families.json" --subsets "$2" --engine "$3" --out "$4"
}
measure_subset "$INSERT_CONTROL" all,dml,peggy144 astify "$control/start-astify.json"
measure_subset "$INSERT_CONTROL" dml parse "$control/start-parse.json"
```

1. Add a repeatable **untimed** audit for both APIs. Use `buildCorpusManifest` and the verified identity as in [dml-subsets.mjs](bench/dml-subsets.mjs). Classify accepted SQL with standalone Peggy. Inspect every statement in batches for DML, including WITH and TABLE. Keep the old timing IDs fixed. Run the release bundle with the trap armed to capture `FastOnlyTrap.reason`, position and ID. Compare normal untrapped results with Peggy separately. Report accepted DML, other accepted SQL and rejected SQL separately. The old 144 Peggy entries include non-DML. They overlap 50 of 207 SELECT restarts. Save ID lists by reason for uninstrumented subset timings.
2. Rank accepted DML misses by actual cost with the trap **off**. For each family, reduce to a minimal query, validate it on MySQL 8.4, add positive and near-miss tests, then extend the responsible native reader. Start with the most expensive group and continue until no supported DML miss remains or document each blocker by ID. Preserve exact ASTs, metadata order, hint placement and errors. Never relax reserved-word checks globally. Keep malformed inputs on the correct error route.
3. Require all existing 2,152 DML fixture occurrences per API plus new cases to pass natively. Add regression coverage for uncovered forms of SELECT/TABLE, INSERT, REPLACE, UPDATE, DELETE, VALUES, CALL and LOAD DATA, including combinations seen in the audit. Zero fixture misses alone does not establish grammar coverage. If the audit already shows zero valid DML misses, proceed immediately to bulk writes. Defer SHOW, ALTER and other non-DML until after tasks 3–4, then tackle the largest remaining accepted fallback costs.

## 3. Make bulk INSERT consistently exceed 100×

Use [insert.ts](src/mysql-fast/insert.ts). Profile warmed 10,000-row `mixed` and `varied` separately, including GC. Measure each change in isolation.

- Try appending directly to the final rows array in `literalTupleRun`. Today subsequent rows accumulate in `runRows` and are copied into `rows`. Preserve order, first-row ROW prefix, failure cleanup and bounded token retention. Keep standalone VALUES behavior intact.
- Measure eliminating redundant whitespace scans at cell boundaries and a no-escape string path that falls back at doubled quotes or backslashes. Retain exact decimal text, bigint, signed zero, Unicode and escaped strings. Test late expressions, comments, last-row width errors, REPLACE and ON DUPLICATE KEY UPDATE.
- Measure `expr` at 10,000 too. It improved only 4–6% last round. If profiling shows repeated general parsing after arithmetic dominates, resume the cursor only at a proven top-level cell delimiter. Test nested function commas and subqueries. Compare peak RSS with equal call counts in separate processes and distinguish it from retained heap. Earlier adaptive batches used different call counts.

## 4. Reduce shared scanner and SELECT costs

- Profile warmed DML and full passes again. Prototype a compact lazy token buffer in [tokens.ts](src/mysql-fast/tokens.ts) and [scanner.ts](src/mysql-fast/scanner.ts). Start with kind and offsets for punctuation and common words. Delay slicing text or building rich token objects until needed. Measure allocations, materializations and end-to-end time before expanding. Preserve lookahead, rewinds, `seekTo`, previous-token context, EOF/error offsets, version-comment coordinates and INSERT compaction. Avoid pre-tokenizing large writes.
- Count real SELECT shapes before specializing. The discarded simple path matched only 39 of 15,093 SELECTs. Investigate function projections with WHERE comparisons and ORDER BY, sharing expression parsing and resuming from consumed tokens. Measure hit rate and miss cost. Skip metadata only where it cannot influence acceptance, nested ASTs or alias resolution. Verify both APIs.
- Reprofile after each win. Keep repeatable improvements beyond run-to-run noise without material regressions elsewhere. Revert losing experiments individually and continue. Preserve route instrumentation in both reporters if bundle anchors change.

## Iterate cheaply, then verify once

Rebuild MySQL after source edits. Rebuild standalone Peggy after shared grammar changes and regenerate guards after type edits. Run affected specs first. Choose the relevant shape and API for each experiment, then confirm wins with alternating fresh processes. Keep profiling and traps out of timing.

```sh
npm run build:mysql
node --import tsx --test test/types/mysql/fast-insert*.spec.ts
node bench/insert-values.mjs mixed 10000 astify 1 --vs-control
node bench/insert-values.mjs varied 10000 parse 1 --vs-control
node bench/dml-routes.mjs --require-native > bench-results/dml.json
```

Run the final package checks once. Inspect failures and compare round-trip IDs. Keep the control and all verified inputs intact.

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
for api in astify parse; do
  for rows in 1 1000 10000; do
    node bench/insert-values.mjs mixed "$rows" "$api" 5 > "bench-results/mixed-$rows-$api.json" || break
  done
  for shape in varied expr numbers params late; do
    node bench/insert-values.mjs "$shape" 10000 "$api" 3 --vs-control > "bench-results/$shape-$api.json" || break
  done
done
```

With the verified corpus, rerun the audit and compare the same IDs. Require one final route per call, no new native declines or unexplained restarts, and zero oracle differences including the eight existing rejections. Run serially on an idle host. Increase passes per sample if needed to clear 500 ms.

```sh
npm run bench:routes -- --corpus "$CORPUS" --out bench-results/routes-final
for api in astify parse; do
  measure_subset bench/baseline/mysql.mjs dml "$api" "$control/original-$api.json"
  measure_subset build/mysql.mjs dml "$api" "bench-results/final-$api.json"
done
measure_subset build/mysql.mjs all,peggy144 astify bench-results/final-all.json
npm run bench:time -- --corpus "$CORPUS" --expect baseline --passes-per-sample 4 --out bench-results/full-final.json
```

## Finish TODO_STATUS.md

Keep it concise. Record revision, build hashes, Node, host, MySQL version and manifest. Give original/control/final medians, spread and both ratios for mixed INSERT, DML on both APIs and full `astify`. Include ns/value, memory, secondary shapes and gaps to 100×. List retained and reverted changes with measured effects. Report both regression checks, native counts, remaining misses by family and cost, restart overlap, parity, test failures and skipped checks. End with the largest remaining measured costs. Leave the next handoff to the reviewer.
