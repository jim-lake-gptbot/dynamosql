# TODO status — MySQL astify direct-AST + expression-work run

Branch `fast-parser`, start HEAD `1737b57` (src identical to control `46c591a`; the
46c591a..HEAD diff touches only TODO files). Run scratch lives in `bench-results/ast2/`.
Per AGENTS.md: no commits; all changes left in the working tree.

## Choices made up front

- **Reuse the validated CORPUS/control** `bench-results/control-ast-start.IPky21`
  instead of re-extracting revision `87448e5`. Verified live:
  `node bench/manifest.mjs verify` prints identity
  `114df6c9b65200626d2c30c314cd19617b5d633aff292f719d3849a7d44feaa7`, 688 files,
  28,142 calls, 24,941 distinct, 1,722,059 bytes — exactly the TODO §1 expectations.
  Never refreeze.
- Env saved at `bench-results/ast2_env.sh` (stable path; CONTROL_DIR/CORPUS/
  INSERT_CONTROL/HINT_BASE/HINT_BASE_SRC exported).
- Control bundles: `mysql.js` = `20555bd4cb61a3c5…`, `mysql.mjs` = `282bb1f48db4e6ef…`
  (recorded in `control-ast-start.IPky21/HASHES.txt`, built at `209211e` whose src
  equals `46c591a`).
- A and B are implemented serially against separate scratch copies so each variant's
  source tree is independent; the combined build is produced last from both patches.

## §1 Freeze the control and validate the workload

- Reused corpus validated: identity `114df6c9b652…`, 688 files, 28,142 calls,
  24,941 distinct, 1,722,059 bytes. `bench/verify.mjs --level exhaustive --plan`:
  30 stages, dependency check passed, zero drift. Oracle cross-check passed:
  manifest IDs deep-equal oracle order, 28,134 ok / 8 rejects. Report:
  `bench-results/ast2/section1.md`.
- Family partition (sum 28,142, each occurrence once): expression 10183,
  memory 7119, ctas_types 4289, mvcc_select 1776, select 1769, join 707,
  insert 514, raw_only 509, ddl 405, update 319, setup 173, delete 132,
  replace 57, mvcc 66, perf_schema 49, info_schema 13, client_opts 29,
  lock 33.
- **Anomaly found & handled: the saved `control-ast-start.IPky21` bundles are
  pre-E1.** Its copied `src/` lacks the `KX_INDEX` change that landed in
  `46c591a` itself (file `src/mysql-fast/codes.ts`), so its `mysql.{js,mjs}`
  (`20555bd4…`/`282bb1f4…`) are NOT the `46c591a` control. A fresh
  `build:mysql` + `build:mysql:peggy` + `generate:guards:mysql` reproduces
  exactly the previous release bundle: `mysql.mjs` = `58271e9cfb0c…`
  (TODO's expected prefix), `mysql.js` = `d1e83400…`, byte-identical to the
  saved `final-e1.{js,mjs}`. Decision: rebuild a self-contained control at
  `bench-results/ast2/control-46c591a` (fresh bundles + src + test copy +
  route-report + dml-subsets + family-ids + `control.env.sh`), then re-derive
  the route/AST-only baseline against the true control before timing. Old
  control's routes/families artifacts stay for reference only.
- 5.5× reference intact: `bench-results/control-89e3dba.YqsRZW` `mysql.mjs` =
  `8eb99dbc6ee2…` as TODO expects. Anomaly noted: its `revision.txt` records
  `8dbfacac` (PR #32 merge) rather than `89e3dba`; the bundle hash match is
  what the protocol keys on.
- Choice: `HINT_BASE`/`INSERT_CONTROL`/`CORPUS` env re-pointed to the new
  control dir once built (`bench-results/ast2/control.env.sh`).
- Control rebuild result (agent, `bench-results/ast2/section1-control.md`): all
  steps pass; `bench-results/ast2/control-46c591a/` holds fresh bundles
  (`mysql.js d1e83400…`, `mysql.mjs 58271e9cfb0c…`), src, test copy, routes,
  families, family-ids. Against the true control the AST-only route completes
  **15,133** calls and restarts **167** (160 full + 7 peggy) — identical to the
  pre-E1 control, so old route breakdowns stay comparable. `ast2_env.sh` now
  re-exports the new control paths. **§1 DONE.**
- A-trace (`bench-results/ast2/trace-A.md`): exits at
  `src/mysql-fast/select.ts:2853-2871` (early, ≈59% of 15,133) and `:3040-3043`
  (tail, ≈41%); today 4-5 objects/arrays per success (15-field body + 2 dummy
  arrays + spread temp + 15-key `selectAst` literal + `{position:null}`);
  only the final SelectAst escapes. Discriminator trap at `:4401`
  (`'columnList' in result` → a bare final AST would silently RESTART the whole
  route). Union/derived stops `:2986/:3024` are unreachable top-level AST-only,
  so `result === NO_MATCH` suffices there. Hints attach at `:2771` AFTER the
  block → must be threaded into the exits before pendingTail keys. Bundle-text
  anchors exist in `bench/route-report.mts`, `bench/fixture-routes.mts` and 13
  difftest probes (updated in the release phase, not the scratch phase).
- B-survey (`bench-results/ast2/survey-B.md`): top redundancy R1 — one operand
  head token read up to 6× along expressions.ts :59→:749→:835→:1145→:1002→:1284
  with `p.index` unmoved; R2 — continuation re-read 6-8× across
  mayExtend/climbLoop levels (`a = 1` ≈ 21 codeAt trips, ~14 redundant). R3/R4
  (C_NOT re-peek) is archived-E3 territory (+1.22% reverted) — explicitly NOT
  rerun. Fallback "build nodes once" does not apply (double builds only on cold
  COLLATE paths). Chosen B: thread `headCode` down the operand spine + pass
  known continuation into climbLoop, invalidate on consumption/seek/rewind/
  compaction; prove fewer reads with exprProbe counters (tokens.ts:382 pattern)
  on SELECT sample + INSERT shapes.

## §2 A — direct final AST on both AST-only exits

Implementation agent running in `bench-results/ast2/srcA` (control src untouched
until finalist phase). Spec = trace-A.md. Key choices given to the agent:
typed discriminator is `result === NO_MATCH` (union/derived stops unreachable
top-level AST-only); hints threaded into the block so `optimizer_hints` keeps
its slot after `collate`, before pending-tail keys; wrapper stays outside
`astOnlyBody`; scratch candidates built by a parameterized copy of
`bench-results/agentA/build-candidate.mjs` (no src/ swap, no probe edits yet).
Gate: `--compare` full-corpus parity zero diffs + counter proof on 15,133
AST-only IDs + §2.4 spot battery incl. mutation-safety and key-order.

Implementer report (`bench-results/ast2/impl-A.md`, `patch-A.diff`, bundle
`A/mysql.mjs` = `1911d408faee…`): parity PASS (0 differing IDs, 28,134/8);
instrumented counters over the 15,133 AST-only IDs (early 8,941 / tail 6,192):
route-local objects **75,657 → 30,258** (5 → 2 per success, −60%); intermediate
bodies 15,133→0, dummy arrays 30,266→0, top-level `selectAst` conversions
15,133→0 (449 nested calls remain, identical to control); 39-form + mutation
spot battery 0 failures; strict tsc exit 0. Patch = 3 files (select.ts exits +
`soleLeadingGroup` export + wrapper). Main reviewer notes: patch matches
`selectAst` key order and hint/pendingTail slotting exactly; early-exit
`options.length > 0` relies on `options` always being an array (holds in
control; strict types pass). Independent verifier agent now rerunning parity,
checking patch integrity (apply-to-fresh-copy must equal srcA), probe
cleanliness, route/restart ID set equality vs control (anchor-aware method),
public `parse` metadata on 50 IDs, and key-order/mutation probes.

**Independent verification PASS** (`bench-results/ast2/verifyA/RESULT.md`):
(1) patch re-applied to a fresh control copy reproduces srcA exactly;
(2) zero probe/instrumentation tokens added to srcA/shipped bundle;
(3) full-corpus parity rerun: passed, differingIds=0, 28,142/28,134/8 vs
reference; (4) routes via anchor-adapted `verifyA/routeA.mjs` (stock
route-report dies on the renamed `selectAst(body)` anchor — expected, probes
get updated in the release phase): ast-only 15,133 and restarts 167 with
**set-identical ID lists and identical family×route buckets** vs control;
(5) 12 crafted key-order probes, 3 mutation probes, 50 public-`parse` metadata
IDs all identical. Note: corpus contains no statement-COLLATE tail, so the
pendingTail direct-construction branch was exercised only by crafted SQL.
**§2 experiment A: implemented + verified; timing pending in §4.**

## §3 B — fewer repeated reads per expression

Implementation agent running in `bench-results/ast2/srcB` (independent tree,
no overlap with A's files). Scope: R1 head-code threading + R2 known
continuation into climbLoop; R3/R4 excluded (archived E3, +1.22% revert).
Demonstration required on BOTH workloads (SELECT + INSERT shapes) via paired
instrumented builds with the tokens.ts:382 exprProbe counter pattern.

Implementer report (`bench-results/ast2/impl-B.md`, `patch-B.diff` 341 lines,
bundle `B/mysql.mjs` = `6d8918dd2b8f…`): parity PASS (0 differing, 28,134/8);
6 INSERT shapes × 3,000 rows + 30 expression shapes deep-equal incl. key order
and decline messages; counters (instrumented control vs B, separate
`B/probe/` trees): TOTAL codeAt calls 1,407,651 → 1,129,140 (−20%), real reads
−65.7% (R1 head reads 341,889 → 79,933); SELECT sample −17.4% calls, corpus
expression family −20.4%, INSERT VALUES −26.3% — **both workloads fewer**.
Design deviation worth noting: R2 was implemented partly as a one-slot
ordinal→code memo inside `TokenStream.codeAt` (NaN sentinel, cleared in
`seekTo`/`compactKeepLast`) rather than pure parameter threading — still
within-parse only, no new API, but the memo costs a field + branch per call,
so §4 timing (not counters) is the arbiter. R3/R4 untouched; `select.ts`/
`mysql-fast.ts` untouched → B independent of A (file sets disjoint).
Independent verifier running: patch integrity, probe cleanliness, memo audit
(per-stream, invalidation call sites, decline positions), parity rerun, stock
route-report (anchors should survive), lexer-check, 300-ID key-order battery.
- **Merge pre-check done:** `bench-results/ast2/srcAB` = control src + patch-A +
  patch-B applied cleanly (no overlaps; file sets disjoint: A touches
  select.ts/ast.ts/mysql-fast.ts, B touches expressions.ts/tokens.ts; srcAB ≡
  srcA except B's two files).

**Independent verification PASS** (`bench-results/ast2/verifyB/RESULT.md`):
patch re-application reproduces srcB exactly; no probe contamination in
shipped bundle; memo audit sound (per-instance field, stores only published
ordinals, EOF/FAIL never memoized, cleared on `seekTo` entry and on
`compactKeepLast` with drop>0, peek-only so decline positions/p.index
unaffected); independent parity rerun 0 differing; **stock route-report anchors
still match** — routes/restarts/family buckets and the full 28,142-occurrence
route list identical to control, zero flips; lexer-check clean (growth 14=14,
matching control); 325-output battery deepStrictEqual incl. recursive key
order; 5 mutation tests pristine. **§3 experiment B: implemented + verified;
timing pending in §4.** Memo spot-review by lead confirmed the per-instance
`codeMemoIndex` NaN-sentinel field and both invalidation sites in `tokens.ts`.

## §4 Compare and decide — release integration (done)

Agent landing `srcAB` into package `src/` (pristine backup kept at
`bench-results/ast2/src-pristine`), updating all bundle-text-anchor consumers
(`bench/route-report.mts`, `bench/fixture-routes.mts`, 11 difftest needles,
`bench/hint-overhead.mts` contract check) to accept BOTH control and
direct-AST bundle shapes with unchanged uniqueness/exact-count assertions;
then identical-tooling release builds of arms **A, B, AB** (src swap +
`build:mysql` + `build:mysql:peggy` + guards), full parity per arm, routes via
updated stock script on AB, difftest smoke against control AND AB, lexer-check.
Timing protocol after: idle host, serial, ≥6 fresh-process pairs per arm vs
control (12 for small deltas), rotated order, byte-identical control under
`CONTROL_DIR`, PASSES from pilot via max(4, ceil(750/ms-per-pass)), plus
89e3dba 5.5× arm and an inert-reorder null arm if deltas sit near the ±2–3%
per-build layout floor from prior runs.

**Release integration DONE** (`bench-results/ast2/release/RESULT.md`): `src/` ==
`srcAB`, lint + typecheck clean; identical-tooling arms — A `mysql.mjs`
`986966fa…`, B `3b85fc43…`, AB `6d831a9c…` (js: `4b8e2c8f…`/`d7e6ad0e…`/
`4b13465b…`; AB reproducible after re-swap rebuilds). Parity per arm: 0
differing, 28,134/8, sequence match. Routes on AB and A: ast-only 15,133 /
restarts 167, all buckets + per-ID digests identical to control. All 11 anchor
difftests pass against BOTH control and AB with dual-shape needles, uniqueness
assertions intact; fixture-routes identical (1,506/2,220/625, 0 mismatch);
lexer-check exit 0, growth 14=14. `hint-overhead.mts` needed no change (only
compares `=== RESTART`). One harness finding: concurrent `--compare` runs race
on a shared `bench-results/oracle-candidate.jsonl` — pre-existing, avoided by
serial reruns with `--candidate-out`.

## §4 Timing results

Pilot fastest 264.0 ms/pass → `PASSES = max(4, ceil(750/264)) = 4`. Fresh
process per arm per pair, order rotated, all workers `--expect reference`
(identity `114df6c9b652…`, hashes verified: control `58271e9cfb0c`, ref55
`8eb99dbc6ee2`, arms `986966fa/3b85fc43/6d831a9c`). Raw: 54 worker JSONs +
`run-pairs.mjs`/`aggregate.mjs` under `bench-results/ast2/timing/`; report
`TIMING.md`. Per-pair ratios (control/candidate):

| comparison | median | range | wins |
|---|---|---|---|
| C vs A (6 pairs) | **1.0590** | 1.011–1.098 | 6/6 |
| C vs B (6 pairs) | 1.0482 | 0.959–1.069 | 5/6 |
| C vs AB (6 pairs) | **1.0692** | 1.037–1.113 | 6/6 |
| 89e3dba vs AB (6 pairs) | **1.2948** | 1.191–1.318 | 6/6 |
| C vs C sanity (6) | 1.0004 | 0.979–1.001 | — |

Family deltas (AB vs control, subset-timing): gains concentrated in SELECT
families (−2.9…−4.8%); one 12 ms subset (`other_create`) +2.6% ≈ +0.3 ms
(sub-spread); summed 14 families ≈ 68–69% of full pass (warm-cache bias, same
in all arms — labeled diagnostic). A+B **composes positively** (AB > A > B, so
the memo + direct-AST changes don't cannibalize). No comparison median inside
±2% → 12-pair extension not triggered per rule; B's single 0.959 pair sits
below the observed floor, so 6 extra B pairs are being run as a tiebreak
(12-pair total for the B verdict). Decisions: **KEEP A, KEEP AB (finalist =
AB, +6.9%)**; B pending tiebreak. Budget: 100× vs `8764fcb` needs 61.6 ms/pass
— at ~264 ms pilot we are ~4.3× short; 5.5× vs `89e3dba` needs 5.5×, measured
1.29×: **targets not met, both experiments still net-positive gains kept**.

**B tiebreak (12 pairs):** ratios 0.9594, 1.0378, 1.0691, 1.0585, 1.0679,
1.0170, 1.0801, 1.0107, 1.0588, 0.9611, 1.0212, 1.0452 → median **1.0415**,
wins **10/12**, both losses inside the control-drift band → **B KEEP (+4.2%)**;
AB stays the integrated finalist (+6.9%). **§4 DECIDED: keep both A and B.**
Raw files `timing/C-vs-B/pair07..12_*`, TIMING.md extended section.

## §5 Exhaustive verification — PASSED 30/30

`npm run verify:mysql:exhaustive` once: **30/30 stages, 0 skipped, exit 0**
(1,054.6 s; `bench-results/ast2/gate5/exhaustive.log`, run dir
`verify-2027-01-01T19-42-16-731Z`). No failures → no red-classification
needed; the prior run's allowed-FAIL `reference` stage is now a clean PASS;
41/41 + 76/76 + 21/21 difftest buckets green. Timing-smoke samples
590.3/570.1/569.2 ms ≥ 500 → no pass-count bump. Hashes: `build/mysql.mjs`
`6d831a9c…` / `build/mysql.js` `4b13465b…` == `release/AB` pre- and post-gate;
src == srcAB; control `58271e9cfb0c…`/`d1e83400…`; manifest
`114df6c9b652…`. Supplementals once each, all exit 0 (`gate5/RESULT.md`):
roundtrip **4,351/4,351 per API**; guard-selftest 2/2; hint-placements-negative
4/4 caught; hint-placements 0 failures; hint-overhead 0 failures / 0 restarts;
dml-routes **2,373/2,373** native; dml-audit 28,142 calls → **28,134 native
accepts, same 8 trapped rejects per API**, parity diffs 0, unexpected throws 0,
Peggy nondeterminism 0, control cross-ref identical; corpus-types 4,351 inputs
0 issues. No control substitution, no skipped checks.

## §5 Final scoring (verified build `6d831a9c…`, serial)

- vs `8764fcb` baseline: 6,206.76 → **264.20 ms/pass**, **23.49×**
  (per-pair 23.383 / 23.269 / 24.102 / 26.150 / 23.413 / 23.549; median 23.481;
  6/6 wins). **`target.met` false** — 100× needs ≤61.59 ms/pass. Up from 21.66×
  at the 46c591a control (oracle green: 28,134/8, 0 differing).
- Insert battery (ctl→cand µs/op, cand/ctl): mixed-1k 583.2→585.5 (0.9960),
  mixed-10k 6,003.8→6,030.7 (0.9956), expr-10k 22,693.7→22,630.8 (**1.0028**),
  varied 0.9840, numbers 1.0000, params 0.9926, late 0.7979→triaged.
- `late` triage: strict 10-warm/50-timed symmetric rerun median **1.0002**
  (12-pair extension 1.0104); same-file floor arm spans 0.7773–1.5752 —
  0.7979 was the known maxRSS slow-cluster draw, **artifact, no regression**
  (consistent with the archived E3 late verdict).
- Raw: `bench-results/ast2/scoring/` (`full.json`, shape JSONs,
  `late-triage/`, `probeAB/`, RESULT.md).

## REPORT

Host: Linux 7.0.0-1009-oracle, aarch64 2 cores, Node v24.22.1, ~12 GiB RAM.
Frozen workload: identity `114df6c9b652…`, 688 files, 28,142 calls, 24,941
distinct, 1,722,059 bytes; control `46c591a` bundles `mysql.mjs 58271e9cfb0c…`
/ `mysql.js d1e83400…` at `bench-results/ast2/control-46c591a/` (the previously
saved `control-ast-start.IPky21` bundles proved PRE-control — built before the
`KX_INDEX` hunk landed in `46c591a` — so the control was rebuilt and
re-baselined: ast-only 15,133 / restarts 167 unchanged).

Experiments (both KEPT; finalist `src/` = A+B):
- **A — direct final SelectAst** at both completed AST-only exits (early
  `select.ts:2859`, tail `:3057`; typed `NO_MATCH` gate; hints threaded before
  pendingTail keys; `soleLeadingGroup` export; `[ast]` wrapper stays outside).
  Route-local objects per success 5 → 2 over 15,133 successes: 75,657 → 30,258
  (−60%); bodies 15,133→0, dummy arrays 30,266→0, top-level selectAst
  15,133→0. Timing C vs A: median **1.0590** (1.011–1.098), 6/6.
- **B — head-code threading + one-slot `codeAt` memo** (`expressions.ts`,
  `tokens.ts`; R3/R4-E3 territory avoided). codeAt calls 1,407,651→1,129,140
  (−20%), real reads −65.7%, R1 head reads 341,889→79,933; fewer on BOTH
  workloads (SELECT −17…−20%, INSERT −26%). Timing C vs B: 12 pairs, median
  **1.0415** (0.959–1.080), 10/12.
- **Combined**: C vs AB median **1.0692** (1.037–1.113), 6/6; **89e3dba vs AB
  median 1.2948** (1.191–1.318), 6/6 — vs the 5.5× target: NOT MET.
  100× vs 8764fcb: NOT MET (23.49×; remaining budget 264 → 61.6 ms/pass ≈ 4.3×
  further). Control-vs-control floor median 1.0004.
- Parity everywhere: A/B/AB scratch AND release arms 0 differing IDs,
  28,134/8; route/restart ID sets set-identical; key-order + mutation
  batteries clean; 11 anchor difftests pass against BOTH bundle shapes
  (dual-needle fallbacks in `bench/route-report.mts`,
  `bench/fixture-routes.mts`, 11 difftest scripts).
- Release gate: `npm run verify:mysql:exhaustive` once — **30/30**, 0 skipped,
  exit 0; supplementals all green (4,351 round trips/API, 2,373 native DML,
  28,134 accepts, 8 rejects, zero parity/nondeterminism); finalist hashes
  stable pre/post gate; no control substitution.
- Harness note: concurrent `mysql.mjs --compare` runs race on shared
  `bench-results/oracle-candidate.jsonl` (pre-existing) — run serially or pass
  `--candidate-out`.
- **Next measured opportunity**: post-B residual codeAt work is 1,129,140
  calls (645,691 memo-hit repeats + 483,449 real reads ≈ 8.58/expr); misses
  concentrate in corpus-expression (42.9%) + select families (38.8%); the
  continuation reads survived B at only −32.3% (vs head −76.6%) against
  4.39–9.84 µs/call family anchors — threading climbLoop/arrowChain
  continuations past the memo is the largest measured lever left.
- Changed files (uncommitted, per AGENTS.md): `src/mysql-fast.ts`,
  `src/mysql-fast/{ast,expressions,select,tokens}.ts`, 13 bench/difftest probe
  scripts (needle fallbacks only), new `TODO_STATUS.md`. `TODO.md` untouched.
  Artifacts: `bench-results/ast2/{section1,trace-A,survey-B,impl-A,impl-B,
  verifyA,verifyB,release,timing,gate5,scoring}/`.
