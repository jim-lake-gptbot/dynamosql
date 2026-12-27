# Fast parser run from 3705605

Use Node 24 and Bash in `packages/node-sql-parser/`. Execute [BENCH_TODO.md](BENCH_TODO.md) and fill [BENCH_TODO_STATUS.md](BENCH_TODO_STATUS.md). Keep temporary files and logs in ignored `bench-results/`. Run independent checks even if another check fails.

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
