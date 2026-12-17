# T28 · Where does the MySQL parser spend its time?

**Decide which change saves the most milliseconds per 25,610 SQL-to-AST calls.** Compare token access, scanning and the remaining Peggy fallbacks against the same current build. Start with the [T27 review](BENCH_TODO_STATUS.md#t27-review). The reported 11.95× meets the 10× goal. The 2.3 ms gap to 12× is smaller than the reported candidate spread. Require a repeatable improvement even if one run crosses 12×.

## 1. Establish the control and protect the corrected cases

Work in `packages/node-sql-parser` on Node 24. Run `npm ci` on a fresh checkout. Save the unmodified release bundle and its SHA-256 outside the build directory before changing source. Record the revision, Node version, machine and load.

```sh
node bench/manifest.mjs verify
npm run build
mkdir -p bench-results/t28
cp build/mysql.mjs bench-results/t28/control.mjs
node difftest/replay-t15.mjs
node difftest/replay-t22.mjs
node difftest/replay-t26.mjs --all
npm run bench:gates
npm run bench:time -- --passes-per-sample 2
```

- [ ] Keep T15 and T22 clean. T26 is diagnostic. Check the actual differing inputs and both APIs against T27. The expected counts are 18 LIKE, 45 CHANGE and zero alias differences. A switch back to Peggy can silently undo corrections.
- [ ] Strengthen [b80](difftest/b80.mts) before changing the parser. Replace note-based exemptions with explicit expectations for all 18 signed LIKE replay corrections and the additional b80 controls. Assert the exact sign, digits, literal kind, LIKE vs NOT LIKE, outer operator, alias and ordered metadata. Check `tryFast`, `parse` and `astify` under applicable options. Snapshot before mutation. Prove the test fails when a disposable copy returns minus for `+0x01`, then remove the mutation.
- [ ] Track the two `||` examples in the review separately. Probe each with a constant left operand on MySQL 8.4 and compare with explicit OR in the same session. Record version, SQL mode, value or error, then compare AST grouping. Keep any semantic change separate from speed comparisons. Preserve b77 and b81–b82, including alias collisions and ordered table and column lists.

## 2. Measure where time goes

Run each command separately. Profiling and instrumentation are diagnostic only.

```sh
node_modules/.bin/tsx difftest/token-traffic.mts --replay-t26
node_modules/.bin/tsx difftest/token-traffic.mts
node_modules/.bin/tsx difftest/time-handled.mts
node_modules/.bin/tsx difftest/reasons.mts
node --cpu-prof --cpu-prof-dir=bench-results/t28 --import tsx difftest/time-handled.mts --profile
```

- [ ] The [traffic probe](difftest/token-traffic.mts) wraps the source stream for one run. Report requests per scanned token, consecutive same-index and backwards requests, buffered reads, undefined results and lowercase words for hits and declines separately. Counters overlap. A backwards request can simply follow lookahead. Check that hits plus declines equal the manifest size and agree with the handled timing script.
- [ ] Refresh P2 on the release bundle. Its 15% `lexToken`, 7.5% `TokenStream.at` and 3.4% `current` were self times on **handled calls at T17**. Separate scanner helpers, accessors, expression dispatch, AST construction, metadata and GC. Exclude startup and classification from the profile. Collect allocation samples separately if strings or token objects look expensive.
- [ ] Freeze occurrence IDs in the control's hit and decline sets. In separate processes time candidate hits, candidate declines including Peggy, and Peggy alone on those same declines. Use the original order, duplicates and option handling. Show ms per original pass for each subset and the full pass. Report the discrepancy between their sum and the mixed run. Use first-decline weights to rank groups, then inspect later blockers before estimating recoverable time.

## 3. Separate scanning from token access

Build temporary diagnostic variants outside the release path. Keep grammar, AST construction and output checks identical. Compare each to a matching unmodified build in a fresh process.

| Variant | What changes | What the difference estimates |
| --- | --- | --- |
| A. Current lazy stream | Parse every SQL afresh | Control |
| B. Replay at the scanner boundary | Record emitted tokens and terminal events per occurrence outside timing. Replay them through the existing lazy buffer | Scanning, string creation and token allocation saved, less replay overhead |
| C. Preloaded stream | Read that same prefix directly by index, preserving the parser's cursor and lookahead | Additional cost of filling the buffer and dispatching scanner calls |

- [ ] First run A/B/C on fixed hits. Record by statement occurrence and stream creation order. For declines, preserve the exact consumed prefix, failed scan details and when failure becomes visible. Verify identical access traces, results, errors and decline positions outside timing. Never scan the unused suffix. Check that replay tokens stay immutable and returned trees remain independent.
- [ ] Report A−B and B−C in ms/pass. These are estimates. Reused objects change GC and cache locality, and C still pays for token access. Measure a real cursor change on fresh SQL to test that cost. Never publish a replay speedup as parser throughput.
- [ ] Compare those savings with the largest current fallback group. Prior candidates include grouped derived tables and UNION inside derived tables. Pick the best-supported experiment and record why. If replay savings are within noise, skip a scanner rewrite.

## 4. Test one production change at a time

1. **Repeated access.** If same-index reads dominate, try a buffered fast path for `current()` or a per-stream last-index cache including EOF. Preserve `peekAt`, cursor jumps, rewinds, shared subquery streams and failed scans. Measure extra branch cost on sequential reads.
2. **Word recognition.** If case folding or comparisons dominate, try keyword IDs for a measured hot subset. Recognize ASCII words without allocating an uppercase copy where possible. Keep original spelling, quoted names, nonreserved identifiers, DIV/MOD prefixes and digit boundaries. Measure bundle size and allocation changes. Test lazy slicing separately if allocation profiles justify it. P3 already tried uniform token shapes and skipping digit checks.
3. **Coverage.** If a fallback group offers more time, implement one isolated grammar case with positive and near-miss tests. Count newly handled IDs, cases still falling through and actual whole-pass savings. Check join metadata at each boundary.

## 5. Make the decision reproducible

- [ ] Use [the existing timed worker](bench/mysql.mjs) for direct control vs control and control vs prototype comparisons. Supply `--worker --manifest-identity <sha256> --timed --passes-per-sample 2 --build <absolute-path>` with the frozen manifest identity. Alternate order over five fresh pairs on an idle host. Keep the same sample settings. If a sample falls below 500 ms, raise passes for both sides and restart the comparison.
- [ ] Report all paired ratios, median ms/pass, spread, drift, fast hits and changed IDs. Repeat a promising comparison with reversed starting order. Prefer a change only if it beats observed control variation consistently and preserves correctness. If inconclusive, retain the control and document what ruled out each alternative.
- [ ] Run [all package checks](FAST_PARSER.md#running-the-checks) and the replays again. Rebuild the winning release and run `npm run bench:time -- --passes-per-sample 2` against frozen Peggy for the official score. Keep the frozen grammar, oracle, manifest, caller and timed loop unchanged. No SQL caches, replay data or counters in production.
- [ ] Add a T28 entry to [the log](BENCH_TODO_STATUS.md) with build hashes, commands, control noise, subset costs, A/B/C deltas, prototype results, compatibility findings and the next decision. Keep raw profiles and timing JSON in `bench-results/t28/` locally. A measured decision to stop is a valid result.
