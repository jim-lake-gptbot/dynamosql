# Finish the MySQL verification cleanup

Work only in `packages/node-sql-parser`. Start with the [reproductions](FAST_PARSER.md) and record results in the [checklist](BENCH_TODO_STATUS.md). Keep parser behavior, public types, workload and committed expectations unchanged. Defer lexer work, new fast paths, Peggy retirement and app changes.

## 1. Make the next Peggy refresh work

- In [reference.mjs](bench/reference.mjs), validate the installed files against each other. Stage the Peggy-only ESM bundle, compressed oracle, fixture manifest and identity together. Bind the staged manifest to the staged bundle. Check fixture inputs for drift independently of the bundle hash.
- Preview raw outcome changes against the **installed correctness reference** by ID, with the SQL and first differing field. Remove the one-time migration classifiers and keyword veto. Keep `bench/baseline/` for historical timing only. Preserve independent correctness tests and require review of semantic changes before an explicit write.
- Keep preview read-only outside ignored staging. Validate all four files before installation, publish the identity last and restore the previous set on write failure. Test the real refresh path in a temporary directory, including a changed bundle hash, a changed outcome, failed validation and a repeat write. Leave the tracked reference alone this round.

## 2. Finish migrating the tests

- Start with `union-mixed.mts` and `api-parity.mts`. Audit both `difftest:a` and `difftest:b` for uses of the historical bundle, projections and deviation classifiers. Compare directly with `bench/reference/mysql.mjs`. Replace tests of the workarounds with explicit SQL expectations, then remove unused helpers and stale scripts.
- Keep unique cases covering fast-path routing, API options, parser reuse, metadata, errors and AST shape. Preserve guard and type checks. Consolidate repeated sweeps and batch small tests. Include retained checks in [verify.mjs](bench/verify.mjs) and prove a failure propagates to its exit status. Keep focused reruns available.
- Check that each release comparison uses the selected candidate. Identify source-only checks separately. Repair the broken corpus reader check if needed for input validation. Guard coverage alone cannot establish that the SQL reader still produces the same inputs.

## 3. Cut repeated work and stop

- In [quick.mts](difftest/quick.mts), verify file hashes and bindings cheaply. Keep full decompression, ID/order checks and nested-list scans in reference verification, refresh and final verification.
- Profile [variant comparison](bench/investigation/task15-semantics.mjs). Reuse reference results only for identical SQL and options within a run. Bound memory, preserve every candidate call in order and attribute failures to the original cases. Keep full error detail including `found` and ordered `expected`. The workload oracle omits those fields.
- Measure before and after on the same machine. Keep improvements that simplify verification. Skip persistent caches, new dependencies and throughput experiments. Update the runbook to describe what actually ships, complete the checklist and stop.
