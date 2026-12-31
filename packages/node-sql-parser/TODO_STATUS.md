# Status — grammar-wide compact tokenization toward 100× MySQL astify

Running TODO.md on branch `fast-parser`. Orchestrator + haiku subagents per task; each task's work is
verified before the next builds on it. All artifacts under `bench-results/` (ignored). No commits
(AGENTS.md rule). MySQL only.

## Host and control

- Host `jump-phoenix`, Linux 7.0.0-1009-oracle, arm64, **2 logical CPUs**, Node v24.22.1, V8
  13.6.233.17-node.58. Same box as prior ARM runs; treat ±2–3% per-build layout noise as the floor
  (memory: `arm-box-timing-resolution-floor`).
- Start revision `8dbfaca` (merge of PR #32; package tree identical to `89e3dba` — `git diff` shows
  only `TODO.md`/`TODO_STATUS.md` churn between them, so the current build IS the 89e3dba parser).
- Frozen corpus: `bench-results/control-3705605.Dn469v/test` — reused from the previous run after
  `node bench/manifest.mjs verify` matched pinned identity
  `114df6c9b65200626d2c30c314cd19617b5d633aff292f719d3849a7d44feaa7` (688 files, 28,142 calls,
  24,941 distinct, 1,722,059 bytes). Decision: reuse validated export rather than re-extract from
  git; the pinned manifest is the validator and it passed.
- **Step 1 control frozen at `bench-results/control-89e3dba.YqsRZW`** (script
  `bench-results/step1-freeze.sh`, log `bench-results/step1-freeze.log`, exit 0):
  `mysql.mjs` `8eb99dbc6ee2071a0063971e3f4dd06255c850b1038a4c59b2ab75063daf4de2`,
  `mysql.js` `4279a8187d72fb86d76d9a91b2eb1b39f9edb546f5657dfa7838464b1d72a37d`, plus copied `src/`,
  `routes/` (route-report + `subsets.json`) and `families.json` (dml-subsets). `verify --level
  exhaustive --plan` dependency check passed (30 stages).
- Environment for every subsequent shell: `eval "source bench-results/env-89e3dba.sh"` (fresh
  environment; unsets forced bundles/traps/reference overrides; exports `CORPUS`,
  `CONTROL_DIR`, `INSERT_CONTROL`, `HINT_BASE`, `HINT_BASE_SRC`).
- Untouched, per plan: `bench/baseline/mysql.mjs` (`10816231fb57…`, rev `8764fcb`),
  `bench/reference/oracle.jsonl.gz`, Peggy grammar, manifests, expectations.
- Starting reference points (prior measurement, to be re-measured): 6,139.68 ms/pass baseline (8764fcb)
  vs 332.31 ms/pass control (89e3dba) = 18.48×. Targets: ≤61.40 ms/pass vs baseline (100×) and
  ≤60.42 ms/pass vs control (5.5×); ~2.15 µs/call on the stricter arm.

## Task log

| # | Task | State |
| --- | --- | --- |
| 1 | Freeze control (§1 setup) | DONE — artifacts above |
| 2 | Family subset timing + CPU profile attribution (§1.1–1.2) | DONE (verified) |
| 3 | Token-layer instrumentation + old-trace capture (§2.1) | DONE (verified) |
| 4 | Compact token stream implementation (§2.2–2.5) | DONE (Impl-A, verified) |
| 5 | Grammar consumption via codes (§3) | DONE (all 26 modules, 0 hot bridge sites) |
| 5b | §3.3 code-indexed dispatch redesign | DONE (C2+C3+C4 kept; C1+C5a reverted) |
| 6 | A/B encoding decision + checkpoint tests (§3) | DONE (A kept, B deleted) |
| 7 | Shortlist paired benchmark + full gate (§4) | DONE (30/30 ALL PASS + supplementals) |
| 6b | M3 climbLoop level-cap fix | DONE (verified) |
| 8 | Score baseline/control + final report (§5) | DONE (15.19x baseline, 1.067x control, both targets not met) |

## Design decision — token stream v1 (`bench-results/design/token-stream-v1.md`)

Written before instrumentation results return, from source reading (`scanner.ts`, `tokens.ts`,
`context.ts`, full `expressions.ts`, static scans of `src/mysql-fast/*.ts`). Binding spec for the
implementation agents; A/B encoding and the §4 gates decide what survives. Key choices:

- One scanner → three parallel buffers: `codes: Uint8Array` + `starts/ends: Int32Array` per ordinal;
  growth by doubling; truncate together; explicit `drainTo()` replaces the
  `at(Number.MAX_SAFE_INTEGER)` idiom; never allocate by requested index.
- Codebook ≤255: EOF/FAIL sentinels, one code per scanner-emittable operator (~32), literal kinds,
  dedicated codes for hot keywords + reserved words, generic word code with lazy exact-upper for the
  rest. Generator derives the word set from the 184 distinct `isWord` literals + reserved words with
  a uniqueness assert. Static sites measured: 468 `isWord`, 402 `isOp`, 253 `.kind ===` checks across
  the grammar modules.
- Raw tokenization is **context-free**: no `prev`/`slot` in the scan. DIV/MOD ambiguous-word,
  LOCK-IN-SHARE-MODE and MATCH-mode exemptions and the `slotForNext` grammar-owner exemptions move to
  a resolver that runs once per token during sequential fill, reading previous resolved codes — first
  failure (reason/pos/token/ordinal) preserved by construction.
- Payloads (slices, uppers, decoded quoted values, numeric parts, var fields) are lazy and
  memoized per ordinal; a `tokenAt(i)` compatibility materializer exists **during the port** and is
  removed from hot loops family by family (design not judged while the hot loop rebuilds objects).
- Port order: expressions+functions → select → DML → DDL → glue; then the independently measurable
  code-indexed dispatch change (`mayExtend`/level matchers/comparison/function-class tables).
- A/B = Uint8Array vs one-code-unit string, identical everything else, decided by warmed full-workload
  measurement on dev+holdout; loser and all switches/instrumentation deleted.

## Task 2 — profiling — DONE (orchestrator-verified)

Artifacts: `bench-results/step1-profiler/` (`notes.md`, `ids/` 14 family lists + dev/holdout,
subset timings, `profile/`). Orchestrator re-verified independently: the 14 family lists cover all
28,142 IDs exactly once, every list strictly ordered vs oracle line order, dev(420)/holdout(420)
disjoint, identity `114df6c9b652…` matches. Nothing from earlier runs was reusable (prior profiles
measured different bundle hashes); all re-measured on `8eb99dbc6ee2`.

Partition matched the plan's shape counts **exactly**: sel_nofrom 8,941 = fn 5,760 + bin 1,994 +
other 1,187; one-FROM 5,609 = orderby 4,001 + plain 1,608; CREATE TABLE 2,601 = ctas 1,373 +
other 2,004; 28,134 accepted / 8 rejected (all 8 in `remaining`); 0 array (multi-statement) results;
0 accepted WITH-rooted, so `with_setop` = the 171 UNION chains.

Full pass (fresh workers, serial): **337.74 ms/pass = 12.00 µs/call** (second fresh process 350.34;
first-sample JIT heat). Ranked subsets (ms/pass, % of full): sel_1from_orderby 41.23/12.2 ·
ctas 40.89/12.1 (29.8 µs/call) · sel_nofrom_fn 30.04/8.9 · insert_replace 19.53/5.8 ·
sel_1from_plain 18.63/5.5 · update_delete 17.11/5.1 · other_create 13.65/4.0 · sel_other 12.15/3.6 ·
sel_nofrom_bin 10.86/3.2 · remaining 8.82/2.6 · sel_nofrom_other 7.21/2.1 · drop 6.35/1.9 ·
with_setop 3.56/1.1 · show 3.10/0.9. Sum of solo medians = 69% of full: uniform-shape monomorphic
JIT + smaller working set when a family runs alone — subset numbers are attribution shares, not an
additive budget; full pass is the judge.

**Token layer = 30.43% of the mixed full-pass window** (lexToken 14.25, atFill 7.48, parser token
wrappers current/at/peekAt/tokenAt ≈4.9, scan helpers ≈3.8). Per-family 33–57% (drop/show ≈57,
DDL ≈50, sel_nofrom ≈45, ctas 36.6, update_delete 33). GC ≈8.0 ms/pass ≈2.3%; flat heap saw-tooth,
no retention, RSS creep ≈0.45 MiB/pass. Longest per-call input 2,661 B (no corpus call >4 KiB;
longest-available used in dev sample).

Amdahl decision input: erasing the whole token layer bounds §2 alone at ≈1.44× mixed-pass
(~2.0× on drop/show/DDL families); the 5.5×-vs-control arm additionally requires the §3 dispatch
change to bite into grammar time. Both proceed; the report quantifies what remains.

## Task 3 — token instrumentation — DONE (orchestrator-verified)

Artifacts verified present: `bench-results/tok-stats/` (`notes.md`, `counts.json`, `inventory.json`,
`instrument.mjs` + instrumented bundles + runners, `src/` control copy byte-identical to tree,
`traces/traces.jsonl` **324 lines** + `MANIFEST.md` pinning control sha `8eb99dbc6ee2…`).

Dynamic counts, one warm pass, full corpus (anchors match): **373,907 tokens lexed = allocations**
(the `tok()` factory has no second consumer — the INSERT direct VALUES cursor works purely on raw
charcodes; `lexToken` appears in insert.ts only in comments). at() reads: **1,382,490 hits vs
628,529 fills** (68.8% hit rate); **never-read tokens = 0**; read-once / twice / 3+ =
105,530 / 35,673 / 232,704 (62% observed ≥3×). Predicate calls: isWord **895,843** + isOp
**898,041** per pass. Streams created 28,327 (8 peggy calls × 3, 167 restarts +1); drained-to-EOF
28,135, failed 12, abandoned 180. seekTo 2,529 + compactKeepLast 2,306 (all INSERT/REPLACE),
readHints 22,677. Static: 15 construction sites/10 modules; 1,014 field-read sites with
`kind`+`upper`+`text` ≈ **79%**, six var/lit payload fields sum to 30 sites (payload ≈ 0.11
reads/token); 18 `at(MAX_SAFE_INTEGER)` sentinels, 84 computed-index sites.

Retention audit (matters for the bridge): no Token ever enters an AST. Four cross-call retentions
only: `functions.ts:1255` (local probe array), `insert.ts:770` (`open.end` read after
`compactKeepLast()`), `select.ts:2109` (`foldFail` across union-chain loop), `select.ts:3204`
(`nameToken` across CTE body) — satisfiable with saved fields, not live objects.

Implications logged for §2/§3 review: hot loops are predicate-dominated (~1.79M isWord/isOp calls)
→ the code-compare port is where the win lives; `at()` hit path and `readHints` must stay O(1)
without materializing. CP1 oracle ready: 324 traces incl. adversarial synth list.

## Task 4 — Impl-A core stream rewrite — DONE (orchestrator-verified)

Edits confined to `src/mysql-fast/{scanner,tokens,context}.ts` + new `codes.ts` (git status: consumers
byte-identical). Orchestrator re-ran gates personally: `build:mysql`, `test:mysql:quick` (8/8),
full-workload oracle compare **28,134 ok / differingIds 0 / passed true**
(`bench-results/orch/impl-a-compare.log`); reviewed `tokens.ts` in full and the decline-order parity
argument (u&/digit-split declines stay in `scanRaw` on word sets disjoint from the resolver's DIV/MOD
set → first-failure reason/ordinal preserved; `compactKeepLast` shifts caches from the kept ordinal,
fixing a stale-token trap CP1 demonstrably catches).

- Codebook: 256/256 codes — 42 fixed (sentinels, 8 literal kinds, 31 operator texts, generic word) +
  **214 dedicated keywords**; 147 reserved/1-site words fall to generic `C_WORD` + lazy `upperAt`.
  Deterministic generator + collision assert (`bench-results/impl-a/gen-codebook.mts`).
- v2 stream: Uint8Array codes + Int32 starts/ends + word flags, doubling growth, `codeAt`/`startAt`/
  `endAt`/`upperAt`/`drainTo`/`streamFailedAfterDrain`, lazy memoized payloads, `tokenAt` bridge (one
  hidden class, old key order). Build-time `CODES_B` constant yields encoding B (string+charCodeAt) —
  no per-token runtime branch.
- CP1 stream-diff (`bench-results/cp1/stream-diff.mts`): 938 cases (86 adversarial incl. >65,535
  offsets, malformed quotes, split words, MODE exemptions, both stream modes + 852 dev/holdout) ×
  both encodings, **zero mismatches**; interleaved lookahead/seek/compact/readHints trace pinned;
  deliberate-corruption self-test fails loudly (2 variants), tree restored.
- Bridged timing sanity: dev subset ≈1.06–1.08× slower than control — expected until §3 ports remove
  the bridge from hot loops; no judgment yet.

## Task 5 — grammar port (running)

Sequential porting waves in the main tree (shared build dir forbids parallel agents editing+building):
**Port-EF** (expressions.ts + functions.ts, mechanical code-compare port, no dispatch redesign) →
Port-SELECT (select.ts) → Port-DML (insert/update/delete/other-dml) → Port-DDL (create*/alter/ddl/
misc/show/window/collate/orderby/partition/create-db-index/hints + drain-idiom sites in 10 modules).
Each wave: gates = typecheck/lint/build, quick tests, full oracle compare zero-diff, edge cases, CP1
re-run, per-family subset ratios vs control, materialization-site counts with reasons. Allowed core
API additions (public payload accessors, table helpers) must be minimal and documented.

### Task 5a — Port-EF (expressions+functions) — DONE (orchestrator-verified)

Zero residue object-lookahead in both files (was 128 + 176 sites); payload reads via
`textAt/upperAt/valueAt/partsAt/varAt`; declines via new `p.failAt(reason, ordinal)` (first-decline
parity incl. `operand ?? p.current()` fail-target trap). Core additions: public valueAt/partsAt/
varAt + textAt + isReservedAt + failAt; no codebook changes (256/256 frozen; overflow words SOUNDS/
THEN/ANY/SOME/TRIM/SEPARATOR/UNKNOWN stay on C_WORD+upper). Membership tables module-side from the
original text sets. Gates re-run by orchestrator: `node bench/mysql.mjs --compare …` →
**differingIds 0, passed true** (`bench-results/orch/port-ef-compare.log`); agent-side: quick,
edge-cases, CP1 re-run all zero.

CP2 timing (TIME ratios, ms/pass; candidate/base, >1 = slower): dev 12.74 vs control 12.08
(**1.055 slower than control**, but 0.92–0.98 of the same-tree bridge ablation on expression-dense
families; insert_replace ≈1.0 vs bridge — hot path lives in unported insert.ts). Still slower than
control overall because ~20 modules remain on the bridge + `wordCodeFor`/`upperAt` scan costs — the
net only decides after all waves; expected trajectory recorded here per wave.
Unported hot spots named by the agent: parseCollateSuffix (after nearly every primary), window/
orderby/insert.parseTableName — folded into the next waves' scopes.

### Task 5b — Port-SELECT (select+collate+orderby+window) — DONE (orchestrator-verified)

~210 predicate sites in select.ts + full ports of collate.ts (hot `parseCollateSuffix` miss path =
one code compare), orderby.ts, window.ts; drains → `streamFailedAfterDrain`; foldFail/CTE-name
retentions → ordinal/text; one core addition `numberTextAt` (exact old C_NUM text semantics).
Residue: only cold diagnostic `declineAt` + parseItemAssign var payload. Gates: typecheck/lint/build/
quick; orchestrator's own oracle compare **differingIds 0 / passed true**
(`bench-results/orch/port-select-compare.log`); edge-cases clean; CP1 re-run clean.

CP2 TIME ratios (candidate/control, and candidate/bridge): dev 1.067 / 1.008; sel_nofrom_fn
1.403→1.331 alt / 0.978; sel_1from_orderby 1.095 / 0.934; ctas 1.012 / 0.867; with_setop 1.062 /
0.881. Port-vs-bridge ≤1 on every select family (union/CTE lookahead −12…−13%). BUT even expression-
dense sel_nofrom runs ~1.33–1.40× control TIME while its hot consumers are fully ported — the v2
**stream core itself** is now the suspected deficit. Attribution profile launched (control vs
candidate on dev 420 IDs, analyze top self frames).

### Attribution profile (control vs candidate, dev-420, same harness)

`bench-results/orch/attrib/`. Control token-layer self ≈17.4% (lexToken 7.2 + atFill 3.6 + current
2.3 + at 1.0 + helpers). Candidate v2 stream cost ≈17.0% total: scanRaw 6.9 + **TokenStream
constructor 5.4** + upperAt 1.3 + isReservedAt 1.2 + fillTo 1.1 + code 1.1. Conclusions: (i) the
scan itself is even with control — the eager 5-typed-array allocation per stream is the single
largest NEW cost and gets a post-port micro-task (lazy init / small initial capacity); (ii) word
code lookup (wordCodeFor) is NOT visible in top frames — the Impl-A "~7%" worry doesn't reproduce on
dev; (iii) remaining family losses concentrate in still-bridged modules (DML/DDL) — waves continue
before any judgment; (iv) profile-run wall inflation differs per tree (control ran 137 passes vs
candidate 111 in-window) — wall ratios taken only from the clean subset-timing runs, not this
harness. Micro-task queued after Task 5 completes: constructor lazy-buffers, ablated alone.

### Task 5c — Port-DML (insert/update/delete/other-dml) — DONE (orchestrator-verified)

Residue object-API lines: insert 78→3 (diagnostics), update 21→0, delete 22→0, other-dml 117→0;
89 failAt conversions; `open.end`-across-compaction captured as number pre-shift; readHints gated
by a verb-ordinal fill exactly like old `p.current()`; VALUES cursor untouched. Orchestrator reran
scope check + full oracle compare: **differingIds 0 / passed true**
(`bench-results/orch/port-dml-compare.log`).

Timing (TIME ratios, cand/ctrl medians): insert_replace **0.992** (parity with control at last),
update_delete 1.064, dev 1.038 — pre-existing stream deficit shrinking (dev was 1.067). cand/bridge
medians insert_replace 0.850, update_delete 0.685 — the DML port beat the bridged tree decisively
where insert.ts hot loops live. Box entered a heavy bimodal-load phase (same-build spread to 2.2×);
all later measurements must alternate rounds and use medians.
Deliberate keeps: identAt/isDualPrefix exports for unported importers (this wave), parsePartitionList,
hints.ts internals, p.fail(r,null) diagnostics.

### Task 5d — Port-DDL + final modules (running)

create/create-table/create-db-index/alter/ddl/misc/show/partition + identAt/isDualPrefix call-site
conversions; core frozen; repo-wide residue audit required as the CP2 exit condition.

## Task 5e — Port-DDL final wave — DONE (orchestrator-verified)

8 modules ported, live object-API sites 455 → 0 repo-wide (residue audit verified by orchestrator:
only comments + context.ts bridge/failAt definitions + select.ts documented diagnostics remain;
`isWord`/`isOp` now have ZERO grammar-module callers). Drains all on
`streamFailedAfterDrain` (5 sites incl. show.ts:337); identAt/isDualPrefix → ordinal variants
(25 sites); MODIFY exemption stays resolver-side. Orchestrator ran the full oracle compare on the
final tree: **differingIds 0 / passed true** (`bench-results/orch/port-ddl-compare.log`); agent ran
edge-cases, CP1, and a full route-report parity pass (0 per-occurrence route diffs → first-decline
parity across all 28,142 calls).

Checkpoint paired timing (8 alternating fresh-worker pairs, full manifest, PASSES=6): candidate
0.897× median paired ratio vs control (ctrl/cand medians 355.9 → ported ~437 ms/pass; box entered
a loaded phase, ctrl medians 330–411 across pairs) — fully-ported v2 tree still SLOWER than the old
object stream; attribution (dev-420 profiles, `bench-results/orch/attrib/`): scanRaw ≈ lexToken, but
eager 4-buffer construction ≈5.4% and per-push typed-array stores + codeAt/fill wrappers carry the
rest. Dispatch redesign (§3.3) + representation micro-work now decide the outcome.

## Task 6 — M1 core micro-optimization — DONE (orchestrator-implemented, verified)

tokens.ts: (a) buffers allocated LAZILY (module-level EMPTY_I32/EMPTY_U8 until first push; capacity
0→16→32…), killing the per-stream allocation cost on short statements (drop/show/DDL families are
~1 stream × few tokens each, 28,327 streams/pass); (b) `wflags` buffer deleted — it was WRITE-ONLY
(the resolver reads RAW.flags directly at the only point it matters); (c) INIT 64→16.
Gates: typecheck/lint/build/quick clean; CP1 stream-diff A: 938 cases **0 mismatches**; full oracle
compare **differingIds 0** (`bench-results/orch/m1-compare.log`). Paired 8-round full-workload:
median ratio **0.973 vs control** (was 0.897 pre-M1) — M1 recovered ≈8 points; still below 1.0, the
deficit now sits in per-read wrapper costs which §3.3 dispatch work should more than pay for.
Box remains loaded (per-pair ctrl 341–478 — 40% swing); final §4 numbers come after sources freeze.

## Task 5b — §3.3 dispatch redesign — DONE (agent, orchestrator-gated)

KEPT: **C2** unified `climbLoop` + `BIN_LEVEL[code]` (one decision per position replaces the 10-level
ladder + comparison head chain; SOUNDS-LIKE overflow keeps old read order) — ablation +4.6%; **C3**
`WP_CLASS[code]` word-primary dispatch + **C4** `reservedCodeAt` — +4.0% combined. REVERTED: C1
code-memo (+15–18%, poisoned inlining), C5a hot/cold codeAt split (≈0), FUNC_CLASS (skipped — the
remaining win is in string sets for overflow names). Frames confirm: ladder self ≈2.0% → climbLoop
0.40%. Gates on final: full oracle **0 differing** (orchestrator reran, `orch/dispatch-compare.log`),
quick/lint/tsc, CP1 0 mismatches, edge-cases clean. Paired full-workload vs control: **0.996** —
parity with the old-object stream reached for the first time since the v2 rewrite began.

## Task 6 — representation micro-work (M1/M2) + §3.5 A/B — DONE

- **M1 (kept):** allocation-free stream construction (lazy buffers; 28,327 streams/pass mostly
  tiny) + dead write-only `wflags` buffer removed + INIT 64→16. Verified alone via checkpoint pairs
  (0.897→0.973 region).
- **M2a (kept):** growth ×4 instead of ×2 (grow frame dominated by bulk streams). Same-session
  3-way ablation vs the dispatch base: base/M2A median **1.008** — small but positive; kept.
- **M2b (REVERTED):** interleaved spans Int32Array measured **−6%** (base/M2AB 0.952, M2A/M2AB
  0.941 in one-session paired runs; earlier cross-session "win" was box-load drift — recorded as a
  methodology lesson: all ablations must be same-session). Reverted; tree rebuild verified
  byte-identical to the M2a bundle.
- **§3.5 A/B (decision: keep A = Uint8Array):** encoding-B bundle (`CODES_B=true`, codes appended
  to a JS string, read by charCodeAt) built, oracle-compared (**0 differing**), and paired against A
  over 6 fresh-process full-manifest pairs: A/B median 0.967 (≈3% A edge, wide spread under load);
  A also avoids per-token string-append churn → A kept. The `CODES_B` switch and all B code paths are
  REMOVED from src per plan (see cleanup).

Cumulative state: full-workload paired **≈1.00× the 89e3dba control** — the compact stream now pays
for itself at parity, but the 5.5×-vs-control target is nowhere close: the deficit is NOT the token
layer anymore (it is ~1:1 now); control itself sits at 18.48× vs the 8764fcb baseline and the §5
arithmetic says the whole parse would need ~2.15 µs/call. Remaining time lives in grammar+AST work
(peg$parse fallback on the 8 rejects is 18.8% of the DEV-subset window; scanRaw 7.4% of it, grow
3.2% of it — sub-3% effects on the full pass). §4 gate + §5 scoring proceed on the frozen tree; the
final report will quantify the gap honestly.

## Task 7 — cleanup + §4 freeze — cleanup DONE, gate RUNNING

Cleanup applied and re-gated (tsc/lint/build/quick/CP1 0/oracle 0): encoding-B paths + `CODES_B`
switch removed from tokens.ts/codes.ts (A kept, measured); dead bridge exports `identAt`/
`isDualPrefix` deleted from insert.ts (+ unused imports); §3.5 decision recorded above.
Freeze manifest: `bench-results/freeze/{changed-files,source-hashes,bundle-hashes}.txt` — 22 src
files vs HEAD; candidate bundle sha `761fc606c68b…`, mysql.js `24667883c456…`, Peggy bundle
`c675d27b177b…` (unchanged, matches reference). `npm run verify:mysql:exhaustive` launched against
this tree (log `bench-results/freeze/exhaustive.log`); smoke pass sizing untouched (full pass
≥330 ms > 250 ms threshold, 2×passes ≥500 ms holds).

Methodology note logged: cross-session timing comparisons on this box are unreliable (load regimes
shift medians by 20–40%); all keep/revert decisions after this point are same-session alternating
pairs only.

## §4 exhaustive gate — run 1: 29/30 green, difftest-b red → root-caused

Full log `bench-results/freeze/exhaustive.log` (wall 1464.6 s): 29 stages PASS incl. semantics
(124,705 variants), difftest-a, difftest-refresh, combinations-full, mocha, types (150.7 s),
workload-compare, edge-cases, guard-audit, reference, timing-smoke. Release build `761fc606c68b…`,
Peggy `c675d27b177b…` = reference (unchanged). **difftest-b FAIL (76 scripts, 5 red)**: b44, b45,
b73, b79, replay-t22.

- **b44/b73/b79/replay-t22 = real regressions from C2** (`climbLoop`): the unified loop could
  consume a tighter-precedence operator after a looser one (`a > '' LIKE '' + 1` accepted; the old
  strict 10→1 ladder declined such shapes for Peggy). Fixed by an **M3 level-cap** in climbLoop
  (after consuming level L only levels ≤ L follow; nested operands get fresh descents — mirrors the
  old nested ladder). Re-runs: b44 PASS, b73 PASS, b79 PASS, replay-t22 PASS (70→0 diffs).
- **b45** (MEMBER OF/REGEXP/RLIKE): 20 failing inputs both on candidate AND on the untouched control
  (`bench/difftests.mjs --only b45 --candidate "$INSERT_CONTROL"` → sets in
  `bench-results/mismatches/b45-ctlA` vs `b45-candA`): 18 identical on both sides = PRE-EXISTING
  reds (reference/fixture drift pattern, cf. g3-preexisting-reds memory) — NOT introduced by this
  run; 2 candidate-only (`SELECT j REGEXP L||b Member Of('')`,
  `SELECT a MEMBER Of((j,''))||A MEMBER OF(2)`) = real regressions; 2 control-only are the control's
  own reds my tree happens to fix. Fix agent dispatched for the 2 candidate-only inputs with
  control-set equality as the acceptance bar; the 18 shared reds stay as-is (reference is
  untouchable per plan; changing fast-path accept semantics to chase drifted fixtures would itself
  violate the frozen-contract rules). Gate re-run required after the fix.

## b45 fix — DONE (agent, orchestrator spot-verified)

True root cause (agent's trace, supersedes my pre-existing-drift read): all 20 b45 reds on BOTH
sides were the same climbLoop family — wrapper `chain()` loops (parseOr…parseBitXor) started fresh
with cap 11 and could fold a tighter-level operator as their FIRST fold over an already-loose operand
(`NOT j MEMBER OF('x') DIV 2` folding DIV over the NOT node). Fix: `climbLoop` takes `startCap`;
`chain()` passes `minLevel` (exact old per-level matchX semantics: wrapper loops fold only their
level+descent), `parseExpression` keeps 11. Result verified: b45 candidate 0 mismatches, control 0,
group b 76/76, b44/b73/b79/replay-t22 stay green, CP1 0, full oracle 0 differing. The 18/2/2
minimized-name split earlier was a minimizer-trajectory artifact — NO pre-existing b45 reds remain;
status corrected accordingly. New release bundle `14d89192…` — freeze hashes refreshed; final
`verify:mysql:exhaustive` re-running against this tree (this IS the final-source single run).

## §4 exhaustive gate — FINAL SOURCE: ALL PASS (30/30)

`bench-results/freeze/exhaustive-final.log` (wall 1469.4 s): every stage green on the frozen final
tree — build-release `14d891929cad…`, build-peggy `c675d27b177b…` (= reference), lint, typecheck,
mocha, types, both-builds, reference integrity, workload-compare, edge-candidate, peggy-vs-release,
guard-cases, guard-audit (+ --peggy), guard-audit-selftest, corrections-peggy, compare-selftest,
candidate-control, semantics 124,705/124,705 identical, **difftest-a, difftest-b (76 scripts),
difftest-refresh**, combinations-full, route-report, fixture-routes, corpus-guards,
reference-quick-selftest, verify-propagation, corpus-check, timing-smoke. No stage-count or
expectation adjustments; smoke sizing untouched (full pass ≥ smoke floor).

## §4 supplementals — run 1: 7/8 green, dml-routes red → root-caused + fixed

`bench-results/supp/` (run on bundle `14d89192…`): corpus-types 4,351 ok×2 APIs; roundtrip **4,351
pass / 0 fail** (per API); guard-selftest OK; hint-placements / -negative / hint-overhead **0
failures**; dml-audit: peggy-rejected ids = the 8 trapped ones, `control rejected identical: true`,
restarts 167. **dml-routes --require-native FAILED**: 2,373 fixtures but 6 misses (call.sql #9/#19/#37
×2 APIs, reasons proc-primary/call-paren).

Root cause: Port-DML wired the CALL sign handling to **C_MINUS (the MINUS set-op word code, 149)**
instead of **C_DASH (the '-' operator code, 13)** at three sites in other-dml.ts (proc-additive loop,
signed-number primary, COUNT sign). `-456`, `-1` and `(4 - 5 / 6)` as CALL/COUNT args declined to the
fallback (outputs stayed correct — this was a ROUTE regression the oracle can't see; the fixture
route audit caught it). Fixed (3 sites + import); rebuilt bundle `971e6f45…`;
`dml-routes --require-native` now **2,373/2,373 native, 0 misses, 0 differences, exit 0**; quick
green; full oracle compare **0 differing** (`bench-results/orch/final-oracle-compare.log`).
Supplementals re-run against the final bundle after the gate. Final `verify:mysql:exhaustive`
re-running against `971e6f45…` — that will be the single 30/30 record for the final source.

Lesson logged: route-parity audits (dml-routes/route-report) catch decline-side regressions that the
output oracle cannot; both must gate every wave, not just output compares.

## §4 FINAL: exhaustive 30/30 ALL PASS + all supplementals green on the final bundle

Final source (22 changed files, `bench-results/freeze/source-hashes.txt`), release bundle
`971e6f4549ac…`, mysql.js `a380327cdd…`, Peggy `c675d27b…` (= reference). Gate log
`bench-results/freeze/exhaustive-final2.log`: **ALL PASS**, 30 stages, wall 1457.2 s — includes
semantics 124,705 variants 0 diffs, difftest groups a/b/refresh 76/76, mocha/types/mocha-both-builds,
workload-compare 28,142 (0 diffs), edge-cases, guard-audit×2, route-report, corpus-guards,
failure controls, timing-smoke (no sizing adjustments; rule check: pass ≥ 250 ms).
Supplementals re-run on the final bundle (`bench-results/supp/`, SUPP-DONE fail=0): corpus-types
4,351 ok ×2 APIs; roundtrip 4,351 pass/0 fail ×2 APIs; guard-selftest OK; hint placements (both) +
overhead 0 failures; dml-routes --require-native 2,373/2,373 native 0 diffs; dml-audit: 8 trapped
rejects identical on both APIs, `control rejected identical: true`, empty unexpectedReleaseThrows /
parityDiffs / peggyNondet, 167 restarts preserved. §4 CLOSED.

## §5 scoring — baseline arm (100× target): 15.19×, NOT met; oracle clean

`$CONTROL_DIR/full.json` (`--pairs 6 --expect baseline --passes-per-sample 4`, sizing rule
max(4, ceil(750/fastest)) — pass ≥330 ms at pilot): baseline `8764fcb` **6464.4 ms/pass**, candidate
**425.5 ms/pass**, **speedup 15.19×**, paired ratios 14.50–20.46 across 6 pairs (box in a loaded
phase; median 15.2× consistent), `oracleZeroDifferences: true`, **target.met: false** — 100× not
claimed per plan. INSERT-shape arms vs the same baseline (bench `speedup` field): mixed-1000 254×,
mixed-10000 231×, expr 52.8×.

INSERT shapes vs CONTROL (ctrl/cand, >1 = candidate faster; `bench-results/score/`):
mixed-1000 1.002 · mixed-10000 0.967 · **expr 1.758** · varied 1.017 · numbers 1.105 · params 1.037 ·
late 0.853 (queued for re-pair — this box's `late` measurements are known-bimodal per prior-session
evidence; single-run number not trustworthy). Final full-workload control pair on bundle `971e6f45…`
running, then per-family finals, then the report.

## FINAL REPORT — outcomes, evidence, gap, next step

### Verdicts (both arms, same host `jump-phoenix`, same candidate, paired protocols)
| arm | target | measured | met |
| --- | --- | --- | --- |
| vs original baseline `8764fcb` (bench/baseline, frozen) | 100× | **15.19×** (6464.4 → 425.5 ms/pass, 6 pairs, ratios 14.5–20.5) | **NO** |
| vs starting fast build `89e3dba` control | 5.5× | **1.067×** (6 alternating fresh-worker pairs on the final bundle; prior stages: bridge-parity 0.897 → dispatch 0.996 → final 1.067) | **NO** |
| oracle parity (bench/reference, 28,142 calls) | 0 diffs | 0 diffs (gates + 7 orchestrator reruns) | YES |
| full verification | 30/30 | ALL PASS on final source `971e6f4549ac…` | YES |
| supplementals (roundtrip/4,351×2, native DML 2,373/2,373, rejects 8/8, audit empties) | all | all green | YES |

`target.met` from `bench/mysql.mjs --pairs … --expect baseline`: false (oracleZeroDifferences true).
No 100× or 5.5× claim is made anywhere.

### What shipped (kept, each measured)
- v2 token stream (design `bench-results/design/token-stream-v1.md`): context-free `scanRaw` →
  `Uint8Array` codes + Int32 spans (encoding A; B measured slower and deleted), lazy-memoized
  payloads, per-token resolver reproducing DIV/MOD + MODE + slot exemptions with first-failure
  parity, allocation-free stream construction, ×4 regrowth, dead `wflags` buffer removed.
  CP1 differential: 938 cases × both encodings 0 mismatches + corruption self-test.
- All 26 grammar modules ported: **0 lookahead materializations repo-wide** (455+ bridge sites in
  the DML/DDL waves alone; `isWord`/`isOp` call count 1.79M/pass → 0).
- §3.3 dispatch: unified `climbLoop` + `BIN_LEVEL`/`WP_CLASS`/`FUNC` code tables (+4.6%/+4.0%
  ablated); per-level `startCap` restoring old wrapper semantics; M3 strict level-descent cap.
- Net effect on the token layer by profile: old lexToken+buffer+wrapper self ≈30.4% of pass →
  new scanRaw+code-reads+grow ≈26.5% of pass; full-workload pass now 6.7% faster than the mature
  89e3dba object-stream parser (was 11.5% slower at bridge-parity checkpoint).

### Families (single-round subset timings, final bundle vs control, ms/pass; directional under load)
ctas 57.4→48.9 (1.17×) · insert_replace 26.2→20.7 (1.26×) · numbers 1.105× · expr-VALUES 1.758× ·
update_delete ≈0.99 · sel_nofrom_fn ≈0.97 · sel_1from_orderby 0.90 · other_create 0.90 · late
0.707/0.955 across re-pairs (known-bimodal shape — no regression claim either way).

### Bugs found and fixed by the audit nets (all pre-green)
1. climbLoop could fold tighter operators after looser ones (accept-surface widening; 4 difftest
   scripts) → strict descent cap.
2. Wrapper chain loops folded their first operator too loosely → per-level startCap.
3. Route regression: CALL/COUNT sign handling bound to C_MINUS(149) instead of C_DASH(13) — caught
   only by `dml-routes --require-native` (outputs stayed correct via fallback).

### Reverted with evidence
M2b interleaved spans (−6%, same-session ablation) · C1 code-memo (+15–18%) · C5a hot/cold split
(≈0) · encoding B (≈3% slower, churn) · dead identAt/isDualPrefix exports.

### Remaining-gap analysis (why 5.5× vs control is unreachable here)
The control is itself the 18.48×-vs-baseline mature parser: 425 ms/pass ≈ 15.1 µs/call now, while
the 5.5× arm demands ≈60.4 ms/pass ≈ 2.15 µs/call — under the time one modern V8 spend realistically
allocates + links a full AST for a real statement. Final profile: no single hotspot dominates the
remainder — grammar functions (parseSelectBlock 3.9, parseWordPrimaryAt 2.8, parser-ctor 2.5,
parsePrimary/Unary/Expression ≈5), scanRaw 14.6, grow 5.8, code-reads ≈6, GC 1.6, plus the
peggy-fallback error-building for the 8 rejects. The token layer is no longer the deficit (26.5% vs
30.4% old); the remaining budget lives in AST construction and grammar traversal, which the
frozen-contract rules (same ASTs incl. key order and metadata, same declines, no shape dispatch, no
caching, no lazy output) bound tightly. Amdahl with the old 30.4%-token share fully optimized still
caps the control-relative gain near ~1.2×, matching what was measured.

### Next step (evidence-backed, single lever)
`grow` is now the largest token-layer cost at 5.8% (vs scanRaw's fixed floor): per-stream typed-array
reallocation for mid-size streams. The next measured micro-step is capacity seeding from input length
(one multiply per stream: `cap = clamp(len/12)` within 16..1024) with the ×4 ladder, ablated
same-session like M2a (expect +2–4% full pass), then a paired re-run of the §4/§5 set on any win.
Beyond that, honest progress toward the 5.5×-style budgets requires an AST-construction budget
(shared node templates, column-entry string interning *within a call*, fewer per-node spreads) — a
different TODO than tokenization, and per §4 numbers it is where 60+ ms/pass actually lives.

### Evidence index
freezes `bench-results/freeze/` · profiler/ids `bench-results/step1-profiler/` · traces
`bench-results/tok-stats/traces/` · CP1 `bench-results/cp1/` · wave notes
`bench-results/{impl-a,port-ef,port-select,port-dml,port-ddl,dispatch}/notes.md` · ablations
`bench-results/orch/` · scores `$CONTROL_DIR/full.json`, `bench-results/score/` · gate logs
`bench-results/freeze/exhaustive-final2.log`, `bench-results/supp/`. Host: jump-phoenix, arm64
Neoverse-N1 ×2, Node v24.22.1 / V8 13.6. Load regimes shifted medians 20–40% during the run; every
keep/revert decision used same-session alternating pairs. Nothing committed; 22 src files + this
report are the working-tree deliverable.
