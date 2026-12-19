# MySQL verification checklist

This round starts at [8be9134](https://github.com/jim-lake/dynamosql/commit/8be91348ed077ccade947c41120ec87c6458e945). Use the [work order](BENCH_TODO.md) and [runbook](FAST_PARSER.md). Keep this page short. The [previous experiment log](https://github.com/jim-lake/dynamosql/blob/8be91348ed077ccade947c41120ec87c6458e945/packages/node-sql-parser/BENCH_TODO_STATUS.md) remains available for historical detail.

## Starting evidence

A temporary Peggy-only build from `8be9134` gave the following results against the release (`caae8776c240`). These measurements are a starting point. Reproduce the comparisons as part of the migration and account for any subsequent intentional changes.

| Population | Cases | Raw Peggy-only vs release differences |
| --- | ---: | ---: |
| DynamoSQL workload | 25,610 | 0 |
| Generated variants | 115,990 | 0 |
| MySQL fixtures | 3,596 | 0 |
| Edge cases | 10 | 0 |

The two builds also agreed on full `parse()` results for the workload and fixtures. The fixed workload has 23,198 distinct SQL strings, 25,602 successes and eight rejections. Keep the 35 fixture files separate from the speed workload.

The old `8764fcb` reference differs on 1,106 workload outcomes. Of these, 1,104 carry obsolete nested lists. The other two cover logical precedence and invalid TRIM syntax. On generated variants, 1,165 differences involve nested lists and 455 involve precedence, TRIM or incomplete CREATE TABLE tails. Use these counts to audit the transition, then derive expectations from the refreshed reference.

## Acceptance

- [ ] An isolated Peggy-only build excludes fast modules. Independent regression tests cover the reviewed corrections on both builds. Every old-to-new difference has an explanation. No input disappeared.
- [ ] A deliberate refresh produces reproducible artifacts. Repeating it from the same source yields no tracked diff. Ordinary commands never rewrite tracked expectations. A stale hash, missing or reordered ID, changed AST, changed rejection or restored nested list fails verification.
- [ ] Direct comparisons pass on all four populations with zero raw differences. Guard checks and public metadata checks pass. No approval file, projection, or special correction flag is required. The timing worker accepts the new totals by default.
- [ ] The quick command catches a deliberate regression and supports a focused rerun. The final command passes on one identified release without duplicate sweeps. Show elapsed times and what was removed from the routine path.
- [ ] The only tracked changes are intended package changes. Document any unresolved correctness questions and skipped checks. Keep detailed logs and scratch outputs under ignored `bench-results/`.

## Handoff

Replace the blanks with measured results. Record the source revision, reference and release hashes, exact commands, coverage of each check and any failures. Use wall time for verification. The 9.2 s starting quick run on Node 24.24.0 is illustrative. Measure before and after locally.

| Check | Command | Elapsed | Result |
| --- | --- | ---: | --- |
| Original quick | `npm run test:mysql:quick` | — | — |
| New quick | — | — | — |
| Focused rerun | — | — | — |
| Final verification | — | — | — |
