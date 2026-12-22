# BENCH.md execution status

Plan: `BENCH.md` (this package). Every investigation, coding and test step is run by a subagent. The main agent reviews each result before marking it done.

Stop point: the evidence report and follow-up plan (BENCH.md section 4). No production parser changes are landed.

## Steps

| # | Step | Status | Notes |
|---|------|--------|-------|
| 1 | Build fixture: `bench:mysql` script and worker (BENCH §1.1–1.2) | done (reviewed) | Script and worker added in `bench/mysql.mjs`. Build SHA-256 `10816231…4729`. Build not rebuilt; dirty-untracked contents not hashed; outside-checkout guard untested. |
| 2 | Discover inputs and reproduce query boundaries (BENCH §1.3–1.4) | done (reviewed) | `bench/corpus.mjs` and `bench/corpus-check.mjs`. 631 files, 25,610 occurrences, 23,198 distinct, 1,533,879 bytes pre-rewrite (manifest total after rewrite: 1,532,878), 0 zero-input files. Checker: 0 mismatches vs real `readSqlStatements`. |
| 3 | Freeze manifest (BENCH §1.5) | done (reviewed) | Identity `bd3d81f3…7e53`, committed in `bench/manifest.identity.json`. Full manifest generated to `bench-results/manifest.json` (gitignored). Drift check wired into `npm run bench:mysql`. Rewritten calls: 143. |
| 4 | Baseline oracle and caller edge-case fixtures (BENCH §2 first two bullets) | done (reviewed) | `bench/oracle.mjs`, `bench/edge-cases.mjs`. Baseline digest `5caa22d2…37b6`: 25,603 successes, 7 rejections (all in 3 `expression` error files). Self-compare 0 diffs; mutants detected. Edge cases pass; shared-state check passes. |
| 5 | Timed whole-pass harness, five-process sampling, denominator report (BENCH §2 last two bullets) | done (reviewed) | Baseline median 6104.1 ms/pass (5338.9–6144.2 ms), 4,196 calls/s, 0.240 MiB/s. Self-run noise floor paired ratio 0.877–1.130. Timing JSON `bench-results/timing-2026-12-14T16-53-47-842Z.json`. Machine lightly loaded, not idle. |
| 6 | Investigation tasks 1–15 (BENCH §3) | done (reviewed) | All 15 tasks done. Summaries: `tasks-1-6-8.md`, `tasks-7-9-11-13.md`, `tasks-2-3-4-10.md`, `tasks-5-12-14.md`, `tasks-15.md`. Timing and profiling ran one at a time. |
| 7 | Evidence report and follow-up plan (BENCH §4) | done (reviewed) | `BENCH_REPORT.md` (287 lines). Caveats: closure count differs across tasks (1,707/1,727/1,732); test commands in §2 and §7 not re-run; ~6-minute run time is an estimate; p2+p3 combo never timed. |

## Progress log

- Created status file.
- Decision (step 2 review): the setup/setup_mvcc DynamoSQL-side rewrite (`^INSERT IGNORE INTO` to `INSERT INTO`, as in `test/setup/setup.js`) is applied in the manifest, because the parser sees the rewritten SQL. The MySQL-side `ENGINE=mvcc` to `InnoDB` rewrite is not applied, since it is not parser input for DynamoSQL. `is_heap_insert` runtime skips are not modelled; the manifest holds all statements.
- Step 6 group B reviewed: tasks 7, 9, 11, 13 done (`bench-results/investigation/tasks-7-9-11-13.md`). Build hash unchanged. Task 7 on the full corpus: 44.9 M rule entries, 78.8% failing; `__` at the same offset repeats 3.48 M times. Task 9/11/13 are on a 57-ID representative set only; their shares are sampled estimates.
- Step 6 timed group reviewed: tasks 2, 3, 4, 10 done (`tasks-2-3-4-10.md`). Session full-pass reference 5397.1 ms (frozen run was 6104.1 ms; compare ratios, not absolute ms). Harness overhead under 0.1% of baseline. Task 2 shows no single hotspot (top 25 IDs are 2.0%). Task 3 shuffle order is noisy (13.7% range). Task 10 sweeps are beyond the corpus range; the corpus only covers the low end. Task 10 batches were about 200 ms, below the 500 ms rule; noted in the report.
- Step 6 profiling group reviewed: tasks 5, 12, 14 done (`tasks-5-12-14.md`). Profiling overhead about +2.5% on full corpus. Top frames: `peg$parse` entry 14.0% (about 31 µs per call, rebuilds about 1,707 closures per call), `peg$fail` 6.3%, whitespace and comment rules 11.1% together. GC 0.57% of a pass; no retention growth. Pass 1 is 22% slower (JIT warm-up, 439 deopts); passes 2–4 are stable. Expression family drift is unexplained.
- Step 6 task 15 reviewed (`tasks-15.md`): the best probe gain is about 1.19x (p2 and p3, both above the noise floor). p1 is 1.02x (not above the floor). p4 changes 1,096 outputs and is a cost bound only. Amdahl bound: 1.19x (overlap) to 1.51x (disjoint sum). 10x not reachable with these probes. The combo was built, not timed. The old probe chain was killed by the user; the relaunched agent reran p3-r2 and p4 in the foreground.
- Step 7 reviewed: BENCH_REPORT.md written and checked against the artifacts. No production changes. The plan is complete; the final stop point is the report.
- Step 7 started: evidence report and follow-up plan (BENCH_REPORT.md), written by a subagent.
- Step 6 task 15 started: candidate probes in /tmp or bench-results/investigation/15, one at a time, timed alone.
- Step 6 profiling group started: tasks 5, 12, 14.
- Step 6 timed group started: tasks 2, 3, 4, 10 run sequentially (timing only; no other bench processes).
- Step 6 group A reviewed: tasks 1, 6, 8 done (`bench-results/investigation/tasks-1-6-8.md`). Artifacts present, build hash unchanged. Key facts: 9.42% of calls are duplicates; 7 rejections; 5 initializer objects and 613 expectation objects recreated per `peg$parse` call; SELECT dispatch scans 0 chars but makes about 27 rule calls for each non-SELECT statement. Remaining in step 6: timing tasks and profiling.
- Step 6 started: two non-timing subagents in parallel.
- Step 5 reviewed. Note: the 1,533,879-byte total in step 2 is pre-rewrite; the manifest total is 1,532,878 bytes, which the timing report uses. Warm-up: 3 passes; pass 1 is 15–25% slow, pass 3 is stable. Between-process spread is up to 13%, so a candidate needs more than that to show a clear gain.
- Step 4 reviewed: default run exits 0; self-compare exits 0 with 0 differences.
- Step 3 reviewed: `npm run bench:mysql` exits 0, identity matches, `verify` exits 0.
- Step 1 subagent finished. Reviewed: `npm run bench:mysql` exits 0 and all six smoke queries parse. Starting step 2.
