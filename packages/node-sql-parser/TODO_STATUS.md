# TODO_STATUS — ast3 final: §6 verification, scoring, verdict (2027-01-02)

Host: 2-CPU aarch64 (Linux 7.0.0-1009-oracle), Node v24.22.1; all timing serial/idle. Release =
RESTORED e5e0cee control (finalist C). §5: codeAt-memo revert INCONCLUSIVE (main 1.0136 inside
Ccopy 1.0102 / INERT 1.0080 null bands) → tokens.ts restored. **SHIPPED: NO production change.**
Hash gate (pre-verify, post-verify, dml-audit snapshot, end-of-run — 4 checks):
`npm run build:mysql` reproduces build/mysql.mjs `6d831a9c…4f4a` + build/mysql.js `4b13465b…9685`
== §1 `$CONTROL_DIR` = `bench-results/control-e5e0cee.O0t6KE` hashes; `git status` shows src/ clean.
Commands (each from package dir after `source bench-results/ast3/env.sh`):
- `npm run verify:mysql:exhaustive` → `ast3/verify-exhaustive.log`; `node --import tsx bench/lexer-check.mjs` → `ast3/lexer-check.log`
- `node --import tsx bench/{corpus-types.mts,roundtrip.mjs,guard-selftest.mts,hint-placements.mts,hint-placements-negative.mts,hint-overhead.mts routes}` → `ast3/p3-*.log`
- `node bench/dml-routes.mjs --require-native > $CONTROL_DIR/dml.json`; `node bench/dml-audit.mjs --corpus $CORPUS --control $CONTROL_DIR --out $CONTROL_DIR/audit` → `ast3/p3-dml-audit.log`
- `node bench/mysql.mjs --corpus $CORPUS --pairs 6 --expect baseline --passes-per-sample 4 --out $CONTROL_DIR/full.json` → `ast3/p4-full-report.txt`
- `node bench/insert-values.mjs <mixed 1000|mixed 10000|expr 10000> astify 6` + `<varied|numbers|params|late> 10000 astify 6 --vs-control` → `$CONTROL_DIR/*.json`
Section data: `ast3/section{1,2a,2b,3-profile,3-scanning,3-expressions,3-construction,4,5}.md`; raw timing `ast3/timing/{s2b,s31,s32,s33,s5}/`, `ast3/s5/`.

EXHAUSTIVE VERIFY: 30/30 stages PASS, 0 skipped, 0 failures, wall 1543.1 s (incl. lint, typecheck,
types, mocha, semantics 124,705 variants, difftest a/b/refresh, route+fixture reports, guard audits,
failure controls; per-stage logs `bench-results/verify-2027-01-02T05-19-44-150Z/`). timing-smoke
samples 628/563/531 ms ≥500 ms — no pass-count raise. Peggy bundle `c675d27b…` == reference.

SUPPLEMENTAL (§3 REQUIRE all met): corpus-types 4,351 inputs, ok 4,351 per API, 0 crash/type;
roundtrip **4,351/4,351 per API (astify+parse), 0 fail**; guard-selftest OK; hint-placements-negative
4/4 caught; hint-placements 5,968 pairs/API failures 0; hint-overhead routes failures 0, restarts
226==226 new 0 hint-induced 0; lexer-check {fixtures 4351, native astOnly 3726/parse 3726, growth 14==14};
dml-routes --require-native **2,373** native DML fixtures (astify==parse; 40+1594+216+292+38+130+37+8+18),
misses [] differences []; dml-audit **28,134 native accepts** per API, **same 8 trapped rejects** per
API (== frozen peggy144; scan:string 4, date-interval-argument 2, unexpected-token 1, set-form 1),
parity diffs 0, unexpected throws 0, peggy nondeterminism 0, control partition+rejects identical,
no control substitution (release snapshot == §1 hash == Phase-1 hash).

TIMING BLOCKS (process medians ms/pass; ratio=first/second)
§2b C/T/A — b01 264.7/258.3/269.1 · b02 263.8/258.5/273.8 · b03 261.1/259.8/275.7 ·
b04 256.7/258.1/274.8 · b05 261.3/259.9/274.9 · b06 261.9/254.9/270.1; means C 261.58 T 258.24
A 273.05; A/T **1.0595** (1.0418–1.0647, 6/6 A slower), T/C **0.9872** (0.9731–1.0055, 5/6 T
faster), A/C **1.0449** (1.0168–1.0706, 6/6 A slower).
§5 C/F (C, F, C/F) — m01 259.34/257.50 1.0071 · m02 263.66/259.81 1.0148 · m03 264.61/260.06
1.0175 · m04 267.90/260.44 1.0286 · m05 264.61/271.12 0.9760 · m06 261.77/266.79 0.9812 ·
m07 272.39/263.71 1.0329 · m08 263.86/260.98 1.0110 · m09 262.84/256.53 1.0246 · m10 264.96/259.08
1.0227 · m11 263.94/260.72 1.0123 · m12 260.95/262.31 0.9948 → median **1.0136** (0.9760–1.0329),
9/12. Nulls: Ccopy n01–n04 ratios 1.0036/1.0318/0.9632/1.0167 → median **1.0102** (3/4); INERT
(2 decl-order moves, `c3e49c5c…`, zero-diff) l01–l04 0.9997/1.0163/1.0218/0.9943 → median **1.0080**
(2/4). Main inside both null bands → INCONCLUSIVE → tree restored (hash gate above = rebuild proof).
§5 REF/F (REF, F, ratio) — t01 329.13/262.31 1.2548 · t02 333.26/261.28 1.2755 · t03 337.35/262.93
1.2831 · t04 337.86/275.19 1.2278 · t05 329.86/259.75 1.2699 · t06 334.55/264.23 1.2661 → median
**1.2680**, 6/6.

DIAGNOSTICS (§3, 6 blocks each, NOT summable): scanning B/C **0.8287** (6/6 faster) → ≈44.6 ms/pass
bracket; bypass replayed all 402,054 fillOne scanRaw events (373,907 OK ≡ push count + 28,135 END +
12 FAIL), ~37.9k direct/lazy scanner calls + resolver + parser live; hook H/C 1.0647. Expressions
B/C **1.0419** (6/6 SLOWER — negative): 38,431 outer + 27,434 nested skipped, 0 uncovered, but
guard/restore + 163,132-node deep copies cost ≥ the parse skipped; scanner stayed live; H/C 1.8102.
Construction B/C **1.3529** (6/6 SLOWER, −94 ms): 73.62% of 378,264 visible nodes served with ZERO
copies, yet +160 MB retention → GC 9→51 ms/pass; grammar+scanner live; H/C 1.5880.

18-FAMILY (§3.0 C; calls/ms-pass; `ast3/timing/families-C.json`): expression 10,183/67.73 · memory
7,119/56.47 · ctas_types 4,289/44.54 · select 1,769/24.05 · mvcc_select 1,776/18.01 · join 707/10.66
· raw_only 509/5.50 · insert 514/5.18 · update 319/3.11 · ddl 405/2.43 · delete 132/1.18 · setup
173/1.14 · performance_schema 49/0.49 · mvcc 66/0.48 · replace 57/0.47 · lock 33/0.17 · client_opts
29/0.15 · information_schema 13/0.09 → sum **241.84** vs full-pass median **259.21**
(`fullpass-C.json`) = coverage **93.3%**. Profile regions (941 ms): construction 40.2%, scanning
18.2%, token stream 16.7%, expressions 13.0%, other 9.8%, peggy 2.0%.

PRODUCTION OUTCOME: **NONE SHIPPED** — scanner fusion (3,451,984 RAW record ops + 1,121,721 push
ops → 0/pass, all gates green) pilot C/F 0.9965 2/6 TIE → reverted; parseColumnRef transient removal
(~41k/pass) pilot 1.0019 3/6 TIE → reverted; expressions threading already shipped in e5e0cee (§2b
A/T +5.6%); codeAt memo revert (1,486,099 memo ops → 0, codeAt calls identical 1,695,235) §4 pilot
1.0084 6/6 but §5 main 1.0136 within null bands 1.0102/1.0080 → INCONCLUSIVE → restored. Trees kept
`ast3/s4-lost/`.

SCORING (§6 `$CONTROL_DIR/full.json`): release **261.03 ms/pass** (257.5–269.6, 4.6%), baseline
8764fcb **6150.11 ms/pass** (6038.9–6873.3), speedup **23.56×** (paired ratios 22.648–26.31, median
23.601), oracle zero-diff true (28,134 ok/8 err, 0 differing), **target.met = false**; vs
last-recorded baseline 6,206.76 → 23.78×. Cross-run sanity: 261.03 vs §2b C mean 261.58 → 1.002
(different runs, labeled, never multiplied). 6/12 processes drift-flagged (>5%).

TARGETS: **100× vs 8764fcb NOT MET** — 23.56× (green gate ≠ target.met); needed ≤62.07 ms/pass
(6,206.76/100 TODO math; this-run baseline ⇒ 61.50), actual 261.03 → **198.96 ms/pass to save
(−76%)**; §3's only positive bracket is ≈44.6 ms and cannot be summed with the negative ones.
**5.5× vs 89e3dba NOT MET** — this run REF/F median **1.2680** (release C implied 1.265; ast2 best
1.2948 — same plateau) → **4.34× more required** (≈60.7 ms/pass, −77%).

INSERT suite (improvement=control/candidate; control==candidate BYTES, cmp PASS ⇒ every deviation
is same-build ordering noise): mixed-1000 1.0055 · mixed-10000 0.9961 · expr-10000 0.9310 → §5
recheck (identical SQL, 16 pairs, alternating order, same-file control) **1.0771** — sign flips,
sample ranges overlap (ctrl 22.1–26.8 vs cand 19.5–27.6 ms) → **TIE, NO REGRESSION** · varied 1.0293
· numbers 1.0020 · params 1.0028 · late 1.4652 (same-build band).

UNAVAILABLE: isolated-op microbenches not triggered (signals ≥4–13× noise in §3); T-vs-everything
combination arms not run (nothing shipped to combine). PERMANENT TESTS kept: `bench/route-probe-selftest.mts`
(18 cases), `difftest/s4-scan-boundary.mts` (**674 checks**, MySQL-8.4-classified), probe anchor-sum
fix (`bench/route-report.mts`, `bench/fixture-routes.mts`). NEXT STEP (§5's own): per-block paired
Ccopy-drift subtraction (~2×12 blocks) — or ~4× blocks at current resolution — to settle the ≈1%
memo direction before any re-attempt.
