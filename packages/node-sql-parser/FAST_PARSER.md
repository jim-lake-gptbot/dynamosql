# MySQL parser runbook

Read the [work order](BENCH_TODO.md) and [acceptance checks](BENCH_TODO_STATUS.md). Use Node 24 and the lockfile in `packages/node-sql-parser`. Run `npm ci` there once on a fresh checkout or dependency change. Respect the root and applicable local AGENTS instructions.

## Save the control before editing

Use Bash, check exit codes and keep the same `RUN` across shells. Ignore historical build paths in scripts and logs.

```bash
set -e
node bench/manifest.mjs verify
mkdir -p bench-results
RUN=$(mktemp -d "$PWD/bench-results/compare.XXXXXX")
echo "$RUN"
npm run build:mysql
cp build/mysql.mjs "$RUN/start.mjs"
node difftest/replay-t26.mjs --all > "$RUN/start-t26.log"
npm run bench:routes -- --build "$RUN/start.mjs" --out "$RUN/start-routes"
```

At `a8e7335` the [release report](bench/route-report.mts) has 25,610 occurrences, 23,198 distinct SQL strings, 25,603 successes and seven rejections. Require one final route per ID and zero hook mismatches or exceptions.

| Final astify route | Direct | After restart | Total |
| --- | ---: | ---: | ---: |
| AST-only SELECT | 13,941 | 0 | 13,941 |
| Full fast | 11,023 | 157 | 11,180 |
| Peggy | 267 | 222 | 489 |

Use `routeCounts` for totals. `subsets.json` separates 379 restarts, so use `declines` for all final Peggy calls. Full source `tryFast` declines 495 times. Six calls succeed on AST-only despite a full decline. These are `join/join_on_subquery.sql#36` and `#37`, `select/derived_table.sql#32`, `select/select_list_subquery.sql#11`, and `select/subquery.sql#43` and `#44`.

## Iterate cheaply

- Run a focused file with `node --import tsx difftest/<name>.mts`. Rebuild once after bundle edits. `npm run test:mysql:quick` includes the MySQL build. Repair `nested-lists` first. For gate changes use `checked-gate-selftest`, `task15-semantics-single-call` and `nested-projection-selftest` with small fixtures. `node bench/mysql.mjs --compare --checked` covers just the corpus.
- After declaration edits run `npm run generate:guards:mysql` before guard-dependent slices. For app changes follow [app checks](../../apps/dynamosql/AGENTS.md) from that directory. Verify the resolved MySQL module matches the local build. Register new specs with the app runner and use its npm test scripts only. Report unavailable services separately.
- Recheck affected IDs before running the entire suite. Keep timing, coverage, CPU profiling and allocation sampling separate. Use a warm release process with profiling enabled only around measured passes. Separate scanner, token access, parsing, metadata, Peggy and GC. Exclude startup and loader samples from cost estimates.

## Experiments after coverage changes

Save the corrected release as a new control. Test one change at a time. Keep verified coverage and correctness gains independently of timing. Drop optional complexity that fails to improve mixed time.

1. **Peggy fallback.** The 489 calls took 171 ms in one isolated subset run on Node 24.24.0. This includes failed fast attempts. Re-measure the remaining calls. Profile default declines and location requests separately. If entry allocation still dominates, adapt the [expectation-hoisting probe](BENCH_REPORT.md) to MySQL generation. Its old 1.19× result was Peggy-only. Hoist immutable templates or lazily create expectations, keeping mutable error objects private per call. Mutate nested `expected` entries and repeat on the same and a fresh parser. If repeated failed alternatives dominate, narrow a measured hot rule with safe lookahead. Preserve failure order, duplicates, locations and semantic actions. Previous whitespace memoization changed 44,626 errors. Avoid global memoization or a compiler fork without evidence.
2. **Lexer.** Measure live lookahead and rewind distances in [token traffic](difftest/token-traffic.mts). Prototype compact numeric kinds and source spans in [TokenStream](src/mysql-fast/tokens.ts), with lazy text decoding and spill storage for arbitrary lookahead. Compare against today's lazy buffer. Test a one-code-unit token string only as an alternative backing store if indexed access dominates. Include encoding and side tables in timing. Preserve source spelling, UTF-16 offsets, previous-token context, EOF vs failure, escapes, Unicode, comments and rewind. Verify a long input followed by short inputs cannot leak storage or mutate returned ASTs.
3. **Other hot paths.** If metadata still dominates, trace CTAS child SELECTs and INSERT VALUES separately. `publicLists=false` skips final formatting only. A write needs an explicit metadata flag or AST-only path to skip collection. Preserve qualifier, duplicate-reference, alias and DEFAULT validation before removing any list writes. If restarts matter, measure repeated prefix work before attempting stream reuse.

Earlier current-token caching, keyword buckets, uniform tokens, duplicate dispatch removal and fused simple operands showed no reliable mixed win. T28 replay gaps of about 34 ms each for scanning and buffer fill used reused tokens on old hits. They are diagnostics. Do not time replay as a candidate or add subset timings together.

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
npm run difftest &&
node difftest/replay-t26.mjs --all > "$RUN/final-t26.log" &&
npm run bench:routes -- --out "$RUN/final-routes" &&
npm run bench:gates:checked -- --candidate-build "$PWD/build/mysql.mjs" > "$RUN/gates.log"
```

`build` includes lint and source types. `test:types:mysql` regenerates guards. `difftest` runs both halves including T15, T22 and T29. T26 exits successfully on differences. Compare by SQL and API after the hash line. Starting differences are 24 LIKE, 45 CHANGE and zero aliases.

Read the new `bench-results/run-*/summary.json` and exit status. Verify the gated, routed and timed SHA-256 values match. Report raw and checked counts, per-ID route moves, type and branch gaps, timings, failures and skipped checks. Rerun affected checks after fixes. Test strict behavior on small fixtures. Avoid a second full sweep or slow frozen timing unless specifically needed. Keep `target.met` tied to the raw oracle. Leave generated reports out of git.
