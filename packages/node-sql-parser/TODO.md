# Close out the MySQL fast parser after 98f1b45

Finish this workstream in `packages/node-sql-parser/` on `fast-parser` with Node 24. Implement the fixes, close the remaining performance questions and leave a reproducible baseline for the next workstream. Create a fresh `TODO_STATUS.md` and update it in place. Leave this plan unchanged.

**Done means every correctness check passes and the final measurements are recorded.** Compare against the original Peggy baseline. The 100× goal remains a comparison point. Stop after the bounded experiments below even if the aggregate misses it. Optimize and time only public `Parser.astify()`. Preserve both public APIs, exact AST shapes and metadata, native DML coverage and large multi-row INSERT performance.

## Execution rules

- Use single SQL reproducers, small source probes, one affected test or a short warmed sample while editing. Batch changes. Run each step's gate once at its end. One coordinator owns all slow commands in step 3. No verification runs in worker copies, full type suite during iteration, preflight full run or duplicate standard suite.
- Put a small driver in ignored `bench-results/` around the step 3 commands. Record stage, inputs, build hashes, elapsed time, exit and log. Refuse duplicate stages for identical inputs and block scoring unless every required check passed on the same final build. Test the driver with stub commands for duplicate, failure and stale-build cases. Never use an exit code alone when the command reports failures in its output.
- On failure isolate the smallest case, fix the cause and rerun only failed or invalidated checks. A changed parser invalidates release results that exercised it. Keep independent evidence. Never waive, skip, weaken or relabel a failure. Continue independent work when blocked and report what remains.

## Setup once

Use Bash from the package directory. Reuse matching dependencies or run `npm ci`. Save the starting build before editing. Save these exports and paths under `bench-results/` and restore them in each shell.

```sh
set -euo pipefail
unset NSP_REFERENCE_INSTALL_DIR NSP_FIXTURE_MANIFEST_PATH NSP_REFERENCE_STAGING_DIR
unset BENCH_CORPUS_DIR COMBINATIONS_FAST_BUNDLE HINT_CAND PEGGY_BUILD MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD NODE_SQL_PARSER_PEGGY_ONLY VERIFY_CANDIDATE_BUILD CONTROL_DIR
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
mkdir -p bench-results
control=$(mktemp -d "$PWD/bench-results/control-98f1b45.XXXXXX")
cp build/mysql.js build/mysql.mjs "$control/"
cp -R src "$control/src"
export CONTROL_DIR="$control"
export INSERT_CONTROL="$control/mysql.mjs" HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
node bench/verify.mjs --level exhaustive --plan
```

Set and export `CORPUS` to the absolute frozen export (previously `bench-results/control-3705605.Dn469v/test`). Run `export BENCH_CORPUS_DIR="$CORPUS"` and `node bench/manifest.mjs verify --corpus "$CORPUS"`. Require `114df6c9b652…`, 28,142 calls and 24,941 distinct SQL strings. Never substitute the drifting checkout. Save the previous reference identity, oracle, bundle and fixture manifest under the control directory for comparison. Keep `bench/baseline/` unchanged.

## 1. Fix all known correctness failures

**CONVERT metadata.** Reproduce this whole matrix on the saved control. Both forms of each of the nine built-ins currently add the function name as a phantom column.

```js
for (const fn of ['COUNT','SUM','COALESCE','ABS','CONCAT','MAX','LOWER','ROUND','LENGTH']) {
  for (const tail of ['', ' + z']) {
    const sql = `SELECT CONVERT(${fn}(x COLLATE utf8mb4_bin)${tail} USING utf8mb4) FROM a`
    // Compare with standalone Peggy and separately require native execution.
  }
}
```

- [probeConvertProcEntries](src/mysql-fast/functions.ts) returns just after the column name. [column_ref](pegjs/mysql.pegjs) consumes an optional COLLATE too. The probe sees COLLATE instead of the closing parenthesis, incorrectly treats the function as a failed call and registers its name. Mirror the grammar without moving the real cursor or leaking speculative state. Keep this work off the metadata-free route.
- Require `columnList` to contain only `select::null::x` and, when present, `select::null::z` in order. Preserve Peggy's actual extra entries for `CONVERT(CAST(x AS CHAR) USING utf8mb4)` and `CONVERT(COUNT(*) USING utf8mb4)`. Cover qualified and quoted names, nested calls, multiple arguments, nonreserved function names, string arguments, malformed suffixes and parser reuse. Add these small cases to existing differential tests, with explicit native assertions so fallback cannot hide regressions.
- Keep the SUBSTRING decline bound. Add ADDDATE and SUBDATE nesting to [substring-complexity.mts](difftest/substring-complexity.mts). Wrap a single SUBSTRING leaf at depths 1, 2, 4, 8, 16 and 32 and count actual leaf visits in the existing timed child. Require one on native success and bounded retries on decline. Avoid deep Peggy runs.

**Retire the entire five-case round-trip exception list.** Use `splitFixture` and the existing one-based IDs. Fix the MySQL printer, preserving the AST and other dialects.

| Fixture | Failure and expected repair |
| --- | --- |
| `alter-partition-ops.sql#47–49` | [alterExprPartition](src/alter.js) sends an expression list to `literalToSQL`, printing `[object Object]`. Render the two bounds individually with one enclosing pair. Check existing `partitionBoundToSQL`, scalar, tuple, MAXVALUE and LIST behavior. |
| `alter.sql#420` | The ADD path drops quoting from the partition name `my part`. Use identifier quoting and escaping, including embedded backticks. |
| `set.sql#214` | `setVarToSQL` prints backticks around utf8mb4 in SET CHARACTER SET. Emit grammar-compatible charset syntax, preserve DEFAULT and test SET NAMES separately. |

Use the package's disposable MySQL 8.4 workflow to check gaps and new SQL, including printed statements. Use suitable tables, connection charset and grouping mode. Separate execution errors from parser behavior. Preserve ordered keys, array shape, missing vs undefined, lists and diagnostics. Fix every additional mismatch, unexpected throw, mutation or native regression found during this run. Pin minimal cases. Keep safe fallbacks for unsupported forms.

**Gate 1** — run the focused matrix, nesting test and five fixture IDs together. Check both APIs, guards, no input mutation, meaningful values after reparse and stable second print. No full fixture sweep yet.

## 2. Close the performance experiments

Last ARM results were 18.34× overall, 246.1× / 224.5× mixed 1k / 10k, and 49.37× for 10k expression rows vs original Peggy. The 3.1% sample win conflicted with a 2.7% DML slowdown. Treat general performance as flat until measured. Cap the work at these two experiments and one targeted investigation.

1. **Token cost.** Profile a fixed, recorded DML sample including literal/function-heavy SELECT without FROM, ordinary SELECT, joins and writes. Try one focused change that avoids materializing common tokens on the measured hot path. The previous identifier-only fusion missed SELECT without FROM. Measure eligibility, miss cost, allocations and weighted end-to-end time. Preserve offsets, comments, Unicode, lookahead and restart behavior. Avoid another parser rewrite.
2. **Expression-heavy VALUES.** Measure the transition from `hybridCell` back to `literalTupleRun` in [insert.ts](src/mysql-fast/insert.ts). Try one change that avoids redundant work when resuming literal scanning. Include expressions early, mid-row and in the last cell. Preserve numeric precision, escaped strings, placeholders, buffer bounds and distinct row objects.
3. **Late expression.** The last `late` ratio was 0.636× control with widely varying memory use. Use one controlled alternating comparison with the saved build. Record individual times, calls, RSS and GC evidence separately from timing. Check route and last-cell equality. Fix a reproducible regression, report inconclusive data honestly and retain every sample.

**Gate 2** — run affected focused tests and one warmed comparison of the shortlisted changes against control. Consume ASTs. Exclude construction of SQL, traps, module loading and comparisons from timing. Use short samples and `--vs-control` during iteration. Preserve mixed 1k/10k and check numeric, parameter and varied rows. Keep only repeatable wins beyond noise with no material regression. Remove failed prototypes, temporary instrumentation and dead code. Keep permanent regression tests. Freeze the final sources.

## 3. One release gate, then one score

**Repair the reference as the first release step.** The 29/30 run left `reference` red. The version-comment extraction changed `pegjs/mysql.pegjs` from `677fb293…` to `db7b2858…`. [verifyGrammar](bench/reference.mjs) also rejects a different bundle even when outcomes match. A hash-only edit is insufficient.

- Review the grammar diff, expanded `@inline` inputs and printer changes. Build the final standalone Peggy bundle with `npm run build:mysql:peggy` if its inputs changed. Confirm that the reference uses Peggy alone. Use the existing guarded `npm run reference:write` once, **without** `--accept-changes`. It stages, compares, validates and installs the four linked files. Skip a separate full preview. This round allows a coherent regenerated reference only with unchanged semantics.
- Verify the installed oracle body hash remains `e6a267d84f5e4f7b6d799260677101996efc47b1a5b31061ac04b775d53c23a6`, workload IDs and order unchanged, fixture identity `de5c283a…` with 4,351 calls and zero expectation changes. Bundle, header and provenance hashes may change. If anything else drifts, isolate the cause and keep the gate red. Record the source diff and build inputs as well as the starting revision because the generator records HEAD before the implementation is committed. Preserve the original reference evidence. Never edit hashes by hand, refresh from the candidate or change the speed baseline.

Run `npm run verify:mysql:exhaustive` once. Require all 30 stages green including reference, lint, types, mocha, differential groups, negative controls, full combinations and 124,705 variants. Inspect the previously pending Mocha case and resolve any outstanding MySQL correctness failure. Do not separately run standard verification or any included suite. Require exact parity, zero throws on valid calls and zero lost native cases. Compare decline IDs as well as totals.

Run only supplemental checks absent from the plan, once. Build control routes from the **saved** bundle to prevent the skipped audit cross-check from 98f1b45.

```sh
set -euo pipefail
node --import tsx bench/route-report.mts --build "$INSERT_CONTROL" --corpus "$CORPUS" --out "$control/routes"
node bench/dml-subsets.mjs --corpus "$CORPUS" --route-subsets "$control/routes/subsets.json" --out "$control/families.json"
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs > "$control/roundtrip-final.log" 2>&1
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node bench/dml-routes.mjs --require-native > "$control/dml-final.json"
node bench/dml-audit.mjs --corpus "$CORPUS" --out "$control/audit-final"
```

Require 4,351/4,351 round trips per API with no exemptions, 2,373/2,373 native DML fixtures and all 28,134 accepted workload calls native. Check exact trapped IDs against the eight frozen rejects. Require the final bundle hash, matching control partition and rejected IDs, and empty `unexpectedReleaseThrows`, `parityDiffs` and `peggyNondet` in the audit. No missing cross-checks or fallback to a control bundle.

**Score only after all checks pass.** Use an idle host, serial execution, fixed IDs, verified baseline sidecar and the same Node version. If missing, create the sidecar once with `node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"`. The INSERT harness includes the saved control via `INSERT_CONTROL`. Record both original speedup and control delta for expression rows too.

```sh
set -euo pipefail
for rows in 1000 10000; do
  node bench/insert-values.mjs mixed "$rows" astify 5 > "$control/mixed-$rows.json"
done
node bench/insert-values.mjs expr 10000 astify 5 > "$control/expr.json"
for shape in varied numbers params late; do
  node bench/insert-values.mjs "$shape" 10000 astify 3 --vs-control > "$control/$shape.json"
done
for side in control final; do
  bundle="$INSERT_CONTROL"
  if [ "$side" = final ]; then bundle=build/mysql.mjs; fi
  node --import tsx difftest/subset-timing.mts --corpus "$CORPUS" --build "$bundle" \
    --ids "$control/audit-final/audit-families.json" --subsets all,dml --engine astify --out "$control/$side.json"
done
npm run bench:time -- --corpus "$CORPUS" --expect baseline --passes-per-sample 4 --out "$control/full-final.json"
```

## Final handoff

Keep `TODO_STATUS.md` short. Give a clear ready or blocked verdict, command and evidence paths, host, hashes, checks, timings and any unresolved issues. Report medians, spread, sample counts, control deltas and original speedups separately for each applicable workload. Distinguish paired full results from subset timings. Include native misses, kept/reverted changes, measured limits and the remaining gap to 100×. Leave reproducible commands and clean sources. End this workstream here.
