# TODO_STATUS — MySQL astify: token-buffer reuse and scan-once layers

Run date: 2026-12-31. Branch `fast-parser`, starting revision `2d891ea` (src identical to
`a7c1b27`). Orchestrated per user instruction: implementation/verification work runs through
haiku subagents with orchestrator review; status recorded step by step.

## Environment

- Host: 2 logical CPUs, 11.6 GiB RAM, Node v24.22.1 (NOTE: scratch evidence in TODO.md was
  collected on Node 24.24.0; this host must re-measure everything).
- Known property of this box (prior-session memory): per-build code-layout noise floor is
  ±2–3%; paired ratios can be 5/5 consistent and still be layout. Protocol therefore requires
  a same-file floor arm and ≥6 alternating pairs, and ablation = rebuild without the change.
- `git` is read-only here (AGENTS.md): nothing is committed; all work stays in the working tree.

## Step 1 — freeze the starting parser (DONE)

Ran the TODO step-1 procedure through a subagent. Results:

- Reused existing validated corpus export `CORPUS=bench-results/control-3705605.Dn469v/test`.
  `node bench/manifest.mjs verify` reports identity
  `114df6c9b65200626d2c30c314cd19617b5d633aff292f719d3849a7d44feaa7`, 688 files, 28,142 input
  calls, 24,941 distinct — exactly the required values.
- Built once from working-tree src (== `a7c1b27`): `npm run build:mysql`,
  `npm run build:mysql:peggy` (peggy-build-check OK, no fast markers),
  `npm run generate:guards:mysql`. Only pre-existing warnings (rollup circular deps,
  ts-auto-guard `source.toString` note).
- Control snapshot: `bench-results/control-a7c1b27.5a1Vei/` with `mysql.js`, `mysql.mjs`,
  `src/`, `routes/` (route-report.json, subsets.json, instrumented.mjs), `families.json`.
  - sha256 `mysql.mjs` = `971e6f4549acae79bc8e2a56ef5ced8613a9fbba1b628139fccbd8aa7cb4b9cb`
  - sha256 `mysql.js`  = `a380327cdd362697da2e0a0336ebe2cbddcaf662424ee5855873c221d0345cc7`
- route-report on the control: 28,142 calls → ast-only 15,133, full 13,001, peggy 8,
  exceptions 0 → **28,134 native accepts**, 167 restarts; encoded outcomes match the
  uninstrumented release for every call.
- dml-subsets families: select 15,304, create 3,377, drop 2,626, insert 2,447, show 1,427,
  delete 897, update 786, set 384, use 395, transaction 273, alter 142, replace 57,
  optimize 13, desc 6, rejected 8. dml 19,491 / ddl 8,651.
- `node bench/verify.mjs --level exhaustive --plan`: 30 stages, dependency check passed.
- Env file for all later shells: `bench-results/control-a7c1b27.env` (CONTROL_DIR, CORPUS,
  BENCH_CORPUS_DIR, INSERT_CONTROL, HINT_BASE, HINT_BASE_SRC).
- `bench/lexer-check.mjs` exists (added at `ab5738c`); its hooks patch
  `TokenStream.prototype.grow`/`.push` — those methods must stay on the prototype.

Other controls available on this host for scoring comparisons: committed baseline
(`--expect baseline` sidecar), `bench-results/control-89e3dba.YqsRZW/` from the prior run.

## Decisions (orchestrator)

- D1: Reuse `control-a7c1b27.5a1Vei` as the frozen control; hashes recorded above.
- D2: Order of work follows TODO §2: L1+L2 (pool reuse + bounded retention) first — it is the
  only layer the scratch evidence showed consistently ahead (1.120×/1.064×) — then L3 (decode
  once), L4 (offsets for user text), L5 (remaining allocations). Each layer is measured alone on
  top of the accepted predecessor; a layer that loses is reverted and the next is retried on the
  last accepted state.
- D3: Pool design = positional LIFO lease stack. `beginPoolScope()`/`endPoolScope(mark)` at the
  synchronous public entries (`tryFast`, `astOnly`), save cursor at entry, restore in `finally`.
  A new stream leases `pool[cursor++]` while cursor < POOL_SETS; when the pool is busy it gets
  ordinary lazy independent storage (current behavior); growing past the pooled capacity
  allocates temporary geometric arrays owned by the stream (pool slot arrays are never enlarged),
  discarded at release. This keeps nested/reentrant entries and WITH-seed live streams safe:
  a slot is recyclable only after every entry that leased above it has returned.
- D4: Timing protocol on this box: pilot ms/pass → PASSES=max(4, ceil(750/ms)); ≥6 alternating
  fresh-process pairs per arm; include a same-file floor arm; report per-sample medians and
  spread, not pooled means. A/B arms per TODO: control, reuse-only, each layer alone, final
  combination, leave-one-out for the combination.

## Measurements taken before implementation

- Pilot (control bundle, worker mode, warmup 3 / samples 3 / passes 4): ms/pass = 812.8, 448.8,
  374.7 (warm-up), then samples 355.5 / 328.8 / 319.3 → ~320 ms/pass steady. Reference totals
  per pass verified: ok 28,134, rejected 8.
- PASSES for all later runs = max(4, ceil(750/319.3)) = **4** (TODO §3 formula). One worker
  process ≈ 7 s wall, so a 6-pair 2-bundle A/B arm-set ≈ 1.5 min.
- `node --import tsx bench/lexer-check.mjs` on unmodified src:
  `{"fixtures":4351,"native":{"astOnly":3726,"parse":3726},"growth":{"control":5003,"candidate":5003}}`
  — matches the TODO's scratch reference (5,003 growth calls / 4,351 fixtures / 3,726 native).
- Paired A/B harness written at `bench-results/l12/ab.mjs`: alternating fresh processes
  (`mysql.mjs --worker --timed --expect reference`), rotation per pair, reports per-pair medians,
  ratios vs first bundle, spread. Untimed `--expect reference` totals also catch wrong outputs.

## Step 2 — L1+L2: reuse token buffers with bounded retention

**KEPT.** Implementation by a haiku subagent per design D3 in `src/mysql-fast/tokens.ts`
(+86/−12) and `src/mysql-fast.ts` (wraps `tryFast` + `astOnly` bodies with
`beginPoolScope`/`endPoolScope` in `finally`; +37/−27). Orchestrator reviewed both diffs.
- Pool: `POOL_SETS = 2`, `POOL_CAPACITY = 128`. Constructor leases slot `poolCursor++` while the
  scope has capacity (lazy slot arrays, never zeroed — stale slots are unobservable because every
  read is guarded by `index < count` and `push` writes before publishing); pool busy → today's
  spill path verbatim (EMPTY shared arrays, capacity 0, lazy geometric buffers); grow() detaches a
  pooled stream by replacing its arrays, so the slot keeps its 128-length buffers.
- Correctness gates (all pass): `typecheck:src`, `build:mysql`,
  `lexer-check` = `{"fixtures":4351,"native":{"astOnly":3726,"parse":3726},"growth":{"control":5003,"candidate":14}}`
  including retained-AST, caller-mutation, nested-interrupt and post-exception probes.
- Pool stats over the 4,351-fixture replay: leases 4,422, spills 9 (99.8% covered by 2 slots),
  grows 14 (matches lexer-check candidate growth), detachedGrows 1, peakCursor 2 — confirms two
  live streams exist concurrently (the WITH-seed/fallback routes), validating the two-slot design.

### Timing (fresh-process alternating pairs, `bench-results/l12/ab.mjs`, PASSES=4, samples=3)

Same-file floor arm (identical `971e6f45…` bytes under two paths), 6 pairs:
per-pair ratios 0.981–1.045, median 0.995 — box noise floor ≈ ±3%.

| Arm (vs a7c1b27 control, same 6-pair session) | bundle sha | median ms/pass | median per-pair ratio | pair range |
| --- | --- | ---: | ---: | --- |
| pooled 128 (kept candidate) | `81e02884…` | 301.7 | **1.087×** | 1.067–1.159 (6/6 > floor) |
| pooled 32 | `c45087c1…` | 312.0 | 1.073× | 1.045–1.115 |
| pooled 512 | `b851db6c…` | 302.4 | 1.126× | 1.041–1.133 |
| fresh equal-sized (no reuse) | `5a66b285…` | 377.1 | **0.887×** | 0.846–0.906 (6/6 < 1) |

Raw data: `bench-results/l12/l1-arms.json`, `l1-sizing.json`.
- 128 vs 512 are indistinguishable head-to-head (3/6 pairs each way; |Δ| ≤ 1.1%); 32 is slightly
  behind. Decision D5: keep **128** (smallest retained storage that wins; matches scratch evidence).
- The fresh-equal-sized arm's consistent ~0.89× shows the gain is REUSE, not sizing: construction
  would otherwise pay 3 typed-array allocations × 128 per stream every statement.
- INSERT mixed/10000 rows `--vs-control`: improvement 1.00034 — neutral (direct cursor path
  unaffected, as expected: bulk INSERT makes few streams).
- Decision D6: strip the temporary `poolStats` counters + `pooled` field before final
  measurement/verification (kept during iteration for diagnostics; production tree gets no
  instrumentation). Re-measure the clean build after stripping.

### L1 clean rebuild (instrumentation stripped, D6 executed)

- `poolStats` + `pooled` field removed from `tokens.ts` (verified by grep, orchestrator too);
  pool logic + comments remain. Typecheck/build clean.
- `lexer-check` after strip: `{"fixtures":4351,"native":{"astOnly":3726,"parse":3726},"growth":{"control":5003,"candidate":14}}` — unchanged.
- Final L1 bundle sha256 `6e163a05537166fa…` (saved as `bench-results/l12/mysql-l1-clean.mjs`).
- 6-pair A/B vs control: median per-pair ratio **1.096×**, pairs [1.102, 1.021, 1.096, 1.081,
  1.096, 1.110], median ms/pass 301.5 vs control 328.8. Second same-file floor arm (3 pairs):
  0.964–1.030. Five of six pairs ≥1.08 and the sixth (1.021) is inside the floor band → kept.
  Raw: `bench-results/l12/l1-clean.json`, `floor2.json`.

## Step 2 — L3: decode each scanned value once

Design (variant "retain existing results by ordinal", TODO §2.3 first step): `scanRaw` already
fully decodes string/dq/qident values, number parts and variable scans, then throws them away;
`valueAt`/`partsAt`/`varAt` rescan on demand (scratch counts: 2,099/2,101 numbers, 1,097/1,190
quoted, 316/318 variables get second scans). Extend `RawOut` with `value/parts/var`, have scanRaw
publish them (nulling first), and `fillOne` seed the stream's ordinal caches. This removes the
second scan with zero new work; the "validate spans only" alternative only helps unread literals,
which the same counts show are rare — will be tried only if this variant loses.
Implementation + measurement dispatched to haiku subagent (edits `scanner.ts` + `tokens.ts`
only; gates: typecheck, build, lexer-check parity, 6-pair A/B vs `mysql-l1-clean.mjs`, INSERT
numbers/expr shape checks).

### L3 verdict: REVERTED

Implementation (haiku agent, verified by orchestrator diff review) was exactly as designed
(RawOut retains value/parts/var; fillOne seeds caches; `VarScan` moved to scanner.ts). Gates
passed: typecheck, build, lexer-check full parity, growth still 14. Bundle `79f71de2…`.

- Timing L3-on-L1 vs L1 (`l3-vs-l1.json`, 6 pairs): per-pair ratios
  [0.987, 0.983, 0.979, 1.022, 1.006, 1.008], median 1.006, ratio-of-medians 0.995 — straddles 1,
  entirely inside the box's ±2–3% floor. No gain above noise.
- Stack vs a7c1b27 control on INSERT shapes (whole L1+L2+L3 stack): numbers 0.995 (neutral),
  expr 1.189 (carried by L1; direct-cursor VALUES row loop rescans via its own scanNumber calls,
  untouched by L3).
- Variant (b) "validate spans only, decode on demand" SKIPPED with reason (D8): the TODO's own
  tok-stats counts show the decode-once accessors re-scan 2,099/2,101 numbers, 1,097/1,190 quoted
  and 316/318 variables — i.e. ≥92% of scanned literals ARE read, so span-only scanning could
  only save decodes of the rare unread remainder while adding a second pass for the common read
  case. Variant (a) already removed that second pass entirely and measured flat.
- Reverted via `bench-results/l12/l1-{scanner,tokens}.ts` backups; rebuilt tree reproduces the
  clean-L1 sha `6e163a05…` exactly and lexer-check output (growth 14). Production tree = L1 only.

### L3/L4/L5 recon (done while L1 ran)

- L3 confirmed at source level: `scanRaw` fully decodes C_STR/C_DQ (scanQuoted), C_QIDENT
  (scanQuotedIdent — the value is even required for the empty-name decline), C_NUM (scanNumber
  builds the parts strings), C_VAR (scanVariable builds name+members array), then discards;
  `valueAt`/`partsAt`/`varAt` rescan on demand. Retaining scan-time results by ordinal adds no
  new work — pure subtraction of the second scan. Span-only variant (decode-on-demand) additionally
  saves decodes of never-read ordinals.
- C_HEX/C_BIT already span-only (no second scan; valueAt slices).
- L5 note: each `new TokenStream` still allocates 5 JS cache arrays (uppers/values/nums/vars/toks)
  + the stream object; the L1 pool covers only the 3 typed arrays. Pooling/clearing the JS caches
  is exactly layer 5's "one reused payload array" experiment.

## Step 2 — L4: use offsets for user text

Recon (tok-stats `counts.json`, dynamic full-corpus counts on the a7c1b27 control): 373,907
tokens lexed per pass; `alloc === lexed`, `neverRead = 0` — the unported `isWord`/`isOp` bridge
still materializes every token (895,843 isWord + 898,041 isOp calls; `upper` read 2.39M, `kind`
2.89M). D9 (scope decision): offset word tests therefore only save allocations on ordinals that
decline before materializing and on ported paths (`reservedCodeAt` C_WORD fallback,
`resolveDivMod` D/M prefixes, `slotForNext` SET scopes, charset-introducer and function-name
predicates). A full bridge port is the only attack on the 374K materializations, but the TODO's
own scratch table measured dispatch/word-test variants BEHIND reuse alone (1.102/1.051,
1.107/1.050 vs 1.120/1.064) and the whole token layer is capped at 1.36× even if free. L4 is
implemented contained: in-place `wordIsAt`/`wordIsAnyAt` helpers with exact non-ASCII fallback
through `upperAt` (covers exotic length-changing folds like `ﬁ`→`IF`, `ı`→`I`), a reservedness
bucket table built at module load from the existing `RESERVED_WORDS`/`RESERVED_SET` sets (no
`codes.ts` regeneration — all 256 codes stay occupied; generic words keep one code), per-ordinal
reservedness memo, conversions at the §2.4-named predicate sites only. Measured vs L1; expected
tie; reverted unless it clears the ±3% floor.

Status: implementation dispatched (haiku).

### L4 verdict: REVERTED (0.973×, consistent)

Implementation (haiku agent) was thorough and output-exact — reviewed via its gates: typecheck,
lexer-check (4,351 fixtures parity, growth 14), word-sync-check (RESERVED_SET==RESERVED_WORDS,
264; OPERAND/SET_SCOPES spellings all dedicated; testers ASCII-only inputs), 20,029-case exotic
fuzz (ı→I, ſ→S, ﬁ→IF, ß→SS, Ŀ embedded in real statements; bundle-level AND src-level tryFast
parity; 0 mismatches), dml-routes counts identical (`l4-dml.json`), quick suite behavioral checks.
Timing vs L1 (`l4-vs-l1.json`, 6 pairs): per-pair [0.949, 0.976, 0.988, 0.973, 0.958, 0.971],
median 0.973 — 6/6 below 1, a consistent ~2.7% LOSS. Matches the TODO scratch table (offset word
tests ≈ net negative vs reuse alone). REVERTED (D10): `tokens/functions/expressions/other-dml.ts`
restored (files now byte-equal to L1-state/HEAD except tokens from `l1-tokens.ts` backup).
Lesson for §2.4 economics: the bridge materializes every token (neverRead=0), so allocation-free
word tests still pay the token object + upper string via `materialize`; and the in-place scans add
work on the hit path. L4's fuzz/sync scripts are retained for any future word-dispatch work.

### L1 anchor restoration (D11, part of D10 execution)

The L4 run revealed `difftest/peggy-recover.mts` greps the built bundle for the 2-space-indented
astOnly Peggy tail; the L1 try/finally wrap had re-indented it to 4 spaces (needle 0 hits).
`astOnly` was restructured: fast path extracted to `astOnlyFast` (owns the pool scope, returns an
`ASTONLY_PEGGY` sentinel), leaving the two anchor lines at `astOnly`'s top level verbatim. Side
benefit: the pool scope now releases before the Peggy fallback runs. Rebuilt base: typecheck clean,
needle count 1, lexer-check unchanged (growth 14). New base bundle sha256
`7cca5a9619ddfb5443560002a9cc1a99a04cbde6d47eaa6c04182ab014ba3d9e`
(= `bench-results/l12/mysql-l1b.mjs`; src snapshots `l1b-tokens.ts`, `l1b-mysql-fast.ts`).
NOTE for §4: memory `g3-preexisting-reds` lists peggy-recover among pre-existing reds of the OLD
control era; after D11 the needle anchor is restored, so a fresh control run of that difftest
should show whether any non-indentation cause remains.

## Step 2 — L5: reduce remaining allocations

Scope (D12): pool the five per-stream JS cache arrays (`uppers/values/nums/vars/toks`) with the
leased slot set and empty them at `endPoolScope` (release drops all references — payload objects,
bridge tokens, discarded suffixes — so a recycled slot cannot pin a previous statement's
strings/AST; spill branch keeps fresh-array construction). Plus §2.5's targeted item: replace
unnecessary `at()` materialization in select.ts `parseItemAssign` with indexed reads. SKIPPED:
the "one typed union payload array" arm — the scratch table measured that combo WORST of all
(1.059/1.040 vs reuse 1.120/1.064), and re-counting bridge calls is covered by the existing
tok-stats dynamic inventory (isWord 895,843 / isOp 898,041 / alloc 373,907 per pass) plus the
fresh CPU profile to be saved in §4 for the next workstream.

Gates required from the agent: typecheck, build, lexer-check (incl. caller-mutation +
nested-interrupt probes), test:mysql:quick, dml-routes --require-native, a retention probe
(50× 50k-row INSERT then 50k tiny SELECTs, heapUsed/rss vs L1b baseline with --expose-gc), and a
6-pair A/B vs `mysql-l1b.mjs`.

Status: in progress.

### L5 verdict: REVERTED (ablation-attributed)

Combo bundle `420589df…` measured 0.978× vs L1b (5/6 pairs slow). Two-arm ablation
(`l5-P.json`, `l5-S.json`, 6 pairs each, base = `mysql-l1b.mjs`):
- **Arm P** (pooling the five JS cache arrays with the slot + emptying at release): **0.934×
  median per-pair, 5/6 pairs ≈ −6.6%** — consistent real regression beyond the floor. Root cause
  is not visible from the corpus (lexer-check growth still 14, outputs identical); plausible
  mechanism is V8 array-state churn on recycled cache arrays (packed→dictionary transitions from
  mixed hole/length=0 writes vs fresh monomorphic arrays) — recorded as a limiting cost.
- **Arm S** (select.ts `parseItemAssign` single `at()`→`varAt` indexed read): **0.999×**, neutral.
  Reverted anyway (D13: keep-only-measured-improvements; the change adds an `as unknown as` cast
  for zero measured benefit, and the finalist stays minimal).
- Both arms passed lexer-check in-state; tree restored and `build/mysql.mjs` rebuilt to the exact
  base sha `7cca5a96…`.

### §3 combination state

Kept change set = **L1+L2 only** (pool reuse + bounded retention, with the D11 `astOnly` anchor
restoration). L3/L4/L5 were each implemented, gate-verified output-exact, measured independently
on top of the accepted predecessor, and removed with the numbers above; the combination matrix
therefore reduces to: finalist `7cca5a96…` vs control (`l1-clean/final-vs-a7c1b27`), same-file
floor arm (done: 0.964–1.030), reversal handled by per-pair order rotation in ab.mjs.
Per-family ranking evidence: INSERT battery (§4), dml-routes per-family counts, CPU profile;
dedicated per-family corpus timing skipped (subset-timing.mts is pinned to the old T28 control,
D14) — documented as a tooling gap for the next workstream.

## Step 4 — verify once and score

Frozen finalist: `build/mysql.mjs` sha `7cca5a96…` from working-tree src (`src/mysql-fast.ts`,
`src/mysql-fast/tokens.ts` modified vs HEAD; everything else untouched). Battery dispatched to a
finalizer subagent: `verify:mysql:exhaustive` (30 stages, background task, serial on this box),
the eight supplemental checks, `--expect baseline` 6-pair scoring (100× instrument + target.met),
6-pair comparisons vs `a7c1b27` control and vs the `89e3dba` control bundle, the INSERT battery
(mixed 1k/10k, expr, varied/numbers/params/late with raw samples), and a fresh CPU profile saved
under `bench-results/profile-final/` for the next workstream.

Results: pending.

### Anchor regression fix (D15) — finalist re-issued

The full battery on `7cca5a96…` was green on every functional gate (see "Interim battery" below)
but three stages went NEW-red — difftest-b (6 scripts), route-report, fixture-routes — all from
ONE cause introduced by D11's restructure: those scripts patch exact source text in the built
bundle (`        if (body !== RESTART) {`, `          const ast = selectAst(body)`), and the
try/finally added one indent level to the astOnly body. Output parity inside those same scripts
was clean (occurrences 28,142, ok 28,134, rejected 8, mismatches 0), i.e. instrumentation anchors,
not semantics.

Fix: HEAD's original `astOnly` function was restored VERBATIM (via `git show HEAD:…` text splice)
renamed `astOnlyBody`, and `astOnly` became a thin wrapper owning `beginPoolScope`/`endPoolScope`
around a single `return astOnlyBody(...)` — no anchor line changes indentation, and the pool scope
again spans the Peggy fallback (as pre-D11). All three anchor texts verified present exactly once
in the new bundle; typecheck, `lexer-check` (growth 14, all probes), `dml-routes --require-native`
(differences []) re-passed. New finalist bundle sha256
`81dfb948da6d2d5bed154757c76a66d65267bb9567302894e53eec2bf6527f0b`.
Lesson recorded: bench/difftest route instrumentation anchors bind to source indentation inside
`astOnly` — pool-scope or any try/finally must live OUTSIDE that body (memory updated too).

### Interim battery on 7cca5a96… (superseded by re-run on 81dfb948…, kept for the delta record)

- verify:mysql:exhaustive 30 stages: 27 PASS, 3 FAIL (all anchor-caused, see D15). Wall 1047 s.
- Supplemental: roundtrip 4,351/4,351 per API; corpus-types clean; guard-selftest OK;
  hint-placements 0 failures (5,968 pairs); hint-placements-negative 4/4 caught; dml-routes 2,373
  native (misses []); dml-audit `unexpectedReleaseThrows []`, `parityDiffs []`, `peggyNondet []`,
  trapped rejects 8 per API (reasons: unexpected-token 1, scan:string 4, date-interval 2,
  set-form 1), restarts 167; hint-overhead routes: pairs 5,970, plain/hinted native 5,930==5,930,
  new restarts 0, hint-induced 0 (TODO's literal `hint-overhead.mts "$CONTROL_DIR/routes"` form
  errors `usage: routes | timing` — modes are `routes`/`timing`; documented tooling drift).
- Scoring vs committed baseline (`--expect baseline`, 6 pairs): ratios 20.95–22.22, **median
  21.53×**, `target.met=false` (100× target; oracleZeroDifferences true); baseline 6,149 ms/pass,
  candidate 284.8 ms/pass; drift flag on 6/12 processes (box not perfectly idle; ratio spread
  ±3%).
- vs `a7c1b27` control: median per-pair **1.114×** (1.057–1.136). vs `89e3dba` control: median
  per-pair **1.136×** (1.101–1.169) — vs the 1.067× the previous ARM run reported for a7c1b27,
  the 5.5×-vs-89e3dba target remains far off; reported independently.
- INSERT battery: mixed-1000 1.0115, mixed-10000 1.0052, expr 0.9732, varied 0.9675,
  numbers 1.0076, params 1.0098, late 0.7853 (bimodal clusters [11.8,6.07,…] vs [14.2,6.04,…];
  prior-session memory documents the late-shape cluster lottery on this box — same-build floor
  spans 0.54–2.01 there).
- Profile: scanRaw 16.6% self; tokens+scanner combined **31.05%** (up from 26.5% because the
  denominator shrank); astOnlyFast wrapper itself 1.17% self.

### Final battery on the anchored finalist `81dfb948…` — ALL GREEN

- `npm run verify:mysql:exhaustive`: **30/30 stages PASS**, wall 1060 s
  (`bench-results/verify-2026-12-31T18-25-44-377Z/`). The three previously red stages
  (difftest-b, route-report, fixture-routes) pass after D15; difftest-a 216 s PASS, semantics
  121 s PASS, types 103 s PASS, guard-audit 47 s PASS, candidate-control PASS.
  Release-bundle hash asserted by the runner = `81dfb948…` (verified build == measured finalist ✓).
- Scoring vs committed baseline (`--expect baseline`, 6 pairs, `$CONTROL_DIR/full-fixed.json`):
  ratios 20.53–23.26, **median 21.51×**, `target.met = false` (100× target; targetSpeedup 100;
  oracleZeroDifferences true, differing IDs 0). Baseline median 6,130 ms/pass (sha
  `10816231…` verified), candidate 284.7 ms/pass (98,843 calls/s, 5.77 MiB/s). Drift flag 6/12
  processes (threshold 5%), box load 1.60/2.40/2.14 at start — ratios still 6/6 ≥ 20.5×.
  → 100× NOT claimed (target.met false). **Current: 21.5× vs `8764fcb` baseline.**
- vs `a7c1b27` control (`final2-vs-a7c1b27.json`): per-pair [1.082, 1.134, 1.057, 1.180, 1.121,
  1.132], **median 1.132×** (6/6 > floor-band max 1.045). The kept change's contribution.
- vs `89e3dba` control (`final2-vs-89e3dba.json`, sha `8eb99dbc…`): per-pair
  [1.167, 1.211, 1.181, 1.183, 1.069, 1.118], **median 1.181×** (ratioOfMedians 1.173). Previous
  ARM run reported 1.067× at a7c1b27 → now 1.181× on this host. **5.5× vs `89e3dba` NOT met**;
  reported independently as required.
- INSERT battery (fresh, `$CONTROL_DIR/mixed-1000/-10000/expr/varied/numbers/params/late.json`):
  mixed-1000 1.008, mixed-10000 1.005, varied 1.081, numbers 0.991, params 1.007, late 1.008
  (control sample-5 outlier 12.09 ms; candidate cluster tight ~6.1).
  **expr: 0.905 (no vs-control) / 0.888 (`--vs-control`, `bench-results/l12/expr-vs-control-final.json`)
  — NOT adjudicable on this box: the same-file floor arm for this harness measured 0.939×
  (`l12/expr-floor.json`), i.e. the identical build "regresses" ~6% against itself; matches prior
  session finding "late/expr harness bimodal". Recorded as instrument-limited, not treated as a
  family regression; a low-noise host should re-check expr.**
- Profile saved for the next workstream: `bench-results/profile-final2/`
  (`CPU.20261231.185954.2201180.0.001.cpuprofile`, 11,548 samples; summarizer
  `bench-results/profile-final2/summarize.mjs`).
  Top self: **scanRaw 17.47% (highest-cost shared operation — every route's fill path)**,
  parseSelectBlock 4.44%, parseWordPrimaryAt 3.26%, astOnlyBody 2.51%, upperAt 2.51%,
  code@context 2.36%, reservedCodeAt 1.84%, fillOne 1.42%, GC 1.07%.
  Combined `mysql-fast/tokens`+`scanner` share **31.52%** (was 26.5% pre-change — the denominator
  shrank while the absolute token cost dropped).

## Final outcome

- **Kept (working tree, uncommitted per AGENTS.md):** L1+L2 token-buffer pooling
  (`src/mysql-fast/tokens.ts` pool + `src/mysql-fast.ts` scope wrappers at `tryFast`/`astOnly`
  with anchor-preserving thin-wrapper form). Corpus astify **+13.2% vs a7c1b27** (6/6 pairs),
  full release gate 30/30 green, 21.51× vs baseline (up from ~19–20× implied for a7c1b27 on this
  host), 1.181× vs 89e3dba (from 1.067× reported).
- **Rejected with measurements:** L3 decode-once (1.006×, tie; span-only variant skipped on read-
  rate evidence), L4 offset word tests (0.973×, consistent loss), L5 cache-array pooling
  (0.934×, consistent loss; array-state churn suspected) + parseItemAssign indexed reads (0.999×,
  neutral, reverted for minimalism).
- **Path to the targets (from the profile + inventory):** the token layer is now ~31.5% self but
  the remaining big costs are outside it — even free scanRaw (17.5%) caps total gain at ~1.22×.
  100× (needs 284.7 → ~61 ms/pass) and 5.5× vs 89e3dba require attacking per-token *object*
  traffic (374K materializations/pass via the isWord/isOp bridge, tok-stats), AST allocation, and
  expression-parse structure — i.e. the unfinished grammar-module port to codeAt/ordinal APIs,
  not more buffer work. Buffer reuse per §2.1-2.2 is exhausted at this scale (128 vs 512 vs 32
  ≈ tie; spills 9/4,431).

## Artifact index

- Control/env: `bench-results/control-a7c1b27.5a1Vei/`, `bench-results/control-a7c1b27.env`,
  full.json + INSERT battery JSON in the control dir.
- Measurement JSON + variant bundles + scripts: `bench-results/l12/` (ab.mjs, floor/arms,
  l1-arms/l1-sizing/l1-clean/l3-vs-l1/l4-vs-l1/l5-vs-l1b/l5-P/l5-S/final2-*, variant.mjs,
  retention.mjs, word-sync-check.mjs, word-fuzz.mjs, src snapshots for ablation).
- Verify runs: `bench-results/verify-2026-12-31T17-38-13-988Z/` (pre-D15),
  `bench-results/verify-2026-12-31T18-25-44-377Z/` (finalist, ALL PASS).
- Profile: `bench-results/profile-final2/`. Superseded interim: `bench-results/profile-final/`.

### Adjudication: investigation vs finalizer conflict (resolved by direct execution)

A parallel investigation subagent claimed six difftest-b scripts still needed a
`  return tryFastRoute(input, parseOptions, diag, true)` (2-space) bundle anchor, i.e. that the
tryFast inline `try { return … } finally` wrap remained broken. Evidence chain:
- It was spawned against, and analyzed/reproduced on, the PRE-D15 bundle copy
  (`7cca5a96…` era state, incl. a scratch patched file under bench-results/investigation-tryfast);
  it never re-ran against the reissued finalist.
- Direct execution on the actual finalist `81dfb948…`:
  `node bench/difftests.mjs --only join-group-alias,substring-collate,collate,union-subquery,
  dml-subquery,windows-functions --candidate build/mysql.mjs` → **`difftest summary: 6 scripts,
  6 pass, 0 fail`**, and the full exhaustive verify passed difftest-b 76/76 on the same hash.
- Verdict: claim DISPROVEN for the current build; the six scripts' astOnly-region anchors are
  satisfied by D15 alone. The genuinely lasting lesson (recorded in agent memory): route/difftest
  instrumentation patches exact rollup-output text, so entry wrappers must not re-indent the
  astOnly body; single-line try wraps on tryFast are demonstrably safe.
- Process note: when two agents disagree, adjudicate with a direct run against the hashed artifact,
  not agent narratives.
