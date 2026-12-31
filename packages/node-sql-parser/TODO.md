# MySQL astify toward 100× — reuse token buffers and scan each value once

Implement this round in `packages/node-sql-parser/` on `fast-parser`, Node 24. Follow package instructions. Change the shared lexer, its consumers and tests. Leave this brief in place and create a short, fresh `TODO_STATUS.md` with results. Keep only measured improvements.

Time public `Parser.astify(sql, { database: 'MySQL' })` across the frozen workload. Measure progress against the starting parser `a7c1b27`. The targets remain **100× vs 8764fcb** and **5.5× vs 89e3dba**. Time each available control on the same host and report missing comparisons. Never multiply ratios from different runs. The last loaded ARM run reported 15.19× and 1.067× respectively. With ~26.5% of sampled time in token handling, even eliminating that share would yield only ~1.36× if everything else stayed fixed. Save a new profile for the next workstream.

## Evidence and first decision

Start with **two reusable 128-token buffers**. The current stream already stores byte codes and 32-bit start/end offsets. Its first push allocates three typed arrays and later growth replaces all three. In a scratch replay of 4,351 trimmed fixtures, 4,431 of 5,003 growth calls were first allocations. Reuse cut total growth calls to 78, 14 and 13 for capacities 32, 128 and 512 respectively. Two 128-slot sets take 2,304 bytes of typed storage.

| Scratch variant vs a7c1b27 | Run 1 | Reversed order |
| --- | ---: | ---: |
| Unchanged second copy | 0.994× | 0.966× |
| Reuse only | 1.120× | 1.064× |
| Reuse + keep decoded values + keyword dispatch | 1.102× | 1.051× |
| Above + more word tests by offset | 1.107× | 1.050× |
| Above + one reused payload array + variable access by index | 1.059× | 1.040× |

Node 24.24.0 Linux x64, source `wrapMysql(...).astOnly`, 3,726 native fixtures, 128-input interleaved blocks, 12 warmups and 32 paired passes per process. Entries are median paired speedups. Earlier whole-pass fixture runs varied from 0.927× to 1.089× for pooling. These are exploratory results. Extra changes have yet to beat reuse alone consistently. All 11 prototypes matched both internal entry points on the fixtures and 27 boundary probes, including declines. Public performance and full correctness still need verification.

## 1. Freeze the starting parser before editing

Use Bash in the package directory. Reuse matching dependencies or run `npm ci`. Clear forced builds, traps and reference overrides. Reuse a validated export via `CORPUS` if available. Keep experiments and logs under ignored `bench-results/`.

```bash
set -euo pipefail
mkdir -p bench-results
export CONTROL_DIR="$(mktemp -d "$PWD/bench-results/control-a7c1b27.XXXXXX")"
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

Save the exports across shells. Require manifest `114df6c9b652…`, 28,142 calls, 24,941 distinct. Leave manifests, expectations, baseline, standalone reference and Peggy grammar unchanged. Run `node --import tsx bench/lexer-check.mjs` now and after each major change. This untimed check compares both native routes to the saved source, counts growth and probes reuse, nested parsing and exceptions. Update its hooks if stream internals change.

## 2. Implement and measure each layer separately

Use one demand-driven scanner for all 15 stream construction sites. Preserve the existing grammar and routing. No SQL-shape shortcuts, extra passes, new restarts or fallbacks, result caches, lazy ASTs or shared mutable output. Keep the byte encoding. The previous string and interleaved-span experiments lost.

1. **Reuse typed storage.** In `src/mysql-fast.ts` scope leases to each synchronous entry, including diagnostic rechecks. At entry save the pool cursor. In `mysql-fast/tokens.ts` lend each new stream a distinct set of `Uint8Array` codes and two `Int32Array` offsets, advancing the cursor. Restore the mark in `finally`. Start each stream empty and overwrite slots before publishing count. Skip bulk zeroing. Preserve leases through WITH seeds, lookahead and nested consumers. Give escaping streams independent storage. Support direct and reentrant calls. Keep window base, tail, raw scratch and version marks correct across calls.
2. **Bound retention.** When the pool is busy, allocate ordinary independent storage. When full, copy live slots to temporary geometrically grown buffers and discard those buffers at release. Never cap SQL, size by a lookahead index or force a decline. Compare 32/128/512 slots and fresh equal-sized arrays to isolate sizing from reuse. Measure spills, peak live streams, allocated bytes, GC and retained heap after huge then tiny statements.
3. **Decode once.** In `scanner.ts`, `scanRaw` discards results that `partsAt`, `valueAt` and `varAt` recompute. Fixture counts showed second scans for 2,099/2,101 numbers, 1,097/1,190 quoted tokens and 316/318 variables. First retain existing results by ordinal. Then compare validating spans only and decoding once on demand. For plain integers test direct digit accumulation only where exact. Preserve signs, precision, spelling, exponents, escapes, empty values and malformed boundaries. Never postpone lexical failure.
4. **Use offsets for user text.** Read `input[start..end)` in UTF-16 units relative to the stream slice. Compare in place by length, folded ASCII initial and full spelling. Handle non-ASCII per existing semantics. Materialize identifiers, variable names and members only when needed. Keep original case and quoting. Compare direct operator dispatch and keyword lookup with current code. Test generic reserved words, DIV/MOD prefixes, introducers and function predicates without eager uppercase. All 256 codes are occupied. Keep generic words and check collisions. If changing generated `codes.ts`, check in a deterministic generator and regeneration test. The old generator lived under ignored results.
5. **Reduce remaining allocations.** Compare lazy side arrays and one typed union payload array indexed by ordinal against today's five arrays. Clear all references on release, including discarded suffixes. Keep mutable variable members owned by the output. Replace unnecessary `at()` materialization in `select.ts` `parseItemAssign` with indexed reads. Count remaining bridge calls by reason. Preserve `seekTo`, `compactKeepLast`, rewind, drain, hints and the direct VALUES cursor.

## 3. Reject regressions early

Compare token traces, spans, decoded payloads and first decline reason, token and position. Exercise capacity ±1, offsets above 65,535, nested statements, long INSERTs, comments, hints, malformed input, Unicode, ALTER MODIFY, scoped SET, MATCH and LOCK modes. Check ordered keys, absent/undefined/null fields, metadata, options, overrides and caller mutation. Validate new fixture SQL against MySQL 8.4. During iteration use affected tests and a fixed mixed sample with separate held-out files. Profile allocations separately from timing.

Compare the control, reuse alone, each change independently and the combination with each change removed. Rank by milliseconds saved per full pass and by family. Rebuild uninstrumented finalists and alternate fresh processes serially on an idle host. Use at least six pairs plus a same-file noise control. Set `BUNDLE` to each .mjs and `PASSES` to at least max(4, ceil(750 / fastest pilot ms per pass)).

```bash
id=$(node -p "require('./bench/manifest.identity.json').identitySha256")
node bench/mysql.mjs --worker --manifest-identity "$id" --corpus "$CORPUS" \
  --build "${BUNDLE:?set input bundle}" --timed --expect reference \
  --warmup-passes 3 --samples 3 --passes-per-sample "${PASSES:?set from pilot}"
```

Keep gains that repeat above noise without material family regressions. Remove losing variants, switches and instrumentation. If none win, restore production sources and record the limiting costs.

## 4. Verify once and score

Freeze sources. Run `npm run verify:mysql:exhaustive` once, including types and all 30 stages. If the pilot predicts timing-smoke below 500 ms/sample, increase only its pass count. Preserve all checks and route instrumentation anchors. Run these supplemental checks once. On failure fix and rerun only failed or invalidated stages.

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

Require 4,351 fixture round trips per API, 2,373 native DML fixtures, 28,134 native accepts and the same eight trapped rejects per API. Verify control and release hashes, no skipped comparisons or control substitution, and empty `unexpectedReleaseThrows`, `parityDiffs` and `peggyNondet`.

Check that the verified build matches the measured finalist. If missing, generate the original speed sidecar with `node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"`. Run serially.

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

Report host, hashes, commands, raw sample paths, paired medians and spread, gate results, INSERT regressions, remaining time budget and highest-cost shared operation. Claim 100× only on a green release with `target.met` true. Report 5.5× independently.
