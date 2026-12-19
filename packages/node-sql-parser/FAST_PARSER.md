# MySQL parser runbook

Read the [work order](BENCH_TODO.md) and [acceptance checks](BENCH_TODO_STATUS.md). Run all commands from `packages/node-sql-parser` with Node 24 and the package lockfile. Work in this directory. The benchmark reads app SQL as input. Consult the engine on `master` for compatibility. Keep new fixtures and checks inside the package. Run `npm ci` there once on a fresh checkout or dependency change. Respect the root and applicable local AGENTS instructions.

## Save the control before editing

Use Bash, check exit codes and keep the same `RUN` across shells. Ignore historical build paths in scripts and logs.

```bash
set -e
node bench/manifest.mjs verify
mkdir -p bench-results
RUN=$(mktemp -d "$PWD/bench-results/compare.XXXXXX")
echo "$RUN"
node --version
npm run build:mysql
cp build/mysql.mjs "$RUN/start.mjs"
node difftest/replay-t26.mjs --all > "$RUN/start-t26.log"
npm run bench:routes -- --build "$RUN/start.mjs" --out "$RUN/start-routes"
```

Compare against [starting evidence](BENCH_TODO_STATUS.md#starting-evidence). Keep the unmodified build, fixture inputs, route reports and T26 output together. Record Node version, commit, build SHA-256, manifest identities and commands. Repair the reporting tools and capture both starting populations before changing parser behavior. If source has moved, run the diagnostic tools against a clean copy of the starting revision. Never depend on another checkout's ignored files.

## Verify a correction

1. Minimize the disagreement. Compare default `astify`, `parse`, the fast-only test path, a forced production fallback and the committed reference where applicable. Capture success, AST, metadata and error location separately. Inspect the actual route.
2. Use an isolated MySQL 8.4 test instance. Record version, session SQL mode, charset, setup, SQL, result or error code and stage. Use distinguishing values for precedence, coercion and grouping. PREPARE alone cannot decide every case. Never execute arbitrary corpus DDL or DML against a shared database. Where the server is unavailable, keep reproducible probes and mark uncertain cases unresolved.
3. Write a small expected tree or rejection by hand. MySQL establishes meaning. The AST must convey that meaning to consumers. Check aliases, grouping, literal precision, metadata and error line/column as applicable. Test nearby valid and invalid cases. A parser need not evaluate a query or resolve names.
4. Preserve the frozen reference, manifest and tracked replay inputs. Record intentional changes with SQL or stable ID, old and new behavior, evidence and a test. Use [checked corrections](bench/checked-corrections.mts) for individual outcomes. For systematic representation changes, check a narrow, independently specified mapping in both directions with missing, extra, reordered, stale and mutated cases. A reversion must fail. Never regenerate the oracle from candidate output or ignore whole fields to turn a gate green.

## Consumer boundaries

Read [query dispatch](https://github.com/jim-lake/dynamosql/blob/master/apps/dynamosql/src/query.ts) and the [expression engine](https://github.com/jim-lake/dynamosql/tree/master/apps/dynamosql/src/lib/expression) on `master`. Check evaluation, inferred type, collation and output naming separately. Query dispatch handles single and multiple results and reads `location.start.line` and `column` on errors.

Preserve familiar node discriminators, binary operands, unary expressions, column qualification, argument lists and aggregate/window access. Keep meaningful parentheses such as those used for MEMBER OF names. A focused change to a redundant wrapper, optional field or literal is fine. Show before/after SQL and trees, affected readers, consumer-equivalent assertions and any small companion edit. Check serializers and metadata APIs too. Prefer construction-only optimizations when a public change would ripple across visitors.

## Reproduce the diagnostics

- Run `npm run test:mysql:quick` after bundle edits. Use `node --import tsx difftest/<name>.mts` for focused checks. After declaration or generator edits run `npm run generate:guards:mysql` twice, compare the outputs, then `npm run test:types:mysql:strict`. Confirm `node_modules/.bin/tsc --listFilesOnly -p test/types/mysql/tsconfig.json` includes the generated file. The package root `tsconfig.json` has a separate legacy module-resolution issue. Use the named projects.
- For the fixture baseline, sort the 35 [SQL files](test/types/mysql), split exactly as [all-sql-test](test/types/mysql/all-sql-test.spec.ts) does (`;\n`, dropping blank chunks), and retain ordinal and SQL hash. Include every file. Treat this as a fixture convention only. Exercise embedded semicolons and multi-statement inputs separately. Compare instrumented and untouched releases, including rejections. Preserve parsed array shape and guard each statement.
- [Release routes](bench/route-report.mts) measure `astify`. Count one final route per ID. Restarts overlap full and Peggy totals. Report `parse` separately. If adding native errors, teach the instrumentation to distinguish them from exceptions. Check route evidence even for successful inputs. Run diagnostics on matching source and build revisions.
- After repairing both scripts, use explicit paths as below. The old npm alias points at an ignored directory. The classifier currently uses a MySQL scratch schema. Configure an isolated target first and preserve unknown results if unavailable.

```bash
node --import tsx difftest/peggy-blockers.mts \
  --build "$RUN/start.mjs" --routes "$RUN/start-routes/route-report.json" \
  --out "$RUN/start-blockers"
node --import tsx difftest/classify-fallbacks.mts \
  --routes "$RUN/start-routes/route-report.json" \
  --control "$RUN/start-blockers/peggy-ids.json" --out "$RUN/start-classes"
```

To reproduce the strict guard gap before editing, run the following separately. This command currently exits nonzero.

```bash
node_modules/.bin/tsc --ignoreConfig --noEmit --module esnext --moduleResolution bundler \
  --strict --target es2020 test/types/mysql/types.guard.ts
```

Repeat the route and blocker analysis with the final build and matching routes. Provide package commands for the new fixture, fast-only and coverage checks. Wire them into verification and record their exact invocations here.

These commands were added in the round after `6fb9a26`. Run them from the package directory.

```bash
node bench/fixture-manifest.mjs verify                       # fixture manifest (35 files)
node --import tsx bench/fixture-routes.mts --build build/mysql.mjs --out "$RUN/fixture-routes"
REPORT="$RUN/fixture-routes/route-report.json" npm run difftest:fixtures
npm run difftest:fast-only                                   # trap controls and positive fast hits
npm run coverage:fast -- --timeout 600000                    # V8 coverage through the source map
node --import tsx difftest/tooling-selftest.mts --build "$RUN/start.mjs" \
  --routes "$RUN/start-routes/route-report.json"
node --import tsx difftest/ctas-empty-tail-approvals.mts     # check mode; --write updates approvals
node --import tsx difftest/trim-approvals.mts
node --import tsx difftest/trim-corpus-approval.mts
```

`MYSQL_FAST_ONLY_TRAP=1` makes entry to production Peggy throw `FastOnlyTrap`. The approval scripts read the newest `bench-results/run-*` directory, so run `bench:gates:checked` on the build under review first. To time a build that includes corpus corrections, add `--approved-corrections` to the worker command below. Time the start build without it.

## Performance experiments

Save a fresh corrected control before each isolated experiment. Profile warm passes separately from timing, allocation sampling, coverage and instrumentation. Attribute scanner, token access, parsing, restarts, metadata, Peggy and GC. Report the fixed mixed workload first.

1. **Windows.** Replace [windowReferencesMatch](src/mysql-fast/window.ts)'s whole-range rescan with lazy per-SELECT reference tracking while parsing OVER. Keep the common path free of sets. Respect nested scopes, speculative rewinds, base names, case, unnamed windows, duplicate and missing names. Test nested reuse, unused definitions and malformed endings. Verify the reference rules independently. Compare tokens read, allocations and mixed time.
2. **Lexer.** If scanner or token costs remain high, try compact kinds and source spans with lazy text in [TokenStream](src/mysql-fast/tokens.ts). Measure allocations as well as [lookahead and rewinds](difftest/token-traffic.mts). Include decoding and spill storage. Check spelling, escapes, UTF-16 offsets, comments, operator boundaries, rewind, EOF vs failure and long then short inputs. Returned ASTs must stay independent. Prior character tables, keyword buckets and current-token caching showed no reliable gain.
3. **Construction.** If builders dominate, construct final nodes directly, avoid intermediate wrappers or skip unused metadata writes. Preserve validations, nested lists, metadata order and public `parse` results. Measure allocations and retained memory. Count repeated prefix work before reusing parser state.
4. **Peggy.** Prioritize native coverage. Only try lazy expectations or immutable templates if a new profile justifies it. Include generation and mixed workloads. Mutate one error's nested expectations and check subsequent errors on the same and a fresh parser. Keep errors independent. Avoid a compiler fork.

## Measure release builds

Run one uninstrumented worker at a time, using fresh parsing in manifest order. Use unique labels and the same protocol for both builds. Replace `start` with the saved corrected control for isolated experiments.

```bash
ID=$(node -p "require('./bench/manifest.identity.json').identitySha256")
cp build/mysql.mjs "$RUN/candidate.mjs"
time_parser_build() {
  node bench/mysql.mjs --worker --timed --manifest-identity "$ID" \
    --passes-per-sample 2 --build "$RUN/$1.mjs" > "$RUN/$2.json"
}
time_parser_build start screen-1
time_parser_build candidate screen-2
time_parser_build candidate screen-3
time_parser_build start screen-4
```

Screen for gross losses. Use each worker's median `timed.samples[].msPerPass`. For a speed claim measure identical-build noise once, then five pairs per starting order, alternating order. Reuse valid pairs for identical hashes. Raise passes equally if samples fall below 500 ms. Report paired candidate/control ratios by order, spread, drift and mixed ms saved. Require gains beyond noise in both orders. Check malformed input, full parse and memory regressions. The long-term goal is 50 ms/pass.

For attribution, use `node --import tsx difftest/subset-timing.mts --build "$RUN/start.mjs" --ids "$RUN/start-routes/subsets.json" --subsets declines --out "$RUN/start-declines.json"`. Keep IDs fixed when changing builds.

## Verify the exact final release once

```bash
npm run build &&
npm run test:only &&
npm run test:types:mysql &&
npm run check:guards:corpus &&
npm run difftest &&
node difftest/replay-t26.mjs --all > "$RUN/final-t26.log" &&
npm run bench:routes -- --out "$RUN/final-routes" &&
npm run bench:gates:checked -- --candidate-build "$PWD/build/mysql.mjs" > "$RUN/gates.log"
```

`build` includes lint and source types. `test:types:mysql` regenerates guards. Confirm regeneration leaves tracked output unchanged. Run the new checks above on this same release. Compare T26 by SQL and API after the build hash. Its exit status alone misses differences. At the start it reports 24 LIKE, 45 CHANGE and zero aliases.

Inspect the fresh `bench-results/run-*/summary.json` and exit status. Match gated, routed, replayed and timed SHA-256 values. Keep raw `target.met` visible. Require every checked difference to be justified, including any newly corrected legacy behavior. Report missing checks explicitly. Keep bounded mismatch examples and full counts under unique ignored paths. Leave generated reports out of git.
