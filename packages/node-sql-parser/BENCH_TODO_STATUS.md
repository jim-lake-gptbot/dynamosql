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

## Progress log

- Step 1 done: `difftest/b1..b24.mts` export `inputs`; `difftest/guard-audit.mts` + `npm run audit:guards:mysql` reproduce the audit (223,544 / 67,177 / 156,367 / 2,757 in 64 shape groups, ~43 s). All groups identical on Peggy-only build.
- Step 2 done: failing paths located; 97 groups classified and checked against MySQL 8.4 (`bench-results/guard-groups.md`). Classes by SQL count: c (inconsistent AST) 1518, b (missing from d.ts) 442+44, a (invalid SQL accepted) 318, a-sem (semantic error only; valid syntax) 435.
- Next: fix (a) in grammar, then (c)/(b) in grammar/declarations, then verification infrastructure.
- Step 3 done (class a, invalid SQL accepted): WHERE/HAVING comma lists, INSERT QUICK, `SET = 1`/`SET 1 = 2`, `COUNT(t.*)`, comma before JOIN ON, `GO` as separator, reserved word before a backquoted qualifier are now rejected by grammar and fast path, verified against MySQL 8.4. Tests: `test/types/mysql/rejected-syntax.spec.ts` (both builds, `npm run test:types:mysql:rejected`), `dml-priority-and-where.sql`. `test/cmd.spec.js` `go` tests changed to assert rejection (GO separator was a T-SQL carry-over). Audit now 66,786 accepted / 156,758 rejected / 2,416 failing in 71 groups.
- Open: class c (quoted qualifier objects, `@n` variables, CREATE DATABASE quoted names), class b (SELECT ALL, LIMIT ?, BEGIN WORK, SET CHARSET, INSERT HIGH_PRIORITY IGNORE, etc.). `reservedMap` vs MySQL reserved list mismatch noted (FLOAT4.. missing, GO/MINUS extra), not changed.
- Step 4 done (class c): `QuotedName`/`NamePart` added; ColumnRefItem db/table, CreateDatabase/CreateSchema names, numeric `@1` Var names declared; fixture `quoted-names-and-numeric-vars.sql` + spec. Audit now 495 failing in 32 groups. Remaining c: parenthesized FROM (object vs array).
- Step 5 done (class b, remaining c, leftover a): audit = 223,544 distinct / 66,616 accepted / 156,928 rejected / **0 failing** (release and `--peggy`). Declared: SELECT ALL/DISTINCT/DISTINCTROW + options unions, INSERT priority prefix union, `LimitValue` (number or `?`), DELETE/UPDATE WHERE column_ref, SetCharset, SetTransaction, parenthesized FROM joins (`Join.on`, `LeftmostJoinGroup.joins`). Grammar+fast path: BEGIN WORK/START TRANSACTION uppercase, LIMIT accepts only unsigned digits or `?`, SET TRANSACTION rejects invalid modes, single INSERT priority word. `npm run test:types:mysql:both-builds` runs the shape specs on release and Peggy builds. Open: `SELECT DISTINCTROW DISTINCT a FROM t` is accepted by MySQL 8.4 but rejected by both builds (not in the audit).
- Next: section 3 (verification infrastructure).
- Step 6 (partial, section 3): `bench/verify.mjs` stages declare `after` explicitly, `--plan` fails when a stage reads a bundle without waiting for its build; `bench/difftests.mjs` requires a candidate only for release scripts; five ignored-report suites read tracked `bench/regressions/*.json` with original asserted counts. The race did not reproduce on this 2-CPU host (pool size 1); the fix rests on the dependency plan check. Those five suites then failed because the frozen Peggy reference error text lists `GO` as expected token: intentional grammar delta, handled by the reviewed reference refresh (next). Remaining: refresh review, partial-install and hybrid-ESM refusal, central candidate selection, nested-lists/candidate propagation, quick/standard/exhaustive levels, final run.
- Step 7 (section 3, selection): `bench/select.mjs` is the single source for candidate (`--candidate`/`DIFFTEST_CANDIDATE`/`VERIFY_CANDIDATE_BUILD`) and Peggy reference (`bench/reference/mysql.mjs`). All correctness suites b1..b84 and others now compare raw against the current reference; `nested-projection.mts` and the T29 control comparison are gone; `bench/baseline` is used only by timing code. `bench/candidate-control.mjs` (in the verify stage list) proves a throwing candidate fails all 107 release-kind suites and corpus guards. Reference refreshed after review (`bench-results/reference-review.md`: 72 added fixture inputs, 0 changed outcomes). Fast-path LIMIT fix: accept digits up to 18446744073709551615.
- Open at this point: b84 shows Peggy rejecting valid `ALTER TABLE t CHANGE column1 y INT`; LIMIT upper-bound grammar; LimitValue for huge values.
- Step 8: Peggy-side grammar bug fixed (`column1` lexed as COLUMN + `1` in ALTER rules via new `KW_COLUMN_WORD`; shared `KW_COLUMN` left untouched). LIMIT range now MySQL-exact (max 18446744073709551615, `LimitValue` has a `bigint` variant). Fast path LIMIT accepts digits up to that max. Reference refreshed after review (`reference:write --accept-changes`: 17 new fixture inputs, 0 changed outcomes; repeat write is a no-op; `reference:verify --grammar` OK). b84, exp3-parity, peggy-recover, t29-release-diff now compare raw against the reference and pass.
- Next: partial-install and hybrid-ESM refusal, verification levels (quick/standard/exhaustive), final runs.
- Step 9: partial reference installs are refused (`installState()`: none/all/partial; preview and write refuse partial before staging) and a hybrid ESM staged in place of the Peggy ESM is refused by preview and write (`esmProblems()` checks markers, sourceMappingURL, map fields and sources against the CJS map, on the source artifact and the staged copy). Tests in `difftest/reference-refresh.mts`; refresh group 21/21 in 134 s. Open: `none` first-install path untested; source map is not hash-bound in identity.json.
- Next: verification levels (quick/standard/exhaustive) and final runs.
- Step 10: levels shipped. `bench/verify.mjs --level quick|standard|exhaustive`; `npm run test:mysql:quick`, `npm run verify:mysql` (standard), `npm run verify:mysql:exhaustive`. Guard audit (with a selftest proving a deliberate guard failure fails verification) is part of standard and runs with `--peggy` in exhaustive.

## Final handoff

Environment: Node 24.22.1, 2 CPUs (pool size 1), base revision 07fa742 plus uncommitted working tree on `fast-parser`. Nothing committed.

Build hashes: release `6f69930b98d1...` (build/mysql.mjs), Peggy-only and reference bundle `6c5b49152bfc...` (equal), manifest identity `bd3d81f3f1c3...`.

| Audit measure | Before | After |
| --- | ---: | ---: |
| Distinct inputs | 223,544 | 223,544 |
| Accepted | 67,177 | 66,616 |
| Rejected | 156,367 | 156,928 |
| Accepted with a failing statement guard | 2,757 | 0 |

The 561 inputs that moved from accepted to rejected are SQL that MySQL 8.4 rejects (comma lists in WHERE/HAVING, `INSERT QUICK`, `SET = 1`, `COUNT(t.*)`, comma before JOIN ON, `GO` separator, reserved word before a quoted qualifier, non-digit or oversized LIMIT, invalid SET TRANSACTION modes, double INSERT priority). Input coverage is unchanged because rejected inputs are still counted. The same zero result holds with `--peggy`.

Timings (this machine, 2 CPUs): quick 1.29 s warm (1.31 s second run), 5.5 s with a rebuild. Standard 161.1 s wall, 19 stages, all pass (goal 60 s not met here; the guard audit takes 46 s and `test:types:mysql` 33 s, and no assertion was removed). Exhaustive 908.6 s, 30 stages: 29 passed, `difftest-b` failed on one stale b81 control, fixed; `--group b` rerun passes 72 of 72 in 285.1 s. The full exhaustive command was not rerun after that one-file test edit.

Reference: refreshed after review (`bench-results/reference-review.md`, then a second refresh for 17 fixture inputs). Workload outcomes 25,610 with 0 changed, 17 + 72 fixture inputs added, 0 expectation changes, repeat write is a no-op. Counts: workload 25,610, variants 115,990, fixtures 3,692, edge 10. Partial installs and a hybrid ESM are refused (refresh group 21/21).

Skipped checks: none in the exhaustive run. `bench/verify.mjs --release <mutant>` was checked by plan output and `candidate-control`, not by running a mutant through the whole pipeline. `--release` does not reach the quick level.

Unresolved, small:
- `PREPARE s FROM 'SELECT 1 FROM t LIMIT ?'` is accepted by MySQL 8.4 but rejected by both builds.
- `SELECT DISTINCTROW DISTINCT a FROM t` is accepted by MySQL 8.4 but rejected by both builds.
- `reservedMap` in the grammar differs from MySQL's reserved list (FLOAT4, FLOAT8, INT1 to INT4, INT8 missing; GO, MINUS extra). The new qualifier check uses its own 262-word set.
- `ALTER ... CHANGE x y INT AFTER x`: MySQL gives 1054 (semantic); both builds accept the syntax, which matches.
- The reference's source map is not hash-bound in `identity.json`, and the first-install (`none`) path has no test.
- Peggy `KW_COLUMN` in `pegjs/common/keyword/core.pegjs` (shared by 14 dialects) was left unchanged; the fix is a MySQL-only rule.
- `test/cmd.spec.js` `go` tests now assert that GO is not a MySQL statement separator.
- DynamoSQL follow-up: none found, and no app code was checked per the package rules. `Join.on`, `ColumnRefItem.table/db`, `Var.name`, `LimitValue`, and `distinct`/`options` declarations widened or changed, so consumers should be re-typechecked by the user.
