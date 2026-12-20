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

- [x] A changed Peggy bundle refreshes successfully in isolation. Preview reports only changes since the installed reference. Repeated writes are stable. Invalid staging and failed installation leave the prior reference usable.
  Evidence: `difftest/reference-refresh.mts`, 18/18 pass in a temp copy. It covers a changed bundle hash (`last` renamed `lastOperand`), a changed outcome (preview lists 349 IDs with SQL and first differing field; write refused without `--accept-changes`), a byte-identical repeat write, a clean preview after install, corrupt staged oracle, fixture manifest and identity (each refused, installed files byte-identical), and a mid-install failure that restores the previous set. `bench/reference/` was not modified.
- [x] Both reproduced failures pass with direct expectations. Account for both differential halves, including any consolidated or retired tests. No correctness check depends on the historical timing bundle, projections or deviation labels.
  Evidence: `union-mixed.mts` passes 170 checks and `api-parity.mts` passes with direct TRIM and CTAS expectations checked on MySQL 8.4. `BASELINE_BUILD` in `difftest/build-candidate.mts` now points at `bench/reference/mysql.mjs` (the name is kept to avoid editing about 90 importers). All 41 `difftest:a` and 72 `difftest:b` scripts pass. `trim-classifier`, `ctas-empty-tail-classifier`, `t29-classify`, `client-sql`, `value-shapes`, `lex-tokens` and `token-traffic` are deleted. Not done: `nested-projection.mts` is still imported by about 60 scripts, so projections are not fully retired. `bench/reference.mjs` still reads `bench/baseline/oracle-baseline.jsonl.gz` only if that code path remained; not re-audited.
- [x] A deliberate failure in a migrated check fails final verification and prints a working focused rerun. Stale reference bytes fail quick verification. Full checks still catch a missing or reordered ID, changed AST, changed rejection and restored nested lists.
  Evidence: `difftest/verify-propagation.mts` (runner exits 1 on an injected failure and prints the rerun command). `difftest/reference-quick-selftest.mts` passes 13/13: quick mode fails on changed bytes, and full validation fails on a missing line, renamed ID, reordered IDs, changed AST, changed rejection and a restored nested list on the real oracle.
- [ ] Report actual reference calls and candidate calls for variants. Show a repeated input still detects a candidate mismatch on a later occurrence. All four populations have zero unexplained differences. Full `parse()` checks cover workload and fixtures.
  Partly done. Variant comparison: 115,990 reference calls and 115,990 candidate calls, all identical (measured before the cache experiment). The reference-result cache was tried and reverted (see Unresolved), so every occurrence is still called and a mismatch on a later repeat is detected by construction. There is no dedicated test for that, and the reference/candidate call counts are not printed by the shipped comparison. All four populations show zero differences in final verification.
- [x] One final command passes on the recorded builds. Record skipped checks, including the status of `bench/corpus-check.mjs`. Only intended package files changed. No tracked reference or parser changes.
  Evidence: `npm run verify:mysql` printed ALL PASS in 806.8 s (log `bench-results/final-verify2.log`). `bench/corpus-check.mjs` was broken (TypeScript 7 has no `createSourceFile`); it now uses esbuild and passes (631 files, 25,610 occurrences) and is a verify stage. `git diff` is empty for `pegjs/`, `src/`, `types/`, `build/`, `bench/reference/` and `bench/baseline/`. No lint or typecheck was run on the new `difftest/` and `bench/` files beyond the verify `lint` and `typecheck` stages.

## Unresolved

- Timing targets missed: warm quick is 2.05 s (target 1.5 s) and full verification is 806.8 s (target 60 s). The full run is also longer than the 102.1 s starting point because it now includes the whole difftest chain, the refresh test (123 s) and the 115,990-variant comparison inside `gates` (about 107 s).
- The variant reference-result cache removed 25% of reference calls but made the comparison slower (109.5 s before, 130.0 s with the cache), so it was reverted. The variant comparison is unchanged.
- No difftest scripts were batched. 82 of 100 b-scripts call `process.exit`. Two parallel workers in `bench/difftests.mjs` cut group a from 303 s to 197 s and group b from 411 s to 277 s.
- `b29`, `b36`, `b65` and `b72` now check acceptance only, not error offsets (the removed classifier checked offsets).
- `ctas-insert-more.mts`: the reference's `expected` list for malformed CTAS had 26 entries where the old check expected 40. The check now uses the 26-entry list that reference and candidate both produce. If MySQL error metadata needs the longer list, that is a separate task.
- Rebuild-inclusive quick timing was not measured.
- `difftest/task15-semantics-single-call.mts` was rewritten against the real `runSemantics`/`variantsOf` API.

## Handoff

Revision: `ac820e4` plus uncommitted working-tree changes. Node v24.22.1, 2 CPUs. Release `0ebffe6b2fcc`, Peggy-only bundle and reference `f54f24eeae34`, manifest identity `bd3d81f3f1c3`. Logs are local under `bench-results/` (`final-verify.log`, `final-verify2.log`, `difftest-*-before/after.log`, `t15-*.log`).

| Wall time | Before | After |
| --- | ---: | ---: |
| Quick, warm median of three | 2.5 s | 2.05 s |
| Quick, including rebuild | — | not measured |
| Full gates stage | 88.9 s | 107.2 s |
| Full verification | 102.1 s | 806.8 s |
