# Fast parser results

[Work order](BENCH_TODO.md) · [Commands](FAST_PARSER.md) · [Run log](FAST_PARSER_STATUS.md)

## Starting point at `d592e46`

Node 24.24.0, 46 positive SQL fixture files. This diagnostic ran `wrapMysql` from source with default options and the Peggy trap. The committed `bench/reference/mysql.mjs` classified statements and supplied comparison results. All native results matched by deep equality. Recheck with built public APIs and current standalone Peggy before editing. Counts are native hits over fixture occurrences, including duplicates. TABLE is split out from SELECT. WITH counts under its outer statement.

| Family | Calls | Native astify | Native parse |
| --- | ---: | ---: | ---: |
| INSERT | 78 | 62 | 62 |
| REPLACE | 23 | 19 | 19 |
| UPDATE | 235 | 204 | 204 |
| DELETE | 184 | 131 | 131 |
| SELECT | 1,397 | 1,277 | 1,274 |
| TABLE | 1 | 0 | 0 |
| VALUES | 1 | 0 | 0 |
| CALL | 22 | 0 | 0 |
| LOAD DATA | 16 | 0 | 0 |
| Total | 1,957 | 1,693 | 1,690 |

Start with `insert.sql#5` and `replace.sql#8` for the 13 partition misses, `insert.sql#21` for four ROW misses and `insert.sql#61` for the SET alias. The last two INSERT misses are `optimizer-hints.sql#15` and `quoted-names-and-numeric-vars.sql#16`. Large ordinary VALUES already routes natively. Its cost per cell is the first optimization target.

## Measurement environment

Run 2026-12-26/27 on branch `fast-parser` at HEAD `654361d` (uncommitted working tree; ~60 tracked files changed). Node v24.22.1, CPU Neoverse-V3, 2 logical CPUs, MySQL 8.4.11-0ubuntu0.26.04.1 present locally (not needed — see missing checks). Control build frozen at `bench-results/dml-control.2KsZMX/` (`INSERT_CONTROL`/`HINT_BASE`/`HINT_BASE_SRC` pinned to it for the whole run); standalone Peggy rebuilt after every grammar-shared change, bundle check `OK: no fast-parser modules or markers in bundle` at every wave. Corpus workload: frozen manifest `114df6c9b6520062…` (688 files, 28,142 calls), pinned export at `bench-results/corpus-87448e5/test`; the working-tree corpus has since drifted to `b0ec1e64…`/28,086 and every corpus tool now fails loudly on that drift (`--corpus` override added). New sidecar baseline oracle `bench-results/oracle-baseline-114df6c9.jsonl.gz` keyed by build `10816231…` × manifest `114df6c9…` × body `ea9b2ad9…`, 28,142 lines, collected untimed with the unchanged hash-checked `bench/baseline/mysql.mjs`. Committed oracle/reference files byte-untouched (`git diff bench/baseline bench/reference` empty).

Commands: the [commands doc](FAST_PARSER.md) verbatim for setup, short loop and final checks; timing used `npm run bench:time -- --passes-per-sample 3 --expect baseline --corpus bench-results/corpus-87448e5/test` (candidate passes ≈193 ms are under the 500 ms sample minimum, so `--passes-per-sample` is mandatory); per-bucket costs via `difftest/subset-timing.mts --corpus … --ids bench-results/final/dml-subsets.json`; route buckets via `bench/route-report.mts --corpus …` (now derived from the verified manifest — the old `EXPECTED_CALLS = 25610` is gone).

Missing checks, stated: MySQL 8.4 live-server validation was not run this session — no wave accepted any statement the grammar rejects, so the accepted set equals the grammar reference by construction (all parity gates run against it); per-ID costs inside the whole-workload pass are not recorded anywhere (bucket timing is via the subset protocol); subset timings do not reconstruct the mixed pass (candidate bucket sum −15.8%, baseline −3.4% — isolated workers beat their mixed-pass share; ratios valid, sums not additive).

## Step 1 — large INSERT … VALUES

Three measured stages (literal loop → direct no-buffer cursor + per-row compaction → signed-decimal/exponent gate), each kept only on repeated measurements; per-cell details and profiles in [FAST_PARSER_STATUS.md](FAST_PARSER_STATUS.md) §1.1–1.5. Timings below: original = `bench/baseline/mysql.mjs`, starting = control (`d592e46`), final = shipped build; medians of 5 pairs of fresh warmed workers; spread = candidate min–max; RSS = process peak MiB; `speedup` original/final, `improvement` starting/final.

| Shape | Rows | API | Original ms | Start ms | Final ms | Spread ms | Speedup | Improvement | Rows/s | ns/value | RSS orig/start/final | 100× |
| --- | ---: | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | --- |
| mixed | 1,000 | astify | 54.94 | 1.379 | 0.493 | 0.485–0.500 | **111.4×** | 2.79× | 2,026,912 | 82.2 | 148.1/145.9/114.6 | **MET** |
| mixed | 1,000 | parse | 55.02 | 1.376 | 0.502 | 0.500–0.504 | **109.7×** | 2.74× | 1,993,546 | 83.6 | 143.1/148.3/114.0 | **MET** |
| mixed | 10,000 | astify | 486.7 | 18.14 | 6.609 | 6.537–6.928 | **73.6×** | 2.74× | 1,513,034 | 110.2 | 206.4/326.3/299.9 | missed |
| mixed | 10,000 | parse | 487.1 | 18.96 | 6.594 | 5.367–6.864 | **73.9×** | 2.88× | 1,516,549 | 109.9 | 208.1/327.3/292.7 | missed |
| mixed | 1 | astify | 0.115 | 0.004 | 0.004 | 0.0037–0.0040 | 29.9× | 1.12× | 259,451 | 642 | 504.8/93.2/93.6 | n/a |
| mixed | 1 | parse | 0.104 | 0.007 | 0.006 | 0.0062–0.0066 | 16.4× | 1.11× | 158,315 | 1053 | 345.7/89.2/91.2 | n/a |
| numbers | 1,000 | astify | 50.93 | 1.516 | 0.326 | 0.321–0.333 | 156.2× | 4.65× | 3,068,089 | 54.3 | 142.5/143.3/142.5 | — |
| numbers | 1,000 | parse | 50.70 | 1.492 | 0.322 | 0.313–0.329 | 157.4× | 4.63× | 3,103,986 | 53.7 | 137.6/119.5/111.7 | — |
| params | 1,000 | astify | 50.18 | 0.965 | 0.224 | 0.224–0.225 | 224.0× | 4.31× | 4,463,671 | 37.3 | 140.2/107.7/112.9 | — |
| params | 1,000 | parse | 49.57 | 0.958 | 0.227 | 0.226–0.228 | 218.1× | 4.22× | 4,400,457 | 37.9 | 138.8/108.3/111.4 | — |
| late | 1,000 | astify | 55.35 | 1.382 | 0.506 | 0.490–0.508 | 109.4× | 2.73× | 1,975,860 | 84.4 | 152.6/144.5/114.1 | — |
| late | 1,000 | parse | 56.55 | 1.377 | 0.509 | 0.498–0.510 | 111.0× | 2.70× | 1,963,572 | 84.9 | 150.7/145.7/115.8 | — |

Post-acceptance spot (final build incl. step-3 window gate, pairs=3): mixed-1000 astify 0.499 ms, mixed-1 0.0037 ms, mixed-1000 parse 0.486 ms — flat-or-better; orchestrator re-check 119.0×/2.75×. Late-expression behavior: `late` ≡ `mixed` within noise (one expression row at the end of 999 cursor rows costs no prefix re-lex — the cursor never rewinds; counters showed 5,999 cursor / 1 general cells). One-row cells improved 1.11–1.12× vs start; no material small-write regression anywhere.

10,000-row gap quantified: pure cursor cells alone already run ≈4.8 ms at the 1,000-row per-cell rate (≈99× with zero other cost); the residual is the per-row `(`/`,`/`)` stream re-sync plus unavoidable AST/string allocation for 60k nodes (GC down from 16.4% to 7.4%). Closing it needs a stream-sync rework ("stage D", scoped out when the 1,000-row target and steps 2–3 took priority); token retention is already O(one row).

## Step 2 — native DML coverage

Waves 2a scanner comments/version-comments/variables/`:=` → 2b INSERT/REPLACE → 2c DELETE → 2d UPDATE → 2e CALL/TABLE/VALUES ROW/LOAD DATA → 2f SELECT expressions → 2g1 SELECT FROM/join structure → 2h locking + list-merge guards → 2i audit branches (+ COLLATE-binding fix caught by the final mocha gate). Fixture totals grew append-only (1,957 → 2,152 occurrences); existing case IDs stable.

Before → after native counts per API (astify/parse), differences column = AST-deep-equal failures vs standalone Peggy across all fixtures:

| Family | Start | Final (calls, all native) |
| --- | ---: | --- |
| INSERT | 62/62 of 78 | 101/101 of 101 |
| REPLACE | 19/19 of 23 | 28/28 of 28 |
| UPDATE | 204/204 of 235 | 268/268 of 268 |
| DELETE | 131/131 of 184 | 205/205 of 205 |
| SELECT | 1,277/1,274 of 1,397 | 1,468/1,468 of 1,468 |
| TABLE | 0 of 1 | 8/8 of 8 |
| VALUES | 0 of 1 | 9/9 of 9 |
| CALL | 0 of 22 | 37/37 of 37 |
| LOAD DATA | 0 of 16 | 28/28 of 28 |
| **Total** | **1,693/1,690 of 1,957** | **2,152/2,152 of 2,152** |

New declines introduced: none (final `differences` 0, `misses` 0, every wave re-verified). Remaining misses by reason: **none across all groups**. Two documented latent pre-existing bugs fixed en route: `scanQuoted` never decoded `\uXXXX` (real native-vs-Peggy divergence no fixture had exercised) and `src/tables.js` emitted a double `ROW` prefix for VALUES reprints; plus the wrong statement-tail-COLLATE binding (top-level instead of expression suffix on CONVERT/function primaries) caught by `test/select.spec.js:762` in final checks.

**Untested / fallback grammar branches (tracked separately, since zero fixture misses alone does not establish completeness):** per [completeness audit](../bench-results/step2-completeness-audit.md) (43 production groups: 18 fully native, 21 partially, 4 absent) and wave notes; remaining by-design fallbacks, each Peggy-accepted/fast-declined with deep-equal results: SQL batches (`a; b`), top-level `@x := 1`/`RETURN` proc-stmt forms, `subquery-alias@null` order-dependent remap, `IN ((SELECT 1))`, `SELECT ANY(TABLE t)` sqlify round-trip (parse itself native; AST shared with ANY(SELECT…), arms pinned), `SAVEPOINT 1a` scanner boundary, singular `VALUE` unparenthesized source (grammar reject), verb-adjacent `SELECT/*c*/…`, `$`-prefixed/non-ASCII-wide variable names, MODE-exemption whitespace regexes, alias-qualified ODKU LHS, reserved/digit-initial PARTITION names, unexpanded `/*!` residue; unsupported-by-grammar DML commands inventoried (DO, HANDLER, BINLOG, PREPARE/EXECUTE/DEALLOCATE, XA, CHECKSUM/ANALYZE/REPAIR/CACHE/LOAD TABLE family) in `bench-results/step2e-unsupported-dml.md` (SAVEPOINT row corrected). Nondefault options keep falling back (option-gating trap-proven: `{includeLocations:true}`, `{}`, grammarSource all decline reason `options`). Full one-line-per-item evidence list: `bench-results/step2i-notes.md`.

## Step 3 — whole workload

The committed timing driver could not run: its baseline oracle pins the pre-drift 25,610-call manifest and `route-report.mts` hardcoded the same count. Fixed per the work order: counts derived from the verified manifest (throws on drift), fresh untimed baseline expectations collected once with the hash-checked unchanged `bench/baseline/mysql.mjs` onto the frozen 28,142-call manifest, keyed by both hashes in `bench-results/`, wired via additive `--expect baseline` sidecar resolution; committed oracle/reference preserved. `bench/reference/identity.json` fixture-side pin (`044d2de9…`/3,862) is stale vs the current fixture manifest because every wave appended fixtures; refreshing it rewrites committed files, so it was documented, not done — `npm run test:mysql:quick` fails its first identity check because of this (and already failed at HEAD before this run).

Whole-workload and DML-only ratios (fresh paired workers, `--pairs 5 --passes-per-sample 3`; candidate correctness = strict compare vs committed reference: **0 differing IDs of 28,142**, ok 28,134 / error 8 — matching the reference totals exactly; the committed baseline-vs-reference oracle pair itself differs on 1 call, pre-existing, quoted in `bench-results/final/`):

| Measurement | Baseline ms/pass | Candidate ms/pass | Ratio |
| --- | ---: | ---: | ---: |
| Full workload astify (pre-window-gate) | 2,097.6 | 194.1 | **10.85×** (paired min 10.55) |
| Full workload astify (final build) | — | ~190 | **11.06×** |
| DML-only (19,491 calls) astify | 1,506.1 | 107.6 | **13.99×** → ~15.1× final |
| DML-only parse | — | — | **11.65×** |
| DDL complement (8,651) astify | 519.3 | 55.7 | 9.32× |
| peggy-144 bucket astify | 15.3 | 21.7 | **0.71×** (fast-attempt cost on fallbacks) |
| restarts-207 bucket astify | 21.0 | 10.1 | 2.08× |

Reporting target 100× full workload: **missed; gap ≈8.8×** (~163 ms/pass of the 190 ms candidate pass). Remaining contributors by frequency × measured cost: deferred DDL full-route ≈16% of candidate time (work order defers DDL); SELECT AST-allocation/lex floor ≈32% (near the per-cell floor the insert sweep established); peggy tail ≈12% (mostly fallback the original also pays — the 0.71× is the attempt cost, by-design declines); full-route non-DDL DML (bulk INSERT 2,439 calls already 28.9×, UPDATE/DELETE ~14×); whole-pass superlinearity residual ≈16% (not a code target). Drift/notes: 5/10 candidate processes warm-up→sample flagged ≥5% (all speeding up, JIT; sample-internal spread <0.4%); one baseline process outlier (pair-1 2,448 ms vs 2,076–2,113) moved the aggregate spread, paired min kept 10.55×.

Accepted change: OVER-token gate in `windowReferencesMatch` (`src/mysql-fast/window.ts`, +8 lines — provably identical: no contiguous case-insensitive `over` in statement text ⇒ no OVER token exists ⇒ scan result true by construction; quoted/comment spellings still take the scan). Repeated measurements: SELECT ast-only bucket −2.3/−2.4/−5.6% across three alternating runs (no sample overlap vs pre), whole pass 194.1→~190 ms, dml bucket 107.6→99.1–100.4, insert sweep flat, all gates re-green (28,142/28,142 identical, 2,310 specs, 1,762 mocha, routes 0/0, roundtrip FAIL set unchanged).

Evaluated and discarded with numbers: mvcc bulk-INSERT collectMeta (cursor already covers cells; 28.9×, 3.6 µs/call ≈ at floor); UNION restart elimination (157 native restarts cost 1.46 ms total, max win < noise); converting the peggy-144 tail (by-design declines; not per the rules). Next-run candidates named in `bench-results/final/step3-verdict.md`: DDL full-route pass, instrumented decline-reason inventory, parse-role `publicColumnList`, stage D stream-sync rework for 10k-row INSERT.

## Totals

`npm run test:only`: **1,762 passing, 0 failing, 1 pending** (HEAD was 1,761/1/1). `test/types/mysql` spec dir: **2,310 pass, 0 fail** (start: 2,178). `dml-routes`: differences **0**, misses **0**, 2,152 × 2 APIs. `corpus-types`: 4,085 inputs, 0 unexpected rejects. `roundtrip`: 10 FAIL lines, byte-identical to the pre-run control set (0 new; all DDL/set reprints predating this session). Hint benches: placements 5,331 pairs 0 failures, negative 4/4 caught, overhead routes 5,333 pairs, restart new 0. Guard selftest all OK. `npm run build` (all dialects) clean. Accepted changes: step-1 stages A/B/C, step-2 waves 2a–2i + COLLATE fix, step-3 window gate. Discarded: none kept-and-reverted mid-wave; step-3 three candidates rejected pre-implementation with measurements. Nothing committed; ~60 tracked files dirty on `fast-parser`.
