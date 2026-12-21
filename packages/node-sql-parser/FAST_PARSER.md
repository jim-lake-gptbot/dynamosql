# Verify the frozen DELETE work order

Use Node 24 in `packages/node-sql-parser/` only. Follow [BENCH_TODO.md](BENCH_TODO.md) and record results in [BENCH_TODO_STATUS.md](BENCH_TODO_STATUS.md). Keep all logs and temporary artifacts under ignored `bench-results/`.

## Save the control once

Before implementation edits, save matching production code and sources. Keep the exports in the same shell.

```sh
node -v
npm ci
unset MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD HINT_CAND PEGGY_BUILD
npm run build:mysql
npm run build:mysql:peggy
mkdir -p bench-results
control=$(mktemp -d "$PWD/bench-results/control-4a97f05.XXXXXX")
cp build/mysql.js "$control/mysql.js"
cp -R src "$control/src"
export HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
npm run generate:guards:mysql
```

## Short loop

Run these separately while red. The full type command stops at the compiler. Runtime tests require both bundles. Each failed group reports the number of distinct failing inputs and up to five examples.

```sh
node --import tsx --test test/types/mysql/delete*.spec.ts
npm run test:types:mysql:strict
```

Rebuild MySQL for parser or printer changes. Rebuild standalone Peggy too after grammar or shared edits. Regenerate guards only after declaration changes. To inspect one failure family, change the pattern below to the group name. Verbose mode lists every failing API and build.

```sh
DELETE_MATRIX_VERBOSE=1 node --import tsx --test \
  --test-name-pattern='DELETE matrix / (subtraction|parameter arithmetic)$' \
  test/types/mysql/delete-matrix.spec.ts
```

## MySQL 8.4

Run the input check once and the printed check after the matrix passes. Use a local MySQL 8.4 instance with its default SQL mode and permission to create a disposable database and procedure. [delete-prepare.mts](bench/delete-prepare.mts) emits a fresh random schema, empty tables, PREPARE and DEALLOCATE checks, a mismatch query and DROP DATABASE for that schema only. It never executes the DELETEs. Use the normal batch client without force. A failed generation must stop before the client runs.

```sh
mysql -N -B -e 'SELECT VERSION(), @@sql_mode'
check_delete_sql() {
  node --import tsx bench/delete-prepare.mts "$1" > bench-results/delete-prepare.sql || return 1
  mysql -N -B < bench-results/delete-prepare.sql > bench-results/delete-mismatches.tsv || return 1
  if test -s bench-results/delete-mismatches.tsv; then
    head -20 bench-results/delete-mismatches.tsv
    return 1
  fi
}
check_delete_sql --input
```

Expect empty output. Mismatch rows contain the check number, expected and actual errno, and SQL. Only 1064 counts for syntax rejection. Missing tables or unknown targets fail the check. PREPARE alone cannot detect lost predicates, hint placement or wrong AST types. Keep the focused assertions.

## Final checks

After both focused commands pass, run once in the same shell. The printed check collects SQL from both APIs on both builds and prepares each distinct result. Generation fails if any positive cannot parse or print. The full MySQL command regenerates guards, compiles and runs all specs.

```sh
set -e
npm run build
npm run build:mysql:peggy
check_delete_sql --printed
npm run test:only
npm run test:types:mysql
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
```

If native code changes, compare affected plain and hinted inputs on the saved and final production bundles in five warmed alternating pairs, tracing off. Use the same inputs, Node and iteration count. Report median time per statement and spread, separating changed routes. Skip broad profiling. Rerun only checks affected by later edits.
