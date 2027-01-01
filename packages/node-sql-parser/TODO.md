# MySQL astify toward 100× — build the AST once and reduce grammar work

Implement and measure production changes on `fast-parser`, only in `packages/node-sql-parser/`. Read package instructions. Leave this brief intact. Create one short `TODO_STATUS.md` with reproducible results. Time public `Parser.astify(sql, { database: 'MySQL' })`. Preserve both APIs.

**Targets** are 100× vs the pinned `8764fcb` baseline and 5.5× vs `89e3dba`. Also measure the incremental gain over the starting tree including this handoff's pool fix. Use the same host and candidate for each comparison. Report missing controls. Never multiply ratios across runs.

The previous release (`88bff02`) reported 284.7 ms per 28,142 calls vs 6,130 ms baseline, about 21.5×. At that baseline the budget is 61.3 ms or 2.18 µs/call. Closing the gap requires eliminating ~78% of current time. The scanner and stream accounted for ~31.5% of sampled self time. Look across the entire parse. Keep meaningful partial wins.

**Correct the starting assumptions.** The 373,907 token objects and 1.79M `isWord`/`isOp` calls were measured on the old `89e3dba` control. The grammar already reads numeric codes. A separate 4,351-fixture replay on `88bff02` saw 46,719 pushes and 920 materializations. Discard old counters. Keep byte codes, offsets and two 128-slot buffers. This handoff prevents direct streams outside a parse scope from permanently occupying them. Don't repeat string encoding, offset keyword tests or JS cache pooling without new evidence.

## 1. Save a control before edits

Use Bash in the package directory on Node 24. Reuse matching dependencies or run `npm ci`. Clear forced bundles, traps and reference overrides. Put experiments under ignored `bench-results/`. Prefer an existing validated export in `CORPUS`.

```bash
set -euo pipefail
mkdir -p bench-results
export CONTROL_DIR="$(mktemp -d "$PWD/bench-results/control-ast-start.XXXXXX")"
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

Save exports and hashes across shells. Require manifest `114df6c9b652…`, 28,142 calls and 24,941 distinct. Leave the manifest, expectations, baseline, standalone reference and Peggy grammar unchanged. Run `node --import tsx bench/lexer-check.mjs` on the control and finalist. Verify 14 growth calls on the initial replay, including recovery after direct calls. Check the source hash for every profile and counter file before using it.

## 2. Resolve the expression-heavy INSERT uncertainty first

The 10k-row `expr` test reported 0.888× vs pre-pooling `a7c1b27`. A same-file comparison gave 0.939×. A separate source replay was slower in 9/12 pairs with wide dispersion. Treat this as unresolved. A comparison against the starting tree alone cannot detect an inherited regression.

- Locate the saved `a7c1b27` bundle (SHA-256 prefix `971e6f45`), or rebuild its package in a separate scratch tree. Compare to the starting build. Also run the starting build against itself. Keep Peggy validation. Run serially on an idle host, swap order, and keep every sample. Set `OLD` to each control in turn and choose a unique `LABEL` for each run.

```bash
INSERT_CONTROL="${OLD:?path to control mysql.mjs}" node bench/insert-values.mjs \
  expr 10000 astify 12 --vs-control > "$c/${LABEL:?comparison name}.json"
```

- Report per-pair ratios, median of the middle two for even counts, spread, wins and batch sizes. If noisy, repeat with longer warmed batches in a scratch harness and compare `varied` as the matched literal case. Separate GC and CPU profiles from timings. Compare pool enabled/disabled in otherwise identical builds. Trace `generalCell`, `hybridCell`, `seekTo`, `compactKeepLast` and expression reads per row in `insert.ts` and `tokens.ts`. Fix a reproducible regression at its source and retest. Report inconclusive results explicitly.

## 3. Find disposable work, then eliminate it across the grammar

Profile a mixed control pass first. Use disjoint family IDs in manifest order and reconcile milliseconds per pass with total time. Include SELECT with and without FROM, nested/set queries, writes, CREATE/CTAS, other DDL and rejects. Take a fixed small development sample and separate held-out files. Count allocations by site, distinguish nodes reachable from returned ASTs from discarded intermediates, and count repeated code reads by ordinal and rule. Use scratch instrumentation only. Rank changes by measured total cost. Implement the following as independently removable experiments.

1. **Build final nodes once.** Trace `parseSelectBlock` → `parseSelectAstOnly` → `selectAst` and equivalent nested builders. Measure intermediate bodies, wrappers, empty options/lists and object spreads. Try constructing final nodes in public key order while reading clauses, with private bookkeeping kept separately. Preserve sole join groups, INTO defaults, query options, hints, parentheses and set chains. Extend winning construction patterns to common expression, function, column and row builders. Avoid copying just-built nodes for suffixes where ownership and key order permit.
2. **Remove discarded metadata.** Audit `ParseContext`, `FastSelectParser`, `finishPrepared` and statement readers. Delay empty scratch lists until first write. Trace where `collectMeta` and `buildTableList` still produce entries for astify. Separate alias validation and qualifier checks from public list formatting. Skip work only when no grammar decision observes it. Preserve nested scope, CTE merges, duplicate handling, first decline and full parse metadata.
3. **Reduce repeated traversal.** Inspect `parseExpression`, `mayExtendAt`, `climbLoop`, `parsePrimary`, `parseWordPrimaryAt` and function readers. Existing precedence and word-class tables already dispatch by code. Pass already-read codes through stable positions, combine duplicated classification and remove temporary option objects where profiles justify it. Invalidate on movement, seek, rewind and compaction. Preserve operator grouping, NOT, INTERVAL, COLLATE, comparisons, unary signs, numeric precision, subqueries and SUBSTRING nesting complexity.

Use one grammar. No statement-shape shortcuts, SQL/result caches, deferred output, shared mutable nodes, extra restarts, speculative reparsing or new fallbacks. Preserve ordered keys, omitted vs undefined/null fields, array properties, spelling, options and overrides. Mutate returned trees and verify isolation. Compare both APIs and native routing independently. Validate new SQL against MySQL 8.4. Iterate with affected tests and short samples only.

## 4. Keep reproducible gains and verify once

Measure individual changes and the combination with each removed. Compare uninstrumented finalists in alternating fresh processes, at least six pairs plus a same-file control. Set `BUNDLE` per arm and `PASSES` to max(4, ceil(750 / fastest pilot ms per pass)) or higher.

```bash
id=$(node -p "require('./bench/manifest.identity.json').identitySha256")
node bench/mysql.mjs --worker --manifest-identity "$id" --corpus "$CORPUS" \
  --build "${BUNDLE:?set input bundle}" --timed --expect reference \
  --warmup-passes 3 --samples 3 --passes-per-sample "${PASSES:?set from pilot}"
```

Require gains above noise without material family regressions. Revert losing variants and remove switches and instrumentation. Preserve existing route-report and difftest bundle anchors. If no winner, retain the handoff fix and report measured bottlenecks.

Freeze sources. Run `npm run verify:mysql:exhaustive` once, including types and all 30 stages. If timing-smoke would fall below 500 ms/sample, raise only its pass count. Run the following supplemental checks once. On failure fix and rerun only failed or invalidated stages.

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

Require 4,351 fixture round trips per API, 2,373 native DML fixtures, 28,134 native accepts and the same eight trapped rejects per API. Check for skipped comparisons, control substitution, and nonempty `unexpectedReleaseThrows`, `parityDiffs` or `peggyNondet`. Verify hashes match the measured finalist. Generate a missing baseline sidecar with `node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"`. Score serially.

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

Report host, commands, hashes, raw sample paths, gate results, family deltas, INSERT findings, allocation changes, paired ratios and remaining budget. Claim 100× only on a green release with `target.met` true. Report 5.5× separately. Finish with the largest remaining measured cost and one concrete next experiment.
