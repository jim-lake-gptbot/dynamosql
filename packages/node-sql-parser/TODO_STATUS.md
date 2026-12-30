# Status — close out the MySQL fast parser after 98f1b45

**Verdict: READY.** Every correctness check passes, the release gate is green 30/30 with all 22 driver
stages recorded against one build, and the measurements below are recorded. The 100× goal is **not** met
(18.48× aggregate); the bounded experiments are finished and stopped per plan. Sources are clean: three
`src/` files changed, four test files, five difftest files, four installed reference files. No commits, no
pushes (AGENTS.md rule — committing is yours).

Host `jump-phoenix`, Linux 7.0.0-1010-oracle, **arm64 Neoverse-N1, 2 logical CPUs**, Node v24.22.1,
V8 13.6.233.17-node.58, npm 11.19.1. Start revision `3fd2d7b` (plan `bcf7fe8`, implementation base
`98f1b45`). Load average around the timing run was 1.42 → 1.07, so the box was quiet but not perfectly
idle — treat ±2% as unresolvable here, and see *Measured limits*.

## Hashes (final vs saved control)

| artifact | sha256 |
| --- | --- |
| final `build/mysql.mjs` | `8eb99dbc6ee2071a0063971e3f4dd06255c850b1038a4c59b2ab75063daf4de2` |
| final `build/mysql.js` | `4279a8187d72fb86d76d9a91b2eb1b39f9edb546f5657dfa7838464b1d72a37d` |
| control `bench-results/control-98f1b45.co/mysql.mjs` | `a1eafa274cf24452e4f5c2b0c574e5fd51d396835bfc12c0922a943fcb6273c4` |
| control `…/mysql.js` | `07a2f6c771cf9ca5b7d7c717de98d0e0512ab408ca51c6b87e62e0cc727d6639` |
| final Peggy bundle `bench-results/peggy-build/mysql.mjs` = installed `bench/reference/mysql.mjs` | `c675d27b177bb33a87f7ac3e4c915e849273d9e571acd1758147275f2335a6f1` |
| corpus manifest identity | `114df6c9b65200626d2c30c314cd19617b5d633aff292f719d3849a7d44feaa7` (688 files, 28,142 calls, 24,941 distinct) |
| fixture identity | `de5c283a423d52c408ac3720a7b3a6e6aab3e516c965654319beec44466cf837` (4,351 calls) |
| oracle body | `e6a267d84f5e4f7b6d799260677101996efc47b1a5b31061ac04b775d53c23a6` (**unchanged**) |
| original speed baseline | `bench/baseline/mysql.mjs` `10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729`, revision `8764fcb`, untouched |

Frozen corpus: `bench-results/control-3705605.Dn469v/test` (never the drifting checkout). Env for every
command below: `set -a && . ./bench-results/env.sh && set +a`.

## Kept changes

**`src/mysql-fast/functions.ts` (+12)** — `probeConvertProcEntries` now mirrors `column_ref`'s trailing
`ce:(__ collate_expr)?`, consuming `COLLATE <ident>` when the next token is a quoted ident or a
non-reserved word and leaving a bare `COLLATE` unconsumed exactly as Peggy's `?` does. This was the cause
of the phantom `select::null::<FN>` entries for `CONVERT(<fn>(x COLLATE utf8mb4_bin) USING utf8mb4)`.
Token-driven via `p.tokenAt`, no cursor/`columnList`/memo mutation, still gated behind
`p.collectMeta ? probe… : []`, so the metadata-free route is untouched. The phantom-registration feature
itself is preserved: `CONVERT(COUNT(*) USING …)` and `CONVERT(CAST(x AS CHAR) USING …)` still reproduce
Peggy's extra entries.

**`src/alter.js` (+25/−6)** — `listValueToSQL` made the single recursive bound/LIST renderer (moved above
`partitionBoundToSQL`, which now maps its items through it instead of `literalToSQL`, which has no
`expr_list` case and printed `[object Object]`); `case 'add'` prints bounds through
`partitionBoundToSQL` and quotes the partition name only when `getParserOpt().database` is MySQL
(MariaDB shares this path and keeps its bare print). Fixes `alter-partition-ops.sql#47/#48/#49`,
`alter.sql#420`; also repairs the same latent bug on the CREATE/REORGANIZE side.

**`src/command.js` (+4/−2)** — `setVarToSQL` prints `SET CHARACTER SET <name>` bare (the grammar's
charset branch takes `ident_name`, never a quoted ident). Fixes `set.sql#214`. `SET NAMES` deliberately
unchanged (its rule accepts a quoted ident; verified it reparses to the same AST and MySQL accepts it).

**Tests** — `difftest/b61.mts` (18-case matrix + qualified/quoted/nested/multi-arg/nonreserved/string/malformed
+ parser-reuse and fast-path-hit requirements), `b65.mts`, `b39.mts` (controls + 3 collate boundaries),
`b4.mts` (+5 expression-streak VALUES inputs), `substring-complexity.mts` (+9 ADDDATE/SUBDATE wrap cases),
`test/select.spec.js` (pending case resolved), `test/mysql-mariadb.spec.js` (ADD PARTITION expectation
split per dialect), `test/types/mysql/alter-partitions-mysql84.spec.ts` (3 stale expectations),
`test/types/mysql/roundtrip-regressions.spec.ts` (+7 `assertRoundTrip` cases).

## Reverted / not kept

- **E1 token cost** — no change. Prototype built and parity-tested (process-wide word interning at
  `scanner.ts:700-701`): 28,168 statements + 26 edge shapes with zero output differences, but
  +1.3%/−6.7% timing — inside noise. Eligibility measurement kills the direction: never-read tokens ≈ 0
  of 2,245 sampled (the lazy stream only lexes what lookahead touches); route-level waste (8 declines +
  167 restarts) is ~2.4% of 373,907 tokens/pass; token layer ≈ 24% self (`lexToken` 12.2%, `atFill`
  7.2%). Select-without-FROM evaded the earlier identifier fusion because that family's eligible items
  are 0.0% (24% of its tokens are number/string/var/lit; a function head is followed by `(`, which the
  fused scan declines). Artifacts: `bench-results/tokencost/`.
- **E2 `HOT_SKIP_STREAK`** — implemented, measured, **reverted by me on reachability**. The streak resets
  whenever a row closes through `hybridCell` (that path re-enters `literalTupleRun` fresh), so it needs
  ≥9 cells/row; all six harness shapes are 6 columns, and in the frozen corpus (2,219 INSERTs, 5,811
  value rows) **63 rows have ≥9 cells and exactly 1 row has ≥9 consecutive non-literal cells**. Its
  mechanism numbers stand: disabling the hot scan costs −12%/−23% on literal shapes, buys +7.2% on
  all-expression rows, so the duplicated scan is real but ~7% of pure-expression time. Its `b4`
  regression inputs are kept. `src/mysql-fast/insert.ts` is byte-identical to the control copy
  (`b55cdd1b8794…`).
- **E3 late expression** — no source change, no regression. The carried 0.636 traced to
  `bench-results/task3-notes.md:204`, where 0.636 is a **millisecond** value for `mixed 1000 parse`
  (control 0.693 — candidate was faster), and the literal 0.636 ratio only exists in
  `control-679c056.J3PR3u/late.json` from a **pairs=3** run (candidate `[13.374, 6.107, 9.557]` vs
  control `[6.074, 6.078, 6.121]`). Route and AST evidence: both builds native with zero fallback under
  `MYSQL_FAST_ONLY_TRAP=1`, ASTs `deepStrictEqual` and JSON byte-equal, last cell identical
  `{type:"binary_expr",operator:"+",left:{number 1},right:{number 2}}`; cluster-conditioned late ratio
  0.9994, 95% CI [0.9896, 1.0013] over 31 pairs. My own same-file floor run: `improvement 1.0000538`
  while individual samples spanned **6.076 → 13.991 ms**. Artifacts: `bench-results/e3-late/`.

## Gate evidence (one run each, driver ledger 22/22 green, all against `8eb99dbc6ee2`)

Gate 1 (step 1): focused matrix, nesting test and the five fixture IDs together —
`bench-results/gate1/roundtrip-ids.mjs` (transcribes `bench/roundtrip.mjs`'s checks, plus `[object
Object]`/collapsed-print/reprint-unparsable/reparse-AST-drift/print-idempotence) reports **ok on the five
IDs** and was proven to bite (5/5 failing, both APIs, on the saved control). `difftest/b61|b65|b39|b23`
exit 0 with `mismatches 0, control misses 0, family misses 0`; the same files run with
`DIFFTEST_CANDIDATE=$CONTROL_DIR/mysql.mjs` are **red** (27 / 9 / 3), so the new cases test the fix.
`substring-complexity` `ok (26 cases, 6 depths, 598 checks)`. My independent 180-case CONVERT probe:
47 mismatches on control → 0 on final, 60 both-throw. Note `difftest/b*.mts` take the candidate from
`DIFFTEST_CANDIDATE`, not a positional argument.

Gate 2 (step 2): `b4|b25|b50|b76|api-parity` exit 0 after the revert; warmed comparison against control
`mixed 10000` **0.9963**, `expr 10000` **1.0080**.

`npm run verify:mysql:exhaustive` **once: ALL PASS, 30/30** (1059.8 s; run dir
`bench-results/verify-2026-12-30T20-16-26-077Z`) — including the previously red `reference` (3.2 s),
`types` (101.8 s), `mocha` (10.3 s, **1763 passing / 0 pending / 0 failing**), `difftest-a` (215.3 s),
`difftest-b` (293.6 s), `difftest-refresh` (158.7 s), `combinations-full`, `semantics` (121.0 s:
124,705 variants, 124,705 identical, 0 differing anywhere, `topResultPaths: []`), `workload-compare`
(`firstDifferingIds: []`), `guard-audit --peggy`, and `candidate-control` (109 suites all fail against a
throwing candidate, so green here is not vacuous). Builds are byte-deterministic: the gate's own rebuild
left `8eb99dbc6ee2` / `c675d27b177b` unchanged.

Reference repaired first: reviewed the grammar diff (`@inline` extraction of the version-comment
expander into `src/version-comments.js`; expanded text 8,029 → 8,242 lines), rebuilt the Peggy bundle
(`OK: no fast-parser modules or markers in bundle`), then one guarded `npm run reference:write` without
`--accept-changes`. `bench-results/gate1/check-reference.mjs` → **PASS**: oracle body still `e6a267d8…`,
**28,143 workload lines byte-identical (0 differences excluding the header), IDs in order, zero
expectation changes**, counts 28,142 / 28,134 / 8 / 24,941 / 1,722,059 unchanged, fixture identity
`de5c283a…` with 4,351 calls and `expected ok 4351, expected rejected 0`. Gzip/full hashes moved only in
the provenance header line. `verify --grammar` now reports `grammar expanded 530adad7… (22 files,
matches)` and `rebuilt bundle c675d27b… (matches)`. `sourceRevision` moved `47f58e24 → 3fd2d7b` because
the generator records HEAD before the implementation is committed — the source diff and build inputs are
recorded above, and start evidence is preserved in `bench-results/control-98f1b45.co/reference-start/`.

Supplementals, all green: **4,351/4,351 round trips per API with zero `FAIL` lines**; **2,373/2,373
native DML fixtures** (`misses: []`, `differences: []`); **all 28,134 accepted workload calls native**
(only 8 traps, and they *are* the eight frozen rejects — `expression/function_edge_cases_error.sql#8`,
`function_statement_digest_text_error.sql#4/#5/#11/#12`, `functions_error.sql#1/#2`,
`variables_error.sql#1`, identical reasons on both APIs: `scan:string 4, date-interval-argument 2,
unexpected-token 1, set-form 1`); audit `unexpectedReleaseThrows []`, `parityDiffs []`, `peggyNondet []`,
`partitionMatches true`, `rejectedMatchesFrozen true`, `subsetsDeclinesMatchPeggy144 true`, decline **IDs**
compared (`missIdsAstifyVsPeggy144 {same 8, onlyMine [], onlyTheirs []}`, same for parse);
`routeReportBuildSha256 a1eafa274cf2…` confirms control routes came from the saved bundle, closing the
cross-check 98f1b45 skipped. Route report on the final build: `ast-only 15133, full 12841, peggy 1,
exception 0, restarts 167` (was 144 Peggy declines — native coverage went up).

## Scores

Paired full-workload run (`npm run bench:time --expect baseline --passes-per-sample 4`, 5 pairs, 3
samples, warmup 3, whole passes over the preloaded manifest, serial calls):

| arm | median ms/pass | per-process samples | range | calls/s |
| --- | --- | --- | --- | --- |
| original Peggy baseline | 6139.68 | 6106.12 / 6142.99 / 6139.68 / 6145.77 / 6124.36 | 0.65% | 4,584 |
| final fast build | 332.31 | 331.53 / 329.74 / 348.25 / 332.31 / 341.81 | 5.57% | 84,686 |

**Aggregate 18.476×** (paired ratios min 17.63 / median 18.42 / max 18.63; `oracleZeroDifferences: true`,
`speedupMeetsTarget: false`). Baseline sidecar verified from `oracle-baseline-114df6c9.jsonl.gz`
(`baselineTotalsCheck.ok: true`); `bench/baseline/` untouched. Gap to the 100× goal: **5.4×**.

INSERT/VALUES workloads (`bench/insert-values.mjs`, ms per call, `speedup` = vs original Peggy,
`Δcontrol` = vs saved control):

| workload | n | baseline median (spread) | control median | candidate median (spread) | original speedup | Δcontrol |
| --- | --- | --- | --- | --- | --- | --- |
| mixed 1000 astify | 5 | 145.127 (140.50–150.02) | 0.585 | 0.584 (0.58–0.59) | **248.56×** | 1.0026 |
| mixed 10000 astify | 5 | 1328.704 (1316.03–1365.23) | 5.990 | 6.001 (5.97–6.08) | **221.42×** | 0.9981 |
| expr 10000 astify | 5 | 1549.346 (1541.39–1574.23) | 27.847 | 28.585 (27.26–34.61) | **54.20×** | 0.9742 |
| varied 10000 | 3 | — | 8.691 | 9.060 | n/a (`--vs-control`) | 0.9592 |
| numbers 10000 | 3 | — | 3.044 | 3.000 | n/a | 1.0149 |
| params 10000 | 3 | — | 1.842 | 1.826 | n/a | 1.0088 |
| late 10000 | 3 | — | 6.110 | 6.092 | n/a | 1.0030 |

vs the ARM figures carried in the plan: overall 18.34 → **18.476×**, mixed 1k 246.1 → **248.56×**,
mixed 10k 224.5 → **221.42×**, expr 10k 49.37 → **54.20×**. The 3.1% sample win / 2.7% DML slowdown
conflict is resolved as noise, see below.

Subset timings — a different instrument (whole-corpus passes, 5 samples, `difftest/subset-timing.mts`,
`--ids audit-families.json`), **not comparable to the paired `bench:time` numbers above**:

| subset | calls | control | final | nofix (ablation) |
| --- | --- | --- | --- | --- |
| all | 28,142 | 338.55 (375.86/341.01/338.55/336.75/327.74) | 344.99 (385.20/345.18/344.99/341.05/329.66) → 0.9813 | 332.10 → **1.0194** |
| dml | 19,491 | 182.63 (194.40/184.37/182.63/178.09/177.22) | 187.64 (196.82/188.74/187.64/182.55/179.75) → 0.9733 | 186.19 → 0.9809 |

**Ablation I ran to explain the −2%:** a third build differing from the final only by *removing* the
12-line CONVERT probe fix (`bench-results/ablation/mysql-nofix.mjs`, `4fd65c146d1b…`) reads **faster than
control on `all` (+1.9%)** and still **−1.9% on `dml`**. If the fix caused the DML delta, removing it
would restore control timing; it does not. Combined with the final build's own 5.57% process spread on
the identical workload and the 24% token-layer floor, the sub-±2% corpus deltas are per-build layout,
not semantics — reported as **no material regression, effect size below this box's resolution**.

## Measured limits and unresolved

1. **±2–3% per-build layout noise on 2 CPUs is the resolution floor.** Proven directly: the same file
   against itself gave `improvement 1.0000538` with samples spanning 6.076–13.991 ms; `pairs=3` cannot
   resolve anything below ~±40%. Future runs need a same-file floor arm and ≥6 pairs.
2. **100× not reached and not reachable by the capped experiments.** Aggregate 18.48×; 5.4× remains. The
   measured profile says the remaining mass is lexing itself plus buffer indexing (`lexToken` 12.2% +
   `atFill`/`current`/`at` 10.4%), i.e. only a stream redesign — explicitly out of scope here.
3. **E1/E2 produced no kept change**; the plan's cap was respected (two experiments + one investigation).
4. **Pre-existing, deliberately out of scope:** `partitionDefinitionToSQL` (`src/alter.js:22`) drops the
   parens for create-side `VALUES LESS THAN (MAXVALUE)`, so `alter-partition-ops.sql#40` drifts
   `parentheses:true → false` under a stricter reparse-AST check. Its printed text equals the control
   bundle and it passes the repo's round-trip protocol; fixing it would change output for a case the plan
   does not list. Grammar gaps (not printer): `VALUES IN` in ADD PARTITION for LIST, and
   `SET DEFAULT CHARACTER SET …` — MySQL itself rejects the latter (1064).
5. `--trace-gc`/`PerformanceObserver('gc')` only yields events if you await event-loop turns (synchronous
   reads return zero) — documented in `bench-results/e3-late/` so nobody reads a false zero again.
6. The driver cannot pin a single regex for `dml-routes` totals (they are summed across per-family
   counts); it records the artifact hash and I read the JSON myself, as noted above.

## Reproduce

```sh
cd packages/node-sql-parser && set -a && . ./bench-results/env.sh && set +a   # CORPUS, CONTROL_DIR, INSERT_CONTROL…
npm run build:mysql && npm run build:mysql:peggy && npm run generate:guards:mysql

# step 1 gate
node bench-results/convfix/coordinator-probe.mjs build/mysql.mjs
node bench-results/gate1/roundtrip-ids.mjs build/mysql.mjs \
  'alter-partition-ops.sql#47' 'alter-partition-ops.sql#48' 'alter-partition-ops.sql#49' 'alter.sql#420' 'set.sql#214'
for f in b61 b65 b39 b23 b4 b25 b50 b76; do node --import tsx difftest/$f.mts; done
DIFFTEST_CANDIDATE="$CONTROL_DIR/mysql.mjs" node --import tsx difftest/b61.mts   # must be RED
node --import tsx difftest/substring-complexity.mts
node --import tsx --test test/types/mysql/alter-partitions-mysql84.spec.ts test/types/mysql/roundtrip-regressions.spec.ts
npx mocha --require tsx/cjs --require ./test/setup.js "test/**/*.spec.js"

# step 3, in order, through the ledger
node bench/reference.mjs verify --grammar --peggy-bundle bench-results/peggy-build/mysql.mjs
node bench-results/gate1/check-reference.mjs
node bench-results/driver/run.mjs record reference-write      # then the 11 other release stages
node bench-results/driver/run.mjs status                     # want 22/22 green
node bench-results/driver/run.mjs gate --build build/mysql.mjs
node bench-results/driver/run.mjs record <score-stage>       # 10 score stages, serial, idle host
node bench-results/score-report.mjs
```

Evidence: `bench-results/control-98f1b45.co/` (control bundle + src + reference start + all score JSON),
`bench-results/driver/{ledger.json,logs/,stages.json,README.md}`,
`bench-results/verify-2026-12-30T20-16-26-077Z/`, `bench-results/{convfix,gate1,refcheck,e2-values,e3-late,tokencost,substrgate,printfix,ablation}/`,
`bench-results/driver/logs/*.log` (22 stages, each with command, exit, elapsed, build hash and log path).
