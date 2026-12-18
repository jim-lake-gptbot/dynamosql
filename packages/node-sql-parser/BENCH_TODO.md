# MySQL parser work queue

Optimize one Node 24 thread parsing fresh SQL through DynamoSQL’s existing `parser.astify(sql, { database: 'MySQL' })` call. Rank work by milliseconds saved across all 25,610 calls. Aim for 50 ms/pass (about 2 µs/call). Keep verified incremental gains.

## Do first

- [ ] Fix the [four blockers](BENCH_TODO_STATUS.md) in order. Commit regression tests and fixes separately from speed changes. Establish a clean [release control](FAST_PARSER.md#measure-speed) after those fixes.
- [ ] Build a reusable, untimed route report. Classify every manifest occurrence once by final path (AST-only, full fast, Peggy) and tag restarts separately. Include statement family, input bytes, first decline reason and offset. Verify duplicate occurrences and total calls. Adapt `difftest/subset-timing.mts` to accept explicit builds and fixed IDs instead of local control paths.
- [ ] Time each fixed subset on the release control, then the mixed pass. Separate failed fast attempts from fallback work. Profile CPU and allocations in separate warmed runs, excluding startup and classification. Rank opportunities by time, including the cost of misses. Reconcile the subset sum with the mixed result.

## First experiments

Run each against the same control. Measure the first two independently before combining winners. Use the report to pick the largest remaining cost for the next prototype.

1. **Remove duplicate dispatch.** In [mysql-fast.ts](src/mysql-fast.ts), `astOnly` checks options, strips wrappers and reads the leading keyword. Non-SELECTs and restarts repeat this in `tryFast`. Pass the prepared input and statement kind to one shared dispatcher. Preserve original arguments for Peggy and wrap a final semicolon exactly once. Measure non-SELECTs, SELECT hits and late failures separately.
2. **Finish skipping metadata.** Skip building even temporary two- and three-part metadata in `parseColumnRef` when `collectMeta` is false. Avoid allocating empty lists and a `Map` on the AST-only path when there are no possible alias conflicts. Try a single plain table first. Keep qualifier checks independent of metadata. Compare allocations and time on qualified joins, unqualified reads and full `parse`.
3. **Fuse common expressions.** In [expressions.ts](src/mysql-fast/expressions.ts), count frequent operand and follower pairs. Prototype reading a plain identifier or small unsigned decimal directly into a fresh AST node at a known expression boundary. Start with projection lists and simple equality predicates. Consume only proven boundaries. Reuse `climbFrom` with the existing left operand for continuations. Preserve cursor, lookahead and metadata on a miss. Test `a.b`, `a(1)`, `1e3`, `1+2*3`, `- 1`, `a = 1 OR b = 2` and truncated tails. Measure complete calls including misses. Token replay alone misses grammar dispatch and allocation savings.
4. **Reduce Peggy time.** Run `node_modules/.bin/tsx difftest/reasons.mts`. Use its baseline weights to shortlist cases, then time the current release on those IDs. Trace later blockers before extending a rule. Pick the highest recoverable group, add must-hit and near-miss cases, and report newly handled IDs. For derived JOINs verify cumulative list snapshots. For metadata-only declines prove AST and error parity before relaxing any guard.

## Further experiments by measured cost

- **Restarts.** Reuse the scanned prefix on complex SELECTs with fresh parser state. Preserve lazy failure timing, shared streams and rewinds. Compare early and late restarts against the memory cost on ordinary hits.
- **INSERT VALUES.** In `parseRow` defer lookahead until `DEFAULT` is seen. Test a literal loop that hands off to expression parsing for computed values. Cover wide rows, mixed values, row aliases and `ON DUPLICATE KEY UPDATE`.
- **Other statement families.** Extend AST-only parsing to the costliest metadata-heavy write family. Identify every list read that affects validation first. Keep nested SELECT wrappers intact.
- **Allocation hot spots.** Test scalar fields for the common one-part name in `parseColumnRef`, a direct integer path with exact overflow handling, or a lazy membership set for wide ordered lists. Measure each separately on short and wide queries.
- **Token storage.** If allocation samples implicate tokens, prototype a cursor with one lookahead slot and spill to a buffer only on deeper lookahead. Audit backward reads and subquery sharing first. Measure spill frequency, retained bytes and failed scans.
- **Fallback grammar.** Profile recurring failed alternatives. Factor one expensive shared prefix or dispatch on a proven leading token. Check error expectations, invalid-input latency, bundle size and cold start.
- **Client SQL.** Measure inline comments and placeholders with `difftest/client-sql.mts` plus a separate representative sample. If costly, handle one form at a time. Preserve hints, executable comments, quoting and parameter order. Keep this workload separate from the frozen score.

Apply the [acceptance rules](FAST_PARSER.md#measure-speed) to each experiment. Put measurements and rejected alternatives in the PR. Remove completed items here and keep only actionable work.
