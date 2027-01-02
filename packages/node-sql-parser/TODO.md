# MySQL astify — decode each token once

**Implement one shared lexer change.** In `packages/node-sql-parser/` on `fast-parser`, carry the values already computed by `scanRaw` into `TokenStream`. Eliminate the second decode when the grammar reads a number, string, quoted identifier or variable. Optimize public `Parser.astify(sql, { database: 'MySQL' })`. Keep `parse` compatible. Read the package instructions and use Node 24.

## What we already know

At `b56fbac`, `scanner.ts` validates and decodes these tokens, then returns only the code, span and flags. On first use, `tokens.ts` calls the same scanners again. A source-level check of all 4,351 fixtures through `wrapMysql(() => undefined).astOnly` found repeat work in 2,104 statements.

| Token | First scans published | Second scans in accessors |
|---|---:|---:|
| Number | 2,101 | 2,099 |
| Single-quoted string | 835 | 742 |
| Double-quoted string | 199 | 199 |
| Backtick identifier | 156 | 156 |
| Variable | 318 | 316 |
| Total | 3,609 | 3,512 |

An uncommitted prototype passed the decoded value through `RawOut`, seeded the existing caches and reduced repeat scans from 3,512 to zero. Both native entry points matched the control on all 4,351 fixtures, including 3,726 native successes each. **Wall time is unproven.** Use the recipe in §2. Skip broad profiling, replay, the `codeAt` memo, scanner/push fusion and unrelated cleanup.

## 1. Save the control

From the package directory, use matching dependencies or `npm ci`. Unset forced builds, trap and reference overrides. Keep existing work safe. Start with a fresh `b56fbac` build and the frozen corpus.

```bash
set -euo pipefail
mkdir -p bench-results
CONTROL_DIR="$(mktemp -d "$PWD/bench-results/control-b56fbac.XXXXXX")"
export CONTROL_DIR
c="$CONTROL_DIR"
if [[ -z ${CORPUS:-} ]]; then
  mkdir "$c/test"
  git -C "$(git rev-parse --show-toplevel)" archive 87448e53951870fe256e79e238ea5eabed0a89e6:apps/dynamosql/test | tar -x -C "$c/test"
  CORPUS="$c/test"
fi
CORPUS="$(realpath "$CORPUS")"
export CORPUS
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
node --import tsx bench/lexer-check.mjs
sha256sum "$c"/mysql.{js,mjs}
```

Save the exports and hashes for later shells. Expect identity `114df6c9b652…`, 28,142 calls, 24,941 distinct and 1,722,059 bytes. Resolve drift before timing. Never refreeze. Expect `mysql.mjs` starting `6d831a9cb3c3` and `mysql.js` starting `4b13465b`. Investigate a mismatch and compare like-built bundles.

## 2. Implement in src/mysql-fast/

1. In `scanner.ts`, add a typed payload slot to `RawOut`. Initialize the existing `RAW` literal in `tokens.ts` with `payload: undefined`. Reuse the existing result objects. After successful validation, store `scanned.parts` for `C_NUM`, `str.value` / `dq.value` / `quoted.value` for `C_STR` / `C_DQ` / `C_QIDENT`, and the variable result for `C_VAR`. Use existing types or a shared type for the variable. No new wrapper allocation per token.
2. In `TokenStream.fillOne`, on success transfer the payload to `nums[n]`, `values[n]` or `vars[n]` at the incoming ordinal `n = this.count` before publication. Use `!== undefined` so empty strings survive. Clear the shared scratch reference immediately after taking it, before anything that can throw or reenter. A failure, EOF, unflagged word or resolver decline must never publish or inherit a payload. Keep `F_DIVMOD` solely for the resolver. Keep object references out of the shared typed-array pool.
3. In `partsAt`, `varAt` and `valueAt`, read the stored result directly for those five kinds. Remove redundant decoder calls and imports once the invariant holds. Preserve `numberTextAt`, `materialize`, raw text, span offsets, numeric precision and sign handling. Hex and bit values already use slices. Keep that path and the separate INSERT VALUES cursor intact. Keep the scanner context-free and preserve demand-driven fill, first error and route decisions.
4. If eagerly storing results ties or slows the common path, stay on this problem. For plain unescaped quoted text and backticks, validate once and slice the interior on demand from `starts/ends`. Retain decoded text where escapes require it. For numbers, preserve the integer, fraction and exponent boundaries from the first scan. Avoid a second character walk. Try one such revision guided by the affected inputs, then decide.

## 3. Prove the change

- Use temporary counters in scratch copies only. On the control, count successful publications of each kind in `fillOne` and count actual scanner invocations in the three accessors. Use the sorted, trimmed `splitFixture` inputs as in `bench/lexer-check.mjs`, one native `astOnly` call per fixture. Repeat on the candidate. Require unchanged publication counts and zero repeat decodes for the migrated kinds. A seek can legitimately publish a new token at an old ordinal. Never time instrumented code.
- Keep the seek and compaction regression in `bench/lexer-check.mjs`. It replaces an already materialized token with one of the same kind, then checks the value against an independent control stream both with and without a read before compaction.

Also check lookahead across buffer growth, interrupted and nested calls, caller mutation of variable members, invalid input followed by valid input, doubled delimiters, escapes, Unicode, malformed exponents, negative zero, large integers and mixed INSERT rows that resume ordinary parsing. Compare raw fields and errors directly. Use `parseOptions: { includeLocations: true }` for public location checks. Validate new fixture SQL on MySQL 8.4.

## 4. Make one performance decision

Build the candidate with `npm run build:mysql`. Run `node --import tsx bench/lexer-check.mjs` and `node --import tsx difftest/s4-scan-boundary.mts`. Use the saved control for `CONTROL_DIR`. For any candidate considered for release, require zero differences from the frozen oracle and identical per-occurrence routes and restart IDs.

```bash
BUNDLE="$PWD/build/mysql.mjs"
node bench/mysql.mjs --compare --candidate-build "$BUNDLE" --corpus "$CORPUS" --candidate-out "$c/candidate.jsonl"
node --import tsx bench/route-report.mts --build "$BUNDLE" --corpus "$CORPUS" --out "$c/new-routes"
node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
function occurrences(dir) {
  return JSON.parse(readFileSync(process.env.CONTROL_DIR + '/' + dir + '/route-report.json', 'utf8')).occurrences
}
assert.equal(occurrences('routes').length, 28142)
assert.deepStrictEqual(occurrences('new-routes'), occurrences('routes'))
NODE
```

Time the clean control and candidate on the full 28,142 calls in fresh processes on an idle host. One worker per build per pair. Set `BUNDLE` to `"$INSERT_CONTROL"` or the candidate absolute path. Use the same `PASSES` for both, at least 4 and enough for 750 ms per sample. Save each worker's JSON separately.

```bash
id=$(node -p "require('./bench/manifest.identity.json').identitySha256")
node bench/mysql.mjs --worker --manifest-identity "$id" --corpus "$CORPUS" \
  --build "${BUNDLE:?set input bundle}" --timed --expect reference \
  --warmup-passes 3 --samples 3 --passes-per-sample "${PASSES:?set from pilot}"
```

Run six pairs. Compute control time divided by candidate time within each pair using process medians. Report the median, range and wins. Include a byte-identical copy of the control at a different path to measure noise. Rotate the three builds through the six possible orders. Use the median absolute percentage difference between identical builds as the noise estimate. Keep a gain only if it exceeds that noise, wins at least five of six pairs and has no material INSERT regression. If a positive result is close, extend once to 12 pairs total and require at least nine wins. If the first version misses, try the single revision in §2 and stop after that decision. Keep useful tests. Remove losing source changes and all counters. Never claim speed from operation counts alone.

## 5. Verify once and report

Freeze the finalist and run `npm run verify:mysql:exhaustive` once. Require all stages (currently 30), including lint, types and semantic variants. If timing-smoke would fall below 500 ms/sample, raise only its pass count. Run these supplemental checks once. On failure fix and rerun only failed or invalidated stages.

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

Require all fixture round trips per API (4,351 before additions), 2,373 native DML fixtures, 28,134 native accepts and the same eight trapped rejects per API. Check zero parity differences, unexpected throws and Peggy nondeterminism. Verify release and control hashes, no skipped checks and no control substitution. Score the verified build serially.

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

The last run scored 23.56×. Report the verified release against `8764fcb` using this run's baseline divided by 100 for the time budget. Compare the actual release hash against `89e3dba` (saved bundle `8eb99dbc6ee2…` or verified rebuild) with the same worker protocol for the 5.5× target. If the control wins, score the restored control. Do not substitute a rejected candidate.

Leave `TODO.md` intact. Write `TODO_STATUS.md` once, under 50 lines. Give the retained change, before/after counts, hashes, host, raw paired ms/pass, decision, INSERT results, gate outcome, both target scores and any missing check. If both versions lose, state the measured cost and what to avoid repeating.
