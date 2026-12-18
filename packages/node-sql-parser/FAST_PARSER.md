# MySQL fast parser guide

Start with the [blockers](BENCH_TODO_STATUS.md), then follow the [work queue](BENCH_TODO.md). Work in `packages/node-sql-parser` on Node 24. Keep scratch outputs and profiles under ignored `bench-results/`.

## Preserve these contracts

- [DynamoSQL](../../apps/dynamosql/src/query.ts) calls `astify`. [Parser](src/parser.js) selects the dialect and applies trim and option rules. [The MySQL wrapper](src/mysql-fast.ts) tries AST-only SELECT parsing, then full fast parsing on `RESTART`, then Peggy on `UNSUPPORTED`. Preserve the original wrapper input for fallback. A fast-path exception is a bug.
- `astify` must match `parse(...).ast` for the same options. Preserve property order, missing versus `undefined`, scalar versus array, trailing semicolons and fresh mutable results. Keep ordered lists for `parse`, `tableList`, `columnList` and `whiteListCheck`.
- Nested metadata is observable. For `SELECT a FROM t WHERE b IN (SELECT c FROM u)`, `where.right.value[0]` contains table `u` and columns `a, b, c` in that order with their `select::null::` prefixes. DynamoSQL uses the presence of `tableList` to stop column traversal.
- Default parses omit source locations. Keep `includeLocations: true` on Peggy and preserve syntax error line and column. Internal offsets also distinguish `-1` from `- 1`. Keep those semantics for projections, LIMIT and defaults.
- MySQL 8.4 decides disputed syntax and precedence. Record version, SQL mode, query and a discriminating control. Frozen Peggy defines the compatibility comparison. Assert intentional corrections explicitly, including metadata, and save minimized failures in `difftest/regressions/`.

## Run the checks

```sh
npm ci
node bench/manifest.mjs verify
npm run build
npm run test:only
npm run test:types:mysql
npm run difftest:a
npm run difftest:b
node difftest/replay-t26.mjs --all
npm run bench:gates
npm run bench:gates:checked
```

`npm run bench:gates` is the strict gate. It exits 1 on any difference from frozen Peggy, including the known `||` differences. `npm run bench:gates:checked` (also `node bench/mysql.mjs --compare --checked` and `npm run bench:time:checked`) counts differences as raw, approved and unexplained, using the pins in `bench/approved-corrections.json`. It exits 0 only when unexplained is 0 and the pins match exactly.

Rebuild after source changes. During iteration, run the affected suite first. Run the full list before retaining a change. The two differential commands include the T15 and T22 replays. Compare T26 by SQL and API against the control. Its expected difference counts are 24 LIKE, 45 CHANGE and zero alias cases. Investigate any changed ID even if totals match.

Use the generated MySQL shape guards. Compare key order and preserve `undefined`. Test both APIs with default options and `trimQuery: false`, mutation followed by reuse, success after an error, client wrappers and late malformed input. Verify hits and declines directly so a switch to Peggy cannot hide lost coverage.

## Measure speed

Save the clean post-fix release once, before editing the parser. Use a fresh directory per experiment.

```sh
mkdir -p bench-results
RUN=$(mktemp -d "$PWD/bench-results/compare.XXXXXX")
cp build/mysql.mjs "$RUN/control.mjs"
ID=$(node -p "require('./bench/manifest.identity.json').identitySha256")
```

After rebuilding the candidate, use one fresh process per measurement. Substitute the candidate’s absolute path for `BUILD` on its turns.

```sh
BUILD="$RUN/control.mjs"
node bench/mysql.mjs --worker --manifest-identity "$ID" --timed --passes-per-sample 2 --build "$BUILD"
```

- Use an idle host. Measure control against itself, then control against candidate. Alternate order over five pairs and repeat with the opposite starting order. If a sample is under 500 ms, raise passes equally and restart. Keep profiling, counters and validation outside timing.
- Keep the manifest, duplicates, ordering, frozen files, options, caller and timed loop unchanged. Parse every input afresh. No SQL caches, replayed tokens or shared result objects.
- Keep a change only when both orders beat measured noise on the whole pass and correctness checks pass. Examine missed routes, invalid-input latency and memory regressions. Rerun drift-heavy comparisons. Drop inconclusive prototypes.
- Run `npm run bench:time -- --passes-per-sample 2` for the final comparison against frozen Peggy. Report revision, Node version, load, build hashes, median ms/pass, paired ratios, spread, drift, route counts, changed IDs and both correctness verdicts in the PR.
