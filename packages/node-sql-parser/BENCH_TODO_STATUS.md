# MySQL verification cleanup checklist

Use the [work order](BENCH_TODO.md) and [runbook](FAST_PARSER.md). Mark each item only after testing it. Replace the handoff blanks with concise evidence.

## Starting point at [6fa1549](https://github.com/jim-lake/dynamosql/commit/6fa1549ee9745e1e26c261f0a225f0f91eb884ba)

Release `0ebffe6b2fcc` and Peggy-only reference `f54f24eeae34` agreed on all four populations. The full command missed two failing standalone suites and the changed-hash refresh failure.

| Population | Required coverage |
| --- | --- |
| Workload | 25,610 occurrences, 23,198 distinct SQL strings, 25,602 successes, 8 rejections |
| Generated variants | 115,990 occurrences, 86,020 distinct strings, 29,970 repeats |
| MySQL fixtures | 3,603 statements, separate from the speed workload |
| Edge cases | 10 cases |

The review run on Node 24.24.0 took 6.7 s cold, 2.5 s warm and 102.1 s full. Reference checking took 1.6 s warm. The full gates stage took 88.9 s. A separate two-CPU run took 204.7 s full. Aim for 1.5 s warm and 60 s full on comparable hardware. Use same-machine improvements to judge results. Never trade coverage for a timing target.

## Acceptance

- [ ] A changed Peggy bundle refreshes successfully in isolation. Preview reports only changes since the installed reference. Repeated writes are stable. Invalid staging and failed installation leave the prior reference usable.
- [ ] Both reproduced failures pass with direct expectations. Account for both differential halves, including any consolidated or retired tests. No correctness check depends on the historical timing bundle, projections or deviation labels.
- [ ] A deliberate failure in a migrated check fails final verification and prints a working focused rerun. Stale reference bytes fail quick verification. Full checks still catch a missing or reordered ID, changed AST, changed rejection and restored nested lists.
- [ ] Report actual reference calls and candidate calls for variants. Show a repeated input still detects a candidate mismatch on a later occurrence. All four populations have zero unexplained differences. Full `parse()` checks cover workload and fixtures.
- [ ] One final command passes on the recorded builds. Record skipped checks, including the status of `bench/corpus-check.mjs`. Only intended package files changed. No tracked reference or parser changes.

## Handoff

Record revision, Node version, CPU count, release and reference hashes, focused test results and any unresolved issues. Link detailed logs locally. Reuse existing same-machine measurements when available.

| Wall time | Before | After |
| --- | ---: | ---: |
| Quick, warm median of three | — | — |
| Quick, including rebuild | — | — |
| Full gates stage | — | — |
| Full verification | — | — |
