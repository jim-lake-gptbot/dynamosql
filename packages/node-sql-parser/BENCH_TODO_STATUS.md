# MySQL guard audit checklist

Follow the [work order](BENCH_TODO.md) and [runbook](FAST_PARSER.md). Record concise results here. Keep this page current and leave detailed logs in `bench-results/`.

## Starting evidence at [07fa742](https://github.com/jim-lake/dynamosql/commit/07fa742247245753f6ac7eb8237bb57e673e8ace)

The independent b1–b24 audit counted distinct SQL strings. All 2,757 guard misses matched Peggy. Generated cases include malformed SQL and are heavily weighted toward DDL. The 4.10% miss rate applies to successful parses in this sample only.

| Audit measure | Before | After |
| --- | ---: | ---: |
| Distinct inputs | 223,544 | — |
| Accepted | 67,177 | — |
| Rejected | 156,367 | — |
| Accepted with a failing statement guard | 2,757 | — |

Start with 1,167 SELECT and 870 CREATE DATABASE or SCHEMA misses. Reconcile any changed totals by cause. Preserve input coverage when an invalid parse moves from accepted to rejected.

The original release `0ebffe6b2fcc` matched the Peggy-only reference `f54f24eeae34` on 25,610 workload calls, 115,990 variants, 3,603 fixtures and 10 edge cases. Workload and fixture guards passed. Workload routing included 217 Peggy calls, of which eight rejected. Use those numbers to detect regressions and explain intentional changes.

## Acceptance

- [ ] Reproduce the audit from tracked sources. Report counts by shape, minimized SQL, disposition and tests. Every successful audited statement passes its guard. Invalid inputs have independent rejection tests. Report any unresolved cases and keep the item open.
- [ ] Regenerated guards match the declarations. Positive and negative cases cover both builds, metadata and the affected consumer shapes. A deliberate shared guard failure makes verification fail even if both parsers agree.
- [ ] A clean checkout passes without prebuilding or copying reports. Account for all 41 group A and 72 group B scripts or their retained assertions. Raw comparisons use the selected candidate and current Peggy reference. A broken alternate build fails with a working rerun.
- [ ] Partial installs and a hybrid ESM substitution are refused. The existing refresh, rollback and repeat-write controls still pass. Document reviewed expectation changes, if any.
- [ ] All four comparison populations pass with no unexplained differences. Standard verification avoids the exhaustive sweeps. Exhaustive verification retains them. No unrelated files changed.

## Handoff

The review used Node 24.24.0 and nine available CPUs. Warm quick verification took 1.23 s median, or 5.39 s with a rebuild. Full verification failed after 299.7 s with five missing-input failures. Refresh alone took 90.5 s. The two differential groups took 147.3 s and 197.4 s and ran concurrently.

Record revision, machine, build hashes, exact commands, warm median, rebuild time, standard and exhaustive wall times, failures and any skipped checks. Include the final audit totals above and any small follow-up needed in DynamoSQL.
