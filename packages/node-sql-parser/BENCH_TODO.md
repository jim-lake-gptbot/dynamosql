# Next MySQL parser run

Optimize fresh SQL through [DynamoSQL’s astify call](../../apps/dynamosql/src/query.ts) on one Node 24 thread. Target 50 ms for 25,610 calls (1.95 µs/call). Complete the [correctness tasks](BENCH_TODO_STATUS.md) first. Rank changes by **milliseconds saved per mixed pass**.

## 1. Find where the time goes

- [ ] Extend [route-report.mts](bench/route-report.mts) to group by actual SQL statement kind, final engine and restart flag. Keep fixture directory separate. Capture first AST-only restart cause and offset independently of the full parser’s decline. Assert instrumentation hooks match once and compare outcomes with the uninstrumented release.
- [ ] Check each manifest occurrence ID exactly once across disjoint groups, preserving order within each group and duplicate SQL. Expect 13,579 AST-only, 11,497 full fast and 534 Peggy calls before coverage changes. The 741 restarts end in full fast (484) or Peggy (257). The existing `full` and `peggy` subsets exclude restarts. Explain changed IDs.
- [ ] Fix [subset-timing.mts](difftest/subset-timing.mts). On `--engine fast-attempt` count `UNSUPPORTED` directly. Remove the artificial `throw new Error('declined')` and propagate unexpected exceptions. Assert per-pass counts against fixed IDs. Label this source-only `tryFast` cost separately from speculative SELECT work and end-to-end release timing.
- [ ] Time the same occurrences in manifest order, grouped by route in one process, then isolated by group in fresh processes. Match builds, warmup and passes. Verify outcome checksums outside timing. Repeat in reverse group order. Investigate material differences with separate warmed CPU, allocation and GC profiles. Treat the mixed versus isolated gap as a diagnostic. Claim savings only from paired mixed runs.
- [ ] Publish a table by statement kind and route with calls, bytes, ms/pass, µs/call, sampled allocation bytes and leading decline reasons. Report sample sizes. Use it to bound each experiment against control noise.

## 2. Stop formatting discarded metadata

- [ ] In [mysql-fast.ts](src/mysql-fast.ts), `astOnly` sends writes and restarted SELECTs through `parse` and discards everything except `.ast`. Add a private output mode to skip **only final top-level** column-list formatting there. Keep the default `tryFast` and public `parse` results complete. Preserve fallback, semicolon handling, alias validation and every nested snapshot. Prove the skip with untimed counters and check for accidental fallback.
- [ ] For the most expensive write family, trace every metadata read. If the lists serve only output, omit their construction on that path too. Keep semantic checks independent. If INSERT dominates, also test deferring `parseRow` lookahead until `DEFAULT` and a literal loop with expression handoff. Cover wide and mixed rows, expressions, row aliases, duplicate-key updates and malformed tails.
- [ ] Measure each step against the post-fix control. Compare wide INSERTs, UPDATEs, restarted SELECTs, ordinary SELECTs and full `parse` separately. Include misses. If the correctness fix already removes serialization, measure its effect against the untouched release and start with list construction.

## 3. Pick one larger experiment by measured cost

- **Peggy dominates.** Rank all final Peggy IDs by release time. Trace secondary blockers. Group cases sharing grammar code, e.g. derived-table and CREATE TABLE AS SELECT unions. Reuse `parseUnionChain` where safe. Test each group independently for exact results, cumulative lists, invalid tails and must-hit coverage. Time the combined candidate including failed attempts. Report recovered IDs and residual cost.
- **Scanning dominates.** Measure lookahead depth, rewind distances and token lifetimes. Prototype one current token plus one lookahead slot with buffered spill for deeper reads and rewinds. Preserve subquery sharing, exact offsets and lazy lexical errors. Measure spill rate, allocations, retained memory and latency on short, long and invalid SQL.

Apply the [acceptance rules](FAST_PARSER.md#timing) to every candidate. Keep tests and reproducible tooling. Remove inconclusive production changes. Put evidence and rejected ideas in the PR. Delete completed tasks here and leave only actionable work.
