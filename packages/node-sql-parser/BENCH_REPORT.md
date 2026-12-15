# MySQL parser benchmark: evidence report and follow-up plan

Package: `packages/node-sql-parser`. This is BENCH.md section 4. No production parser source, grammar, build output or BENCH_STATUS.md was changed, and nothing was rebuilt or timed for this report.

## 1. Scope and result

The benchmark exists: `npm run bench:mysql` replays the 25,610 DynamoSQL test inputs through `build/mysql.mjs` in paired worker processes, and an oracle checks every parse result and error. The frozen baseline is 6104.1 ms per full pass (median of five process medians, five pairs). The noise floor, from a baseline-against-itself run, is a paired ratio of 0.877 to 1.130. The best single probe gain is about 1.19x (p2 and p3), and p1 is inside the noise floor. Reaching 10x is not possible with the probes measured. The investigation located the cost: most time is in the Peggy-generated rule functions themselves (65.3% of CPU self time), and a further 14.0% is the per-call setup of `peg$parse`. The next work is either production steps whose combined gain is bounded at 1.19x to 1.51x (only the first two probes are measured), or a larger MySQL parsing experiment that replaces most of the per-call Peggy cost.

## 2. Reproduction

Run from `packages/node-sql-parser`. The build command recorded in the oracle metadata is `npm run lint && node typegen.js && rollup -c` (`bench-results/oracle-baseline.meta.json`, `source.buildScript`). The steps below were not all re-run for this report. They reproduce the artifacts listed in sections 3 and 4.

Benchmark and correctness:

```
node bench/manifest.mjs verify                       # identity check, exit 0 if the corpus matches bd3d81f3...7e53
node bench/mysql.mjs --oracle [--force]              # writes bench-results/oracle-baseline.jsonl and .meta.json
node bench/mysql.mjs --compare                       # checkout build vs baseline oracle (exit 1 on any diff)
node bench/mysql.mjs --compare --candidate-build <file.mjs>   # a separate candidate build
node bench/mysql.mjs --edge-cases                    # caller edge cases, outside the score
npm run bench:mysql                                  # frozen timed run, 5 pairs, self-run (about 6 minutes, estimate)
node bench/mysql.mjs --candidate-build <file.mjs> --pairs 5   # paired timed run against a candidate
```

Do not pass `--force` to `--oracle` for a candidate. It replaces the baseline oracle.

Investigation scripts (all under `bench/investigation/`, outputs under `bench-results/investigation/<n>/`):

| Task | Command (from the package directory) |
| --- | --- |
| 1 | `node bench/investigation/task1-workload.mjs` |
| 2 | `node bench/investigation/diag-driver.mjs run 2`, then `node bench/investigation/diag-driver.mjs aggregate 2 3` |
| 3 | `node bench/investigation/diag-driver.mjs run 3` |
| 4 | `node bench/investigation/diag-driver.mjs run 4` |
| 5 | `node bench/investigation/task5-profile.mjs --label full --family all --warm 3 --profiled 2`; same with `--label expression --family expression` and `--label memory --family memory`; controls with `--control`; then `task5-analyze.mjs <dir>` and `task5-overhead.mjs` |
| 6 | `node bench/investigation/task6-static.mjs`; `node bench/investigation/instrument-mysql.mjs --out bench-results/investigation/6/instrumented/mysql.counted.mjs`; `node bench/investigation/task6-dynamic.mjs` |
| 7 | `node bench/investigation/validate-variant.mjs --variant trace`; `node bench/investigation/task7-backtracking.mjs` (representative set); `--all` for the full corpus (about 6 minutes) |
| 8 | `node bench/investigation/instrument-mysql.mjs --mode trace --out bench-results/investigation/8/instrumented/mysql.traced.mjs`; `node bench/investigation/task8-dispatch.mjs` |
| 9 | `node bench/investigation/task9-token-work.mjs` (add `--no-controlled` to skip supplemental variants) |
| 10 | `node bench/investigation/task10-sweeps.mjs build`; `... verify`; `node bench/investigation/diag-driver.mjs run 10` |
| 11 | `node bench/investigation/task11-observables.mjs`; `task11-static.mjs`; `task11-allocation.mjs` |
| 12 | `stdbuf -o0 node --trace-gc bench/investigation/task12-memory.mjs --label trace-gc --mode passes --warm 3 --passes 5`; `node bench/investigation/task12-memory.mjs --label control --mode passes --warm 3 --passes 5`; `node --expose-gc bench/investigation/task12-memory.mjs --label live-gc --mode passes --warm 3 --passes 6 --gc-between`; `node --heap-prof ... --label heap-prof --mode passes --warm 3 --passes 2`; `node bench/investigation/task12-memory.mjs --label alloc --mode alloc --warm 3 --sampling-interval 32768`; distinct-vs-dup arms A to D with `--mode distinct-vs-dup --arm <X>`; then `task12-analyze.mjs` |
| 13 | `node bench/investigation/task13-errors.mjs --set accepted` (and `rejected`, `supplemental-accepted`, `supplemental-rejected`) |
| 14 | `stdbuf -o0 node --trace-opt --trace-deopt bench/investigation/task5-profile.mjs --task 14 --label trace-full --control --family all --warm 4 --profiled 0 --markers`; untraced, `--trace-gc`, and expression variants as in `tasks-5-12-14.md` section 9; then `task14-analyze.mjs` |
| 15 | `sh bench/investigation/task15-run-probe.sh <probe-name> <probe mysql.mjs>` per probe; `node bench/investigation/task15-summarize.mjs` |

Probe builds for task 15 are in `bench-results/investigation/15/probes/<name>/mysql.mjs`.

## 3. Frozen baseline and identity

Frozen timing artifact: `bench-results/timing-2026-12-14T16-53-47-842Z.json`. This is a self-run: the candidate is the same `build/mysql.mjs`, so its `speedup` (1.015) is one more noise sample, not a gain.

| Item | Value | Source |
| --- | --- | --- |
| Baseline ms per pass (median of process medians) | 6104.1 | `aggregate.baseline.medianMsPerPass` |
| Process medians (ms/pass) | 6144.2, 5338.9, 6008.4, 6104.1, 6107.3 | `aggregate.baseline.processMedianMsPerPass` |
| Range of process medians | 5338.9 to 6144.2 (13.2% of median) | `aggregate.baseline.rangePctOfMedian` |
| Paired ratios (baseline/candidate) | 1.007, 0.877, 1.001, 1.015, 1.130 | `pairedRatios` |
| Noise floor | 0.877 to 1.130 (median 1.007) | `pairedRatioStats` |
| Throughput | 4,195.5 calls/s, 0.2395 MiB/s (UTF-8) | `aggregate.baseline` |
| Protocol | 5 pairs, 3 warm-up passes, 3 samples of 1 pass each, serial calls, `process.hrtime.bigint()` | `protocol` |
| Within-process sample spread | 0.07% to 1.04% across the 10 processes; no process flagged | `processes[].drift` |
| Warm-up, first process | 7,821.7, 6,270.2, 6,225.9 ms per pass | `processes[0].drift.warmupMsPerPass` |

Identity:

| Item | Value |
| --- | --- |
| Build | `build/mysql.mjs`, SHA-256 `10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729`, not rebuilt |
| Manifest identity | `bd3d81f3f1c316db3a54b7801eba2d86a441fc5e25c0b7af4538e077e5cc7e53` (`bench/manifest.identity.json`, `bench-results/manifest.json`) |
| Baseline oracle | `bench-results/oracle-baseline.jsonl`, SHA-256 `5caa22d28b478c7c3c1d75aa3431798eb76de38bedd76bd8179bac7d9cbb37b6`, 21,556,222 bytes |
| Source | git `8764fcb` (full SHA `8764fcbc9f34149862aae4fe17b6be69994131f1`), dirty. Tracked diff SHA-256 `92aef3aa5d54560930ebb5a0712d35537d4ba24fb2f7638dd0d9a4f7eff4f75d`. Dirty entries: `.gitignore`, `package.json` (modified), and untracked `BENCH.md`, `BENCH_STATUS.md`, `bench/` |
| Lockfile | `package-lock.json`, SHA-256 `5f889a5398128e3e587196ee95db05b1b9b79376e331a38202f12440cca85795` |

Corpus totals (`bench-results/manifest.json`, `totals`):

- 631 files, 25,610 input calls, 23,198 distinct SQL strings, 2,412 duplicate calls (9.42%).
- 1,532,878 UTF-8 bytes in the manifest. 1,434,524 of those bytes are in distinct strings.
- 25,603 calls parse (ok) and 7 are rejected (all SyntaxError, all in `expression/`). No zero-input files.
- 143 calls were rewritten. The rewrite removes 7 bytes per call (`INSERT IGNORE INTO` to `INSERT INTO`), so 143 × 7 = 1,001 bytes. That accounts for the difference from the 1,533,879 bytes in BENCH_STATUS.md, which was the pre-rewrite total.

Rewrite and modelling choices:

- Applied: the DynamoSQL-side rewrite `^INSERT IGNORE INTO` to `INSERT INTO` from `test/setup/setup.js`, on the MVCC setup input (`setup_mvcc.sql`). The manifest text says the rewrite is a no-op for `setup/setup.sql`.
- Not applied: the MySQL-side `ENGINE=mvcc` to `ENGINE=InnoDB` rewrite. It is not parser input for DynamoSQL.
- Not modelled: runtime `is_heap_insert` skips. The manifest keeps every statement.

Machine and environment:

- 2 logical CPUs, arm64 (Neoverse-N1), Linux 7.0.0-1009-oracle, Node v24.22.1, V8 13.6.233.17-node.58.
- Load average before the frozen run: 0.46, 0.59, 0.40. After: 1.38, 1.15, 0.74. The machine was not idle. The CPU governor is not exposed.
- A single-threaded worker alone adds about 1.0 to the load average.

## 4. Evidence by investigation task

The "Kind" column separates measurements from estimates. "Count" means an exact count with no timing. Paths are relative to the package directory.

| Task | Result (units) | Kind | Artifact |
| --- | --- | --- | --- |
| 1. Workload map | 14,325 select statements (55.9% of calls, 52.7% of bytes). Create 3,304, drop 2,538, insert 2,161, show 1,412. Byte bands: 1 to 32 bytes is 24.9% of calls and 11.2% of bytes. 129 bytes and larger is 6.4% of calls and 20.6% of bytes (sum of the workload file's bands). 0 array results. | Count | `bench-results/investigation/1/workload.json` |
| 2. Time attribution | Session full-pass reference 5,397.1 ms (process range 5,342.1 to 5,427.1), not the frozen 6,104.1 ms. Family shares of group time: expression 34.4%, memory 24.6%, ctas_types 18.0%, select 9.5%, join 5.2%. Per call: join 399 µs, expression 184 µs, memory 202 µs. Top 25 distinct IDs are 2.0% of pass time. Half of time comes from 5,480 strings. | Measured group batches (≥500 ms samples). Per-ID numbers are estimates and overstate short queries by about 30%. | `bench-results/investigation/2/summary.json`, `raw/` |
| 3. Repetition bias | Canonical 5,443.2 ms; distinct-only 5,090.7 ms (paired median 0.935 of canonical); shuffled seed 8 at 5,647.3 ms (paired median 1.037, range 0.993 to 1.167). Duplicates cost 352 ms per pass (6.5%). Top 5 families unchanged in all orders. | Measured. Shuffle is noisy: two rounds ran 16 to 17% slower. | `bench-results/investigation/3/summary.json` |
| 4. Harness floor | Floor with precomputed outcomes: 0.0985 ms per pass (pure list), 0.2290 ms per pass (normalized). Caller normalization 0.130 ms per pass. Real raw vs normalized ratio 1.0025 (0.9987 to 1.0031), below process noise. | Measured. Harness is under 0.1% of baseline and target. | `bench-results/investigation/4/summary.json` |
| 5. CPU profile | Full-corpus self time: `peg$parse` per-call entry 14.03%, `peg$fail` 6.30%, `block_comment` 2.25%, `func_call` 2.19%, `whitespace` 2.12%, `columnListTableAlias` 2.03%, `line_comment` 1.96%, `comment` 1.84%, `literal_string` 1.84%. Groups: grammar rule functions 65.3%, `peg$parse` entry 14.0%, Peggy runtime 7.6%, actions 5.6%, initializer 3.3%. Profiling overhead +2.5% (range +2.1 to +3.8%). Family: `peg$parse` entry is 22.4% in expression (about 48 µs per call) and 15.5% in memory (about 31 µs per call). The 30.6 µs per call for the full corpus is a derived estimate from the 2-pass total. | Measured sample shares. Per-call µs are estimates. | `bench-results/investigation/5/full/analysis.md`, `5/expression/`, `5/memory/`, `5/overhead.json` |
| 6. Startup work | Module init runs once (`module:grammarIife` = 1). Each `peg$parse` call builds 1,727 closures (754 rules, 942 actions, 31 helpers), 613 expectation objects, 5 initializer object literals (547 keys) and 2 Sets. Rule calls per parse: 202 for a 5-byte input, 23,199 for a 1,155-byte input. Fixed allocation share is 0.919 (5 bytes) and 0.086 (1,155 bytes). | Static counts and dynamic counts. Share is a count proxy, not time. | `bench-results/investigation/6/static-inventory.json`, `dynamic-counts.json` |
| 7. Backtracking | Full corpus: 44,918,318 rule entries (1,754 per call on average), 78.8% failing. 28,712,952 repeated visits (63.9% of entries). Rules with most repeats: `whitespace` 3,483,833, `block_comment` 3,265,806, `line_comment` 3,265,795, `__` 3,125,735. Caching is off in this grammar, so each repeat re-runs the rule. | Count (temporary trace build, same counts as production on all 25,610 IDs). | `bench-results/investigation/7/backtracking-full-corpus-summary.json` |
| 8. Statement dispatch | Sample of 612 statements. SELECT matches `set_op_stmt` first, with 0 scanned characters and no failed alternative. For sampled statements, failing rule calls per statement: DDL 95.5, INSERT 93.4, UPDATE 31. `set_op_stmt` fails for every non-SELECT (27 calls each). `create_stmt` and `alter_stmt` fail in DDL. | Count on a sample (150 per family). | `bench-results/investigation/8/dispatch-families.json`, `dispatch-families.md` |
| 9. Token work | Representative set only (57 IDs, 11.713 KiB): 323,995 rule entries (27,661 per KiB), 407,375 wrapped string calls. Repeat share: whitespace 83.0%, comments 87.8%, keywords 41.4%, identifiers 65.0%. Case conversion does not change cost (upper, lower and mixed are equal). Quoting adds 17.5% string calls, comments 14.5% (controlled variants). | Count. Not run on the full corpus. | `bench-results/investigation/9/token-work-summary.json`, `token-work-controlled.json` |
| 10. Expression complexity | Time per call is roughly linear in the sweep dimension (log-log exponent 0.86 to 1.05). Marginal costs at the top of each sweep: AND predicate 52.5 µs, IN value 26.5 µs, paren level 24.1 µs, JOIN 121.6 µs, `+` term 14.5 µs. Corpus maximums: 6 AND, 12 IN values, depth 4, 4 JOINs, 9 `+`. Sweeps reach 128, 4,096, 64, 32 and 128. Corpus anchors sit on the same ns-per-rule-entry curve. | Measured on synthetic inputs (about 200 ms batches, below the 500 ms protocol). Corpus anchors are real IDs. Feature counts are regex counts. | `bench-results/investigation/10/summary.json`, `sweep-points.json` |
| 11. AST and metadata | 1,038 action sites in the rendered grammar. 60 sites materialize `tableList` and `columnList` each. Per call on the representative set: 180 KB empty input, 192 KB for `SELECT 1`, 293 KB for a 60-byte statement (estimate). `columnListTableAlias` is 0.7% of sampled bytes. 1,303 nested nodes in 1,104 statements carry `tableList` and `columnList` (exact). `walkColumnRefs` in `apps/dynamosql/src/lib/helpers/ast_helper.ts:149-168` depends on that key. | Count, plus sampled allocation (estimate). | `bench-results/investigation/11/allocation-summary.json`, `observable-fields.json` |
| 12. GC and memory | GC is 0.58% of a measured pass (158.2 ms in 27,281 ms over 5 passes, trace run). No retained growth: heap slope 12.3 KiB per pass, distinct vs repeated arms show no growth beyond noise. Allocation sample: `peg$parse` body 63.2% of sampled bytes (5,894 MiB sampled per pass). RSS 618 MiB against heapTotal 291 MiB after warm-up: about 327 MiB outside the V8 heap, not explained. | GC and heap: measured. Allocation shares are sampled at 32 KiB, which adds about 24% overhead. | `bench-results/investigation/12/analysis.json`, `trace-gc/`, `live-gc/`, `alloc/` |
| 13. Error paths | Accepted corpus inputs: 4,616.8 `peg$fail` calls and 3,938.8 expectation pushes per input (count). `peg$fail` is 17.8% of sampled bytes on accepted inputs (estimate). Rejected inputs build one SyntaxError each. Seven corpus rejections are listed in the summary. | Counts exact. Allocation shares are estimates. No time shares were measured. | `bench-results/investigation/13/*-summary.json` |
| 14. JIT warm-up | Full corpus, untraced: pass 1 6,668.8 ms, pass 2 5,566.8, pass 3 5,489.1, pass 4 5,450.2. Pass 1 is 1,218.6 ms (22%) above pass 4. GC explains 153.6 ms of that. Deopts in pass 1: 428 eager and 11 lazy, then 27, 4, 2 in later passes. Expression family: pass 1 43.8% above pass 4, pass 2 16.9% above. | Measured. The cause of the pass-1 excess beyond GC is inferred (tier-up). The expression drift is not explained. | `bench-results/investigation/14/summary.json` |
| 15. Gain probes | See section 5. | Measured timings and oracle diffs. | `bench-results/investigation/15/summary.json` |

Missing or limited evidence, and why:

- Tasks 9, 11 and 13 use a 57-ID representative set (11,994 bytes). Their shares are sampled or counted on that set. Task 7 is the only full-corpus count. Per-family figures in tasks 9 and 11 rest on 2 to 6 inputs each.
- Task 3 shuffle has large noise. Two early rounds ran 16 to 17% slower. A larger run is needed to settle whether shuffle costs 0% or 4%.
- Task 10 sweeps extend far beyond the corpus, and the corpus only covers the low end. Batches were about 200 ms, below the 500 ms rule, to keep synthetic point counts sensible.
- Task 2 session timing (5,397.1 ms) is 11.6% faster than the frozen run (6,104.1 ms). The cause is not established. Compare ratios, not absolute milliseconds, across sessions.
- Task 14 expression drift is not explained, and the process-to-process spread is about the same size as the drift.
- Task 12: the 327 MiB of RSS outside V8 heap has no native-memory measurement (`/proc/self/smaps`, `malloc_stats`). It is an open item.
- Task 5 and task 15 disagree. The profile puts `peg$parse` entry at 14.0% and whitespace/comment rules at 11.1%, which caps those gains at 1.163x and 1.125x. The probes measure 1.193x (p2) and 1.187 to 1.195x (p3). The profile under-attributes these costs, or the probes remove costs that the profile does not assign to those frames. Not resolved.
- Closure count for `peg$parse` differs by method: 1,707 nested function declarations (task 5), 1,727 closures (task 6), 1,732 inner functions (task 11). The counts were not reconciled.
- Task 6 and task 8 instrumented copies were checked on 305 IDs and 612 statements, not the full corpus. Task 7 counts were checked on all 25,610 IDs.

## 5. Gain probes (task 15)

Each probe is a throwaway build. Each ran 5 paired process pairs, 3 warm-up passes and 3 one-pass samples, with the baseline and candidate alternating order. Speedup is the baseline median over the candidate median of process medians. Paired median and range are over the five pairs.

| Probe | Change | Speedup | Paired median (range) | Above floor (1.130) | Oracle diffs (25,610 IDs) | Semantic variants (115,990) | Heap / RSS | Status |
| --- | --- | ---: | ---: | --- | ---: | --- | --- | --- |
| p1-hoist-maps | Move `reservedMap` and `indexHintReservedMap` literals to module scope | 1.017 | 1.019 (0.997 to 1.050) | No | 0 | 115,990 identical | heap 0.00 MiB; RSS -3.1 MiB | Inside noise floor. No gain claimed. |
| p2-hoist-expectations | Move the 613 `peg$eN` expectation constants and 3 helpers to module scope | 1.193 | 1.196 (1.086 to 1.206) | Median yes, 4 of 5 pairs | 0 | 115,990 identical | heap -0.25 MiB; RSS -328.1 MiB (single run, unexplained) | Candidate. About 1.19x. |
| p3-ws-memo (run 1) | One-slot memo of `__` keyed by start offset, stored only when `peg$silentFails === 0` | 1.195 | 1.199 (1.171 to 1.261) | Yes, all 5 | 0 | 44,626 variants differ only in `SyntaxError.expected` (duplicates removed) | heap 0.00 MiB; RSS +19.1 MiB | Cost bound. Changes an output the oracle does not record. |
| p3-ws-memo-r2 (rerun) | Same as p3-ws-memo | 1.187 | 1.185 (1.180 to 1.372) | Yes, all 5 | 0 | 44,626 duplicate-only `expected` differences | heap 0.00 MiB; RSS +24.2 MiB | Cost bound. Run 1 and run 2 agree within 1.2%. |
| p4-metadata-stub | `columnListTableAlias` returns `[]` (cost bound for deferred nested metadata) | 1.033 | 1.033 (1.024 to 1.040) | No | **1,096 IDs differ** (63 files; 696 are `ctas_types`) | 1,156 variants differ in results | heap 0.00 MiB; RSS -44.9 MiB | Cost bound only. Not a candidate. |
| combo-p2-p3 | p2 and p3 together | not timed | not timed | not timed | not timed | not run | not run | Additivity unmeasured. |

Notes on the table:

- Oracle diffs for p3 are 0 because the oracle does not record `SyntaxError.expected`. The 44,626 variant differences are the only evidence of that change. They are 38.5% of the 115,990 synthetic variants.
- The p3 changed `expected` arrays are duplicates removed, first occurrence kept. Result values, outcome kinds, `name`, `message`, `location` and `found` are identical (task 15 semantics check).
- p4 changes results for 1,096 of 25,610 IDs (4.3%). Outcome kinds are unchanged (25,603 ok, 7 error).
- Memory is one run per probe, plus one baseline run. The p2 RSS drop is a single observation.
- Process check: p2 had one baseline process flagged by drift (last warm-up pass 12.7% above the sample median). p3 run 1 had two flagged processes. p3 run 2 and p1 had none.

Amdahl projections. The formula is 1 / ((1 − f) + f / k). For a probe with speedup S, the removed share is f = 1 − 1/S. The table recomputes each removed share from its speedup. Task 15 lists 0.0163 for p1 and 0.0317 for p4. The recomputed values are 0.0167 and 0.0319. The difference is rounding and does not change any conclusion.

| Probe | Removed share f | Removed ms per pass (6104.1 base) | Projected total |
| --- | ---: | ---: | ---: |
| p1 | 0.0167 | 102 | 1.017x |
| p2 | 0.1618 | 988 | 1.193x |
| p3 run 2 | 0.1575 | 962 | 1.187x |
| p3 run 1 | 0.1632 | 996 | 1.195x |
| p4 (cost bound) | 0.0319 | 195 | 1.033x |

Combined:

- Disjoint sum (p1 + p2 + p3 run 2): f = 0.336, projected 1.51x. This is an upper bound. It assumes the probes remove separate work.
- Full overlap (largest single probe): 1.19x. This is the lower end of the range.
- p2 plus p3 alone, disjoint: 1.47x (not measured).
- After the probes, 0.664 of baseline time remains (about 4,053 ms per pass).

10x requires f ≥ 0.90 (the remaining 10% of time, with k → ∞). The probes remove at most 0.336 of baseline time, so 10x is not reachable with these probes.

## 6. Ranked follow-up plan

Ranking is by recoverable milliseconds per full corpus pass. Recoverable ms is the removed share times 6104.1 ms. Where a probe measured the gain, the measured figure is used. Otherwise the profile share is an upper bound for the target frame, not a measured gain. Shares from different instruments overlap, so the rows are not summed.

Summary:

| Rank | Proposal | Measured or bound | Recoverable ms per pass | Projected total | Oracle-visible risk |
| --- | --- | --- | ---: | ---: | --- |
| 1 | (a) Hoist expectation constants, then closures, out of `peg$parse` | p2 measured; closures not measured | 988 measured (p2); profile bound 856 for the whole entry | 1.193x measured; profile bound 1.163x | Low (p2 identical semantics) |
| 2 | (b) Whitespace and comment memoization | p3 measured; profile bound 678 | 962 to 996 measured | 1.187 to 1.195x measured; bound 1.125x | High: `SyntaxError.expected` changes |
| 3 | (d) Expectation tracking only on rejected parses | profile bound 385 (`peg$fail` 6.3%) | up to 385 | up to 1.067x | Medium: depends on rejected-input reparse |
| 4 | (c) First-token dispatch for statements | count estimate only | about 1.7% of entries (about 107 ms, estimate) | up to 1.02x | Medium: order-sensitive alternatives |
| 5 | (e) Metadata allocation (`tableList`, `columnList`) | p4 measured 1.033x (cost bound) | 195 measured; profile bound 124 | 1.033x (p4); bound 1.021x | High: 1,096 IDs differ |
| 6 | (f) JIT warm-up | measured one-time cost | 1,219 one-time, not per steady pass | no steady-state gain | none (startup only) |

### (a) `peg$parse` per-call setup: expectation constants and closures

- Grammar and source: `build/mysql.mjs:3117-48717` (the generated `peg$parse` body), with 613 expectation objects `peg$e0` to `peg$e612` (lines 3705 to 4317). Generated, so the edit is in the Peggy source generation, not the build output.
- Measured share: 14.03% of CPU self time (profile), 63.2% of sampled allocation bytes (task 12), about 30.6 µs per call (estimate). Probe p2 removed 16.2% (988 ms) by hoisting the expectation constants only.
- Proposed edit: (1) keep p2, which hoists the 613 expectation objects to module scope. (2) Hoist the 1,727 rule and action closures to a module-level factory that receives the per-parse state. That state is `peg$currPos`, the input and `options`, and the initializer sets. This is not measured.
- Affected families: every statement. No family is special.
- Compatibility risks: closures read per-parse state. A factory must keep the same results and error objects. The initializer `tableList` and `columnList` Sets are per parse and must stay per parse.
- Memory trade-off: the fixed per-call allocation is about 180 KB for an empty input (task 11, estimate), and this proposal removes most of it. Adds a module-level table. Heap was flat in all probes.
- Disproving test: build the closure-hoisting probe on top of p2 and time it with the paired protocol. If the gain over p2 is below 1.03x, or the oracle differs, drop the closure hoist. Also check `SyntaxError.expected` for equality, not just the oracle.

### (b) Whitespace and comment memoization

- Grammar: `pegjs/common/comment.pegjs` lines 1 (`whitespace`), 17 (`comment`), 22 (`block_comment`), 25 (`line_comment`), and the `__` rule. Measured share: 11.1% of CPU self time (profile). Repeats: `__` 3,125,735 repeated visits of 3,661,944 entries (count). p3 removed 16% of baseline (962 to 996 ms).
- Proposed edit: a memo of `__` keyed by offset (p3 is a one-slot memo, storing only when `peg$silentFails === 0`).
- Affected families: all (every token boundary). Highest repeats per KiB: `join` (29,231) and `lock` (22,079), from task 7 family ratios.
- Compatibility risks: p3 removes duplicate entries from `SyntaxError.expected` on 38.5% of synthetic variants. The oracle does not record that field, so the oracle cannot see the change. The output must be kept identical. A candidate that keeps duplicates must still record the same expectation list. Also, `__` results must match across memo hits, which depends on `peg$silentFails`.
- Memory trade-off: a one-slot memo has negligible memory. Heap delta was 0.00 MiB. RSS changes (+19 to +24 MiB) are single runs.
- Disproving test: add `SyntaxError.expected` (raw array, duplicates included) and `location` to the oracle, then run the rejected corpus and the 11 supplemental rejections. If a memo that keeps duplicates drops below 1.10x, drop it.

### (d) Expectation tracking on accepted parses

- Source: `peg$fail` (`build/mysql.mjs:8920`). Measured share: 6.30% CPU self time (profile). Expectation pushes: 3,938.8 per accepted input (task 13, count). `peg$fail` is 17.8% of sampled allocation bytes on accepted inputs (estimate).
- Proposed edit: parse first without expectation bookkeeping (`peg$maxFailExpected` pushes and `peg$fail` calls). If the parse fails, reparse with full tracking so `SyntaxError.expected` matches the baseline exactly. Accepted parses (25,603 of 25,610 IDs) skip the bookkeeping.
- Affected families: `expression` (7 rejections), and any input that fails.
- Compatibility risks: a rejected input costs two parses. The caller in `apps/dynamosql/src/query.ts` reads only `location.start.line` and `location.start.column` (task 11). The oracle does not compare `expected`, so the reparse must be checked separately.
- Memory trade-off: removes the `peg$maxFailExpected` array growth on accepted parses. Rejections allocate as today.
- Disproving test: parse all 25,610 IDs with the bookkeeping-free path and check 25,603 ok outputs unchanged. Then check the 7 rejections and 11 supplemental rejections against the reparse path for identical `expected`, `message`, `location`. If the accepted-path gain is below 1.03x, drop it.

### (c) First-token dispatch for statement types

- Source: `pegjs/mysql.pegjs:567` (`crud_stmt`), `:480` (`cmd_stmt`), `:499` (`create_stmt`), `:507` (`alter_stmt`). Dispatch walk: task 8.
- Measured share: count only. Failing rule calls per non-SELECT statement (sampled): DDL 95.5, INSERT 93.4, UPDATE 31. Applied to the corpus (2,161 INSERT, 453 UPDATE, 5,958 DDL statements, estimate) gives about 785,000 failing rule calls, or 1.7% of 44.9 M entries. Time per failing call is not measured. Count estimate only.
- Proposed edit: dispatch on the first keyword (after comments) to the matching alternative, keeping the current order as a fallback.
- Affected families: INSERT, UPDATE, DDL, and the non-SELECT statements in `ddl`, `insert`, `update`, `delete`, `replace`.
- Compatibility risks: cheap counterexamples from task 8. `INSERT IGNORE INTO ... SET` (`insert/insert_error.sql#4`) matches `insert_into_set` only after 272 failing calls. `CREATE DATABASE IF NOT EXISTS delete_alias_db` (`delete/delete_alias.sql#1`) reaches `create_db_stmt` after 160 failing calls and 21 scanned characters. A first-token table must keep those paths and the same errors.
- Memory trade-off: none material.
- Disproving test: the task 8 walker on the full corpus (not the 612-statement sample). If failing rule calls fall by less than 1.7% of entries, or any statement changes its AST, drop it.

### (e) Metadata allocation: `tableList` and `columnList`

- Source: `pegjs/common/initializer/functions-location.pegjs:71` (`columnListTableAlias`, 2.03% of CPU self time), `:87` (`refreshColumnList`), `:43-51` (`createList`), and `Array.from(tableList)` at 60 sites (task 11). Metadata sets in `variables.pegjs:8-10`.
- Measured: p4 (empty `columnListTableAlias`) removes 3.2% (195 ms) and changes 1,096 IDs. Profile bound 124 ms (1.021x).
- Proposed edit: defer nested metadata until a consumer needs it. The consumer must change too, because `walkColumnRefs` (`apps/dynamosql/src/lib/helpers/ast_helper.ts:149-168`) skips objects that carry `tableList`.
- Affected families: `ctas_types` (696 changed IDs), `select` (241), `join` (97), `expression`, `memory`.
- Compatibility risks: changes 1,096 oracle IDs. Output shape changes break deep-strict equality. The DynamoSQL column-reference helpers (`column_ref_helper.ts`, `show_handler.ts`, `insert.ts`) depend on the key.
- Memory trade-off: p4 RSS -44.9 MiB (single run). Heap flat.
- Disproving test: a change that keeps all 1,303 nested `tableList` and `columnList` keys and passes the oracle with 0 diffs. If no such change reaches 1.02x, drop it.

### (f) JIT warm-up

- Measured: pass 1 is 1,218.6 ms above pass 4 (untraced). GC explains 153.6 ms. Deopts are 439 in pass 1, then 27, 4, 2 (task 14). The first warm-up pass in the frozen run took 7,821.7 ms in process 1.
- Recoverable: one-time startup cost, not per steady pass. It does not change the 10x arithmetic, which uses steady-state passes.
- Proposed edit: none in the grammar. Warm-up matters only for short-lived processes. DynamoSQL uses one module-level parser (`query.ts`), so the cost occurs once per process.
- Disproving test: time the first pass in fresh processes after any change. If the excess is not one-time, the claim fails.

### What 10x requires

A 10x result needs the total time to fall to 610.4 ms per pass, or 23.8 µs per call (baseline 238.3 µs per call). Across 44.9 M rule entries, that is 13.6 ns per entry, against about 136 ns per entry now (derived from task 7 counts and the frozen pass). The rule functions themselves are 65.3% of self time, which no listed proposal removes. Removing the whole `peg$parse` entry (14.0%) and the whole error and whitespace cost (6.3% and 11.1%) would still leave about 69% of time. So 10x needs most of the Peggy per-call and per-entry cost replaced, not trimmed.

### Options for a larger MySQL parsing experiment

Only a larger experiment can reach 10x. Its scope:

- Coverage: start with the statement families that dominate the corpus. SELECT is 14,325 calls (55.9%). Create 3,304, drop 2,538, insert 2,161 follow. Expressions are 10,078 calls, and the largest expression sizes are below the sweep range (task 10).
- Fallback: any statement the fast path does not handle goes to the existing Peggy parser. The routing check must cost much less than the parse it saves. The 25 rejected or unusual IDs stay on Peggy.
- Equivalence: the oracle over 25,610 IDs (deep-strict raw results and errors), the 115,990 synthetic variants from task 15, and the edge cases. Every output must match, including key order, `undefined` vs missing keys and the 1,303 nested `tableList`/`columnList` nodes, unless a consumer change is made.
- What the oracle cannot see: `SyntaxError.expected` (only checked by task 15 synthetic runs), error `message` text on inputs outside the corpus, and any field the oracle does not record. These need their own recorded baseline before the experiment starts.
- Performance gate: the fast path must average ≤ 23.8 µs per call on the corpus, including fallback routing, to reach 10x.

## 7. Order of implementation

Each step is measurable on its own. Start from the frozen baseline of 6104.1 ms per pass.

1. Rebuild the candidate with the recorded command (`npm run lint && node typegen.js && rollup -c`). Keep the baseline `build/mysql.mjs` unchanged until the candidate is accepted, or build to a separate path and pass it with `--candidate-build`.
2. Run the full oracle comparison: `node bench/mysql.mjs --compare --candidate-build <candidate.mjs>`. Expect 0 differing IDs. Do not use `--oracle --force`.
3. Run relevant parser regression tests, including `npm run test:types:mysql` (defined in `package.json`).
4. Run the paired uninstrumented benchmark: `node bench/mysql.mjs --candidate-build <candidate.mjs> --pairs 5`. Compare the paired median with the noise floor (0.877 to 1.130).
5. Reprofile (task 5 command) and report cumulative speedup against 6104.1 ms.

Suggested order:

- Step A: (a), the expectation hoist (p2). Measured 1.193x, semantics identical.
- Step B: (d), expectation bookkeeping on rejected parses only. Needs the expected-array oracle first.
- Step C: (b), whitespace memo that preserves `expected`. Needs the expected-array oracle first. Keep the current p3 as a cost bound only.
- Step D: (c), first-token dispatch, after the full-corpus task 8 walk.
- Step E: decide whether the remaining cost justifies the larger parsing experiment, using the cumulative result from steps A to D.

Step A to C together are the only steps with measured gains. Combined additivity has not been measured. Measure it after step B.

## 8. Open questions and risks

- `SyntaxError.expected` is not in the oracle. p3 changes it on 38.5% of synthetic variants. Extend the oracle to record `expected`, `location` and `message` for every rejected input before accepting any change to error bookkeeping.
- Setup rewrite assumption: the 143 rewritten calls assume the MVCC setup path applies `INSERT IGNORE` to `INSERT`, as `test/setup/setup.js` does. The MySQL `ENGINE` rewrite and `is_heap_insert` skips are not modelled. If the real DynamoSQL runtime differs, the corpus is not the parser's real input for those statements.
- RSS outside V8 heap: about 327 MiB (618 MiB RSS minus 291 MiB heapTotal, `12/live-gc`, sample 6). Not explained. A native memory measure is needed.
- Expression-family drift: pass 2 is 16.9% above pass 4 and pass 1 is 43.8% above, with few deopts and little GC change. Unexplained.
- p2 memory outlier: RSS 286.6 MiB against 614.7 MiB for the baseline run (-328 MiB). One observation, unexplained. Do not count it as a benefit.
- Combo additivity: p2 and p3 both reduce expectation work. The disjoint bound (1.51x) and the overlap bound (1.19x) bracket the result. The combo was not timed.
- Profile vs probe mismatch: the profile caps p2's target at 1.163x, and p2 measured 1.193x. The profile does not explain the gap.
- Session level: task 2 full-pass time (5,397.1 ms) differs from the frozen run (6,104.1 ms). Absolute milliseconds are not comparable across sessions. Re-run the frozen default before comparing absolute times.
- Machine: 2 CPUs, not idle, load 0.5 to 1.4. The self-run paired ratio spans 0.877 to 1.130, so a candidate below about 1.13 cannot be distinguished from noise in a single five-pair run. A second self-run in `15/selfrun` gives 0.964 to 1.019 (median 0.991).
- Dirty source: the baseline is at git `8764fcb` with a dirty tree (`.gitignore`, `package.json`, untracked `bench/`, `BENCH.md`, `BENCH_STATUS.md`). A clean checkout would need the same tracked diff hash `92aef3aa…4f75` to reproduce identity.
- Node and V8 specificity: all numbers are from Node v24.22.1 and V8 13.6 on arm64. Other versions may change JIT and allocation shares.
- Counts from temporary grammar builds: tasks 7, 9, 11 and 13 counted events on peggy-generated copies (validated against the production build on 25,610 IDs). Task 6 and task 8 copies were checked on subsets.
- Task 9, 11 and 13 scope: 57 IDs. Task 10 synthetic batches were about 200 ms.
- Closure counts (1,707, 1,727, 1,732) disagree across tasks 5, 6 and 11. Reconcile before using any per-call closure count in a change plan.
