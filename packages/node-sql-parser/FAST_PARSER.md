# MySQL parser runbook

Stay in `packages/node-sql-parser/` for all reads, changes, tests and measurements. Use Node 24 and this package's dependencies. Follow the [work order](BENCH_TODO.md) and update the [results](BENCH_TODO_STATUS.md).

## Save a control before editing

```sh
npm run build:mysql
mkdir -p bench-results/control
cp build/mysql.mjs bench-results/control/mysql.mjs
node --import tsx bench/fixture-routes.mts --build bench-results/control/mysql.mjs --out bench-results/control/routes
```

Use `buildFixtureManifest()` in [fixture-manifest.mjs](bench/fixture-manifest.mjs) for ordered `inputs` with exact SQL and IDs. Join these to `occurrences` in the route report by ID. Keep duplicates. Freeze the control groups once. Keep new SQL in focused package tests so timing populations stay fixed.

To check an individual fast hit, set `MYSQL_FAST_ONLY_TRAP=1` in a separate release process. A fallback throws `FastOnlyTrap`. For the EXPLAIN child probe only, remove the leading keyword and following space from each fixture, then classify the standalone child on each API. Compare actual wrapper ASTs and metadata against the independently built Peggy parser with the trap off. Never time an instrumented build.

## Measure each speed change

1. Time identical SQL on the saved control and rebuilt release. Use one reused parser per process, `{ database: 'MySQL' }`, and separate runs for `astify` and `parse`. Load inputs before timing. Consume results and fail on unexpected errors.
2. Measure the six markers, literal twins, original EXPLAIN statements, original fast hits and full fixture set separately. Repeat short groups in order for at least 250 ms per sample. Report ms per pass and calls per second. Exclude setup, guards, serialization and route tracing.
3. Screen with warm runs. Confirm promising changes in at least three fresh process pairs per order, sequentially, with three warm-up passes and five samples per worker. Check identical-build noise. Keep speed changes with a repeatable target gain and no repeatable regression on the existing fast inputs or full set. Report results by group and order.
4. If time remains, profile the already-fast group and try one change at the largest measured cost. Previous trials of lazy word getters, ASCII classification tables, duplicate dispatch removal and window memoization showed no reliable gain. Revisit only with new evidence.

## Verify parser behavior

- During edits run the affected tests and `npm run test:mysql:quick`. After grammar changes rebuild both `npm run build:mysql` and `npm run build:mysql:peggy`. Use the fresh Peggy-only bundle in `bench-results/peggy-build/` for comparisons.
- For new tests using [parser-loader.mjs](test/types/mysql/parser-loader.mjs), run `node --import tsx --test test/types/mysql/<name>.spec.ts` with the default release, then with `NODE_SQL_PARSER_BUILD=../../../bench-results/peggy-build/mysql.js` relative to the loader. Assert expected SQL meaning and exact AST fields independently. Compare both APIs, top-level lists, errors, array wrapping, location mode, parser reuse after errors and round trips. Distinguish prepared SQL markers from literal text.
- Run `npm run typecheck:src` and `npm run test:types:mysql` after the final build. The latter regenerates guards. Repeat the fixture route command with `--build build/mysql.mjs --out bench-results/candidate/routes`. Compare raw release and fresh Peggy results over all local fixture inputs separately. The route report checks routing and acceptance. The separate comparison checks full AST equivalence.
- The aggregate workload commands and reference refresh read SQL beyond the package. Leave those commands and frozen artifacts alone. Document intentional changes against the saved control in focused tests and the results page. Keep the fixture set stable and report any stale reference expectations explicitly.
