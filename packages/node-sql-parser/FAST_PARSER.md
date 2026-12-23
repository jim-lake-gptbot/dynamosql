# Run the MySQL fast parser work order

Use Node 24 from `packages/node-sql-parser/`. Follow [BENCH_TODO.md](BENCH_TODO.md) in order. Record measured results in [BENCH_TODO_STATUS.md](BENCH_TODO_STATUS.md). Keep raw output in ignored `bench-results/`.

## Before edits

Run once in one shell. Keep the control directory and exports for the final comparisons.

```sh
node -v
npm ci
unset MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD HINT_CAND PEGGY_BUILD NODE_SQL_PARSER_PEGGY_ONLY
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
control=$(mktemp -d "$PWD/bench-results/dml-control.XXXXXX")
cp build/mysql.js build/mysql.mjs "$control/"
cp -R src "$control/src"
export INSERT_CONTROL="$control/mysql.mjs" HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
node bench/dml-routes.mjs > "$control/routes.json"
node -e 'console.table(require(process.argv[1]).counts)' "$control/routes.json"
node bench/insert-values.mjs mixed 1000 astify 1
```

The route report counts native calls per API and lists missed fixture IDs, reasons and positions. A native difference from standalone Peggy fails the command. Inspect `differences` in the JSON. For a focused list, run the following with the desired family.

```sh
node -e 'console.table(require(process.argv[1]).misses.filter(m => m.family === "insert"))' "$control/routes.json"
```

## Short loop

Rebuild MySQL after source changes. Rebuild standalone Peggy after grammar or shared changes. Regenerate guards when declarations change. Run only affected specs while iterating. Adjust the globs for each family.

```sh
npm run build:mysql
node --import tsx --test test/types/mysql/insert*.spec.ts
node bench/dml-routes.mjs > bench-results/dml.json
node bench/insert-values.mjs mixed 1000 astify 1
node bench/insert-values.mjs late 1000 parse 1
```

Use the package's MySQL 8.4 checks for new syntax and negatives in a disposable schema. Use PREPARE for parameterized SQL where supported. Never execute file loads. Distinguish server syntax errors from schema or data errors. For each new native production, assert both public results against current standalone Peggy, including lists, ordering, wrappers, hints and exact values. Check the route with `MYSQL_FAST_ONLY_TRAP=1` on positives only. With the trap off, compare rejection behavior and locations. Keep the types precise, add value and guard tests, verify stable printing and preserve nondefault options. Use fixture tests for ordinary positives and specs for behavior. Keep existing case IDs stable where possible.

## Final checks

Run once after focused checks pass. Inspect the reports for newly declined IDs even if totals improve. Check remaining misses against grammar and tests. Do not refresh expectations to silence failures.

```sh
npm run build
npm run build:mysql:peggy
npm run test:only
npm run test:types:mysql
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node bench/dml-routes.mjs > bench-results/dml.json
node -e 'console.table(require("./bench-results/dml.json").counts)'
```

Run timing serially on an idle machine. The insert driver checks the baseline hash and compares the native candidate with standalone Peggy before timing. It alternates fresh warmed processes and reports raw samples, median ms/statement, rows/s, ns/value and process peak RSS. `speedup` divides original time by candidate time. `improvement` divides saved starting time by candidate time. A single pair is diagnostic only.

```sh
for api in astify parse; do
  for rows in 1 1000 10000; do
    node bench/insert-values.mjs mixed "$rows" "$api" 5 > "bench-results/mixed-$rows-$api.json" || exit 1
  done
  for shape in numbers params late; do
    node bench/insert-values.mjs "$shape" 1000 "$api" 5 > "bench-results/$shape-1000-$api.json" || exit 1
  done
done
```

After [step 3](BENCH_TODO.md) resolves the manifest mismatch, run `npm run bench:time` once. If candidate samples are below the driver's 500 ms minimum, use `npm run bench:time -- --passes-per-sample N` with enough passes. Record any drift or comparison failures separately. Never substitute a subset score for the whole workload.
