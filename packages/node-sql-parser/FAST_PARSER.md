# MySQL parser runbook

Read the [next tasks](BENCH_TODO.md) and [acceptance tests](BENCH_TODO_STATUS.md). Use Node 24 in `packages/node-sql-parser`. The parser has its own lockfile. Run `npm ci` once on a fresh checkout or after dependency drift. Keep temporary results under ignored `bench-results/`. Follow the root and app AGENTS instructions.

## Save the starting build once

Use one shell or save the printed directory. Start before parser edits. Use `set -e` in a script or check each exit status.

```sh
node bench/manifest.mjs verify
mkdir -p bench-results
RUN=$(mktemp -d "$PWD/bench-results/compare.XXXXXX")
echo "$RUN"
npm run build:mysql
cp build/mysql.mjs "$RUN/start.mjs"
node difftest/replay-t26.mjs --all > "$RUN/start-t26.log"
npm run bench:routes -- --build "$RUN/start.mjs" --out "$RUN/start-routes"
```

At `e4e60bf` the reported final routes are 13,600 AST-only, 11,515 full fast and 495 Peggy, totaling 25,610. Verify from `routeCounts`, with zero exceptions. Restarts overlap the final routes. In `subsets.json` the `full` and `peggy` subsets exclude restarts, `declines` includes every Peggy call. The previous 516.4 ms/pass is context only. Its checked gate log came from an earlier build.

## Iterate cheaply

- Use a focused source test for a local change. After bundle edits run `npm run test:mysql:quick`. This builds only the MySQL Node outputs, then runs `astify-meta`, `peggy-recover` and `b84`. For just one test use `npm run build:mysql` and `node --import tsx difftest/b84.mts` or the relevant file. No full build first. Add new focused regressions to the quick and final suites.
- After MySQL type edits regenerate guards with `npm run generate:guards:mysql` before running guard-dependent slices. For checker edits run `node difftest/checked-gate-selftest.mts` and `node difftest/task15-semantics-single-call.mts`. Test instrumented hooks against the current bundle, including deliberately broken cases.
- For a promising candidate use `node bench/mysql.mjs --compare --checked` after updating the reference comparison. It covers the corpus only. Run `npm run bench:routes -- --out "$RUN/experiment-routes"` only when routes matter. Compare IDs against the saved start. This checks instrumentation against its own unmodified build. Use the gates for semantic compatibility.
- Skip exhaustive variant sweeps, full package tests, allocation profiles and frozen Peggy timing during iteration. Avoid historical defaults in `difftest/*timing*`, `peggy-blockers` and `meta-skip-extra`. They can refer to another run's files. The route report has no decline reasons. For a selected miss use source `tryFast(sql, options, diag)` for the full-path reason, separately from the release measurement.

## Measure retained changes

Use unchanged, fresh SQL in manifest order on one quiet Node process at a time. No cached results, token replay or instrumentation. Compare release bundles using the existing timed worker. Use unique labels and paths. For example, after building a candidate run this in Bash.

```sh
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

- This screen detects gross regressions only. Use each worker's median of `timed.samples[].msPerPass`. Stop an optional experiment that clearly loses. Keep the contract migration separate. On the same host measure start vs start noise once and reuse it while stable.
- For a retained speed claim use five pairs in each order, alternating which build runs first. Reuse valid screen pairs for the same hashes and protocol. Raise passes equally if a sample falls below 500 ms. Report candidate/start ratios by order, spread, ms saved per mixed pass and drift. Require a win beyond noise in both orders. If inconclusive say so. The long-term target is 50 ms/pass.
- Use `node --import tsx difftest/subset-timing.mts --build <absolute-mjs> --ids "$RUN/start-routes/subsets.json" --subsets declines --out <unique-json>` only to explain a measured change. Keep IDs fixed. Do not add isolated timings or extrapolate recovery savings from call counts. Check affected full `parse`, memory and malformed inputs for regressions.

## Verify the exact final release once

```sh
npm run build &&
npm run test:only &&
npm run test:types:mysql &&
npm run difftest &&
node difftest/replay-t26.mjs --all > "$RUN/final-t26.log" &&
npm run bench:routes -- --out "$RUN/final-routes" &&
npm run bench:gates:checked -- --candidate-build "$PWD/build/mysql.mjs" > "$RUN/gates.log"
```

- `build` includes lint, source types, type generation and all bundles. `test:types:mysql` regenerates guards. `difftest` runs both halves, including T15, T22, T29, quick cases and checker tests. Do not run those commands twice. T26 is diagnostic and exits successfully on differences. Compare by SQL and API after the hash line. Investigate changes from 24 LIKE, 45 CHANGE and zero alias differences.
- Inspect the new `bench-results/run-*/summary.json` and logs. Checked gates run corpus comparison, variants and both edge suites. Report raw counts from those observations. A second strict sweep repeats the same workload. Run it only for an unresolved strict-mode issue or explicit request. Label derived counts separately from an executed strict command.
- Match the gated build SHA-256 to the timed build and final route report. Never reuse earlier gates for newer bytes. After a fix rerun affected checks and the final gate on the corrected build. Report failures and skipped checks. Use `npm run bench:time:checked -- --passes-per-sample 2` only for a requested frozen-baseline comparison. It times slow Peggy and checks the corpus alone.
- Include build hashes, Node version, route changes by ID, test results, mixed timings and remaining bottleneck in the PR. Remove completed tasks from the queue. Keep run logs out of the docs.
