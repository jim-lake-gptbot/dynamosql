# MySQL parser blockers

## Speed work log

- Route report (`npm run bench:routes`, `bench/route-report.mts`) and `difftest/subset-timing.mts` (`--build`, `--ids`, `--subsets`, `--engine`, `--out`) are done. Control copy: `bench-results/compare.bqO1V6/control.mjs`. Partition: 25,610 calls, AST-only 13,579, full fast 11,013, Peggy 277, restarts 741.
- Control timings (ms/pass, load about 0.3 to 1.0 on 2 CPUs, indicative only): AST-only 96.2, full fast 126.5, Peggy 97.9, restarts 112.2, sum 432.8, mixed 519.9. The 87 ms gap between the sum and the mixed pass is not reconciled. Failed fast attempts on declined calls: 8.4 ms/pass.
- Profiles: `lexToken` leads CPU (10%) and allocations. Heap sample was only 1 MiB, so allocation ranking is weak. Per-family ms table not built.
- Experiment 2 (skip metadata in `parseColumnRef` when `collectMeta` is false): DROPPED. Correctness all passed. Forward 521.3 vs 517.9 ms (-3.4), reverse 526.4 vs 528.0 (+1.6), control-vs-control noise 5 to 24 ms, load 1.2 to 1.8. Allocation and subset runs skipped. Source restored; `build/mysql.mjs` matches the control. Lesson: per-call micro-savings are below the noise floor on this host.
- Experiment 4 (recover Peggy calls), CTAS-only UNION (20 calls): DROPPED. Parity was exact against frozen Peggy (24 cases, 10 newly handled, MySQL 8.4 checked). The targeted calls ran about 24x faster (3.9 ms to 0.16 ms per pass), but that is only about 7 ms of a 520 ms pass. Whole-pass candidate/control ratios were 0.981 and 1.002 against about 2% noise. Malformed CTAS UNION input was about 10% slower (1.83 vs 1.66 ms). Source restored, `cmp` against the control passes. Parity test kept at `bench-results/exp4/ctas-union.mts`. Not attempted: derived-table UNION (19 calls), reserved-word (40), update-form (15), set-value (24, about 4 ms total). Each is below the whole-pass noise floor on its own. A combined change is the only route to a provable Peggy gain.
- Experiment 3 (fused identifier/number operand in `parseExpression`): DROPPED. All correctness checks passed, plus a new 211-check parity test, `difftest/exp3-parity.mts`, which is kept as a regression guard. Control-vs-control spread was about 4.5% (512 to 536 ms). Control-first: median pair ratio 1.013. Candidate-first: 0.962. Orders disagree, so no proven win. Subset and invalid-input timings skipped. The replay-t26 changed-ID baseline was a log from an earlier candidate, not a clean control. Top operand/follower pairs are in `bench-results/exp3/pairs.mts` output (`AS RESULT`, `ORDER BY`, `<num> )`, `BY ID`, `'<str>' ,`).
- Observation: experiments 1 to 4 all fell inside host noise (2 to 4.5%). The 50 ms/pass target (about 10x below the current 520 ms) is out of reach with small local changes. Only larger structural changes can clear the noise.
- Restarts: DROPPED by analysis, nothing implemented. 741 restarts (484 end in full fast, 257 in Peggy), 45,409 and 23,854 input bytes, declines mostly 10 to 90 characters in. Upper bound about 15 ms/pass, from a crude uniform 0.34 ms/KB estimate, not a per-call measurement. The 484 full-fast restarts have no decline reason in the route report, so they were not grouped by cause.

## Not attempted (unresolved)

These BENCH_TODO.md items were not tried. Each is expected to be below the 2 to 4.5% host noise on its own, which is an estimate, not a measurement.

- INSERT VALUES (`parseRow` deferred lookahead, literal loop).
- Other statement families (AST-only for the costliest metadata-heavy write family).
- Allocation hot spots (scalar one-part name, direct integer path, lazy membership set). The heap sample was only 1 MiB, so rank allocation sites first with a longer run.
- Token storage (single-slot lookahead cursor). `lexToken` is the top CPU frame (10%) and a top allocation site, so this is the most promising untried item.
- Fallback grammar (Peggy failed alternatives), client SQL (comments and placeholders).
- Peggy groups below noise individually: derived-table UNION (19 calls), reserved-word (40), update-form (15), set-value (24).

## Other open items

- The 87 ms gap between the route subset sum (433 ms) and the mixed pass (520 ms) is not reconciled.
- Per-family ms table not built.
- Blocker 1: the fixture was copied from a local file, so it cannot be rebuilt from commit `6b9c5b7`. `t29-time.mts` still reads `bench-results/t29/control.mjs`.
- Blocker 4: re-verify the five dangling `||` error pins against MySQL 8.4 by hand. The grammar `||` behaviour is unchanged.
- All changes are uncommitted in the working tree. Nothing was committed.
- Experiment 1 (remove duplicate dispatch): DROPPED. Correctness all passed, but timing was within noise. Forward: control 520.5 vs candidate 523.5 ms/pass (pair ratio 0.990, noise 12.8 ms). Reverse: 522.0 vs 529.7 (ratio 1.009, noise 8.7 ms). Per-subset timings and host load were not measured. Source restored and verified identical to the backup. Noise is about 2% of the pass, so any kept change needs a gain above that in both orders.

Complete these before timing the [speed experiments](BENCH_TODO.md). Use [the package checks](FAST_PARSER.md#run-the-checks). Remove each task once its regression test passes on a clean checkout.

## 1. Make the release tests self-contained

Progress: DONE in working tree (uncommitted). Fixture `difftest/fixtures/t29-control.mjs` (SHA-256 f258a4bd…a1bf, copied from local bench-results because the commit does not track build output, so provenance is not reproducible from the commit alone). Shared loader `difftest/control-loader.mts`, check `difftest/control-loader-check.mts` (run by hand, not in `npm test`). b84 and t29-release-diff pass with `bench-results/` absent. Open: `t29-time.mts` still reads `bench-results/t29/control.mjs`.

- [ ] [t29-release-diff.mts](difftest/t29-release-diff.mts) and [b84.mts](difftest/b84.mts) import `bench-results/t29/control.mjs`, which Git ignores. Supply one immutable test fixture built from `6b9c5b723450600544c9843141dea729f64e1ba8`. Verify its SHA-256 against `CONTROL_SHA256` in `difftest/t29-time.mts` before use. Keep the fixture distinct from frozen Peggy and the speed control. Never substitute the candidate if the fixture is missing.
- [ ] Share the loader, create a unique temporary directory for b84’s counted build and check the hook matches exactly once. Verify both suites run independently with an empty `bench-results/`. Prove a corrupt fixture fails before comparison and a missing nested list fails during comparison.

## 2. Make both APIs agree on quoted qualifiers

Progress: DONE in working tree (uncommitted). Internal column entries join parts with `QSEP` (U+0000) instead of `::`. `publicColumnList()` in `src/mysql-fast/ast.ts` converts to `::` and dedupes on joined text at the public boundary (`tryFastStatement`). b84 has 61 qualifier checks, including the reproducer, prototype names, the `a::b`+`c` vs `a`+`b::c` collision and a NUL-leak scan. Full chain passes (rollup, tsc, test:only 1756, test:types:mysql, difftest:a/b, b84, t29-release-diff, replay-t26). Open: `tableList` entries still use `::` (nothing splits them). `npm run build` is not used for MySQL work because it runs typegen against the PostgreSQL grammar; use `npx rollup -c`.

```sql
SELECT `constructor::x`.a, a LIKE -0x01 FROM t AS `constructor::x`
```

- [ ] Add the reproducer to b84. `astify` returns unary minus over hex `01`. Full `parse` splits the qualifier at `::` in `finishColumnList`, declines on `constructor` and falls back to a numeric zero with alias `x01`. Assert the correct signed hex tree, null alias and equality across APIs. Give these cases independent expectations instead of inheriting the fixture’s fallback.
- [ ] Carry qualifier boundaries separately from the serialized list string. Resolve aliases and check prototype names on whole identifiers. Serialize at the public boundary, preserving order and deduplication. Reject accidental function text in metadata. Cover `toString::b`, `valueOf::z`, ordinary `a::b`, qualified stars, three-part names, real prototype names, repeated columns and alias collisions. Check the full list helpers too.

## 3. Respect overridden parse methods

Progress: DONE in working tree (uncommitted). `src/parser.js` compares `this.parse` to a module-level `ORIGINAL_PARSE`. New `test/parser-override.spec.js` has six tests (prototype replacement, throwing override, subclass, instance, unmodified fast route, other dialect). Full chain passes (test:only 1762, lint, types, difftest:a/b, b84, t29-release-diff). `replay-t26 --all` shows 45 CHANGE and 0 alias differences, which matches the documented expected counts (the 24 LIKE group was not separately confirmed).

- [ ] In [parser.js](src/parser.js), comparing `this.parse` to the live `Parser.prototype.parse` misses replacement of the prototype method itself. Capture the original method once. Wrap the prototype in a test and restore it in `finally`. Require exactly one call and the override’s returned AST or error. Retain subclass, instance, other-dialect and unmodified fast-route checks.

## 4. Make intentional corrections machine-checkable

Progress: DONE in working tree (uncommitted). Strict mode unchanged (exit 1 on `expression/operator_logical_alias.sql#15` plus 8 semantic variants). New `--checked` mode in `bench/gates.mjs` and `bench/mysql.mjs` (npm scripts `bench:gates:checked`, `bench:time:checked`), pins in `bench/approved-corrections.json` (9: 1 corpus, 3 result, 5 error), shared checker `bench/checked-corrections.mts`, selftest `difftest/checked-gate-selftest.mts` (10 checks). Checked gate: corpus raw 1/approved 1/unexplained 0, variants 8/8/0, 25,610 calls and 115,990 variants accounted. Open: the error pins' MySQL 8.4 verification text was generated, so re-verify the five dangling `||` prefixes against MySQL by hand. The grammar `||` behaviour is not changed (pins only approve the difference). Checked timing sample ran under load 1.18 on 2 CPUs, so treat it as indicative only.

- [ ] Keep a strict mode with the raw frozen comparison and exit status. Add a correction-aware mode for [the gates](bench/gates.mjs) and [timing](bench/mysql.mjs) using the same comparator. Report raw, approved and unexplained counts. Give the checked result its own exit status and keep the official strict score and `target.met` intact. Document both commands. Fail on missing, extra, duplicated or changed exceptions.
- [ ] Key each exception by corpus ID or full source hash, variant and options. Pin exact original and independently verified corrected outcomes. The corpus difference is `expression/operator_logical_alias.sql#15`. In default MySQL 8.4 mode `SELECT 1 && 0 || 1 AS static_precedence` groups as `(1 && 0) || 1`. Check the tree directly. Equal scalar values can hide wrong grouping.
- [ ] In [the semantic sweep](bench/investigation/task15-semantics.mjs), enumerate all eight variant differences. Three are result changes (full, cut50, cut75) and five are dangling `||` errors. Pin the ordered expectations and any changed message. Preserve location, found token and outcome kind. Never exempt an operator or entire statement family.
- [ ] Prove the checked gate rejects the old grouping, a changed error offset, an extra mismatch and a stale exception. Require all 25,610 calls including seven errors, all 115,990 variants and the edge checks to be accounted for.
