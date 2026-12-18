# MySQL fast parser runbook

Start with the [correctness checklist](BENCH_TODO_STATUS.md), then the [speed queue](BENCH_TODO.md). Run from `packages/node-sql-parser` with Node 24. Use ignored `bench-results/` for scratch files.

## Contracts

- [Parser](src/parser.js) respects overrides, dialects, options and trimming. [The wrapper](src/mysql-fast.ts) tries AST-only SELECT, full fast on `RESTART` and Peggy on `UNSUPPORTED`. Pass original wrapper arguments to Peggy. Fail on fast-path exceptions.
- Match `astify` to `parse(...).ast`. Preserve key order, absent versus `undefined`, scalar versus array, trailing semicolons and fresh mutable objects. Preserve ordered lists for `parse`, `tableList`, `columnList` and `whiteListCheck`.
- Nested metadata is observable. In `SELECT a FROM t WHERE b IN (SELECT c FROM u)`, `where.right.value[0]` carries table `u` and columns `a, b, c` in order with `select::null::` prefixes. DynamoSQL uses `tableList` to stop traversal.
- Default calls omit locations. Keep `includeLocations: true` on Peggy, syntax error positions and internal offsets for adjacency such as `-1` versus `- 1`. Test both APIs, `trimQuery: false`, client wrappers, mutation followed by reuse, recovery after errors, late failures and direct route assertions.

## Checks

Save the starting release before edits. Rebuild and run T26 under a distinct log name for each candidate.

```sh
npm ci
node bench/manifest.mjs verify
npm run build
mkdir -p bench-results
RUN=$(mktemp -d "$PWD/bench-results/compare.XXXXXX")
cp build/mysql.mjs "$RUN/start.mjs"
node difftest/replay-t26.mjs --all > "$RUN/start-t26.log" 2>&1
```

Run affected tests while iterating. Before retaining changes run each command below. If the build fails, report the failing step. For diagnosis run `npm run lint`, `npm run typecheck:src` and `node_modules/.bin/rollup -c` separately and label partial results.

```sh
npm run build
npm run test:only
npm run test:types:mysql
npm run difftest:a
npm run difftest:b
node difftest/replay-t26.mjs --all
npm run bench:gates:checked
```

- Require clean T15 and T22 replays. Compare T26 by SQL and API with the untouched control (24 LIKE, 45 CHANGE, zero alias differences). Investigate any changed ID. Save minimized failures under `difftest/regressions/`.
- Run `npm run bench:gates` separately. Strict exit 1 is expected only for `expression/operator_logical_alias.sql#15` and eight semantic variants (three results, five errors). Checked mode must match all nine pins exactly with zero unexplained changes. Account for 25,610 calls including seven errors, 115,990 variants and the edge checks.

## Timing

Freeze the post-fix release and occurrence IDs before speed edits. Each `bench:routes` run replaces the route directory. Copy reports immediately. Use the same control IDs to time every build and classify candidate routes separately.

```sh
cp build/mysql.mjs "$RUN/control.mjs"
ID=$(node -p "require('./bench/manifest.identity.json').identitySha256")
npm run bench:routes
cp bench-results/route/route-report.json bench-results/route/subsets.json "$RUN/"
BUILD="$RUN/control.mjs"
node_modules/.bin/tsx difftest/subset-timing.mts --build "$BUILD" \
  --ids "$RUN/subsets.json" --subsets all,ast-only,full,peggy,restarts \
  --out "$RUN/control-times.json"
node bench/mysql.mjs --worker --manifest-identity "$ID" --timed \
  --passes-per-sample 2 --build "$BUILD"
```

1. Use an idle host. Parse every SQL afresh with unchanged manifest, duplicates, order, caller and options. Keep profiling, instrumentation and validation outside timed runs. No result caches or token replay.
2. Measure control against itself, then control against candidate. For each comparison run five alternating pairs of fresh workers, then five starting in the opposite order. Set `BUILD` to each saved release’s absolute path and use unique output names. If samples fall below 500 ms, raise passes equally and restart.
3. Keep speed changes only if both orders beat control noise on the whole pass, checks pass and regressions in memory, malformed-input latency and full API cost are understood. Rerun drift-heavy comparisons.
4. Run `npm run bench:time:checked -- --passes-per-sample 2` against frozen Peggy. Timing checks corpus corrections only. Report strict and checked verdicts separately and preserve official `target.met`. Include revisions, build hashes, Node version, host load, paired ratios, spread, drift, ms/pass, route changes and remaining bottleneck in the PR.
