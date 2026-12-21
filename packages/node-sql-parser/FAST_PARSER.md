# MySQL final verification runbook

Use Node 24 from `packages/node-sql-parser/` only. Follow [BENCH_TODO.md](BENCH_TODO.md) and record results in [BENCH_TODO_STATUS.md](BENCH_TODO_STATUS.md). Keep every temporary file under ignored `bench-results/`. No application checks or historical AST comparisons.

## Save the control once

Before editing parser sources, use a clean package at the `0093094` parser revision. Use a fresh directory so an older control cannot be mistaken for this one. Keep the environment variables in the same shell for subsequent steps.

```sh
node -v
npm ci
npm run build:mysql
mkdir -p bench-results
control=$(mktemp -d "$PWD/bench-results/control-0093094.XXXXXX")
cp build/mysql.js "$control/mysql.js"
cp -R src "$control/src"
export HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
unset MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD HINT_CAND PEGGY_BUILD
node_modules/.bin/eslint --version
node_modules/.bin/eslint --no-eslintrc --config .eslintrc src/optimizer-hints.js
```

The last command isolates the package config. At the starting revision it may report seven BigInt errors even if normal lint passes. Inspect the isolated environment with `node_modules/.bin/eslint --no-eslintrc --config .eslintrc --print-config src/optimizer-hints.js`. Repeat the isolated command after the config fix without any environment override. Check the actual release build at the end.

## Short loop

Write failing focused tests first. Verify new SQL and warnings with MySQL 8.4 per package guidance. Use a disposable schema and clean it up. Rebuild both targets after changing the inlined reader, grammar or shared formatter. Generate guards once before first use and again after any declaration changes. Never hand-edit the generated guards.

```sh
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
npm run test:types:mysql:strict
node --import tsx --test test/types/mysql/structured-hints.spec.ts test/types/mysql/*optimizer-hints.spec.ts test/types/mysql/delete-table.spec.ts test/types/mysql/table-partition-selection.spec.ts
node --import tsx bench/roundtrip.mjs
```

Run any new focused specs alongside these. Avoid repeating the full build, corpus, benchmark or tarball installation during routine edits.

## Placement and speed

1. In [hint-fixtures.mts](bench/hint-fixtures.mts) keep all original pairs. Add a second generated variant inserting exactly `/*+ QB_NAME( q_N) */` at the same verb offset using the same ordinal and expected owner. Preserve the leading separator. Use distinct IDs and report padded cases separately. Never rewrite arbitrary SQL text. Include the variants in fixture identity and both checkers. Reuse plain results by ID where safe.
2. In [hint-placements.mts](bench/hint-placements.mts) validate the public guards, literal expected values, one intended owner for generated pairs, no sibling leaks and unchanged parse metadata. Compare padded owner paths with compact controls. Check explicit paths in nested examples. Read the Peggy reference once per case. Check the **hinted** first and second serialization, reparse owners and metadata, and fail on any input mutation. The current stability check runs only on plain SQL.
3. In [hint-overhead.mts](bench/hint-overhead.mts) record plain and hinted routes for both builds per ID and API. Use the trap only on default production builds outside timing. Only `FastOnlyTrap` means fallback. Fail every newly declined previously native input and every candidate fast plain input whose valid hinted twin declines, even if the baseline plain input declined. Check fallback owners with the trap off. Trace AST-only SELECT restarts per ID on both versions, plain and hinted. Fail new plain restarts and hint-induced restarts. Exit nonzero on any failure.
4. Do not mix the old padded-hint fallback with native timings. Form matched sets by ID and API. Compare plain vs plain and compact vs compact on unchanged native routes. Measure padded vs compact and hinted vs plain on the candidate separately. Report route changes independently. Include short SELECTs, the parameterized JOIN_PREFIX join, CTEs and writes. Use five warmed alternating pairs, identical SQL, tracing off and a baseline-vs-baseline noise control. Report median ns/statement, paired ratios and spread. Investigate a consistent slowdown outside control noise with a targeted rerun. No speed claim from a routing change or noisy sample.

## Final commands

Run once on the final candidate in order. Fix failures and repeat affected steps. The actual `npm run build` includes lint, source typechecking, type generation and Rollup. Run it intact. Its generated outputs stay out of the patch. Build standalone Peggy before the type suite because the specs import it. Keep the saved control and check the hashes before timing.

```sh
set -e
node_modules/.bin/eslint --no-eslintrc --config .eslintrc src/optimizer-hints.js
npm run build
npm run build:mysql:peggy
npm run test:only
npm run test:types:mysql
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node --import tsx bench/hint-overhead.mts timing
npm pack --json --pack-destination bench-results > bench-results/pack.json
```

## Installed package

Install the tarball named by `pack.json` into a fresh private project under `bench-results/`. Verify resolution inside that project's node_modules. Exclude test files, scratch output and the standalone Peggy bundle from the tarball.

- Run require and import for `node-sql-parser` and `node-sql-parser/build/mysql`. Exercise `node-sql-parser/umd` and `node-sql-parser/umd/mysql` in browser-like VM contexts. Check all six entry points with both APIs using MySQL.
- Check plain and padded reads and writes, the four ordered hints, CTE owners, a quoted partition round trip and DELETE targets. Include `DELETE FROM a USING a JOIN b ON a.id=b.id` (array) and `DELETE FROM a, b USING a JOIN b ON a.id=b.id` (null). Assert guard and field values before and after sqlify.
- Compile a consumer importing both the root Parser and MySQL Parser under strict TypeScript with declaration checking enabled. Use the MySQL entry for hint-name narrowing, SET_VAR scale and narrowed DELETE table access. No casts, source imports or path aliases. Record runtime and compile results separately.

Use the following setup from the package directory. Put the runtime assertions above in `$smoke/verify.mjs` and compile assertions in `$smoke/strict.ts` before the final two commands.

```sh
smoke=$(mktemp -d "$PWD/bench-results/installed.XXXXXX")
printf '%s\n' '{"name":"mysql-package-check","private":true,"type":"module"}' > "$smoke/package.json"
archive=$(node -p "require('./bench-results/pack.json')[0].filename")
npm install --prefix "$smoke" --no-audit --no-fund --no-package-lock "$PWD/bench-results/$archive"
node --import tsx "$smoke/verify.mjs"
node_modules/.bin/tsc --ignoreConfig --noEmit --strict --skipLibCheck false --target ES2020 --module esnext --moduleResolution bundler "$smoke/strict.ts"
```
