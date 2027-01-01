# TODO_STATUS — MySQL astify toward 100× (run on `fast-parser`)

Status: **COMPLETE.** §1 control saved, §2 resolved, §3 profiled and three experiments measured,
§4 finalist frozen and verified green. **The 100× and 5.5× targets are NOT met** and are not
claimed. One change is kept; two are reverted, preserved as tracked patches under
`bench/experiments/` (not in ignored `bench-results/`).

Host: Linux 7.0.0-1009-oracle, **2 cores**, 11 GB RAM, Node v24.22.1, load ~0.04 at start.
Package: `packages/node-sql-parser` only. No commits made (per `AGENTS.md`).
Start tree: `209211e` (working tree clean), which includes the handoff pool fix `7c2f41f`.

## Executive summary

| | result |
| --- | --- |
| **Kept change** | E1: two-level `(first letter, length)` keyword index in `src/mysql-fast/codes.ts`, **+43/−4, one file** |
| **Measured gain over the start tree** | **1.0316× (−3.07% time)**, 12 pairs, finalist faster in **12/12**, oracle differences **0** |
| **Official corpus score** | **21.66×** vs the `8764fcb` baseline (6159.1 → 284.4 ms/pass), `oracleZeroDifferences: true` |
| **100× target** | **NOT met** — `target.met: false`. Needs 61.9 ms/pass; finalist is 284.4 |
| **5.5× vs `89e3dba` target** | **NOT met** — measured separately as **1.1714×** (8/8). Needs 63.0 ms/pass |
| **Verification** | `verify:mysql:exhaustive` **ALL PASS**, 30/30 stages, 1073 s; 118/118 difftests; mocha 1763 passing; 124,705-variant semantics sweep; all eight §4 supplemental checks with every required count exact |
| **Why not 100×** | The profile is flat: top 20 functions = 50.5% of self time, 347 functions below 0.5% account for 28.3%, GC is only 1.37%, and the largest item (`scanRaw`, 15.15%) is an irreducible leaf. There is no concentration of disposable work to delete; 100× would need the whole parser ~4.6× cheaper |
| **§2 INSERT question** | **Closed as an artifact.** On a harness with a ±0.5% same-file floor and 49× dynamic range, start vs pre-pooling `a7c1b27` on `expr` 10k is a coin flip (median 1.0014, 22/48 wins). The historical 0.888× came from the prescribed harness's ~4-call calibrated batch, whose own same-file floor spans 0.946–1.146 |
| **Largest remaining cost** | `scanRaw`, 15.15% of self time; its un-tried part is the 12-way dispatch chain (~85% of 402,054 tokens/pay pass pay 9–12 failed compares) |
| **Next experiment** | Replace that chain with one 128-entry class table plus a `switch` — see the final section |

## Global methodology choices (apply to every section)

1. **All timing runs are strictly serial, one process at a time.** This is a 2-core box and a
   recorded floor of ±2–3% per-build layout noise exists here. Parallel benchmark processes
   would corrupt every ratio, so subagents are used for code reading, tracing and
   implementation, while timing commands are run one-at-a-time and never concurrently with a
   build. Never multiply ratios across runs.
2. **Haiku subagents for large-context work**, each with an explicit no-git-mutation brief
   (per `AGENTS.md`, which binds subagents too). Every subagent result is independently
   re-verified in the main thread before it is accepted; a failed task is re-issued with
   corrected instructions rather than trusted.
3. **Every measured claim carries the control it was measured against**, the bundle hash, and
   the raw sample path. Ratios are per-pair, never chained.

## §1 Save a control before edits — DONE

### Choice: which corpus is the valid control

`node bench/manifest.mjs verify` **drifts** against the live corpus and against a fresh
`git archive 3705605:apps/dynamosql/test` extraction:

| corpus | files | input calls | distinct | identity sha256 | verdict |
| --- | --- | --- | --- | --- | --- |
| `apps/dynamosql/test` (live) | 819 | 28,086 | 24,898 | `b0ec1e644239…` | **drift** |
| fresh extract of pinned `3705605` | 819 | 28,086 | 24,898 | `b0ec1e644239…` | **drift** |
| validated export `bench-results/control-3705605.Dn469v/test` | 818 | **28,142** | **24,941** | **`114df6c9b652…`** | **matches frozen** |

Root cause (measured, not guessed): 21 corpus files differ between the pinned commit and the
validated export. The export splits multi-table `DROP TEMPORARY TABLE a, b, c;` statements
into one statement per line, which is where the extra 56 calls come from. Example,
`select/distinct.sql:301`:

```
pinned : DROP TEMPORARY TABLE IF EXISTS dst_distinct.dst_fn, dst_distinct.dst_ai_ci, …;
export : DROP TEMPORARY TABLE IF EXISTS dst_distinct.dst_fn;
         DROP TEMPORARY TABLE IF EXISTS dst_distinct.dst_ai_ci;
         …
```

`helpers/mvcc_tx_reader.ts` is **not** the cause — removing it leaves the identity unchanged at
`b0ec1e644239…`, because that file is not in the manifest's 688-file set.

**Choice:** use the validated export, which reproduces the frozen identity that TODO.md §1
hard-requires (`114df6c9b652…`, 28,142 calls, 24,941 distinct). This is also what §1 means by
"prefer an existing validated export in `CORPUS`". Two independent exports
(`control-3705605.Dn469v/test`, `control-c3df2f9.OLdkKp/test`) are byte-identical to each other
and both verify, so the control is not a one-off artifact. The manifest, expectations,
baseline, standalone reference and Peggy grammar were left **unchanged**.

> **Reported control gap:** the pinned-commit corpus in the repo no longer reproduces the
> frozen manifest. Any future run that extracts `3705605:apps/dynamosql/test` fresh will get
> 28,086 calls and must not be compared against numbers taken on the 28,142-call corpus.

### Control artifacts

```
CONTROL_DIR = bench-results/control-ast-start.IPky21
CORPUS      = $CONTROL_DIR/test                (tree sha256 5872ec31adfc9ff7…)
env file    = bench-results/AST_ENV.sh         (source this in every new shell)
```

| artifact | sha256 |
| --- | --- |
| `$CONTROL_DIR/mysql.js` | `20555bd4cb61a3c5f60c3235be393e8546c2f3d33e3a20f8ee44e3b323e897ac` |
| `$CONTROL_DIR/mysql.mjs` | `282bb1f48db4e6ef4098abf2bc5581e2e96696600c464474eb7bfda54af0b0b6` |
| `src/` tree | `3ca244505dd0cfbd6c5b6ebfa6b9404dfac72ae2fc83c3ea8e3c5905d3d2428e` |
| peggy build | `481204e422766bfef564584eb3d08b289c2ee55ca6f63049c02cf5a6a659122c` |

Builds: `npm run build:mysql` (4.5 s), `npm run build:mysql:peggy` (3.6 s, "OK: no fast-parser
modules or markers in bundle"), `npm run generate:guards:mysql` (Done).

### Gate results on the control

- `bench/route-report.mts` → `$CONTROL_DIR/routes/`: ast-only 15,133 (53.77%), full 13,001
  (46.20%), peggy 8 (0.03%), exception 0. Disjoint groups: ast-only 15,133 / full 12,841 /
  peggy 1 / restarts 167.
- `bench/dml-subsets.mjs` → `$CONTROL_DIR/families.json`: all 28,142, dml 19,491, ddl 8,651,
  peggy144 8, restarts 167. Families: select 15,304, create 3,377, drop 2,626, insert 2,447,
  show 1,427, update 786, delete 897, use 395, set 384, transaction 273, alter 142,
  replace 57, optimize 13, desc 6, (rejected) 8.
- `node --import tsx bench/lexer-check.mjs` → `{"fixtures":4351,"native":{"astOnly":3726,"parse":3726},"growth":{"control":14,"candidate":14}}`
  — **14 growth calls confirmed** on the initial replay, as §1 requires.
- `node bench/verify.mjs --level exhaustive --plan` → **30 stages, "dependency check passed"**.

### Pinned comparison controls — all located and hash-verified (no rebuild needed)

| target | bundle | sha256 | note |
| --- | --- | --- | --- |
| 100× baseline | `bench/baseline/mysql.mjs` | `10816231fb57a3bc…` | `identity.json` → `sourceRevision: 8764fcb`, pre-fast-path |
| 5.5× baseline | `bench-results/control-89e3dba.YqsRZW/mysql.mjs` | (revision.txt in dir) | 89e3dba control |
| §2 pre-pooling | `bench-results/control-a7c1b27.5a1Vei/mysql.mjs` | **`971e6f4549acae79…`** | **exact `971e6f45` prefix TODO.md §2 asks for** |

Because the `a7c1b27` bundle is present with the required hash prefix, §2 does **not** need a
scratch-tree rebuild. That removes the largest single risk in §2 (a rebuilt package that is not
bit-identical to the original control).

### Corpus-level reference numbers (same host, same corpus, measured in this run)

`node bench/mysql.mjs --worker --manifest-identity 114df6c9… --corpus "$CORPUS" --build <bundle>
--timed --warmup-passes 3 --samples 3 --passes-per-sample 4` (median ms per pass, 28,142 calls):

| bundle | sha256 (12) | ms/pass samples | median | start ÷ it |
| --- | --- | --- | --- | --- |
| **start** (control, `209211e`) | `282bb1f48db4` | 298.7 / 292.3 / 272.6 | **292.3** | 1.000× |
| `a7c1b27` (pre-pool) | `971e6f4549ac` | 354.3 / 326.2 / 312.9 | **326.2** | **1.116×** |
| `89e3dba` | `8eb99dbc6ee2` | 348.1 / 344.6 / 320.9 | **344.6** | **1.179×** |
| `8764fcb` baseline (`--expect baseline`, warmup 2, 1 pass/sample) | `10816231fb57` | 6188.5 / 6171.1 / 6189.2 | **6188.5** | **21.17×** |

Baseline oracle check: `expected {calls 28142, ok 28135, error 7}` for the baseline build;
`{calls 28142, ok 28134, error 8}` for the fast builds — i.e. the fast path traps 8 and the
pre-fast-path build traps 7. Both are recorded, not "fixed".

**Distance to target.** 100× vs `8764fcb` needs 61.9 ms/pass; 5.5× vs `89e3dba` needs 62.6
ms/pass. The two targets converge on the same place: **~62 ms/pass = 2.2 µs/call**, against
292.3 ms/pass = 10.4 µs/call today. That is a further **4.73× reduction**, i.e. eliminating
78.8% of all remaining time — which matches TODO.md's own "~78%" estimate. Raw sample paths:
`$CONTROL_DIR/s2/corpus-{start,a7c1b27,89e3dba,baseline8764fcb}.json`.

## §2 Expression-heavy INSERT uncertainty — RESOLVED (no regression; prior number was harness noise)

### Choice: how to adjudicate

TODO.md reports 0.888× for 10k-row `expr` vs `a7c1b27` and 0.939× for a same-file comparison,
and calls the result unresolved because "a comparison against the starting tree alone cannot
detect an inherited regression". The decisive instrument question is therefore **how wide is the
harness's own floor**, so I measured the floor first and only then the claim.

**Step 1 — reproduce with the prescribed harness.** `bench/insert-values.mjs expr 10000 astify 12
--vs-control`, serially, three reps per arm, order swapped internally every pair
(`names.reverse()`, one fresh child process per sample):

| rep | vs `a7c1b27` | same-file floor |
| --- | --- | --- |
| r1 | **0.8871** | 1.0827 |
| r2 | 0.9748 | 1.0629 |
| r3 | 0.9662 | 0.9460 |
| median | 0.9662 | 1.0629 |
| spread | 0.887–0.975 | 0.946–1.083 |

r1 reproduces the historical 0.888× almost exactly (0.8871). But the **same-file floor arm —
two byte-identical bundles — spans 0.946 to 1.083, and reads 1.146 at pairs=1.** An instrument
whose null hypothesis is 1.15 cannot adjudicate 0.888. Cause: `bench/insert-values.mjs`
calibrates up to a ~100 ms batch, which for this shape is only **4 calls**, and it privileges one
arm as `candidate` (`../build/mysql.mjs`) against the other as `control`.

**Step 2 — build a tighter scratch harness.** `bench-results/expr-harness/probe.mjs` (scratch,
under ignored `bench-results/`, repo `bench/` untouched). It keeps byte-identical SQL generation
and the Peggy `deepStrictEqual` parity check, but: symmetric arms (neither bundle is
"candidate"), fixed `WARM=10` warmup calls then a fixed timed batch of `CALLS=50` instead of a
calibrated 4-call batch, fresh child process per measurement, order swapped every pair.

- **Same-file floor of the new harness: 0.9975 and 1.0052 → ±0.5%**, about 20× tighter.
- **Dynamic-range positive control:** with `B` = the Peggy reference grammar build, the same
  harness reports **0.0203** (≈49× spread). So the instrument resolves from 0.02 to 1.05 and its
  null is 1.000 ± 0.005 — a 1.00 reading is a real finding, not a dead instrument.

**Step 3 — the claim, both arm orders, 8 pairs × 3 reps** (`A=start,B=a7c1b27` and
`A=a7c1b27,B=start`, the second normalised to start/a7):

| rep | start/a7 median | per-pair range | a7/start median | per-pair range |
| --- | --- | --- | --- | --- |
| r1 | 1.0008 | 0.911–1.037 | 0.9931 | 0.962–1.032 |
| r2 | 0.9907 | 0.961–1.054 | 0.9931 | 0.979–1.027 |
| r3 | 0.9986 | 0.931–1.005 | 1.0053 | 0.953–1.032 |

**Pooled over all 48 per-pair ratios:** min 0.9110, q25 0.9742, **median 1.0014**, q75 1.0155,
max 1.0539, mean 0.9969, start faster in **22/48** pairs — a coin flip straddling 1.0.

**Step 4 — matched literal case.** `varied 10000` (same SQL shape, second cell a plain literal
instead of `i+1`): median **1.0028**, range 0.979–1.016, 3/6 wins. `mixed 10000`: median
**0.9981**, range 0.956–1.025, 3/6 wins. Both null.

### Verdict

**There is no reproducible expression-heavy INSERT regression.** On a harness whose same-file
floor is ±0.5% and whose dynamic range reaches 49×, the starting tree and pre-pooling `a7c1b27`
are statistically indistinguishable on `expr`, `varied` and `mixed` at 10,000 rows
(median 1.0014, 22/48 wins). The historical **0.888× is an artifact of the prescribed harness's
~4-call calibrated batch and its asymmetric candidate/control roles**, exactly as its own 0.939×
same-file reading and 1.146× pairs=1 reading imply. Recorded as **closed-as-artifact**, not as
"no difference proven at arbitrary precision": the per-pair spread (0.911–1.054) still exceeds
the ±0.5% median floor, so individual pairs remain noisy even though the median is stable.

### Why the INSERT shapes are null while the corpus shows +11.6%

This looked contradictory, so I checked it rather than assuming. `git diff --stat a7c1b27 HEAD --
src/` touches only `src/mysql-fast.ts` (+23) and `src/mysql-fast/tokens.ts` (+73) — the token
layer. On the **corpus** the start tree beats `a7c1b27` by **1.116×** (292.3 vs 326.2 ms/pass),
which reproduces the recorded ~+13% pool win. So the token-layer change pays off across the
corpus mix and is neutral on 10k-row bulk `INSERT … VALUES`. The two results are consistent, and
together they are the positive control that validates the null INSERT finding.

Consequence for §3: **bulk INSERT VALUES is not where the remaining budget is.** The corpus is
53.77% ast-only SELECT and the token layer is already optimised, so §3 effort goes to the SELECT
builder chain, discarded metadata and repeated expression traversal.

## §3 Find disposable work — PROFILING DONE, verdict below

### Choice: the repo's investigation toolkit cannot profile the control

`bench/investigation/*` pins `BUILD_SHA256 = 10816231fb57…` — the **8764fcb Peggy baseline** —
in `lib/diag-common.mjs:19` and `lib/instrumented-grammar.mjs:29`, and throws `build hash
mismatch` on any fast-parser bundle. `instrument-mysql.mjs` and `task11-allocation.mjs` count
`peg$fN` actions and `peg$parse*` rules, which do not exist in the fast path. Editing that pin
would change frozen bench infrastructure, which TODO.md forbids.

**Choice:** write scratch drivers under ignored `bench-results/`, leaving `bench/` untouched:
- `bench-results/prof/replay.mjs` — replays the corpus through any bundle using **exactly** the
  call and normalization `bench/mysql.mjs:498-502` uses
  (`parser.astify(sql,{database:'MySQL'})`, `Array.isArray(r)?r:[r]`, `elements += …length`),
  reusing `bench/corpus.mjs` `loadCorpus()`. Supports `--family`, `--per-family`, `--warm`,
  `--passes`.
- `bench-results/prof/analyze.mjs` — self time by function from a `.cpuprofile`.
  (V8 `timeDeltas` are **microseconds**; the first version mislabeled them ns and understated
  absolute ms by 1000×. Percentages were unaffected. Fixed before any figure was reported.)
- `bench-results/prof/cumulative.mjs` — cumulative/inclusive time by function name, attributing
  each sample to every distinct frame on its stack.

Profile capture: `node --cpu-prof --cpu-prof-dir … bench-results/prof/replay.mjs --build
"$CONTROL_DIR/mysql.mjs" --warm 3 --passes 15`. 6,057 samples, 6,638.6 ms total sampled
(18 passes × ~308 ms ✓). Raw: `$CONTROL_DIR/s3/cpuprof/CPU.20270101.153816.*.cpuprofile`.

### Disjoint family IDs, manifest order, reconciled against total

`--per-family` times each family's disjoint ID subset (manifest order preserved inside each
subset) in one process after one shared warmup, then re-times the full pass:

| family | rows | ms/pass | ns/call | % of summed |
| --- | --- | --- | --- | --- |
| expression | 10,183 | 85.0 | 8,343 | 28.5% |
| memory | 7,119 | 63.6 | 8,932 | 21.3% |
| ctas_types | 4,289 | 55.4 | 12,921 | 18.6% |
| select | 1,769 | 27.0 | 15,245 | 9.1% |
| mvcc_select | 1,776 | 25.6 | 14,403 | 8.6% |
| join | 707 | 13.1 | **18,576** | 4.4% |
| raw_only | 509 | 7.4 | 14,539 | 2.5% |
| insert | 514 | 6.4 | 12,516 | 2.2% |
| update | 319 | 4.9 | 15,433 | 1.7% |
| ddl | 405 | 3.3 | 8,094 | 1.1% |
| 8 smaller | 614 | 5.9 | — | 2.0% |

**Reconciliation:** summed per-family 297.87 ms/pass; full pass measured **before** the family
sweep 313.79 ms and **after** it 293.15 ms. So the sum sits between the two full-pass readings
(0.949× before, 1.016× after) and the full-pass drift across the run is 0.934×. Family
attribution is sound to within the ~5% drift this box shows inside one process. Top 5 families
= **86.1%** of time; per-call cost is highest for `join` (18.6 µs), `select` (15.2 µs) and
`ctas_types` (12.9 µs), while `expression`/`memory` dominate by volume.

### The profile is flat — this is the central finding

397 distinct functions were sampled. Cumulative self time:

| top 1 | top 5 | top 10 | top 20 | top 40 | top 80 |
| --- | --- | --- | --- | --- | --- |
| 16.0% | 26.9% | 36.9% | 50.5% | 66.2% | 82.9% |

**347 functions each below 0.5% self together account for 28.3% of all time.**

Largest self-time items (mixed control pass):

| self% | self ms | function | note |
| --- | --- | --- | --- |
| **15.96** | 1059.2 | `scanRaw` | leaf; the raw character scanner |
| 3.37 | 224.0 | `parseSelectBlock` | SELECT builder |
| 2.69 | 178.7 | `parseWordPrimaryAt` | |
| 2.45 | 162.6 | `upperAt` | |
| 2.44 | 161.8 | `code` | token layer |
| 2.14 | 142.4 | `FastSelectParser` | **constructor** |
| 2.09 | 138.4 | `parsePrimary` | |
| 1.94 | 128.7 | `reservedCodeAt` | |
| 1.94 | 128.6 | `runPass` | *my driver's loop, not parser work* |
| 1.88 | 125.1 | `astify` | public entry |
| 1.85 | 123.0 | `parseExpression` | |
| 1.84 | 121.9 | `parseUnary` | |
| 1.43 | 95.0 | `fillOne` | token buffer fill |
| 1.41 | 93.6 | `parseColumnRef` | |
| **1.37** | 91.1 | **(garbage collector)** | |
| 1.35 | 89.5 | `parseItem` | |
| 1.05 | 69.9 | `fillTo` | token buffer fill |
| 1.02 | 67.5 | `codeAt` | |
| 0.97 | 64.7 | `scanNumber` | |

Structure (cumulative, inclusive): `astify` 94.35% → `astOnly` 92.44% → `astOnlyBody` 92.38%;
`parseSelectStatement` **53.86%** → `parseSelectBlock` 51.73% → `parseSelectAstOnly` 41.81%;
`parseExpression` **30.95%** → `parseUnary` 24.91% → `parsePrimary` 23.47% → `parseWordPrimaryAt`
20.15%; `codeAt` **23.29%** → `fillTo` 21.86% / `fillOne` 20.79% / `scanRaw` 18.30%;
`parseCreateStatement` **21.39%**; `parseUnionChain` 14.62%; `parseFrom` 10.52%.

The token/stream layer is ~23–25% of total time (`codeAt` subtree) and ~30% of self time
(`scanRaw` 15.96 + `upperAt` 2.45 + `code` 2.44 + `reservedCodeAt` 1.94 + `fillOne` 1.43 +
`fillTo` 1.05 + `codeAt` 1.02 + `scanNumber` 0.97 + `resolveDivMod` 0.93 + `addColumnEntry` 0.89
+ `parseIntroducerAt` 0.83) — **independently reproducing the handoff's "~31.5%"** for scanner
plus stream.

### Why this bounds §3.2 hard

**GC is 1.37% of sampled self time.** §3.2 ("remove discarded metadata", "delay empty scratch
lists until first write") pays off mainly by reducing allocation and therefore GC. Even deleting
*all* GC reclaims at most ~1.4% of total time; the remainder of allocation cost is already
attributed inline to the allocating constructors (e.g. `FastSelectParser` 2.14% self). So the
ceiling on the whole of §3.2 is a few percent, not the tens of percent the 100× target needs.

### Arithmetic against the 100× target

Reaching 100× requires 61.9 ms/pass from 292.3 ms/pass — removing **78.8%** of all remaining
time. But `scanRaw` alone, the largest single item and an irreducible leaf (the input must be
read), is 16.0%. The top 20 functions together are only 50.5%, and 28.3% of time lives in 347
functions each below 0.5%. **There is no concentration of disposable work to delete**; hitting
78.8% would require making essentially the entire parser ~5× cheaper, not removing a hot spot.
This is why §3 is pursued as "meaningful partial wins" per TODO.md rather than as a path to 100×.

### Sizing every candidate before implementing any of them

Two read-only haiku subagents mapped the SELECT builder chain and the token/expression layer
(≈18.7k lines of fast-parser source; `select.ts` alone is 4,463 lines). Their maps were then
**checked against the profile rather than trusted**, which changed the plan twice:

- Subagent B ranked "fuse `wordCodeFor` into the ident loop" highly, reasoning from
  `wordCodeFor`'s 0.18% self time. That number is misleading: V8 **inlines** `wordCodeFor` into
  `scanRaw`, so its cost lives inside the 15.96%. The same is true of `isIdentPart` 0.02%,
  `isIdentStart` 0.02%, `isDigit` 0.11%, `isVarNamePart` 0.07% and `skipSpaceComments` 0.09% —
  all inlined. Consequence: a table-driven char-class rewrite would replace *inlined range
  compares* with memory loads, which is as likely to lose as win, so it was **not** attempted.
- I hypothesised that the RESTART route re-scans text (`finishPrepared` is 44.67% cumulative and
  subagent A reported the fallback builds a **fresh `TokenStream`**), which would have been a
  5–7% prize. **Rejected on evidence:** `astOnlyBody` only attempts `parseSelectAstOnly` when
  `prepared.lead === 'SELECT'` (`src/mysql-fast.ts:837`), and the route report counts just **167
  restarts** out of 28,142 statements. The 44.67% is the ordinary non-SELECT full route (12,841
  statements), not duplicated scanning.

Counters from a patched **copy** of the control bundle (`bench-results/prof/count.mjs`,
`count-kw.mjs`; `build/` and `src/` untouched, counters never used for timing), one corpus pass:

| quantity | per pass | per entry |
| --- | --- | --- |
| `scanRaw` entries | 402,054 | 14.29 /statement |
| word tokens | 238,649 (59.4%) | |
| operator tokens | 102,741 (25.6%) | |
| number / string / dq / var / backtick | 17,413 / 9,339 / 5,128 / 456 / 17 | |
| ident-loop character visits | 1,086,215 | **63.1% of all corpus bytes are inside ident words**, avg 4.55 chars |
| `wordCodeFor` bucket iterations | **2,158,957** | **9.05 per entry** |
| …of which pass the length test | 320,964 | 1.34 per entry |
| keyword character comparisons | 688,213 | 2.88 per entry |
| keyword hits / C_WORD fall-through | 128,967 / 108,533 | 54.0% of words are dedicated keywords |

`scanRaw` self time is 58.8 ms/pass → **146 ns per token**, and **~85% of keyword bucket
iterations do nothing but fail a length test**. That is the largest single addressable
inefficiency found anywhere in the profile.

### Choice: the noise floor is measured first, because it decides what is worth building

`bench-results/prof/ab.mjs` is a symmetric corpus A/B driver (alternating fresh processes, order
swapped each pair, ≥6 pairs, `PASSES=4`, parity gate asserting identical
calls/ok/rejected/elements totals). It exists because `bench/mysql.mjs --pairs` can only compare
against the hash-pinned `8764fcb` baseline — it cannot compare two candidates, and it cannot
compare a build against **itself**, which is exactly what a floor needs.

**Same-file corpus floor, 8 pairs:** median **0.9992**, sd **0.0151**, range 0.9688–1.0158,
B faster in 4/8. So per-pair sd is ±1.5% and the median of 8 pairs has SEM ≈0.53% — an effect of
~1.8% is resolvable at ≈3.4 SEM. Raw: `$CONTROL_DIR/s3/floor-corpus.json`.

Caveat carried forward: this is *random* noise. A separate recorded **±2–3% per-build code-layout
bias** exists on this box, which is systematic and does not average out with more pairs. Any gain
below ~3% must therefore be confirmed by a **null ablation** — rebuilding without the change — not
by more repetitions.

### The three experiments (independently removable, one file-set each)

Chosen so ablation is a file swap, and so no two experiments touch the same file:

| id | TODO.md §3 item | files | measured addressable mass | expected |
| --- | --- | --- | --- | --- |
| **E1** | §3.3 reduce repeated traversal | `codes.ts` | 2.16M bucket iterations/pass, ~85% of them length-only rejects; keyword classification ≈2.6% of total | ~1.5–2% |
| **E2** | §3.2 remove discarded metadata | `select.ts`, `ast.ts`, `context.ts`, `mysql-fast.ts` | `parseSelectBlock` 3.37% + `FastSelectParser` 2.14% + GC 1.37%; two `buildTableList`/`collectTables` gate leaks | ~1% |
| **E3** | §3.3 reduce repeated traversal | `expressions.ts`, `scanner.ts` | `code` 2.44% + `codeAt` 1.02% + `textAt`/`upperAt` slice allocations + 4–6× `C_NOT` re-peeks | ~1–2% |

**Deliberately not attempted**, with reasons:
- *SelectBody→selectAst fusion* (subagent A's #1). It is the most systemic allocation on the
  SELECT route, but it changes key-order and the `'columnList' in result` RESTART discriminator
  across ~15 sites, and its ceiling is under ~1% because GC is only 1.37% of self time. Worst
  risk-to-reward ratio in the whole map.
- *Table-driven character classes in `scanRaw`* — would replace inlined range compares with
  loads; see above.
- *String-encoding / offset-keyword-test / JS-cache-pooling changes around `upperAt` (2.45% self)*
  — TODO.md forbids repeating these without new evidence, and I have none.
- *Fused scan+parse (E4)* — already tried on this branch and reverted at −1.1/−1.4 against a ≥2%
  gate.

### Investigated and rejected: input string representation (largest single effect measured)

`scanRaw` costs 122–146 ns per token, which is high for character work, and the text it scans is
`input.slice(start)` (`mysql-fast.ts:300-302`) on top of strings the corpus loader produced with
`split`/`trim`. V8 represents such substrings as **SlicedStrings**, where every `charCodeAt` costs
an extra parent+offset indirection. Tested with `bench-results/prof/replay.mjs --flatten|--slice`
(same bytes, different representation), control bundle, 2 alternating reps of 6 passes:

| input representation | ms/pass rep1 | ms/pass rep2 | median |
| --- | --- | --- | --- |
| as the loader produced it | 306.3 | 312.3 | 309.3 |
| pre-flattened (`Buffer.from(s,'utf8').toString('utf8')`) | 291.8 | 286.4 | **289.1** |
| forced `SlicedString` (`(' '+s).slice(1)`) | 308.5 | 312.6 | 310.6 |

Pre-flattened input is **6.5% faster**, and forcing a slice is no worse than as-is — so the corpus
text is already in the slower representation. That is a bigger effect than any code change found in
this pass, so I tested whether it is *capturable*, with the conversion moved **inside** the timed
region (`--flatten-inline`), which is what a parser change at entry would actually pay:

| | rep1 | rep2 | vs as-is |
| --- | --- | --- | --- |
| as-is | 300.0 | 298.9 | — |
| flatten at entry (cost included) | 335.4 | 331.0 | **+11% slower** |

**Rejected.** The 6.5% benefit is more than consumed by the 11% conversion cost (net −4.5%), and
JavaScript exposes no cheap flatten-or-narrow primitive — `slice(0)`, `concat('')` and `normalize()`
do not reliably produce a flat one-byte string, and the round-trip through `Buffer` is what costs
the 11%. Recorded because it has a second consequence: **corpus timings on this branch are sensitive
to input string representation by ~6.5%**, larger than the per-build layout bias. Every A/B in this
report is therefore run through one loader so both arms receive byte-identical *and*
representation-identical strings; ratios taken across differently-prepared inputs would not be
comparable.

### Calibrating the per-build layout bias with an inert reorder

This box has a recorded systematic ±2–3% per-build **code-layout** bias that does not average out
with more pairs, so a measured 1–2% "gain" is meaningless unless that bias is bounded. `null` arm:
pristine sources plus `bench-results/prof/perturb.mjs`, which swaps two independent module-level
`new Set(...)` declarations in `constants.ts` (`COMPARISON_OPS` ↔ `UNARY_OPS`). Same executed
instructions, same data, different bundle offsets.

| run | bundle sha | median A/B | sd | control faster in |
| --- | --- | --- | --- | --- |
| null #1 | `7b6c47e581a0` | 1.0037 | 0.0132 | 5/8 |
| null #2 | `7b6c47e581a0` (same bundle) | 1.0052 | 0.0121 | 7/8 |

Two readings of the **same** bundle differ by 0.15%, so the instrument's run-to-run repeatability
is ~0.15%, and an inert source reorder costs **+0.4 to +0.5%**. Working rule adopted for the rest
of this pass: *an effect is real only if it is ≥1% and directionally consistent across pairs*, and
anything in the 0.4–1% band is indistinguishable from layout bias.

A second, unplanned calibration came from the `base` arm (only the 3-line `split(QSEP)[1]` →
`entryQualSegment` swap, which removes an allocation and should be neutral-to-better): it measured
**1.0143** with 7/8 consistency — i.e. a trivially small, semantically safe edit showed up as 1.4%
*slower*. That is layout bias, not a real regression, and it is the reason every claim below is
reported against a measured null rather than against 1.0.

### E2 implemented — discarded metadata and per-parser arrays

A haiku subagent implemented E2 in `select.ts` (+89/−…) and `context.ts` (+22/−…); `ast.ts` and
`mysql-fast.ts` confirmed byte-identical to pristine by `diff -q`. It also **reverted** the two
items my frequency measurement had voided (`parseIndexHints`, `parseLockingRead`) rather than
leaving dead edits behind, and skipped two more on proof:

- **N1 lazy per-parser arrays** — `columnList`, `tableAliases`, `dmlSubqueryTables`
  (`context.ts:17-27`) and `subqueryTables`, `chainFrom` (`select.ts:187-189`, `:206-211`) became
  materializing getters over nullable backing fields, following the existing `_subqueryAliases`
  idiom. `truncateColumnList` (`context.ts:183-191`) early-returns on a null backing.
  **I checked this argument myself:** a null backing list is by construction a list that was never
  materialized, so every previously captured `length` was 0, so there is nothing to truncate — the
  early return is sound, and once materialized the field is never nulled again so identity stays
  stable for snapshot/reference code.
- **N2 shared sentinel** — `EMPTY_META_LIST` (`select.ts:154-161`) replaces the four
  `columnList: []` / `tableList: []` literals in the two ast-only tails. Agent's proof: both tails
  run only under `!p.collectMeta`; `selectAst` touches neither key; all nine `'columnList' in`
  sites are presence-only; no push/splice/length-assign/index-assign against a result body's lists
  anywhere in the module. No `Object.freeze` (would deopt).
- **N3** — `parseItem(p, head = false)` replaces the per-column `{ head: … }` options bag; the
  `ColumnItemOpts` interface is deleted. This is the **highest-frequency** item: one object per
  projection column.
- **N4 partial** — the `{ item, dual }` wrapper from `gListHead` is gone (`select.ts:1992-2024`
  returns `FromItem | null | NoMatch`, consumers test `isDual(head)`). `FromCtx` was **skipped**:
  removing it means threading two booleans through ten signatures to save one small object per FROM
  block, and a shared mutable ctx is unsafe because derived bodies re-enter `parseFrom`.
- **N5 skipped on proof** — `engineSave` cannot become a shared scratch object because saves
  provably **nest**: `gLeadingNested` (`:1977-1981`) saves, calls `gGroupNested`, which saves again
  at `:1498` and recurses at `:1496`; count-group loops restore inside an enclosing save
  (`:1513/1545`). All ten fields are read by `engineRestore` (`:1238-1249`), so field reduction is
  empty too. Correctly left alone.
- **N6 done, premise corrected** — I had told the agent to gate on "both `collectMeta` and
  `buildTableList` off". It found that combination **never occurs**: `collectMeta=false` only via
  `parseSelectAstOnly` (where `buildTableList` stays true), and `buildTableList=false` only on
  routes that keep `collectMeta=true` and *do* observe the content. So the gate is `!p.collectMeta`
  alone, applied at `select.ts:2467/2482` as
  `operandTables.set(expr, p.collectMeta ? collectTables(...) : EMPTY_META_LIST)`.

E2 could not run `tsc` (forbidden, to keep the box idle for measurement), so its typing was
argued, not compiled — the matrix below type-checks and oracle-gates every arm before timing it.

### Ablation matrix — measured

Every arm is built by `bench-results/prof/matrix.sh`, which composes the source from the saved edit
sets, runs `npm run typecheck:src`, builds, gates on whole-corpus oracle parity
(`--expect reference`, totals must be exactly 28142 calls / 28134 ok / 8 rejected / 28134
elements), and only then measures against the frozen control with `ab.mjs` (8 pairs, 4 passes per
sample, alternating fresh processes, order swapped each pair).

**Build reproducibility check first:** the `control` arm (all-pristine sources) rebuilt to
`sha256 = 282bb1f48db4…`, **byte-identical** to the frozen control bundle. So every A/B below
compares like-built bundles and the control arm contributes no drift of its own.

| arm | composition | bundle sha | median A/B | gain | sd | range | control faster |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `null` #1 | pristine + inert reorder | `7b6c47e581a0` | 1.0037 | −0.37% | 0.0132 | 0.990–1.034 | 5/8 |
| `null` #2 | *same bundle, re-measured* | `7b6c47e581a0` | 1.0052 | −0.52% | 0.0121 | 0.994–1.029 | 7/8 |
| **`e1`** | **E1 only** | `58271e9cfb0c` | **0.9706** | **+2.94%** | 0.0125 | 0.960–0.998 | **0/8** |
| `e2` | E2 only | `bb30f61c78a2` | 0.9971 | +0.29% | 0.0131 | 0.978–1.022 | 3/8 |
| `e3` | E3 only | `8c69facf1a87` | 0.9878 | +1.22% | 0.0131 | 0.971–1.011 | 2/8 |
| `e1e2` | E1+E2 | `55704191e690` | 0.9901 | +0.99% | 0.0170 | 0.962–1.018 | 2/8 |
| `e1e3` | E1+E3 | `4fd685cd38f9` | 0.9799 | +2.01% | 0.0158 | 0.946–0.997 | 0/8 |
| `e2e3` | E2+E3 | `c2addd1e5616` | 1.0060 | −0.60% | 0.0193 | 0.968–1.039 | 6/8 |
| `all` | E1+E2+E3 | `b9f0b9b63244` | 0.9845 | +1.55% | 0.0130 | 0.963–1.010 | 1/8 |

All eight arms passed `typecheck:src` and whole-corpus oracle parity (28142/28134/8/28134) before
being timed.

### Choice: ship E1 alone — every combination was worse than its best component

Read down the gain column: `e1` +2.94% is the best arm, and **adding anything to E1 strictly hurt
it** — `e1e3` +2.01%, `e1e2` +0.99%, `all` +1.55%. The same pattern holds for the others: `e3`
alone +1.22% but `e2e3` −0.60%; `e2` alone +0.29% (neutral).

That pattern — every union worse than its best member, in a band of 1–2% — is what code-layout
interaction looks like at this effect size, not genuine algorithmic interference: the three
experiments touch disjoint files and disjoint mechanisms (a keyword lookup table, per-parser array
laziness, and redundant reads in the expression parser), so there is no plausible mechanism by
which E2's lazy arrays would undo E1's bucket index. With a measured layout bias of ~0.5% and
per-pair sd of 1.2–1.9%, combination deltas of ~1% are not separable from layout.

**Decision: E1 alone is the finalist.** It has the largest measured gain, the only 0/8 control-win
record, the tightest spread of any winning arm, the strongest independent correctness proof
(1.03M-probe differential fuzz plus three table invariants), and the clearest mechanism, which is
directly measured rather than inferred: 2,158,957 → ~320,964 bucket iterations per pass.

**E2 is reverted despite being correct.** It type-checks, passes oracle parity, and its reasoning
survived my review, but it measures +0.29% — indistinguishable from the 0.5% layout bias — while
adding five materializing getters, a shared sentinel array, a deleted public interface
(`ColumnItemOpts`) and a changed `parseItem` signature. No measured gain does not pay for that
surface, and TODO.md §4 says to revert losing variants. Its two proven-negative findings are kept
as *knowledge* in this report (the `engineSave` nesting that forbids a scratch object, and the
`collectMeta=false ∧ buildTableList=false` combination that never occurs) so the next pass does not
re-derive them.

**E3 is reverted** even though it is individually positive (+1.22% at 8 pairs, 2/8): it does not
stack with E1, and E1 is the better single change. Its six verified redundancy removals are recorded
so they can be re-proposed against a build that already has E1.

**The two reverted experiments are preserved as verified-applicable patches** in the tracked
directory **`bench/experiments/`**, with a `README.md` carrying provenance, verification status and
apply instructions. They are *not* under `bench-results/`, because that whole directory is
git-ignored (`packages/node-sql-parser/.gitignore:11`) and would not survive into the next run.
`bench/experiments/` mirrors the existing `bench/investigation/` convention (tracked, explicitly
"diagnostic only, not part of the frozen score"); I verified nothing enumerates `bench/`
subdirectories, no identity hashes it, and no stage asserts a clean tree.

| patch | files | hunks | applicability (verified) |
| --- | --- | --- | --- |
| `bench/experiments/E2-discarded-metadata.patch` | `select.ts`, `context.ts` | 20 | `git apply --check` clean from repo root; `-p3` from the package dir |
| `bench/experiments/E3-expression-redundancy.patch` | `expressions.ts`, `scanner.ts` | 14 | same |

No patch is kept for **E1** — it is the applied change, already present in
`src/mysql-fast/codes.ts` in this working tree. Keeping a patch for an already-applied change only
invites a double-apply.

Note that E2's patch includes the `context.ts` duplicate-declaration fix described above, so it
type-checks as-is. E2 and E3 were re-measured as neutral-to-positive individually; they are
reverted on measurement, not on correctness.

Two results need care:

1. **E3 does not stack on E1.** `e1` alone is 0.9706 but `e1e3` is 0.9799 — adding E3 to E1 made
   the build 0.93% *slower*, even though E3 alone is 1.22% faster than control. The gap is ~2× the
   measured layout bias, so it is probably a code-layout interaction rather than E3 becoming
   harmful, but it is not large enough to call. It is re-measured with more pairs before the
   finalist is chosen.
2. **The `base` arm is reported only from its first run.** `base` (only E2's item-1
   `entryQualSegment` swap) measured 1.0143 with sd 0.0072. A second `base` run gave 1.0056 with sd
   0.0317 and a *different bundle sha* (`2775f1866dde` vs `9b4397cb5b5d`) because the E2 agent wrote
   `select.ts` between the two builds. The second run is **discarded as contaminated**, and this is
   the one measurement in this report where a concurrent agent invalidated a number. All matrix arms
   afterwards were run with no agent writing source.

### E2 failed its own gate and was fixed

The first matrix run lost four arms (`e2`, `all`, `e1e2`, `e2e3`) to a typecheck failure:

```
src/mysql-fast/context.ts(27,7): error TS2300: Duplicate identifier 'tableAliases'.
src/mysql-fast/context.ts(28,7): error TS2300: Duplicate identifier 'dmlSubqueryTables'.
src/mysql-fast/context.ts(36,3): error TS2564: Property 'tableAliases' has no initializer …
```

The E2 agent converted the three per-parser lists to materializing getters and removed them from
the constructor, but deleted only `columnList`'s original field declaration — `tableAliases` and
`dmlSubqueryTables` were left declared *and* defined as getters. It could not have caught this
itself: I had forbidden it to run `tsc` so the box stayed idle for measurement, which is exactly why
the matrix type-checks every arm before timing it. **The gate did its job.**

Fixed directly rather than re-spawning an agent, because the diagnosis was already exact and the
fix is mechanical: the two orphan declarations were removed and their doc comments moved onto the
getters they describe (keeping the documentation rather than dropping it). `npm run typecheck:src`
then passed, and the four arms were re-run.

### Confirmation at 12 pairs, per-family deltas, and mechanism proof

**12-pair re-measure of the two best arms** (same protocol, fresh processes):

| arm | 8 pairs | 12 pairs | control faster | repeatability |
| --- | --- | --- | --- | --- |
| `e1` | 0.9706 | **0.9693** (−3.07%) | **0/12** | 0.13% |
| `e1e3` | 0.9799 | 0.9739 (−2.61%) | 0/12 | 0.60% |

`e1` is both faster and far more reproducible run-to-run. The `e1` vs `e1e3` gap at 12 pairs
(0.46%) is inside the ~0.5% layout bias, so I do **not** claim E3 is harmful — only that E1 alone
is the better and tighter single change, and the smaller diff. Raw: `$CONTROL_DIR/s3/ab-{e1,e1e3}.json`.

**Per-family deltas, finalist vs control** (`bench-results/prof/families.sh`, disjoint family ID
subsets in manifest order, shared warmup, full pass timed before and after the sweep):

| family | rows | cand ms | ctrl ms | Δ |
| --- | --- | --- | --- | --- |
| expression | 10,183 | 80.0 | 82.4 | −2.9% |
| memory | 7,119 | 60.3 | 61.4 | −1.7% |
| ctas_types | 4,289 | 53.5 | 55.7 | **−4.0%** |
| select | 1,769 | 26.0 | 26.7 | −2.3% |
| mvcc_select | 1,776 | 24.5 | 24.4 | +0.5% |
| join | 707 | 12.3 | 13.0 | **−5.4%** |
| raw_only / insert / delete / setup / replace / mvcc / perf_schema / client_opts / info_schema | 1,891 | 17.3 | 17.6 | −1.5% avg |
| update | 319 | 4.9 | 4.8 | **+2.1%** |
| ddl / lock | 438 | 3.3 | 3.3 | +0.9% / +0.3% |

**No material family regression.** The only family above +2% is `update`, at +2.06% on 319 rows
contributing 4.9 ms of 284 ms (1.7% of total). That is inside the noise of this protocol, which
showed a 9.5% full-pass drift within a single process on the same run (control 309.7 ms before the
family sweep, 282.8 ms after) and a sum/full reconciliation ratio of 0.944 (control: 0.949). The
gains land where the mechanism predicts — the word-token-heavy families.

**Mechanism proven by counter, not inferred.** Re-running the scratch counters on the finalist
(`count.mjs` for `scanRaw`, plus `count-kw2.mjs` re-anchored on E1's new `wordCodeFor`; the
original `count-kw.mjs` correctly *refused* to patch the finalist because its anchor
`if (KW_LEN[code] !== len) continue;` no longer exists — the anchor-exactness rule doing its job):

| metric (one corpus pass) | control | E1 finalist | Δ |
| --- | --- | --- | --- |
| `wordCodeFor` entries | 238,649 | 238,649 | **0.0%** |
| **bucket iterations** | **2,158,957** | **320,964** | **−85.1%** |
| length-matching candidates visited | 320,964 | 320,964 | **0.0%** |
| character comparisons | 688,213 | 688,213 | **0.0%** |
| keyword hits | 128,967 | 128,967 | **0.0%** |
| `C_WORD` fall-throughs | 108,533 | 108,533 | **0.0%** |
| `scanRaw` entries | 402,054 | 402,054 | **0.0%** |
| iterations per entry | 9.05 | **1.34** | −85.1% |

Exactly the intended 1,837,993 wasted length-reject iterations are gone and **every observable
quantity is byte-identical** — same entries, same candidates examined, same character comparisons,
same hits, same fall-throughs, same statement totals (28,134 ok / 8 rejected). The change does what
it claims and nothing else.

**Post-E1 profile** (finalist, 5,756 samples, 6,194.8 ms sampled, 290.8 ms/pass):

| function | control self | finalist self | absolute |
| --- | --- | --- | --- |
| `scanRaw` | 15.96% (1059.2 ms) | **15.15%** (938.5 ms) | **−11.4%** |
| `parseSelectBlock` | 3.37% | 3.87% | share rises as the total shrinks |
| `parseWordPrimaryAt` | 2.69% | 3.13% | " |
| `upperAt` | 2.45% | 2.37% | |
| `code` | 2.44% | 2.19% | |
| `reservedCodeAt` | 1.94% | 2.10% | |

`scanRaw` remains the largest single item at 15.15% of self time, and the profile is still flat:
top 14 functions = 43.4%.

### Frozen finalist

| item | value |
| --- | --- |
| arm | **`e1`** — E1 only |
| git HEAD / branch | `209211e` / `fast-parser` (no commits made) |
| changed files vs HEAD | `src/mysql-fast/codes.ts` only, **+43 / −4** |
| `codes.ts` sha256 | `880afb9a05a8507d681c0864ceee8cd600655db4b0a81680dbe48b523c6613f6` |
| `src/` tree sha256 | `88f1cf2a7543d7738ab0bc29cb93af627e55a48ce17ae8505532ca35ef3e81ed` |
| `build/mysql.mjs` sha256 | **`58271e9cfb0c505531b6ff1b62447bde95956f0c2cf9cd70a5c7c1a32858a6cb`** |
| `build/mysql.js` sha256 | `d1e83400daa9dd4035d1dc514cb436c7c6cec1526720825cdf98ff80a671ba1c` |
| peggy build sha256 | `481204e422766bfef564584eb3d08b289c2ee55ca6f63049c02cf5a6a659122c` — **unchanged from control**, as expected since the Peggy grammar was not touched |
| saved copies | `$CONTROL_DIR/final-e1.{js,mjs}`, hashes in `$CONTROL_DIR/s4/finalist-e1.txt` |

**The frozen finalist's bundle hash `58271e9cfb0c` is identical to the bundle that was timed in the
`e1` arm**, so the measured number and the shipped artifact are the same bytes. `expressions.ts`,
`scanner.ts`, `select.ts`, `ast.ts`, `context.ts`, `constants.ts` and `mysql-fast.ts` were each
`diff -q`'d against `bench-results/pristine/` and confirmed byte-identical to HEAD.

### E1 implemented and independently verified — two-level keyword index

A haiku subagent implemented E1 in `src/mysql-fast/codes.ts` only (+43/−4): a `(first letter,
length)` second-level index over the existing `KW_START`/`KW_CODES`/`KW_LEN` buckets, **derived at
module load by a counting pass plus prefix sum plus fill pass** rather than hand-written, so it
cannot drift from the data it indexes. `wordCodeFor` now walks only candidates whose first letter
*and* length already match, so the `KW_LEN[code] !== len` reject disappears. Tables total ≈2.9 KB
(`KX_START` Int32Array(514), `KX_CODES` Int32Array(214)). Expected: 9.05 → ~1.34 iterations/entry.

**I did not trust the implementing agent's own 1.06M-probe fuzz.** `bench-results/prof/verify-e1.mts`
re-derives a reference `wordCodeFor` by parsing the four `KW_*` literals out of the **pristine**
`codes.ts` (from `git show HEAD:`) and fuzzes it against the edited function imported from `src/`:

```
pristine tables: KW_START=129 KW_CODES=214 KW_LEN=256 KW_TEXT_LOWER=256 C_WORD=2
table invariants: OK (bucket letter matches text[0], KW_LEN matches text length, all lengths in 1..19)
duplicate spellings: none across 214 codes (so result is order-independent)
differential fuzz: 1,027,142 probes, 0 mismatches
E1 VERDICT: EQUIVALENT to the pristine algorithm
```

The invariant checks matter because the rewrite *assumes* them: it drops the length test (so
`KW_LEN[code]` must equal the text length) and re-buckets by first letter (so each code must sit in
the bucket matching its own spelling), and order-independence needs no duplicate spellings. All
three hold on the real tables. Probe set: every keyword in 4 casings × 4 paddings, exhaustive
single-character substitution and deletion over a 57-char alphabet for every keyword, plus 500k
random strings of length 0–25 with interior sub-spans.

Hand-checked separately: the prefix-sum writes at most index `26*19 + 19 - 1 + 1 = 513 = cells`
into an array of length `cells+1 = 514`, and `wordCodeFor`'s guards bound `len` to 1..19 and `f` to
`{95} ∪ [97,122]`, so the cell index cannot go out of range.

### E3 implemented and verified — six redundancy removals in the expression/scanner path

A haiku subagent implemented all six assigned items in `expressions.ts` (+65/−…) and
`scanner.ts` (+38/−1). It also **corrected two factual errors in my own brief**, which is the
reason to brief precisely and check the reply:

- I said `textAt(...).startsWith('0x')` was case-insensitive. It is not — `textAt`
  (`tokens.ts:417-419`) returns the **raw** span, so the old test was lowercase-only. The
  replacement byte tests reproduce that exactly rather than "fixing" it into a behaviour change.
- I said `DIGIT_SPLIT_KEYWORDS` had 35 spellings; it has **34**. The new length-bucketed table is
  derived from the existing set, so it cannot drift either way.

I re-verified every load-bearing claim myself instead of accepting the report:

| claim | how verified | result |
| --- | --- | --- |
| `stream.source` exists (new code reads it) | `tokens.ts:598` `get source(): string { return this.input }` | ✅ |
| `TYPED_LITERAL_TYPES` from `CODE_UPPER` ≡ old `upperAt(index).toLowerCase()` | `tokens.ts:270-282`: for `code !== C_WORD`, `upperAt` returns `CODE_UPPER[code]` verbatim | ✅ and the site keeps a `?? stream.upperAt(index).toLowerCase()` fallback for any unmapped code |
| `parseColumnRef`'s hoisted `endCode` is always assigned before use | enumerated every exit of its `for(;;)`: exactly one `break` (the `!== C_DOT` test), all other exits `return` | ✅ |
| removing the SOUNDS re-test is safe | `C_WORD = 2`, `C_FIRST_KEYWORD = 42`; `BIN_LEVEL` is written only for named operator/keyword codes and for `COMPARISON_CODES` members, and `C_WORD` is neither → `BIN_LEVEL[C_WORD] = 0`. `level` has exactly two writes in `climbLoop`, so `level === 4 && code === C_WORD` is reachable **only** via the loop-top SOUNDS override | ✅ |
| the hoisted `notFollow` peek cannot move a fill point | it is gated on `code === C_NOT`; for a `C_NOT` head the intervening tests (`COMPARISON_CODES[code]`, `C_IS`) are both false and touch neither `p.index` nor the stream | ✅ |
| `c === ref \|\| c - 32 === ref` ≡ `toUpperCase()` compare | the span is `[A-Za-z_]` only (`splitAt` is the first digit/`$`); refs are uppercase or `_`. Uppercase−32 lands in 33–58, `_`−32 = `?` (63) — neither can equal a ref, so no false match; lowercase−32 maps exactly onto A–Z | ✅ |

One residual, argued rather than measured: the new byte tests read `charCodeAt(start+1)` on the
**source**, where the old code read inside `textAt`'s slice. That differs only if a `C_HEX`/`C_BIT`
token were one character long, which `scanPrefixedLiteral`/`scanQuotedLiteral` cannot produce
(`0x…`, `0b…`, `x'…'`, `b'…'` are all ≥3 chars). Covered by the corpus oracle check below.

**Recorded caveat:** `codes.ts` carries the header `GENERATED by bench-results/impl-a/gen-codebook.mts
— do not edit by hand`. I checked whether that matters: the generator exists but is referenced by
**no** npm script, rollup config, gulpfile or bench script, and it lives under ignored
`bench-results/`, so nothing regenerates `codes.ts` and the hand edit is what ships. The header is
nonetheless a maintainability trap for whoever next runs that generator; flagged in the report
rather than silently left.

### Choice: measure corpus frequency before spending an experiment on a code path

Both mapping subagents reasoned structurally — "this allocates, therefore it costs". That is only
true if the path executes. Counting statement shapes directly in the 28,142-statement corpus:

| shape | count | share |
| --- | --- | --- |
| `WITH`-led statements | **0** | 0.00% |
| index-hint clauses (`USE`/`FORCE`/`IGNORE INDEX`) | **0** | 0.00% |
| locking-read clauses (`FOR UPDATE`/`LOCK IN SHARE MODE`/`FOR SHARE`) | **43** | 0.15% |
| `SELECT` statements | 15,304 | 54.4% |

This **voided three of E2's five assigned items before any code was written**: the
`buildTableList` leak through `tryWithStatement`→`parseSelectFromSeed` (real, and confirmed —
`parseSelectFromSeed` at `select.ts:3374` takes no `buildTableList` parameter and always builds
`Array.from(new Set([...seed.tables, ...parsed.tableList]))` at `:3377`, which `astOnlyBody`
discards) cannot matter because no corpus statement is `WITH`-led. Likewise `parseIndexHints`'
discarded array never executes.

**Correction to a verification error I made here.** I initially reported that subagent A's item 1
was stale, because grepping `select.ts:3824/3986/4045` showed all three already calling
`entryQualSegment`. That conclusion was wrong: I grepped the **working tree**, which the E2 agent
had already edited. Against `git show HEAD:` the pristine file really does have
`entry.split(QSEP)[1]` at all three sites, with `entryQualSegment` used only at `:4348`. Subagent
A's claim was correct and the change is a real one. **Lesson recorded: when subagents are editing
concurrently, verification must read `git show HEAD:<path>` or `bench-results/pristine/`, never the
live working tree.**

E2 was therefore **re-targeted mid-flight** at work that executes once per SELECT or once per
column: the five per-`FastSelectParser` arrays (its constructor is 2.14% of all self time, the
second-largest addressable item found), the four per-ast-only-SELECT `columnList`/`tableList`
sentinel arrays (~15,133×4 per pass), the per-projection-item `{head:…}` options bag, `FromCtx`
and the `{item,dual}` wrapper per `parseFrom` (10.52% cumulative), and the 10-field `engineSave`
per backtracking attempt at nine sites.

Two things were explicitly placed **off limits** because the measured evidence did not support
them:
- `ast.ts:397`'s `{ position: null }` reaches the returned AST, so sharing one constant would make
  separately-returned trees alias — and TODO.md §3 requires that mutating a returned tree cannot
  affect another. Left allocating.
- A shared module-level array for the N2 sentinels is allowed **only** on proof that nothing ever
  writes to them, and `Object.freeze` is banned because it can deopt hot paths.

## §4 Keep reproducible gains and verify once — DONE

### `npm run verify:mysql:exhaustive` on the frozen finalist: **ALL PASS**, 30/30 stages, 1073.2 s

Run once, sources frozen, log dir `bench-results/verify-2027-01-01T16-34-03-605Z`.

```
build-release 5.0  build-peggy 4.2  lint 2.2  typecheck 0.4  mocha 10.2  types 104.5
both-builds 1.6  reference 3.3  workload-compare 3.0  edge-candidate 0.7  peggy-vs-release 24.5
guard-cases 0.4  guard-audit 46.7  guard-audit-selftest 0.9  corrections-release 0.3
corrections-peggy 0.3  compare-selftest 0.1  candidate-control 31.0  semantics 122.4
difftest-a 221.5  difftest-b 296.5  difftest-refresh 158.8  combinations-full 9.0
route-report 4.1  fixture-routes 3.8  corpus-guards 2.5  reference-quick-selftest 11.2
verify-propagation 0.2  corpus-check 0.2  timing-smoke 3.8        -> every stage PASS
```

| check | result |
| --- | --- |
| release build sha256 | `58271e9cfb0c505531b6ff1b62447bde95956f0c2cf9cd70a5c7c1a32858a6cb` — **identical to the bundle that was timed** |
| peggy-only bundle sha256 | `c675d27b177bb33a87f7ac3e4c915e849273d9e571acd1758147275f2335a6f1` |
| reference bundle sha256 | `c675d27b177bb33a87f7ac3e4c915e849273d9e571acd1758147275f2335a6f1` — **peggy-only == reference**, so the Peggy grammar is untouched |
| reference manifest identity | `114df6c9b65200626d2c30c314cd19617b5d633aff292f719d3849a7d44feaa7` ✓ |
| population counts | workload 28,142 · variants 124,705 · fixtures 4,351 · edge 10 |
| mocha | **1763 passing**, 0 failing (same count as the last known-green run on this tree) |
| difftest a / b / refresh | **41/41 · 76/76 · 1/1 — 118 scripts, 0 fail** |
| semantics sweep | 124,705 variants, PASS |
| corpus-check | `equal: true`, 688 files compared, 28,142 reader occurrences, 0 mismatched files |

**timing-smoke needed no pass-count change.** TODO.md §4 says to raise only its pass count if a
sample would fall below 500 ms. With the stock `passesPerSample = 2` the samples were 677.7 /
605.1 / 564.5 ms — all above the floor — so the stage was left exactly as configured. (It would
only need raising if a future build got faster than ~250 ms/pass.)

**Pre-existing-red check.** The last known-green exhaustive run on this tree
(`bench-results/verify-2026-12-31T18-25-44-377Z`) was also 41/41 difftests, mocha 1763 passing,
corpus-guards 0 failing, all stages exit 0. So this tree has **no pre-existing red difftests**, and
every green result above is a clean pass rather than a matching failure. (`verify-propagation`
printing a FAIL line and exiting 1 is the stage's *designed* behaviour — it is a failure control —
and it reported PASS in both runs.)

### Supplemental checks — every required count exact

Run once, serially, on the frozen finalist (`bench-results/prof/supplemental.sh`, logs in
`$CONTROL_DIR/s4/`, audit in `$CONTROL_DIR/audit/audit.json`).

| check | required by TODO.md §4 | measured |
| --- | --- | --- |
| `bench/roundtrip.mjs` | 4,351 fixture round trips **per API** | `astify.pass = 4351, astify.fail = 0`; `parse.pass = 4351, parse.fail = 0` ✓ |
| `bench/dml-routes.mjs --require-native` | 2,373 native DML fixtures | select 1594 + update 292 + delete 216 + insert 130 + call 40 + replace 38 + load_data 37 + values 18 + table 8 = **2,373** ✓ |
| `bench/dml-audit.mjs` | 28,134 native accepts | `calls 28142 − rejectedCount 8 = 28134` ✓ |
| `bench/dml-audit.mjs` | **the same eight trapped rejects per API** | `astify.trapped = 8` and `parse.trapped = 8` with identical `byReason` (`scan:string` 4, `date-interval-argument` 2, `unexpected-token` 1, `set-form` 1); `missIdsAstifyVsPeggy144` and `missIdsParseVsPeggy144` both `{same: 8, onlyMine: [], onlyTheirs: []}` ✓ |
| must be **empty** | `unexpectedReleaseThrows`, `parityDiffs`, `peggyNondet` | all three `[0]` — empty ✓ |
| no skipped comparisons | — | no `skip*` counters anywhere in `audit.json` ✓ |
| no control substitution | — | `control.routeReportBuildSha256 = 282bb1f48db4e6ef4098abf2bc5581e2e96696600c464474eb7bfda54af0b0b6` = the frozen control bundle; `controlDir` is the real control; `partitionMatches`, `rejectedMatchesFrozen`, `subsetsDeclinesMatchPeggy144` all `true` ✓ |
| `corpus-types.mts` | — | completed, `emptyResult: 4`, no failures |
| `guard-selftest.mts` | — | `OK` lines, no failures |
| `hint-placements.mts` | — | 5,968 pairs (compact 2958, padded 2958, prehinted 29, extra 23) |
| `hint-placements-negative.mts` | — | `CAUGHT` on every mutation — negative tests firing as designed |
| `hint-overhead.mts routes` | — | `failures 0`, `exit: 0` |

### Scoring runs (serial, on the frozen finalist)

**Official score** — `node bench/mysql.mjs --corpus "$CORPUS" --pairs 6 --expect baseline
--passes-per-sample 4 --out "$CONTROL_DIR/full.json"` (`PASSES = max(4, ceil(750/308.7)) = 4`, from
a pilot that measured the control at 308.7 ms/pass):

```
protocol        pairs 6, warmup 3, samples 3, passesPerSample 4, minSampleMs 500,
                pairOrder: baseline first on even pairs, candidate first on odd
baseline  8764fcb  median  6159.1 ms/pass   (per pair: 6122 6155 6279 6164 6077 7235)
candidate E1       median   284.4 ms/pass   (per pair: 290.8 278.0 292.5 275.6 304.8 277.7)
SPEEDUP  21.66x     paired ratios 21.05 22.14 21.47 22.36 19.94 26.05
target   {targetSpeedup: 100, speedupMeetsTarget: false, oracleZeroDifferences: TRUE, met: FALSE}
```

`oracleZeroDifferences: true` means the finalist's AST is identical to the reference across the
whole corpus. The 26.05 pair is an outlier caused by the *baseline* arm (7235 ms vs its ~6150 ms
usual), not by the candidate; the median is used, per protocol.

**Same-protocol ratios against the other two pinned references** (`ab.mjs`, alternating fresh
processes, order swapped, parity-gated):

| comparison | A ms/pass | B=finalist ms/pass | ratio | direction | target | met |
| --- | --- | --- | --- | --- | --- | --- |
| finalist vs **control** (start tree, incl. handoff pool fix) | 304.4 | 297.3 | **0.9693** | finalist 1.0316× faster, **−3.07% time**, 12 pairs, **0/12** control wins | — | — |
| finalist vs **`89e3dba`** | 346.7 | 295.6 | **1.1714×** | 8/8 | 5.5× | **NO** |
| finalist vs **`a7c1b27`** (pre-pooling) | 338.0 | 296.5 | **1.1416×** | 8/8 | — | — |
| finalist vs **`8764fcb`** | 6159.1 | 284.4 | **21.66×** | official run above | 100× | **NO** |

A cross-check of the baseline ratio through the scratch `ab.mjs` was **refused by its own parity
gate** (`assert sigs.size === 1`, actual 2): the pre-fast-path `8764fcb` build traps **7** rejects
while every fast build traps **8**, so their outcome signatures legitimately differ. That is the
gate working, not a failure — `bench/mysql.mjs --expect baseline` compares against the baseline's
own oracle and is the authoritative number. Recorded so the missing cross-check is not mistaken for
an omission.

**INSERT VALUES shapes** (`bench/insert-values.mjs … 6`), finalist:

| shape | rows | candidate ms/call | speedup vs `8764fcb` | improvement vs control |
| --- | --- | --- | --- | --- |
| mixed | 1,000 | 0.58 | **247.2×** | 0.991 |
| mixed | 10,000 | 6.01 | **225.8×** | 1.000 |
| expr | 10,000 | 22.92 | **67.3×** | 1.005 |
| varied | 10,000 | 8.96 | — | 1.051 |
| numbers | 10,000 | 3.04 | — | 1.001 |
| params | 10,000 | 1.84 | — | 1.016 |
| late | 10,000 | 6.25 | — | 0.998 |

Two things follow. **E1 is neutral on every bulk-INSERT shape** (0.991–1.051, all inside the
±7–15% floor of that harness established in §2), which is expected: E1 speeds up *keyword*
classification, and these shapes are dominated by literal and parameter scanning. And the 100×
target is **not uniformly missed** — bulk `INSERT … VALUES` already runs at 225–247× the baseline,
and `expr` at 67×. The corpus score of 21.66× is dragged down by its 28,142 mostly-short
statements (61 bytes, 14.3 tokens each), where per-statement overhead rather than scanning
dominates.

## Headline result, and what it means for the two targets

| | control (start tree `209211e`) | **E1 finalist** | target | met |
| --- | --- | --- | --- | --- |
| corpus ms/pass (official protocol) | 292.3 *(worker protocol)* | **284.4** | 61.9 | — |
| vs `8764fcb` | 21.17× | **21.66×** | **100×** | **NO** — `target.met: false` |
| vs `89e3dba` | 1.179× | **1.1714×** | **5.5×** | **NO** |
| vs `a7c1b27` (pre-pooling) | 1.116× | **1.1416×** | — | — |
| oracle differences | 0 | **0** | 0 | yes |

**100× is not claimed.** `target.met` is `false`; the honest speedup is **21.66×**, against a
100× target. **5.5× vs `89e3dba` is not met either** — measured separately as **1.1714×**, per
TODO.md's instruction to report it apart from the 100× claim. The incremental gain over the
starting tree including the handoff's pool fix is **1.0316× (−3.07% time)**, 12 pairs, 0/12
control wins, with byte-identical oracle output.

**Remaining budget.** 100× needs 61.9 ms/pass; the finalist is at 284.4 ms/pass. Closing that
requires eliminating a further **78.2%** of all remaining parse time — and the two targets are the
same requirement, since 5.5× vs `89e3dba` needs 63.0 ms/pass. §3 explains why that is not reachable
by removing hot spots: the profile is flat (top 20 functions = 50.5%, 347 functions below 0.5%
account for 28.3%), GC is only 1.37%, the largest single item (`scanRaw`) is 15.15% and is an
irreducible leaf, and the largest addressable inefficiency found anywhere in it was the 2.16M
keyword bucket iterations that E1 removed. The measured ceiling on the *whole* of §3's
"remove discarded metadata" line of attack was ~1.4%, bounded by GC.

**What was kept and what was reverted, and why:**

| experiment | measured | decision |
| --- | --- | --- |
| **E1** two-level keyword index (`codes.ts`, +43/−4) | **−3.07%**, 0/12 control wins, mechanism confirmed by counter (−85.1% bucket iterations, every observable identical) | **KEPT** — the shipped change |
| E2 discarded metadata (`select.ts`, `context.ts`) | +0.29% alone; hurt every combination it joined | **REVERTED** — correct and gate-passing, but no measured gain to justify five materializing getters, a shared sentinel array, a deleted public interface and a changed `parseItem` signature |
| E3 expression redundancies (`expressions.ts`, `scanner.ts`) | +1.22% alone; did not stack with E1 | **REVERTED** — E1 is the better single change and the smaller diff |

Reverted work is preserved as verified-applicable patches in the tracked directory
`bench/experiments/` (see §3), not discarded.

## Allocation changes

E1 removes **loop iterations, not allocations**, so no material allocation change is expected — and
none was observed:

| | control | E1 finalist |
| --- | --- | --- |
| GC self time (mixed-pass CPU profile) | 91.1 ms (1.37% of sampled) | 88.4 ms (1.43% of sampled) |
| total sampled | 6638.6 ms | 6194.8 ms |

GC's **share** rises only because the denominator shrank; its absolute time is flat within noise.
The two experiments that *did* target allocation (E2: five per-parser arrays made lazy, four
sentinel arrays per ast-only SELECT, one options object per projection column; E3: two
whole-literal `textAt` slices per `0x`/`0b` test, one upper-then-lower string per typed literal, one
slice+uppercase per digit-split word) measured **+0.29%** and **+1.22%** respectively — consistent
with GC being only 1.37% of self time. That is the empirical version of the bound argued in §3:
on this workload, allocation removal is a ~1% lever, not a ~10% one.

Peak-RSS figures were also collected (control 296.9 MiB, finalist 286.3 MiB, `8764fcb` baseline
722.3 MiB) but they come from worker runs with **different** `--warmup-passes`/`--passes-per-sample`
settings, so they are reported as context only and **not** as a controlled memory comparison. The
`8764fcb` baseline's 722.3 MiB vs the fast path's ~290 MiB is the one such figure large enough to
be meaningful across that protocol difference.

## Reproducing this report

Everything below runs from `packages/node-sql-parser/` on Node 24. `bench-results/AST_ENV.sh`
carries `CONTROL_DIR`/`CORPUS`/`INSERT_CONTROL`/`HINT_BASE`/`HINT_BASE_SRC` across shells; source
it first. **All timing commands must run serially on an idle host** — this is a 2-core box.

```bash
. bench-results/AST_ENV.sh                       # CONTROL_DIR, CORPUS, and the hint/insert exports
node bench/manifest.mjs verify --corpus "$CORPUS"   # must print identity 114df6c9b652…, 28142 calls

# §1 control (already saved; rebuild only if CONTROL_DIR is lost)
npm run build:mysql && npm run build:mysql:peggy && npm run generate:guards:mysql
node --import tsx bench/route-report.mts --build "$INSERT_CONTROL" --corpus "$CORPUS" --out "$CONTROL_DIR/routes"
node bench/dml-subsets.mjs --corpus "$CORPUS" --route-subsets "$CONTROL_DIR/routes/subsets.json" --out "$CONTROL_DIR/families.json"
node --import tsx bench/lexer-check.mjs          # expect growth {control:14, candidate:14}

# §2 the tighter INSERT harness and its floor / dynamic-range arms
WARM=10 CALLS=50 A="$CONTROL_DIR/mysql.mjs" B="$CONTROL_DIR/mysql.mjs" \
  node bench-results/expr-harness/probe.mjs expr 10000 astify --pairs 8      # same-file floor
A="$CONTROL_DIR/mysql.mjs" B=bench-results/peggy-build/mysql.mjs \
  WARM=3 CALLS=5 node bench-results/expr-harness/probe.mjs expr 10000 astify --pairs 3   # 0.0203

# §3 profiling (scratch drivers; bench/investigation/* is pinned to the 8764fcb hash and cannot be used)
node bench-results/prof/replay.mjs --build "$CONTROL_DIR/mysql.mjs" --warm 3 --passes 3 --per-family
node --cpu-prof --cpu-prof-dir "$CONTROL_DIR/s3/cpuprof" bench-results/prof/replay.mjs \
  --build "$CONTROL_DIR/mysql.mjs" --warm 3 --passes 15
node bench-results/prof/analyze.mjs    "$CONTROL_DIR"/s3/cpuprof/*.cpuprofile --top 32
node bench-results/prof/cumulative.mjs "$CONTROL_DIR"/s3/cpuprof/*.cpuprofile --top 34
node bench-results/prof/count.mjs    "$CONTROL_DIR/mysql.mjs" "$CONTROL_DIR/s3/c1.mjs"
node bench-results/prof/count-kw.mjs "$CONTROL_DIR/s3/c1.mjs"  "$CONTROL_DIR/s3/c2.mjs"
node bench-results/prof/replay.mjs --build "$CONTROL_DIR/s3/c2.mjs" --warm 0 --passes 1 --counters \
  > "$CONTROL_DIR/s3/counts2.json"
node bench-results/prof/show-counts.mjs "$CONTROL_DIR/s3/counts2.json"

# §3 correctness of E1, independent of the agent that wrote it
node --import tsx bench-results/prof/verify-e1.mts        # 1,027,142 probes, 0 mismatches

# §3/§4 measurement: floor, ablation matrix, per-family deltas
A="$CONTROL_DIR/mysql.mjs" B="$CONTROL_DIR/mysql.mjs" \
  node bench-results/prof/ab.mjs --pairs 8 --passes 4 --warm 3 --label corpus-same-file-floor
bash bench-results/prof/matrix.sh <control|e1|e2|e3|e1e2|e1e3|e2e3|all|null> 8
bash bench-results/prof/families.sh "$PWD/build/mysql.mjs" e1

# §4 freeze, verify, score
bash bench-results/prof/freeze.sh e1     # then rebuild if the script aborts before the build step
npm run verify:mysql:exhaustive          # 30 stages, ~18 min, ALL PASS
bash bench-results/prof/supplemental.sh  # the eight §4 checks plus full.json and the INSERT runs
```

### Raw sample paths

All under `$CONTROL_DIR` = `bench-results/control-ast-start.IPky21/`:

| path | contents |
| --- | --- |
| `HASHES.txt` | control bundle + `src/` tree + git revision hashes |
| `mysql.js`, `mysql.mjs`, `src/`, `test/` | the frozen control bundle, sources and corpus |
| `routes/`, `families.json` | control route report and DML family subsets |
| `final-e1.js`, `final-e1.mjs` | the frozen finalist bundles |
| `full.json` | **official 6-pair score vs the `8764fcb` baseline** |
| `dml.json`, `audit/audit.json` | native DML routes and the DML audit (rejects, parity, control block) |
| `expr-vs-a7c1b27.r{1,2,3}.json`, `expr-self-floor.r{1,2,3}.json` | §2 prescribed-harness arms |
| `mixed-{1000,10000}.json`, `expr.json`, `{varied,numbers,params,late}.json` | §4 INSERT scoring runs |
| `s2/` (13 files) | corpus reference timings: `corpus-{start,a7c1b27,89e3dba,baseline8764fcb}.json`, §2 scratch-harness arms |
| `s3/` (48 files) | control profile, `cpuprof/`, counters, `ab-*.json` for the 8-pair matrix, `floor-corpus.json`, gate logs |
| `s4/` (29 files) | finalist profile `cpuprof-e1/`, counters, per-family JSONs, 12-pair `ab-e1.json`, `ab-vs{89e3dba,a7c1b27}.json`, all supplemental-check logs, `finalist-e1.txt` |
| `../verify-2027-01-01T16-34-03-605Z/` | all 30 exhaustive-stage logs |
| `../pristine/`, `../edits/e{1,2,3}/` | the pristine and per-experiment source copies the ablation composes from |
| `../prof/`, `../expr-harness/` | the scratch instruments (see the durability caveat below) |
| `bench/experiments/` *(package-relative, **not** under `$CONTROL_DIR`)* | **tracked — the only durable copy of anything listed here**: the two reverted patches + their README |

**Durability caveat, stated plainly.** Everything under `bench-results/` — including the scratch
instruments that made this run's conclusions possible (`prof/replay.mjs`, `prof/ab.mjs`,
`prof/analyze.mjs`, `prof/cumulative.mjs`, `prof/matrix.sh`, `prof/perturb.mjs`,
`prof/count.mjs`, `prof/count-kw.mjs`, `prof/count-kw2.mjs`, `prof/verify-e1.mts`,
`expr-harness/probe.mjs`), the pristine/experiment source copies used for ablation, and the raw
timing JSONs indexed above — is **git-ignored and will not survive a clean checkout**. The patches
and their README were moved to tracked `bench/experiments/` for exactly that reason; the
instrumentation was left in scratch per TODO.md's own instruction to keep experiments under
`bench-results/`, and its essential method is described in §3 and in
`bench/experiments/README.md` so it can be rebuilt rather than assumed present.

## Largest remaining measured cost, and the one next experiment

On the finalist's own profile, `scanRaw` is still the single largest item at **15.15% of sampled
self time** (938.5 ms of 6,194.8 ms), and the profile is still flat — the top 14 functions are only
43.4%. E1 removed the keyword-search waste inside it (bucket iterations −85.1%, `scanRaw` absolute
self −11.4%) but the rest of `scanRaw` is the character loop and the **dispatch chain**, and the
dispatch chain is the un-tried part:

- 402,054 `scanRaw` entries per pass walk up to **12 sequential `if (code === N)` tests** before
  reaching a branch. Measured dispatch distribution: word 59.4% (the **10th** test), operator 25.6%
  (falls through all 12 into `operatorAt`), number 4.3%, string 2.3%, double-quote 1.3%, `@` 0.1%.
- So ~85% of tokens pay 9–12 failed comparisons before dispatching.

**Proposed next experiment: replace the dispatch chain with one 128-entry `Uint8Array` class table
plus a `switch`.** One bounds-checked load and one jump table instead of up to 12 compares; codes
≥128 fall to a single default class. If the chain is ~25% of `scanRaw`'s self time and the table
halves it, that is ~2% of total — measurable at 12 pairs against a `null` arm, which is the
protocol already built here (`bench-results/prof/{matrix.sh,ab.mjs,perturb.mjs}`).

Two things make this worth trying where the alternatives are not:
1. It targets the only remaining double-digit item. Everything else in the profile is ≤3.9%.
2. It is **not** the same as the char-class table rewrite I rejected earlier. That one would have
   replaced *inlined range compares inside a tight loop* with loads, which is as likely to lose.
   This one replaces a **12-way sequential equality chain** — the case where a jump table clearly
   wins — and it must preserve the exact decline order (`u&'` unicode-string before digit-split
   before `wordCodeFor`), which is testable with the existing counter and oracle-parity gates.

Deliberately *not* proposed next: the `code`/`codeAt` current-token cache (addressable ~3–4% self,
but E3 already showed this family of change yields only ~1.2% and does not stack), and anything
around `upperAt`/`reservedCodeAt` string handling, which TODO.md forbids revisiting without new
evidence and for which I have none.
