# MySQL astify toward 100× — compact tokens and a parser that consumes them directly

Implement and measure the first round on `fast-parser` in `packages/node-sql-parser/`, Node 24. Read the package instructions. Leave this file intact. Create a fresh, short `TODO_STATUS.md` with results and reproducible commands. Work only on MySQL. Time public `Parser.astify(sql, { database: 'MySQL' })`. Preserve both APIs.

## What counts

Beat **both** the original speed baseline (`8764fcb`, pinned `bench/baseline/mysql.mjs`) by 100× and the starting fast build (`89e3dba` parser) by 5.5× on the entire frozen workload. Compute both ratios on the same host against the same candidate. The installed Peggy reference is the correctness oracle. Leave the baseline, reference, Peggy grammar, manifests and expectations unchanged.

Last ARM run measured 6,139.68 / 332.31 ms per pass, or 18.48×. At those speeds the budgets are 61.40 and 60.42 ms respectively, about 2.15 µs/call for the stricter target. Remove 81.82% of current time. Even a 10× improvement needs to cover 90.91% of starting time before miss costs. A repeatable partial gain is worth keeping. Report the remaining gap explicitly.

- All 28,134 accepted calls already ran natively. The eight rejects and 167 SELECT restarts offer little leverage. Token handling sampled at ~24% self time. Removing that alone would buy ~1.32×. Replace repeated grammar work and allocation along with scanning. Skip word interning, identifier-only fusion, VALUES streak heuristics and Peggy tuning.
- Counts come from top-level results in `bench/reference/oracle.jsonl.gz`, excluding WITH and set chains from the SELECT groups. Of 8,941 SELECTs without FROM, 5,760 project a single function and 1,994 a single binary expression. Of 5,609 with one FROM item, 4,001 have ORDER BY. Of 2,601 CREATE TABLEs, 1,373 have a query expression. These are shape counts. Measure eligibility and time separately.

## 1. Freeze the control and find where time goes

Use Bash in the package directory. Reuse matching dependencies or run `npm ci`. Start with a clean environment, no forced bundles, traps or reference overrides. Use the previous frozen export if available. Otherwise try the read-only archive below. Only the pinned manifest can validate an export.

```bash
set -euo pipefail
mkdir -p bench-results
export CONTROL_DIR="$(mktemp -d "$PWD/bench-results/control-89e3dba.XXXXXX")"
c="$CONTROL_DIR"
if [[ -z ${CORPUS:-} ]]; then
  mkdir "$c/test"
  git -C "$(git rev-parse --show-toplevel)" archive 3705605:apps/dynamosql/test | tar -x -C "$c/test"
  CORPUS="$c/test"
fi
export CORPUS="$(realpath "$CORPUS")"
export BENCH_CORPUS_DIR="$CORPUS"
node bench/manifest.mjs verify --corpus "$CORPUS"
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
cp build/mysql.{js,mjs} "$c/"
cp -R src "$c/src"
export INSERT_CONTROL="$c/mysql.mjs" HINT_BASE="$c/mysql.js" HINT_BASE_SRC="$c/src"
node --import tsx bench/route-report.mts --build "$INSERT_CONTROL" --corpus "$CORPUS" --out "$c/routes"
node bench/dml-subsets.mjs --corpus "$CORPUS" --route-subsets "$c/routes/subsets.json" --out "$c/families.json"
node bench/verify.mjs --level exhaustive --plan
```

Save the paths and exports for subsequent shells. Require manifest `114df6c9b652…`, 28,142 calls, 24,941 distinct. Never refreeze to bypass drift. Keep exploratory scripts, logs and variants under ignored `bench-results/`.

1. Make disjoint ID lists in manifest order using the reference results. Split SELECT as above, CTAS, other CREATE, DROP, SHOW, INSERT/REPLACE, UPDATE/DELETE, remaining calls including rejects. Check coverage exactly once per ID. Use `difftest/subset-timing.mts --ids` via `node --import tsx` and sample the mixed control with a CPU profile. Separate allocation/GC runs from timing. Rank by **ms/pass**, reconcile with the full pass and flag subset warmup or JIT differences.
2. Select a fixed small stratified development sample and hold out different files. Include misses and long inputs. Reuse these IDs across variants. Keep benchmarks uncached and serial. No SQL/result cache, corpus-specific dispatch, shared mutable AST nodes, lazy output or changed public contract.

## 2. Replace the shared token stream across the grammar

**One scanner, one existing grammar, one production representation.** Compare a `Uint8Array` and a string in separate builds. No special SELECT parser, SQL shape tests, extra speculative passes, new restart paths or fallback to the old lexer. Keep the existing native/Peggy routing contract. The experiment succeeds or fails on the full workload.

1. Start at `src/mysql-fast/scanner.ts` (`lexToken`, `tok`), `tokens.ts` (`TokenStream`) and `context.ts`. All 15 stream construction sites in ten modules should benefit. Instrument the saved control in scratch. Count lexed tokens, buffered reads, predicate calls, actual text/value reads, allocations and rewinds per family. Capture old token traces for differential testing before editing.
2. Write codes directly from the input, eliminating the 14-field token object on the common path. Use a stable codebook for punctuation, operators, common keywords, generic words, quoted forms, literal classes, variables, parameters, EOF and failure. Keep codes within 0–255. For rarer words use a generic code plus exact classification from the span. Check the codebook for collisions and overflow. A keyword can still be an identifier where the grammar permits one.
3. Store raw start and end offsets in parallel integer buffers, indexed by token ordinal, in JavaScript UTF-16 units. Keep source spelling and gaps. Validate boundaries and malformed escapes at the same logical read as today. Delay slices, case conversion, numeric conversion and decoded payloads until used. Reuse existing scanner helpers and cache expensive decoded values per token if needed. Never expose scratch buffers or reuse mutable AST values across calls.
4. Make raw tokenization context-free. The same source at a token boundary yields the same raw code and span regardless of previous operand, mode or parser state. Keep ambiguous words whole. Resolve the existing contextual checks once at the stream/grammar boundary before lookahead observes a token. Audit `endsOperand`, `isSplitDivModWord`, `slotForNext`, ALTER TABLE MODIFY, scoped SET, LOCK IN SHARE MODE and MATCH modes. Preserve exact whitespace rules, digit/$ guards, adjacent Unicode introducers, signed numbers, comments, hints and version offsets. Preserve existing declines and their first reason, token and position.
5. Start with demand-driven fill. Support arbitrary indexed lookahead, rewinds, shared nested streams and explicit drain to end. Replace the `at(Number.MAX_SAFE_INTEGER)` idiom safely. Never allocate by requested index. Preserve `failed`, `tailPos`, `readHints`, stream windows, `parseItemAssign` seeks and INSERT's direct VALUES cursor. Truncate every side buffer on `seekTo`, keep the correct previous context on `compactKeepLast`. Test growth, compaction, error recovery, nested calls and bounded retention. Avoid scanning whole bulk INSERTs or retaining oversized storage.

**First checkpoint** — compare old and new logical streams on a fixed sample plus adversarial boundaries. Check spans, text, decoded values, lookahead, drain and the first failure. Include offsets above 65,535, empty input, adjacent comments, Unicode, malformed quotes, split words, multi-character operators, seeks and compacted rows. Verify both encodings and deliberately corrupt a scratch code or span to prove the test detects it.

## 3. Change how the grammar consumes tokens

- Use integer token positions and cheap code lookups for current, peek and indexed reads. Replace `isOp(p.current(), ',')` and `isWord(p.peekAt(1), 'SELECT')` style predicates with code comparisons throughout the grammar. Use named constants. Preserve evaluation order, short circuiting and type narrowing. Separate code checks from text, value and diagnostic access. Never build a temporary Token for every read, expose a mutable singleton or leave a parallel object stream.
- Port the shared expression and function readers first, then SELECT, joins, subqueries, writes, CREATE/ALTER and remaining statement readers. Use a reviewed mechanical transformation for repetitive predicates if useful. Keep the same grammar and AST builders. Count remaining object materializations by reason and family. A compatibility accessor for rare diagnostics is fine. Do not judge the design while the hot loop is still reconstructing objects.
- Use the codes to remove repeated grammar work. In `expressions.ts` inspect `mayExtend`, `climbFrom`, `chainFrom` and `parseWordPrimary`. Try a shared code-indexed operator/precedence table and function classification so one lookahead selects the applicable rule. Preserve precedence, associativity, special comparison forms, interval handling, reserved-name rules, function spelling, OVER and COLLATE. Test grouping and rejection at every changed boundary. Keep this change independently measurable.
- Compare **A** indexed `Uint8Array` with **B** one code unit per token via `charCodeAt`. Use identical codes, offsets, payloads and parser logic. Include allocation, growth, string creation, flattening, truncation and cleanup. Avoid a runtime switch per token. Measure scanner-only cost diagnostically, then full public astify with the same consumers. Compare control, A, B and the winning representation with and without dispatch changes. Remove losing implementations, switches and instrumentation.

**Second checkpoint** — use focused differential tests, then one warmed comparison on the mixed development and held-out samples. Preserve exact ordered AST keys, absent/undefined/null, array properties, precision, metadata, diagnostics, options, parse overrides and parser reuse. Mutate one returned tree and verify independent later calls. Check both APIs against standalone Peggy and require native execution separately. Use disposable MySQL 8.4 for new SQL per package instructions. Protect SUBSTRING nesting complexity and bulk INSERT throughput.

## 4. Decide on evidence and verify once

During iteration use short probes, affected suites and warmed samples. For the shortlist, compare uninstrumented control and candidate on the full manifest in alternating fresh processes. Use the worker below for each arm with `BUNDLE` set to the saved or candidate .mjs path and `PASSES` sized from the pilot.

```bash
id=$(node -p "require('./bench/manifest.identity.json').identitySha256")
node bench/mysql.mjs --worker --manifest-identity "$id" --corpus "$CORPUS" \
  --build "${BUNDLE:?set input bundle}" --timed --expect reference \
  --warmup-passes 3 --samples 3 --passes-per-sample "${PASSES:?set from pilot}"
```
Include a same-file noise control, at least six pairs and all raw samples. Exclude module loading, SQL construction, traps, tracing and result comparisons from timing. Check totals and consume results. Report medians, spread, paired ratios, memory and regressions by family. Keep only reproducible full-workload gains above noise without material regressions. If neither encoding wins, remove the failed production changes and report which costs erased the gain and the best measured alternative.

Freeze sources before the slow gate. Record commands, hashes, exits and logs. The smoke stage in `bench/verify.mjs` fixes two passes per sample while `bench/mysql.mjs` requires 500 ms. Below 250 ms/pass this can reject a faster build. If necessary increase **only** the smoke pass count based on the pilot, keeping the minimum duration, samples, workload and checks intact. Use the same sizing rule for scoring, e.g. `PASSES = max(4, ceil(750 / fastest_ms_per_pass))`.

Run `npm run verify:mysql:exhaustive` once on the final sources. Require all 30 stages green, including 124,705 semantic variants, reference, type checks, lint, negative controls and route reports. Keep the bundle instrumentation anchors in `bench/route-report.mts` valid. Never duplicate the standard gate or its included suites. Run the following supplemental checks once. On failure minimize, fix, then rerun only failed or invalidated stages. Inspect outputs as well as exit codes.

```bash
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node bench/dml-routes.mjs --require-native > "$c/dml.json"
node bench/dml-audit.mjs --corpus "$CORPUS" --control "$c" --out "$c/audit"
```

Require 4,351 round trips per API, 2,373 native DML fixtures, all 28,134 accepted calls native and exactly the same eight trapped reject IDs on both APIs. Check control and release hashes, partition and rejection matches, no skipped cross-checks, no control substitution and empty `unexpectedReleaseThrows`, `parityDiffs` and `peggyNondet`.

## 5. Score the verified build and report

On an idle host, set `PASSES` from the pilot. If missing, generate the original speed baseline sidecar once with `node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"`. Verify the final hash matches the shortlisted build before reusing the paired control results. Run serially.

```bash
node bench/mysql.mjs --corpus "$CORPUS" --pairs 6 --expect baseline \
  --passes-per-sample "${PASSES:?set from pilot}" --out "$c/full.json"
for rows in 1000 10000; do
  node bench/insert-values.mjs mixed "$rows" astify 6 > "$c/mixed-$rows.json"
done
node bench/insert-values.mjs expr 10000 astify 6 > "$c/expr.json"
for shape in varied numbers params late; do
  node bench/insert-values.mjs "$shape" 10000 astify 6 --vs-control > "$c/$shape.json"
done
```

Report the two full-pass ratios separately, oracle parity, gate results, build hashes, host and evidence paths. Compare INSERT against the saved control and record baseline ratios where available. Give the winning design, actual ms saved by family, allocation and dispatch changes, unresolved regressions and one next step justified by the remaining time profile. Claim 100× only on a green release with `target.met` true. Report 5.5× independently.
