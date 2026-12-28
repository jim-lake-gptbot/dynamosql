# TODO run status

Run started 2026-12-27 on branch `fast-parser`, starting revision `f5618b0af38c5b34b7f05bf8774795bd24be8755` (merge of PR #25 onto `3705605`). Working tree clean at start.

## Environment

- Node v24.22.1
- Host: Linux 7.0.0-1009-oracle, 2× ARM Neoverse-N1 (aarch64), ~12 GB RAM → benchmarks run serially only; observed timing drift ≈5% between processes (host noise floor).
- MySQL server: 8.4.11-0ubuntu0.26.04.1 (aarch64), used for fixture validation.
- Build hashes (sha256, `bench-results/final-build-hashes.txt`): final `build/mysql.js` `a9d4ee8e…`, final `build/mysql.mjs` `7dcdfa57…`, standalone Peggy `bench-results/peggy-build/mysql.js` `77a6299e…` (rebuilt in final suite), saved control `8e9a7a5d…`, original `bench/baseline/mysql.mjs` `10816231…`. Corpus manifest identity `114df6c9b6520062…` verified before every corpus run.
- Final change set: 19 modified files (+663/−218) + 3 new specs, all under `src/mysql-fast*`, instrumentation anchors, `test/types/mysql/`. No commits made (AGENTS rule).
- Package: `packages/node-sql-parser` 5.4.0.

## Workflow choices

- One subagent per task (1 → 2 → 3), run sequentially because all tasks rebuild `build/` and share timing on 2 CPUs. Main thread verifies each agent's work before the next starts.
- `TODO.md` left unchanged. AGENTS.md rules carried into every subagent prompt: no commits/push, MySQL-only scope, package-only validation, no edits to `build/`, `umd/`, `types.guard.ts`.

## Control capture (complete)

- Control dir: `bench-results/control-3705605.Dn469v/` (path also in `bench-results/control-current.txt`). Saved `build/mysql.js`, `build/mysql.mjs`, `src/`, `dml.json`, `roundtrip.log`, `full.json`, `mixed-*.json`, `routes/`, `families.json`, `dml-time.json`. Env for later runs: `INSERT_CONTROL=<ctl>/mysql.mjs`, `HINT_BASE=<ctl>/mysql.js`, `HINT_BASE_SRC=<ctl>/src`.
- `npm ci` note: npm reported install-scripts warnings (postinstalls not run); toolchain (rollup/tsx/mocha) builds fine anyway. Deviation recorded: relied on `npm ci` result as-is.
- Builds OK: `build:mysql`, `build:mysql:peggy` (peggy bundle sha256 `a389b465…`, "no fast-parser modules" check passed), `generate:guards:mysql`.
- Control `dml-routes --require-native`: exit 0 (all 2,152 DML fixture calls native).
- Control round-trip: exit 1 with 5 failing IDs × 2 APIs = 10 lines, all pre-existing: `alter-partition-ops.sql#47,48,49` (sqlify prints `[[object Object],[object Object]]` in LESS THAN list), `alter.sql#420` (`PARTITION my part` needs quoting that sqlify drops), `set.sql#214` (`SET CHARACTER SET \`utf8mb4\`` backticks rejected by grammar). Final diff must add no new IDs.
- Frozen corpus recovered: `git archive '87448e5^{tree}:apps/dynamosql/test'` (plain `87448e5:path` form emits an empty tar on this git 2.53 host — recorded deviation). Manifest identity matches frozen `114df6c9…`, 28,142 calls. Baseline oracle written (`bench-results/oracle-baseline-identity.json`).
- Control timings on this host:
  - Full pass (`bench:time --expect baseline`, 4 passes/sample): candidate median **520.2 ms/pass** vs original **6105.2 ms/pass → 11.74×**; oracle parity 0 differing IDs, 8 error IDs ((rejected) family matches).
  - DML subset (astify, 19,491 calls): **284.03 ms/pass**.
  - Mixed INSERT vs original: 1000 astify **122.1×** (1.18–1.22 ms), 1000 parse **118.3×**; 10,000 astify **74.7×** (≈18–19 ms/pair of 8 calls), 10,000 parse **66.2×**. So 1,000-row ≥100× already holds at control; the gap is 10,000 rows.

## Progress log

- [x] Control capture
- [x] Task 1 — comment/hint regressions + shared prepared input (haiku agent; **kept after independent verification**)

### Task 1 result (agent report + main-thread verification)

Boundary fixes: `stripClientWrapping` no longer pre-strips `;` blindly — the token stream records where lexing stopped (`tailPos` at EOF) and one `skipSpaceComments` over the original decides terminator vs in-comment `;` (else safe decline to Peggy, route `tail-semicolon`). Version-comment marks now stay in original coordinates via `sliceBase` (leading-strip + EXPLAIN child-slice offsets) consulted with translation in `TokenStream.readHints`. Dispatch dedup: `prepareFastInput`/`finishPrepared` split so `astOnly`'s option check, version expansion, strip and verb scan are reused by write routes and restarted SELECTs; original untouched string kept for Peggy.
Files: `src/mysql-fast.ts`, `src/mysql-fast/tokens.ts`, anchor updates in `bench/route-report.mts`, `bench/fixture-routes.mts`, 4 `difftest/*.mts`; new `test/types/mysql/fast-comment-boundaries.spec.ts` (102 tests, both APIs, both builds).
Measured: `dml-routes --require-native` exit 0 (main thread re-ran: exit 0, 2,152 native calls, 0 differences). Route report on frozen corpus **byte-identical** route/restart/hook summaries vs control (restarts 207, declines 144, one final route per call). DML subset 280.30 vs control 284.03 ms/pass (−1.3%). Mixed 10,000 astify 18.16 vs ctl 18.97 (1.044×); mixed 1,000 parse unchanged. Full type tests 2,404/2,404; mocha 1,762 pass; round-trip diff vs control empty of new IDs.
Main-thread verification: 4 required boundary inputs agree fast↔peggy on both APIs (incl. `parse().ast` non-array); multi-statement still returns array; `1--2;`, CRLF, quoted `--`, genuine-hint parity all match Peggy.
Notes/deviations: agent did not run `npm run test:types:mysql` wholesale (would rewrite generated `types.guard.ts`); ran strict tsc + specs directly instead — main thread runs the real command in final checks. `difftest/union-subquery.mts` and `difftest/quick.mts` failures are pre-existing stale-reference issues (TODO.md records the stale fixture identity).
- [x] Task 2 — 10,000-row INSERT gap (**kept after independent verification**)

### Task 2 result (agent report + main-thread verification)

Experiments, all vs saved control, each kept/revert decided individually:
- **Exp 1 kept** — `literalTupleRun` in `src/mysql-fast/insert.ts`: after the first proven row, plain literal tuples are consumed straight across `), (` without per-row `splice`/`seekTo`/re-tokenizing; commits once per row; uncertain delimiter re-anchors at last committed `)` (token context/error offsets preserved); nonliteral cell resumes the general reader at that cell without rescanning prior rows. `parseRow` contract unchanged for SELECT value rows and standalone VALUES/VALUE.
- **Exp 2a kept** — module-level scratch instead of per-value cursor result objects (GC was ~16% of profile).
- **Exp 2b kept** — `wordIs()` exact-ASCII compare for NULL/DEFAULT (no slice/uppercase), 1.033×.
- **Exp 2c kept** — plain `sign?int.frac` fast path in `cursorNumber` (measured first: ~20% combined numeric cost); exponent/leading-dot/`1.`/ident-tail forms stay general. 2,831-form numeric fuzz deep-equal vs Peggy AND control build, incl. signed zero, bigint, 17+ digits, `1.e5`.
- **Exp 3** — `expr` shape measured neutral (0.96–1.03 across runs) so the resume-after-expression variant was skipped per TODO's "if costly" condition, documented.
- String decoding (`scanQuoted`, 10.5% profile) measured, left general deliberately.

Numbers (main-thread re-verification): mixed 10,000 astify 7.28 ms vs ctl median 14.39 (≈1.98×, samples consistent ≈7.1–7.3) → ≈189× vs original 1346 ms. Parse 7.20 vs ctl 18.85 (2.62×) → ≈186× vs original. Mixed 1,000 ≈0.69 ms (≥200× original). Varied 2.14×, params 2.80×, numbers 1.81×, late 1.80×. Peak RSS dropped (158–167 MiB vs 274–282 pre-work). `--vs-control` runs deep-equal vs standalone Peggy with no mismatch/fallback lines; `dml-routes --require-native` exit 0; new `fast-insert-tuple-run.spec.ts` 12/12 on BOTH builds; 46/46 fast-insert specs, 489/489 all fast-* specs, mocha 1762 pass. Main-thread adversarial parity spot-check (6 cases: comment between rows, ROW prefix mid-run, ODKU, width error, invalid tail, huge int/signed zero/escapes/NUL) deep-equal incl. error offsets.
Caveat: control-side ms varied 12.7–19.8 between runs on this noisy 2-CPU host; ratios vs the ORIGINAL published baselines (1346/1339 ms) are the stable claim.
- [x] Task 3 — common statement cost reduction (**kept after independent verification**)

### Task 3 result (agent report + main-thread verification)

Before on this tree: full pass 504.65 ms/pass; DML astify 281.55; SELECT ast-only 157.22; DML parse 352.76. Kept experiments (each confirmed with alternating-direction pairs): allocation diet in scanner/ast (`escData`/`unescData` no-NUL paths, single-pass `publicColumnList`, ≥12-entry lazy Set mirror for column lists with `replaceColumnList`/`truncateColumnList` guards, `rewriteEntryQualifier` no-split qualifier rewrite, `isBigIntText` width test instead of BigInt() per int literal) → parse 352.8→313.5; lazy alias maps; `leadingKeyword` frequency reorder + `isDefaultOptions` identity memo; `parseColumnRef`/`parseTableRef` single-name fast paths, update/delete checks without entry splitting; direct stream hop for `current()`/`peekAt()`; inlined whitespace head in `lexToken`. Reverted: simple-SELECT micro path — instrumented hit-rate probe showed only 39/15,093 corpus SELECTs matched its shape (real corpus is function projections + WHERE/ORDER BY), and its bail scans cost +15 ms; recorded as coverage-first lesson.
Final (agent): full pass **448.11 ms/pass → ≈13.6–14.0× vs original**; DML astify 247.0 (−11.9%), SELECT 146.1 (−9.3%), DDL 130.7, DML parse 299.3, peggy144 flat. Trap-pass classification (untimed): 144 Peggy entries/API, ~63 ms total, fast attempt on them only 2.4 ms/pass → no cheap redundant-attempt win exists without grammar expansion (out of scope). New `fast-list-mirrors.spec.ts` (7 tests). Files: scanner.ts, select.ts, ast.ts, tokens.ts, update.ts (+delete), version-comments.js, context/meta code.
Main-thread verification: fast specs 496/496 both builds; `dml-routes --require-native` exit 0; `routes-t3` route/restart/hook/outcome summaries byte-identical to control; mixed 10,000 astify re-confirmed 7.39 ms vs original 1367 (≈185×) — an earlier spot-check reading of 19 ms was host-load noise from the agent's teardown, resolved on idle re-run. Diff scope sane: 20 files, +663/−218, no forbidden paths touched.
Remaining costs: token machinery ~21% (~105 ms), parser fns ~45% (largest `parseSelectBlock` 4.5%), peggy144 ≈65 ms fixed floor; full-pass gap to 100× = ~387 ms.

## Final scoring — INSERT (idle host, serial, fresh processes; `bench-results/mixed-*.json`, `{shape}-{api}.json`)

| Workload | Original ms | Control ms | Final ms | Control× | **Final× vs original** | ns/value | Peak RSS final/ctl | 100× score |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| mixed 1000 astify | 143.4 | 1.20 | 0.68 | 1.76× | **210.8×** | 113 | 113/113 MiB | **MET** |
| mixed 1000 parse | 141.4 | 1.21 | 0.70 | 1.73× | **202.5×** | 116 | 118/119 MiB | **MET** |
| mixed 10000 astify | 1357.0 | 19.55 | 7.38 | 2.65× | **183.9×** | 123 | 319/277 MiB | **MET** |
| mixed 10000 parse | 1350.0 | 18.21 | 7.92 | 2.30× | **170.4×** | 132 | 305/283 MiB | **MET** |
| mixed 1 astify / parse | 0.30 | 0.01–0.02 | 0.01 | — | 45.3× / 28.2× | 1250/1643 | — | n/a — fixed per-call overhead dominates; target is ≥1,000 rows |

(RSS column = max maxRSSKiB over candidate/control runs in the 5-pass runs; the standalone 1-pair probe earlier showed 326/284.) Shape checks vs frozen control, both APIs: varied **2.08–2.15×**, numbers **1.80–1.83×**, params **2.82–2.94×**, late **1.74–1.76×**, expr **1.04–1.06×** — no regression anywhere. Every run: candidate deep-equal vs standalone Peggy, native-route trap check ok, no fallback line.

## Final scoring — frozen full workload (identical IDs from control `families.json`; isolated subsets overlap, timings do not sum)

Subset-timing method (`difftest/subset-timing.mts`, outcomeConsistent true for all runs; `bench-results/final-{dml,all}-*.json`, `ctl-*.json`, `orig-*.json`):

| Subset/engine | Original | Control | Final | Final vs control | Final vs original |
| --- | --- | --- | --- | --- | --- |
| all / astify (28,142 calls) | 6215.9 | 524.2 | **435.5** | 1.20× | **14.3×** |
| dml / astify (19,491) | 4615.5 | 284.0 | **253.7** | 1.12× | **18.2×** |
| dml / parse (19,491) | not run (recorded skip) | 349.3 | **298.4** | 1.17× | — |

Paired-process method (`bench:time --expect baseline`, 4 passes/sample): control 520.2 vs original 6105.2 = **11.74×**; final **446.5 vs 6107.1 = 13.68×** (63,029 calls/s, range ≤1.6%). Oracle parity passed on both: 28,134 ok / 8 error (the 8 pre-existing `(rejected)` corpus inputs), **0 differing IDs**.
**100× on the full frozen pass is NOT met.** Remaining gap ≈ 385 ms/pass (446.5 vs the ~61 ms implied by 100×). Final-tree profile attribution: token machinery (`lexToken` + `at`/`current`) ≈21% (~105 ms), parser functions ≈45% (largest single `parseSelectBlock` 4.5%), Peggy for the 144 legitimate declines ≈65 ms fixed floor (~14% of pass), wrapper/entry ~2.6%. Closing this needs a structural scan-layer rebuild (flattened/parallel-buffer tokens) plus coverage-first fused statement paths for the actual corpus templates — beyond this round's mandate; next-round candidates listed at the end.
Common-SELECT and DDL subsets (Task-3 agent, reversed-order pairs): SELECT ast-only 161.0→146.1 (−9.3%), DDL 156.0→130.7 (−16.3%).

## Fallbacks, restarts, classification

Final routes (`bench-results/routes-final`): routeCounts/restartCounts/hookCheck/outcomeCheck summaries **byte-identical to control** — restarts 207 (157 native UNION + 50 peggy-side), declines 144 per API, overlap counted once per the TODO note; one final route per call for all 28,142 calls; instrumented outcomes equal uninstrumented. Untimed trap pass (both APIs): exactly 144 Peggy entries each, 0 "fast-accepted-on-recheck"; the fast *attempt* on those IDs costs only ~2.4 ms/pass, Peggy itself ~63 ms → no redundant-attempt bypass is worth taking without grammar expansion (out of scope). Largest decline families: reserved-word 20, show-form 13, alter-rename-form 11.

## Correctness totals

- Native DML fixtures: 2,152 calls per API on the fast path, 0 misses / 0 differences (`--require-native` exit 0, run 5× across the tasks incl. final `dml-final.json`).
- Boundary regressions: all 4 required inputs + 45 edge variants match Peggy on both APIs on the final tree; run against the saved control bundle, the same spec fails exactly those 17 boundary cases (pins the fixes); all 12 Task-2 tuple-run spec tests pass on control too → speed-only change.
- Corpus: exact full-workload parity on control and final oracle comparisons; `corpus-types`, `guard-selftest`, `hint-placements(-negative)`, `hint-overhead` all exit 0.
- Suites: `npm run build` ✓, `test:types:mysql` ✓, `test:only` 1762 pass ✓, `fast-*.spec.ts` 496/496 (native) + peggy variant ✓, round-trip diff empty ✓.
- Round-trip pre-existing failures by ID (unchanged): `alter-partition-ops.sql#47,48,49`, `alter.sql#420`, `set.sql#214` ×2 APIs.

## Deviations, skipped checks, unverified syntax

- Deviations: `git archive <commit>:<path>` produced an empty tar on this git 2.53 host → used `87448e5^{tree}:apps/dynamosql/test` (same content, manifest identity verified). `npm ci` warns that postinstall scripts were blocked; toolchain verified working. Task-1 boundary fix and dispatch dedup were measured combined (agent attribution: dedup carries the gain; per-call tail check ~free). Final `bench:time` flagged "not idle at start" (1-min load 1.78) — decay from its own preceding insert loop inside the same serial script; numbers consistent with the control-method deltas.
- Skipped: original-build DML **parse** subset timing (TODO mandated astify for original→final ratios); `difftest/union-subquery.mts` and `difftest/quick.mts` fail identically with the untouched control bundle (pre-existing stale references, not on the TODO final list); `expr` resume-cursor variant not implemented (measured neutral, TODO makes it conditional); `scanQuoted` specialization measured, deliberately not taken.
- Unverified vs server: two pre-existing fast==Peggy-but-MySQL-8.4-rejects forms found by Task-2 probes (`ROW (...)` parenthesized variant in mixed VALUES, leading `/*! INSERT */`); not added to fixtures, behavior unchanged (grammar parity, out of scope).

## Remaining high-value work (profile-ordered, for next handoff)

1. Token-layer rebuild (flattened token records / parallel-buffer lexing): attacks the ~105 ms/21% floor — prerequisite for any full-pass 100× push.
2. Coverage-first fused statement paths for the *measured* top SELECT templates (function projections, WHERE comparisons, ORDER BY lists) — build only after hit-rate instrumentation on real corpus shapes (see reverted Task-3 micro-path lesson).
3. Per-verb metadata-skip where the decline audit proves no route consumes column lists (INSERT excluded — `value-column-ref` declines qualified refs).
4. INSERT micro-costs if revisited: merge double `skipSpace` at cell joins, inline `cursorIntRun` dispatch into `cursorCell`, no-quote-doubling `scanQuoted` fast path.
5. DDL family (130.7 ms/pass, second-largest) and the 144-decline ~65 ms Peggy floor via scoped grammar expansion.
- [x] Frozen corpus recovery + subset timings (recovered at control time; final subset timings in **Final scoring** below)
- [x] Final checks — ALL PASS (`bench-results/final-checks.log`): full `npm run build` (lint+typecheck+all dialects) exit 0; `build:mysql:peggy` exit 0 (peggy-only marker check ok); `test:only` exit 0; **`npm run test:types:mysql` exit 0** (wholesale run, guards regenerated via the sanctioned script, closing the Task 1/2 deviation); `corpus-types` exit 0; round-trip exit 1 with `diff -u` vs control **byte-identical** (same 5 pre-existing IDs ×2 APIs only); `guard-selftest`, `hint-placements-negative`, `hint-placements`, `hint-overhead routes` exit 0; `dml-routes --require-native` exit 0 → `dml-final.json`; `bench:routes` final corpus run route/restart/hook/outcome summaries **byte-identical to control**.
- Saved-bundle recheck: boundary+tuple specs vs the frozen control bundle: 114 tests, 97 pass, **17 fail — every one a `fast-comment-boundaries` case** (expected: control predates the fixes; the spec pins them). All 12 tuple-run spec tests pass on the control bundle, proving Task 2 changed speed only, not semantics.
- [x] Report (this document)
