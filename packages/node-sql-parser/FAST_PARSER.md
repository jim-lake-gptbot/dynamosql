# Parser verification and performance

Run from `packages/node-sql-parser/` with Node 24. Read the [work order](BENCH_TODO.md) and [acceptance checklist](BENCH_TODO_STATUS.md). Keep all work, tests and scratch files inside this package. Use ignored `bench-results/` for local output.

## Save the starting build once

Use the unmodified `03bdfd0` parser as the speed and route control. Save both the bundle and the matching source for AST-only restart tracing. Start with a fresh output directory. Reuse the control during the round.

```sh
npm ci
npm run build:mysql
mkdir -p bench-results/baseline-build
cp build/mysql.js bench-results/baseline-build/mysql.js
cp -R src bench-results/baseline-build/src
```

## Short development loop

- Add failing [CTE tests](BENCH_TODO_STATUS.md#cte-regressions) and DELETE contract tests first. Use `test/types/mysql/strict-types.check.ts` for compile assertions and include required negative cases. Regenerate guards after declaration changes. Commit the generated output with its declaration. No hand edits, broad casts, permissive union branches or weakening other checks.
- Update the existing hint specs, fixtures, formatter and both bench scripts together. Replace all raw `args` expectations with [structured results](BENCH_TODO_STATUS.md#structured-hints). Exercise release and standalone Peggy with and without locations. Assert meaning independently of property order or historical Peggy output. Keep the Peggy bundle check intact.
- Rebuild only affected targets while iterating. Rebuild both for shared reader or grammar edits. Run the affected tests first.

```sh
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
npm run test:types:mysql:strict
node --import tsx --test test/types/mysql/*optimizer-hints.spec.ts test/types/mysql/ast-guard-mutations.spec.ts
```

## Make the checks reliable

1. Share fixture pairs across [placement](bench/hint-placements.mts) and [routing](bench/hint-overhead.mts) checks. Use stable IDs with the owner path and position. Report generated pairs and hand-written extras separately. Keep already hinted inputs distinct from plain controls. Extend beyond the leading verb to nested SELECTs, multiple CTEs, UNION branches, DML subqueries and EXPLAIN. Generate from known positions or token boundaries so strings, identifiers and comments are never edited by mistake.
2. On each API record plain and hinted routes for **every** pair. Only `FastOnlyTrap` means fallback. Fail unexpected exceptions, previously fast controls that now decline and any fast candidate control whose hinted twin declines. Use `MYSQL_FAST_ONLY_TRAP=1` only on the default production route outside timing. Directly trace AST-only restarts on both versions, including the candidate plain and hinted variants. Test recovered fallbacks separately with the trap off.
3. Check every expected owner and absence on siblings before and after sqlify. Fail on lost or moved hints, changed metadata, corrupt output, or mutation. Make [roundtrip.mjs](bench/roundtrip.mjs) exit nonzero on failures. A stable second serialization alone can hide a clause lost on the first pass. Keep explicit expected values in focused regressions.
4. Remove the hardcoded `/tmp` source default. Resolve the saved source relative to the package, retaining overrides. Keep timing independent of correctness instrumentation. Remove silent exception handling from timed positive inputs. Check that the route report matches the builds and fixtures before reuse.

## Final verification

Run the full build once after focused checks pass. Use a clean package with the saved control available. Run each command below once for the final candidate, stopping on failure.

```sh
npm run build
npm run build:mysql:peggy
npm run test:only
npm run test:types:mysql
node --import tsx bench/corpus-types.mts
node bench/roundtrip.mjs
node --import tsx bench/hint-placements.mts
export HINT_BASE="$PWD/bench-results/baseline-build/mysql.js"
export HINT_BASE_SRC="$PWD/bench-results/baseline-build/src"
node --import tsx bench/hint-overhead.mts routes
node --import tsx bench/hint-overhead.mts timing
npm pack --json --pack-destination bench-results > bench-results/pack.json
```

- **Corpus** — [corpus-types.mts](bench/corpus-types.mts) checks both APIs. Validate every positive statement, array member and parse wrapper. Count intended rejections and empty edge cases separately. Report any type failures with input ID, API and field. Do not require AST equivalence or external workload replay.
- **Speed** — Warm both production builds under identical settings. Use five alternating paired runs, in-memory SQL, tracing off and separate results per API and route. Report median time per statement, paired variation, plain candidate versus plain control, and incremental hint cost on the same candidate queries. Include short SELECTs, a parameterized `JOIN_PREFIX` join, writes and CTEs. Separate route changes from same-route timings. Isolate and fix repeatable plain-query regressions. Skip broad profiling unless a measurement warrants it.
- **Package** — Install the tarball into an isolated temporary project under `bench-results/` with its own package.json. Verify imports resolve inside that installation. Exercise root and MySQL via require and import, plus both UMD targets and browser globals. Verify exports, public types, plain and hinted reads and writes, CTE ownership, DELETE targets and serialization. Exclude scratch files and the standalone Peggy build from the tarball.
