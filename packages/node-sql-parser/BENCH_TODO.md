# T29 · Skip discarded MySQL metadata in astify

**Implement and measure an AST-only path for ordinary SELECTs through the existing `Parser.astify` call.** DynamoSQL and the frozen benchmark both call `astify(sql, { database: 'MySQL' })`. Keep that call unchanged. The [T28 review](BENCH_TODO_STATUS.md#t28-review) explains the opportunity and the limits of the preliminary timings.

## 1. Save a control and establish what the caller sees

Work in `packages/node-sql-parser` on Node 24. Start clean, record the revision, Node version and machine load, then keep the release control outside `build/`.

```sh
npm ci
node bench/manifest.mjs verify
npm run build
mkdir -p bench-results/t29
cp build/mysql.mjs bench-results/t29/control.mjs
sha256sum bench-results/t29/control.mjs
npm run bench:gates
node difftest/replay-t26.mjs --all
```

- [ ] Trace [DynamoSQL](../../apps/dynamosql/src/query.ts), [the public methods](src/parser.js), [the MySQL bundle](rollup.config.js) and [the fast wrapper](src/mysql-fast.ts). Search the app and types for `tableList`, `columnList` and `loc`, including nested reads. Record which values reach execution, error reporting and the front end.
- [ ] In an untimed run, classify the frozen inputs by occurrence ID. Count plain SELECTs eligible for the first experiment, complex SELECTs, other fast hits and Peggy calls. Record how many eligible calls have qualifiers, aliases or repeated columns. Verify 25,610 total, with 25,061 hits and 549 declines on the T28 control. Measure the eligible subset's control ms per original pass. This bounds what optimizing that subset can save.
- [ ] Add a release-level differential test before changing code. Compare candidate `astify` with saved control `astify` and with candidate `parse(...).ast` on success. Compare full `parse` results separately to control. Preserve key order, own properties with `undefined`, array vs scalar, nested metadata, errors and fresh results after mutation. Use the existing differential encoder. Include a failing control that removes a nested list.

## 2. Implement one narrow optimization

- [ ] Route the default MySQL `astify` case through an internal AST-only mode. Share the grammar with the full path. Keep `parse`, `tableList`, `columnList` and `whiteListCheck` on the full path. Preserve other dialects, parser options, trimming, client wrappers and calls through overridden `parse` methods. Verify the actual release bundle exercises the new mode with temporary counters outside timing.
- [ ] Start with one top-level SELECT using simple column references, an optional plain table and simple predicates. In [expressions.ts](src/mysql-fast/expressions.ts) and [select.ts](src/mysql-fast/select.ts), guard metadata **before** interpolating strings. Skip deduplication, alias rewriting and table collection when safe. Avoid building a result wrapper only to discard it. Check allocations in [context.ts](src/mysql-fast/context.ts). Preserve syntax checks and decline decisions, including prototype-name and alias conflicts. Where list state drives control flow, retain the check or leave that input on the existing path.
- [ ] If a later token requires metadata, restart with the original full fast parser on the original input and options, including normal Peggy fallback. Do not jump straight to Peggy on a specialization miss. It can undo MySQL corrections. Count restarts and measure their cost. Avoid a second full scan just to decide eligibility.
- [ ] Keep subqueries, derived tables, UNION chains, INSERT SELECT and other complex forms on the full route initially. A nested SELECT may expose names already seen outside it. In `SELECT a FROM t WHERE b IN (SELECT c FROM u)`, the wrapper at `where.right.value[0]` contains `tableList` with `select::null::u` and `columnList` with `select::null::a`, `select::null::b`, `select::null::c` in that order. A switch to collecting metadata only at the inner SELECT loses the first two entries.

## 3. Protect the two API contracts

- [ ] Test bare and qualified columns, repeats, stars, aliases, conflicting qualifiers, joins, late subqueries, UNION, INSERT SELECT with ON DUPLICATE KEY UPDATE, malformed tails, leading comments, a final semicolon and `trimQuery: false`. Alternate `parse` and `astify` on one parser across successes, mutations and failures. Compare ordered list helpers and allow/deny outcomes on the full path.
- [ ] In [b80](difftest/b80.mts), select corrections by the structured `exact` field instead of comment wording. Pin all 23 corrections on both public option sets. For `tryFast` and `parse`, independently expect an empty table list and `['select::null::a']`, appending `'select::null::b'` for the `AND b` cases. Assert that deleting one such entry fails the test. Keep exact AST checks on both APIs. Preserve b77 and b81–b82.
- [ ] Keep source locations opt-in. `includeLocations: true` already goes to Peggy. Check a successful located parse, default output without `loc`, and multiline errors with the same line and column used by DynamoSQL. Preserve adjacency for `SELECT -1, - 1`, signed LIMIT and signed defaults. Leave token offsets alone in this experiment. A caller that needs locations can explicitly reparse, but a Peggy tree may disagree with a corrected fast tree.
- [ ] Run [all package checks](FAST_PARSER.md#running-the-checks) after rebuilding. Require zero unexpected differences on the 25,610 calls, 115,990 semantic variants and edge cases. T15 and T22 must stay clean. Check T26 `--all` by SQL and by API against the control, including 18 LIKE, 45 CHANGE and zero alias differences. Preserve all seven corpus errors. Track the confirmed `LIKE … ||` grouping issue separately from this timing comparison.

## 4. Decide on whole-pass savings

Use the [existing timed worker](bench/mysql.mjs). For each invocation substitute the absolute control or rebuilt candidate path for `BUILD`.

```sh
ID=$(node -p "require('./bench/manifest.identity.json').identitySha256")
BUILD="$PWD/bench-results/t29/control.mjs"
node bench/mysql.mjs --worker --manifest-identity "$ID" --timed --passes-per-sample 2 --build "$BUILD"
```

- [ ] On an idle host compare control to itself, then control to candidate. Alternate order over five fresh pairs, then reverse the starting order and repeat. If any sample is below 500 ms, increase passes for both and restart. Record build hashes, paired ratios, median ms/pass, spread and drift. Use uninstrumented releases and keep the manifest, oracle, caller and timed loop frozen.
- [ ] Report savings on eligible calls, overhead on misses and restarts, full-pass savings and changed IDs. Run `npm run bench:time -- --passes-per-sample 2` against frozen Peggy for the official result. Keep the optimization only if both orders reliably beat measured control noise and all compatibility checks pass. T28's roughly 20 ms variation is a reference, not a fixed threshold.
- [ ] Append results and the decision to [the log](BENCH_TODO_STATUS.md). If the gain holds, rank additional statement families and metadata-only declines by recoverable ms/pass. Prove AST and error parity for each before widening coverage. If the gain disappears, isolate restart and dispatch overhead before expanding scope. Keep a fused expression experiment separate so its effect can be measured independently.
