# TODO_STATUS — decode each token once (ast4 run)

**Kept.** Scan-time payload carry removes all 3,512 repeat decodes (→0); paired timing +1.5% over the b56fbac control; every equality gate green. Changes in working tree only (no commits, per AGENTS.md).

Host: Linux 7.0.0-1009-oracle (ARM), Node v24.22.1, fast-parser @ 07f789f (src byte-identical to b56fbac).

## Kept change
- `src/mysql-fast/scanner.ts` (+30/−3): `RawOut.payload: string|NumericParts|VarScanResult|undefined`; set only on the five scanRaw success branches (C_NUM `parts`, C_STR/C_DQ/C_QIDENT values, C_VAR whole scan result); reset at entry; new exported `VarScanResult` = former inline return shape.
- `src/mysql-fast/tokens.ts` (+16/−1): `RAW` literal initializes `payload` at allocation (hidden class fixed); `fillOne` captures the payload, clears the scratch before the resolver gate, seeds existing `nums/values/vars` at `n=count` before `push` (sentinel `!== undefined`; empty strings survive). Accessors, seek/compaction invalidation, hex/bit slices, INSERT cursor, pool untouched — second scans unreachable via cache hits.

## Before/after (4,351 fixtures, one native astOnly each; scratch-copy counters, never timed)
- Publications identical ctrl↔cand: num 2,101 / str 835 / dq 199 / qid 156 / var 318; other 43,110; all 46,719; declines 625.
- Accessor re-decodes: control 3,512 (num 2,099 / sq 742 / dq 199 / qid 156 / var 316 — exact TODO-table match) → **candidate 0**.
- Edge parity: 105 inputs / 1,314 bit-identical comparisons (both APIs, public includeLocations, raw stream in two read orders, seek/compact ordinal reuse, caller mutation); inputs MySQL-8.4-classified. No fixtures added.

## Hashes
- Control: mysql.mjs `6d831a9cb3c3f034…`, mysql.js `4b13465bcaa7dd4c…`; corpus identity `114df6c9b652…`, 28,142 calls / 24,941 distinct / 1,722,059 B.
- Release: mysql.mjs `07e121178157ce07…`, mysql.js `2aa3d580c6f85acf…` (exhaustive rebuild byte-identical). 89e3dba saved bundle `8eb99dbc6ee2…` verified before use.

## §4 timing decision (PASSES=4, fresh processes, six order permutations)
- Round 1 (6 pairs): raw medians ctrl 261.8–273.6 / cand 257.3–272.2 ms/pass; R 0.978–1.054, median 1.0114, wins 5/6, noise 1.67% — back-to-back workers ramped load, borderline.
- Round 2 extension (pairs 7–12, launch-gated load ≤0.50): R 0.994/1.012/1.034/1.024/1.007/1.030, new-pair noise 0.62%.
- **12-pair verdict: median R 1.0153 > noise 0.78%; wins 10/12 (≥9); CTRL drift 4.76% <5%; mixed-INSERT probe 1.0008. All gates met → keep v1; §2.4 revision not exercised.**

## Gates
- Oracle `--compare`: 28,142 identical, 0 diffs. Routes: 28,142 occurrences deepStrictEqual (per-entry route+restart+digest); routeCounts/restartCounts equal, restarts 167. lexer-check {4,351, 3,726/3,726, growth 14/14}; s4-scan-boundary 674 checks; lint/typecheck clean.
- `verify:mysql:exhaustive` 30/30 stages (1,063 s), none skipped, timing-smoke 524–603 ms ≥500 (pass-knob untouched). Round trips 4,351/API ×2; DML 2,373 native (misses [], differences []); audit: same 8 trapped rejects/API, 28,134 accepts, parity 0, unexpected throws 0, Peggy nondeterminism 0; control hashes intact (no substitution).

## Scores (serial, this run)
- Vs baseline: candidate 258.32 ms/pass vs baseline 6,105 → **23.633×** (last run 23.56× — same level; budget = baseline/100 = 61.05 ms/pass, i.e. the 100× goal NOT met, as in prior runs).
- Vs 89e3dba REF (worker protocol, 6 pairs): REF/REL **1.2924×** (1.264–1.341) vs 5.5× target: **NOT met**; continues the ast3 1.2680 plateau (+1.9% vs it).
- INSERT matrix (control/cand improvement): mixed-1k 0.9902, mixed-10k 1.0124, numbers 1.0012, params 1.0035, varied 1.0143, expr 1.2714, late 1.0913. Adjudication: mixed-1k neutral (raw samples fully overlap); expr/late inflated by the known control-side bimodal clusters on this box (candidate arms stable) — no material regression anywhere.

## Choices & caveats
- Fresh control from HEAD (src==b56fbac) over the stale ast-start control; seeded the EXISTING caches (their truncation/shift invalidation already covers seeded ordinals) instead of a new cache; eager store kept after 12-pair proof, so no lazy-slice revision.
- Borderline round 1 resolved by protocol extension, not by re-picking a friendlier subset; idle-gating between workers cut the noise estimate 1.67%→0.62% (back-to-back workers self-heat this 2-CPU box — always gate).
- Scoring JSONs under `bench-results/ast4-s5/` (TODO template said `$CONTROL_DIR`; same filenames). full.json candidate-process first-sample drift flags are the harness's warm-up-last pattern; baseline arm clean.
- Missing checks: none vs the §5 list (hint-overhead *timing* mode out of §5 scope, not run).
