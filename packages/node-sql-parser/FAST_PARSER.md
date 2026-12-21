# MySQL DELETE verification

Run from `packages/node-sql-parser/` with Node 24. Implement [BENCH_TODO.md](BENCH_TODO.md) and update [BENCH_TODO_STATUS.md](BENCH_TODO_STATUS.md). Keep scratch files and logs under ignored `bench-results/`.

## Save the starting control

Before changing implementation files, save the current production MySQL bundle and its matching source. Keep these environment variables in the same shell for placement and route checks. Do not reuse an older hint control.

```sh
node -v
npm ci
unset MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD HINT_CAND PEGGY_BUILD
npm run build:mysql
npm run build:mysql:peggy
mkdir -p bench-results
control=$(mktemp -d "$PWD/bench-results/control-9838647.XXXXXX")
cp build/mysql.js "$control/mysql.js"
cp -R src "$control/src"
export HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
npm run generate:guards:mysql
```

Run the two failing commands **separately**. The full type suite stops at the compiler while the negative assertions are red. The focused runtime command loads both bundles.

```sh
node --import tsx --test test/types/mysql/delete*.spec.ts
npm run test:types:mysql:strict
```

## MySQL 8.4

Confirm the version with `SELECT VERSION()`. Create a uniquely named disposable schema and empty tables a, b and c with an integer id column. Use only this schema. Drop it after verification.

- Check each new SQL string from [delete-forms.spec.ts](test/types/mysql/delete-forms.spec.ts) using PREPARE in that schema without EXECUTE. Deallocate successful preparations. Use the same names and aliases as the tests. Validate printed SQL too.
- Require syntax error 1064 for syntax negatives. A missing table, privilege error or unresolved alias does not prove syntax rejection. Check warnings immediately when testing hints. Record discrepancies and resolve them against actual MySQL behavior.
- The rejected hybrid has a DELETE-level USING after explicit targets. The valid control has a join-level USING with a column list. Preserve that distinction. A generic `assert.throws(..., Error)` would let a TypeError pass.

## Short loop

Rebuild MySQL after parser or printer edits, and standalone Peggy after grammar or shared code edits. After declaration changes regenerate the guards, then run the two focused commands above. Use `node --import tsx --test test/types/mysql/delete-forms.spec.ts` for the narrowest check. Inspect generated guard behavior without editing generated files.

## Final checks

Once the focused tests pass, run the following in order. The full MySQL type command regenerates guards, runs strict TypeScript and executes every spec. The Peggy build must already exist.

```sh
set -e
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
```

Use the reports to check both public APIs, fast and fallback ownership, and AST-only restarts. No global timing sweep is needed for isolated DELETE grammar or type changes. If native parsing changes, compare affected plain and hinted DELETEs on the saved and final production builds in five warmed alternating pairs with tracing off. Separate changed routes from same-route timings. Report median time per statement and variation. Repeat only checks affected by subsequent edits.
