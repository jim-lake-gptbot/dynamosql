# Before measuring parser changes

Work in `packages/node-sql-parser`. Save an untouched release and its T26 results using the [runbook](FAST_PARSER.md). Commit regression tests and correctness fixes separately from performance work.

## 1. Preserve literal NULs in column lists

_Done: QSEP is now `\\u0000s`, data NULs are escaped as `\\u0000n` (`escData`/`unescData` in ast.ts). b84 `nul` category: 69 checks, 0 diffs._

- [x] Add failing cases to [b84](difftest/b84.mts) for literal NULs in column lists, top-level and nested.
- [x] [parseItem](src/mysql-fast/select.ts) records string values as columns. Qualifier boundaries are stored explicitly, and only the qualifier is rewritten. Final public strings are deduplicated in first-seen order. No sentinel stands for arbitrary string data.
- [x] Both APIs and list helpers were compared to frozen Peggy and the T29 fixture. Repeated NULs, `\\0`, empty values, backticks, `::` collisions, nested IN, derived tables and final semicolons are covered.
- [x] b84's independent expectation for `` SELECT `constructor::x`.a, a LIKE -0x01 FROM t AS `constructor::x` `` is kept and passes on both APIs.

## 2. Make the checked verdict reproducible

- [x] [The semantic sweep](bench/investigation/task15-semantics.mjs) captures each parser outcome once. The diff and approval record come from those values. A parser whose first result is wrong, and whose second result would pass, is rejected. Strict comparison works without the approvals file. Checked mode fails closed.
- [x] The five dangling `||` inputs in [the pins](bench/approved-corrections.json) were checked against MySQL 8.4.11 (`bench-results/pipes-verification.md`). All five are rejected with ERROR 1064 at end of input. `SELECT 0 && 1 || 1` and `(0 && 1) OR 1` both return 1, while `0 && (1 OR 1)` returns 0. `&&` binds tighter than `||`, so Peggy's `0 && (1 || 1)` grouping is wrong. `SELECT 1 || 0 && 0` returns 1, so the approval reason's phrase "left to right at the OR level" is imprecise.
- [x] `checked-gate-selftest.mts`, `control-loader-check.mts` and `exp3-parity.mts` run in `difftest:b`. A clean build of `6b9c5b7` hashes to the control `CONTROL_SHA256` (`f258a4bd…26a1bf`). Nothing was repinned.

## 3. Final-tree gate summary

Source: `bench-results/compare.CLrV0G/` and `bench-results/gates-checked.log`, `gates-strict.log`, `difftest-a.log`, `difftest-b.log`.

- `npm run test:only`: 1762 passing, 1 pending.
- `npm run test:types:mysql`: 1111 pass, 0 fail.
- `npm run difftest:a`: 0 mismatching inputs.
- `npm run difftest:b`: checked-gate-selftest 16 checks, exp3-parity 211 checks with 0 diffs.
- T26 replay on the post-fix control and again on the same build: identical logs (24 LIKE patterns, 45 CHANGE, 0 alias differences).
- `npm run bench:gates:checked`: passed. Compare raw 1, approved 1, unexplained 0. Semantics 8 of 8 approved. 25,610 calls per side (ok 25,603, error 7).
- `npm run bench:gates` (strict): exits 1 as expected. The one compare difference (`corpus:expression/operator_logical_alias.sql#15`) and eight semantic variants are unapproved in strict mode.

## 4. Open items

- The gate path for a missing approvals file is not run end to end. `bench/gates.mjs` has no path override.
- Peggy exact message and location for the three cut-prefix `||` inputs are unverified. `build/mysql.mjs` exposes no Peggy handle.
- The corpus file for `#15` is not in the repo, so the pin's expected tokens cannot be re-checked against it.
- The `approved-corrections` reason for the dangling `||` cases is imprecise (see section 2). Fix the wording before the pin is reused.

## 5. PR evidence

Revisions and hashes:

- Control build (`compare.CLrV0G/control.mjs`) sha256 `b64e35ea0c90d0a54c14698a4870cf8f7d92e6b08eaa452d05e1bcc4473111c2`.
- Candidate with metadata skip (`cand-meta.mjs`) sha256 `295116b2e8c2…`.
- Candidate with recovered Peggy routes (`cand-peggy.mjs`, the working-tree build) sha256 `1228d6d1c1568e192f946e3ca3acdfa95f5e810f57f81be7104d5326e7e907a9`, equal to `build/mysql.mjs`.
- Manifest identity `bd3d81f3f1c3` (25,610 calls, 23,198 distinct SQL).
- Node v24.22.1.

Paired ratios (median of pairs, 10 pairs unless noted):

- cand-meta vs control: 0.944.
- cand-peggy vs cand-meta: 0.966 (cand-peggy faster in all 10 pairs).
- cand-peggy vs control: 0.933 (faster in all 10 pairs).

Route changes (cand-meta to cand-peggy):

- AST-only: 13,579 to 13,600.
- Full fast: 11,497 to 11,515.
- Peggy: 534 to 495. Recovered 39 IDs, none newly routed to Peggy.

Time verdict from the checked run:

- Timing run (`npm run bench:time:checked -- --passes-per-sample 2`, exit 0, log `bench-results/task-a-time-checked.log`, JSON `bench-results/timing-2026-12-18T17-17-16-295Z.json`): the run used `--checked`, and the JSON gives one `target.met`, which is false and unchanged. Its parts: speedup 11.77x against the frozen baseline (target 10x, met), and `oracleZeroDifferences` false. The oracle compare found 1 differing ID, `expression/operator_logical_alias.sql#15`, the approved pin. The JSON has no separate strict and checked verdicts, so I did not report them separately.
- Times: candidate 516.4 ms/pass (range 502.7 to 533.6), baseline 6080.6 ms/pass (range 6019.7 to 6171.2). Candidate is 0.085 of baseline time.
- Drift: 2 of 10 processes flagged above the 5% threshold. Host load 0.65 before, 1.47 after, on 2 logical CPUs.
- The checked gate result (`bench-results/gates-checked.log`, exit 0) comes from the post-fix control run recorded in `bench-results/post-fix-control.md`. I did not rerun it today.

Remaining bottleneck: on the control build, the Peggy-routed calls cost about 200 ms per pass in isolated route timing (`bench-results/route-table.md`), and AST-only SELECT costs about 99 ms per pass. The Peggy-routed cost on cand-peggy was not timed in isolation, so the reduction from the recovered IDs is not measured per route. The 39 recovered IDs took 15.8 ms per pass on cand-meta and 0.67 ms on cand-peggy (`bench-results/peggy-recover-results.md`).

Commits are the user's to make. Split the regression tests and correctness fixes from the performance work.

Changed files (`git status --short`):

```
 M BENCH_TODO_STATUS.md
 M BENCH_TODO.md
 M bench/checked-corrections.mts
 M bench/investigation/task15-semantics.mjs
 M bench/mysql.mjs
 M bench/route-report.mts
 M difftest/b84.mts
 M difftest/checked-gate-selftest.mts
 M difftest/control-loader.mts
 M difftest/subset-timing.mts
 M difftest/t29-time.mts
 M package.json
 M src/mysql-fast.ts
 M src/mysql-fast/alter.ts
 M src/mysql-fast/ast.ts
 M src/mysql-fast/create-db-index.ts
 M src/mysql-fast/create-table.ts
 M src/mysql-fast/create.ts
 M src/mysql-fast/delete.ts
 M src/mysql-fast/expressions.ts
 M src/mysql-fast/functions.ts
 M src/mysql-fast/insert.ts
 M src/mysql-fast/select.ts
 M src/mysql-fast/show.ts
 M src/mysql-fast/update.ts
?? difftest/astify-meta.mts
?? difftest/meta-skip-extra.mts
?? difftest/peggy-blockers.mts
?? difftest/peggy-recover.mts
?? difftest/subset-alloc.mts
?? difftest/task15-semantics-single-call.mts
```
