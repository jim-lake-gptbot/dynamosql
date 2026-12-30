# TODO status — astify after 9c239ae (final)

Started/finished 2026-12-29. Revision at start `316c0b4` (clean); all changes left uncommitted in the working tree. Host: Linux 7.0.0-1009-oracle ARM, 2 CPUs, 11 GiB, Node v24.22.1.
Final artifacts: `build/mysql.mjs` sha `136bf57d85d5ff9f…`, `build/mysql.js` rebuilt alongside; control `bench-results/control-9c239ae.xwUBkC` (`mysql.mjs 3695885e318f…`, `mysql.js 67aeffebef54…`); corpus `bench-results/control-3705605.Dn469v/test` verified `114df6c9b652…`, 28,142 calls / 24,941 distinct. `BENCH_CORPUS_DIR` added to `bench/corpus.mjs` (working tree has since drifted: `b0ec1e64…`, 28,086 calls) and exported in `bench-results/control.env`; every corpus-defaulting worker now reads the frozen export.

## Gate 1 — PASS (bundle 92e6b85025a0…, ~6 min of checks)

Five reproducers (control evidence `bench-results/repro-control.json`, `orch/g1-*-control.log`; candidate `repro-candidate.json`):
1. `(a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)` — control threw TypeError in astify+parse; now **native, key-order-exact Peggy parity** (7 join-group statements + full-parser parity checks). Fix: `gTableRefTail` empty-joins guard + precise derived-after-group declines (select.ts).
2. `SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin` — collate now on `columns[0].expr`, statement `collate` null; shared suffix handling across FROM/FOR/comma (functions.ts; `finishSimpleCall` tail split). 8 forms native+exact; Peggy-rejected variants decline.
3. Nested SUBSTRING — first arg consumed once; permanent probe `difftest/substring-complexity.mts`: visits = depth for comma/from/mixed to 32 (control: 2^d−1, d≥20 watchdog-killed; `orch/g1-complexity-control.log`).
4. Table order — `parse()` tableList now `e,c,a` (Peggy-identical) via `preFromCount` snapshot before FROM in `collectTables`.
5. INSERT UNION alias — control was native with **wrong** parity (`insert::x::id` vs Peggy `insert::a::id`); TODO's "control falls back" was stale. Chosen: **precise decline** on target-name-colliding alias (branch aliases accumulated through `parseUnionChainAt`); Peggy answers → exact parity; plain-colliding form already declined on control (no new accepted-workload fallback).

Permanent combination generator `difftest/combinations.mts`: deterministic seeded, stable IDs (`family:fnv1a6`), `--smoke` (default, 0.5 s) / `--full` (6,378 unique stmts, 8–13 s) / `--family` / `--ids` (recomputed-index replay) / `--limit` / `--dump-sql`; buckets parity/decline/mismatch/fast-throw; greedy minimizer + provenance; malformed neighbors + reuse-after-failure; both TODO probes included (GROUPING/ROLLUP and paren-SELECT+ODKU: clean declines, reported). Registered once (group b, kind source) and once as exhaustive `combinations-full` stage. Determinism: two full runs byte-identical (ids/results/failures). Detection proven: on a pre-fix (HEAD) bundle it caught `join:697caf` fast-throw and `substr:1abdb1` mismatch (suffix ownership); 444 fast-throw + 237 mismatch captured pre-fix total. Full 6,378-set swept on MySQL 8.4 (zz_combo): 6,360 accept / 18 expected rejects / 0 runtime errors. Pinned suites: `bench/regressions/join-group-alias.json` (14) + `substring-collate.json` (7) with difftest runners and 2 spec files (13 tests). Existing 8 REGRESSIONS + regression-cases + corrections + specs all green.

## Gate 2 — PASS (build 136bf57d85d5…, ~50 min experiments)

Step-2 fixed sample `bench-results/step2/sample.sql` (sha `056c6f05…`; 24 select-from, 8 select-nofrom, 8 writes, mixed bulk 1k/10k; all native).
- E1 scanner lexToken (3 variants): −1% … +5% → **all reverted**; `toUpperCase` alloc share is structural under the uniform-token contract.
- E2 token-access/dispatch (4 variants): −1.0% to +2.7% → **all reverted**. astOnly trace: **0 restarted SELECTs**; reduced-route metadata already free; remaining bookkeeping gates acceptance → nothing safely skippable.
- E3 bulk VALUES: **kept** hot-cell fold (int/`?`/NULL/DEFAULT/quote/decimal consumed inside `literalTupleRun`, fall-through to untouched cursorCell→hybridCell; sign branch after `?` — order is load-bearing). **Reverted** scanQuoted quote-jump (+34% mixed10000). Post-profile: cursorCell/cursorNumber 32.7/25.0% → 0% (inlined into literalTupleRun).
- Candidate vs control (official harness, alternating): mixed1000 −11.7%, mixed10000 −12.9%, varied −12.8%, numbers −28.4%, params −25.5%, late −67.9% (control-side late is bimodal; scoring run shows −14.9%), expr −0.9…−3.8% (shape noise ±30%). Zero shape regressions.
- Pin adjudications (each trap-verified vs control first): `fast-hits` fallback control moved (old shape became native+parity) to the still-declining colliding INSERT; `union-mixed` three stale decline-pins → moved-pins (native+exact parity on control AND candidate), 5 genuine declines kept. `union-mixed`/`fast-hits` exit 0 on control and final.

## Gate 3 — correctness PASS-with-visible-pre-existing; scoring done

Exhaustive (`npm run verify:mysql:exhaustive`, 30 stages, wall 972.7 s, log `orch/g3-exhaustive.log`): 25 PASS incl. workload-compare (differing IDs 0), semantics 124,705/124,705 identical, combinations-full failures=0, guard-audit(+--peggy), candidate-control, corpus-check.
5 FAIL, none introduced here:
- `difftest-a` (b3,b30,b31,b39) / `difftest-b` (b43,b46,b47,b50,b65,b79,b80,b81,b83,b84,peggy-recover,union-derived,json-table,json-table-more,alter-scanner,grouped-derived,derived-more): every failure byte-identical on the frozen control (only runtime/sha-print lines differ; diffs in `orch/`). Known stale pins/gaps shipped at HEAD; smallest reproducers preserved in `bench-results/mismatches/` (e.g. b39 `SELECT CONVERT(CAST(x AS CHAR)USING n)` → columnList keys `["x","CAST"]` vs reference).
- `reference`, `difftest-refresh`, `reference-quick-selftest`: committed `bench/reference/identity.json` pins fixture identity `044d2de9…` but tracked `bench/fixture-manifest.json` is `de5c283a…` (both unmodified at HEAD). Not refreshed (committed oracles off-limits) — **flagged for next handoff**.
Extras (once each, outputs verified): corpus-types 0; guard-selftest 0; hint-placements-negative "corruptions 4, caught 4, missed 0"; hint-placements 0; hint-overhead routes 0 (failures 0); **dml-routes --require-native 2,373/2,373, misses []**; **dml-audit** names final sha `136bf57d85d5…`, `unexpectedReleaseThrows/parityDiffs/peggyNondet` all empty, trapped IDs = exactly the known 8 (`function_edge_cases_error.sql#8`, `function_statement_digest_text_error.sql#4/5/11/12`, `functions_error.sql#1/2`, `variables_error.sql#1`). Native misses on accepted workload: **0** (all 28,134 accepted calls native, same 8 rejects as before). Roundtrip: 4,346/4,351 both APIs; failing IDs exactly the permitted `alter-partition-ops.sql#47–49`, `alter.sql#420`, `set.sql#214` — no new IDs.

Scoring (serial; host not perfectly idle — load 1.48 at start, 5/10 processes drift-flagged; absolute ms carry a few % up-bias):
- **Frozen workload (paired `bench:time`, 5 pairs × (3 warm + 3×4 passes):** baseline 6,112.8 ms/pass (range 0.8%), candidate **332.4 ms/pass** (range 330.5–343.7, spread 4%), paired ratios 17.756–18.504 → **18.39×** vs original Peggy. Last release: 18.24×. **Gap to 100×: 5.4× remaining.**
- Subset-timing (separate harness, astify, ids from audit-families): control all 343.0 / dml 187.5 ms/pass; final all 338.5 / dml 190.5 — not comparable with the paired numbers above.
- Bulk vs original baseline: mixed 1,000 **248.9×** (control-improvement 1.151×), mixed 10,000 **224.0×** (1.155×) — ≥100× target **met**, up from 210.5×/193.4×.
- Shape improvements vs control: varied 1.168, late 1.175, numbers 1.403, params 1.502, expr 1.009.
- Workload oracle parity reconfirmed in the score run: differing IDs 0, outcomes 28,134 ok / 8 error.

## Largest remaining measured costs (why 100× wasn't reached on the full workload)

Select/DML pass: lexToken ~15–17% self (≈29% of it `toUpperCase` allocs — structural), atFill ~10%, current ~5%, per-grammar functions ~65% aggregate (historical profile); E1+E2 show branch/dispatch/hoist rewriting shifts rather than removes time at this architecture (uniform hidden-class tokens, ~98% tokens materialized-and-read, memoization dead twice). Bulk pass is now a single inlined tuple scanner. A step-change needs a different contract (fused scan+parse or output-representation change), which this TODO's preservation rules exclude.

## Blocked / not run

Nothing blocked. Not run per plan (already inside exhaustive): standard verify, full spec glob, mocha, difftest groups, route reports, per-fix full suites. Never run: fallback/cold-DDL optimization (out of scope by design).

## Choices made (recap)

Source-level iteration via esbuild in-process bundles (no build/ churn until gates); bug 5 solved by precise decline rather than replicating Peggy's alias-leak quirk; `EXPECTED_VARIANTS` corrected 115,990→**124,705** derived from the variant rules × frozen manifest (legacy matched neither tree); stale pins moved to stronger fast+identity pins only with control-trap + Peggy-parity proof; reference oracle NOT refreshed.
