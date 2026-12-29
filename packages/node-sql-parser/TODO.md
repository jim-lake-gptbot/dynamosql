# Faster, correct MySQL astify after 9c239ae

Work in `packages/node-sql-parser/` on `fast-parser` with Node 24. Create `TODO_STATUS.md` at the start and update it in place. Leave this plan unchanged. Follow the package instructions for MySQL 8.4 checks, scope and generated files.

**Optimize only `Parser.astify()`.** Preserve `parse()` correctness and metadata, but do not benchmark it or optimize it separately. Aim for 100× the original Peggy baseline on the frozen workload and on mixed 1,000 and 10,000 row INSERTs. Last ARM release measurements were 18.24× overall (334.8 ms vs 6,105 ms), 24.7× on DML and 210.5× / 193.4× on bulk writes. Measure on the same host. All 28,134 accepted workload calls were native. The eight rejected inputs used Peggy. Spend no time speeding up fallback or cold DDL.

## Run budget

- **Inner loop** — run only the failing SQL, one generator family or one affected spec and a short warmed `astify` probe. Prefer in-process source tests. Rebuild only MySQL when a bundle is needed and its inputs changed. Keep profiles, logs and snapshots under ignored `bench-results/`.
- **One gate at the end of each numbered step**, after batching its edits. Steps 1 and 2 have narrow gates. Step 3 owns all slow release checks. Never run a full suite per fix, experiment or worker, or rerun it just to confirm another worker's result.
- Record the input/build hashes, command, duration, exit and log once per gate. If a gate fails, reproduce with the smallest case, batch fixes and rerun only failed or invalidated checks. Reuse unaffected results. Never carry a pass across changed inputs it covers. Keep a failed or unrun release check visible.

## Setup once

Use Bash. Save the unchanged starting bundle before edits. Save the paths and exports under `bench-results/` and restore them in each new shell. Reuse current dependencies if the lockfile matches, otherwise run `npm ci`.

```sh
unset HINT_CAND PEGGY_BUILD MYSQL_FAST_ONLY_TRAP NODE_SQL_PARSER_BUILD NODE_SQL_PARSER_PEGGY_ONLY VERIFY_CANDIDATE_BUILD CONTROL_DIR
npm run build:mysql
npm run build:mysql:peggy
npm run generate:guards:mysql
control=$(mktemp -d "$PWD/bench-results/control-9c239ae.XXXXXX")
cp build/mysql.js build/mysql.mjs "$control/"
cp -R src "$control/src"
export INSERT_CONTROL="$control/mysql.mjs" HINT_BASE="$control/mysql.js" HINT_BASE_SRC="$control/src"
node bench/verify.mjs --level exhaustive --plan
```

Locate the verified frozen export, previously `bench-results/control-3705605.Dn469v/test`. Set `CORPUS` to its absolute path and run `node bench/manifest.mjs verify --corpus "$CORPUS"`. Require `114df6c9b652…`, 28,142 calls and 24,941 distinct SQL strings. If unavailable, continue independent work and mark corpus checks blocked. Do not refresh committed oracles or use a drifting checkout.

## 1. Fix regressions and add a permanent combination test

Reproduce the following on the saved control first. Reuse these failures as the control evidence for gate 1. Check new SQL in a disposable MySQL 8.4 schema with suitable tables and charset. Compare AST conventions with standalone Peggy. Keep named regression cases, including cases where the old build declined safely.

| Reproducer | Required behavior and starting point |
| --- | --- |
| `SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)` | No TypeError. In [select.ts](src/mysql-fast/select.ts), `gCountGroup` starts with an empty trailing join list. `gTableRefTail` passes its missing last item to `isGroup`. Handle this state explicitly. Test ON and USING. |
| `SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin` | Put `collate` on `columns[0].expr` and leave statement `collate` null. Share suffix handling across FROM, FOR and comma forms in [functions.ts](src/mysql-fast/functions.ts). |
| `SELECT SUBSTRING(SUBSTRING('abc',1),1)` | `tryParseSubstringFrom` reparses the first argument on the comma path. Consume it once, then dispatch by delimiter. Preserve alias and subquery state. Test depths 1, 2, 4, 8, 16 and 32. Count first-argument visits in a test-only probe and require linear growth. Use a child-process timeout for safety. Avoid deep Peggy comparisons and machine-specific millisecond assertions. |
| `SELECT (SELECT id FROM e) FROM a JOIN (SELECT id FROM c) y USING(id)` | Preserve first-seen table order `e, c, a` in `parse()`. Check `collectTables` and operand bookkeeping. |
| `INSERT INTO x (id) SELECT x.id FROM a x UNION ALL SELECT 1` | Check aliases from earlier UNION branches in `parseSelectBeforeOnDuplicate`. The control falls back and Peggy reports `insert::a::id`. Preserve that contract or safely decline until an intentional change is approved. |

Implement a deterministic, package-local differential generator with a small smoke mode, a family filter, replay by stable ID and a full mode. Add the full mode to the exhaustive release runner **once**, outside the default spec glob. Keep only small pinned cases in that glob. The old variant sweep cuts strings and inserts junk. It cannot substitute for composing valid SQL.

- Cross leading table, parenthesized join group and derived table with JOIN/LEFT/RIGHT, derived right operands, ON/USING, alias lists and scalar subqueries in projections. Cross SUBSTRING syntaxes with nesting, COLLATE, AS, FROM and end of statement. Cross INSERT/REPLACE sources with WITH, UNION branches, parentheses, target-name collisions and legal duplicate-key tails. Include mixed VALUES rows with expressions, comments, escaped strings, late errors and reuse after failure.
- Use explicit small products for risky combinations and bounded pairwise coverage elsewhere. Include meaningful malformed neighbors. Deduplicate SQL, retain provenance, print counts by family and save minimal reproducers. Probe `SELECT GROUPING(a) FROM t GROUP BY a WITH ROLLUP` and `INSERT INTO t (a) (SELECT 1) ON DUPLICATE KEY UPDATE a=1`. Prefer native support for verified gaps. Report safe declines separately.
- Compare public `astify` results directly with Peggy, including object/array shape, suffix ownership, values and ordered children. Check rejection class and position and reject unexpected runtime exceptions. Check `parse().ast` and lists for correctness. Observe native routing separately with the trap so fallback cannot hide a gap. Do not weaken guards, suppress differences or special-case fixture text.

**Gate 1** — run the pinned regressions, complexity probe and bounded smoke matrix together. Demonstrate that the known bad cases fail on the control and pass on the candidate. Save failures by ID. When a new native form is unsafe, prefer a precise decline to an incorrect AST. Keep existing native fixture coverage.

## 2. Improve astify throughput

Build a short, fixed sample of real SELECTs with and without FROM, writes and mixed bulk inserts. Warm the same inputs on control and candidate. Exclude SQL generation, module loading, traps and comparisons from timing. Consume results. Profile separately. During edits use only the affected sample, for example `node bench/insert-values.mjs mixed 10000 astify 1 --vs-control`. One pair is directional only.

1. Profile [scanner.ts](src/mysql-fast/scanner.ts) and [tokens.ts](src/mysql-fast/tokens.ts). Try reducing character classification, word normalization and token construction cost while preserving the uniform token shape. Retain quoted text, Unicode, comment offsets, lookahead and bounded INSERT buffering. The previous lazy parallel arrays lost 62 ms because 98% of tokens were read.
2. Measure frequent probes in `parseWordPrimary`, `parseItem` and `current()/tokenAt()`. Try cheaper dispatch and fewer repeated reads. The previous `current()` memo regressed. In `astOnly` trace which full-route writes and restarted SELECTs build unused metadata. Skip only work proven irrelevant to acceptance, nested ASTs, errors and aliases.
3. Protect large multi-row INSERTs. Profile `literalTupleRun` and hybrid cell resumption on mixed, varied and expression-heavy rows. Target the largest measured cost. Preserve the fast path after a general expression, exact numeric values, delimiter context and independent row objects. Direct row appends and two string shortcuts previously regressed mixed or numeric cases.

**Gate 2** — run the affected correctness specs and compare the shortlisted build with the control on the fixed sample in alternating order. Include 1,000 and 10,000 row mixed writes and one expression-heavy case. Keep repeatable wins beyond noise. Revert losing experiments individually. Keep correctness fixes independently. No result caching or benchmark-specific routing.

## 3. Release gate on the final tree only

Preflight with `--plan` during setup. Fix runner wiring before execution. [verify.mjs](bench/verify.mjs) already includes standard checks in exhaustive mode. Its eight focused regressions overlap group B. Schedule each identical suite once, keeping distinct builds and negative controls. Ensure tests wait for their required builds. Forward the verified corpus to workers that default to the working tree. Check the legacy `115990` variant constant against the pinned manifest and variant rules before the sweep. Preserve independent count and coverage assertions. Never derive a pass threshold from candidate successes.

**Gate 3** — run `npm run verify:mysql:exhaustive` on the final tree including the full combination matrix. Do not separately run standard verification, the entire fast spec glob, type tests, mocha, differential groups or route reports already covered. Run only missing checks below, once each. Fail on new round-trip IDs beyond `alter-partition-ops.sql#47–49`, `alter.sql#420` and `set.sql#214`. Check actual output even when a script exits zero.

```sh
node --import tsx bench/corpus-types.mts
node --import tsx bench/roundtrip.mjs > "$control/roundtrip-final.log" 2>&1
node --import tsx bench/guard-selftest.mts
node --import tsx bench/hint-placements-negative.mts
node --import tsx bench/hint-placements.mts
node --import tsx bench/hint-overhead.mts routes
node bench/dml-routes.mjs --require-native > "$control/dml-final.json"
node bench/dml-audit.mjs --corpus "$CORPUS" --out "$control/audit-final"
```

Require all 2,373 existing DML fixtures plus additions native, exact workload parity and no new accepted workload fallbacks. Verify that `audit.json` names the final bundle hash and that `unexpectedReleaseThrows`, `parityDiffs` and `peggyNondet` are empty. Compare trapped IDs with the eight rejected IDs. Do not infer universal coverage from these totals.

**Score once after correctness passes.** Run serially on an idle host. Use a verified baseline sidecar or create it once with `node bench/mysql.mjs --oracle-baseline --corpus "$CORPUS"`. Use the same fixed audit IDs for both builds. Record any failed command and mark its score missing. The insert harness includes the saved control via `INSERT_CONTROL`.

```sh
for rows in 1000 10000; do
  node bench/insert-values.mjs mixed "$rows" astify 5 > "$control/mixed-$rows.json" || break
done
for shape in varied expr numbers params late; do
  node bench/insert-values.mjs "$shape" 10000 astify 3 --vs-control > "$control/$shape.json" || break
done
for side in control final; do
  bundle="$INSERT_CONTROL"
  if [ "$side" = final ]; then bundle=build/mysql.mjs; fi
  node --import tsx difftest/subset-timing.mts --corpus "$CORPUS" --build "$bundle" \
    --ids "$control/audit-final/audit-families.json" --subsets all,dml --engine astify --out "$control/$side.json"
done
npm run bench:time -- --corpus "$CORPUS" --expect baseline --passes-per-sample 4 --out "$control/full-final.json"
```

Keep `TODO_STATUS.md` short. Report revision and hashes, host, gate results and elapsed time, minimized failures, native misses, experiments kept/reverted, `astify` medians and spread, control deltas, original speedups and remaining gap to 100×. Distinguish subset timings from the paired full benchmark. List blocked checks and the largest remaining measured costs. No repeated progress logs.
