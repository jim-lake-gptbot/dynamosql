# Acceptance checks for the next run

Use with the [work order](BENCH_TODO.md) and [commands](FAST_PARSER.md). These are reproducible starting observations for `a8e7335`. Replace completed items with any remaining failures. Keep logs in `bench-results/`.

## Checked gates must catch both missing and extra changes

- [ ] In [checkCorpusOracles](bench/checked-corrections.mts), restore all 1,104 projection-only candidate lines to their frozen values in memory, leaving the approved correction intact. The checker currently passes with one raw difference. Test a single restoration too, starting with `ctas_types/ctas_derived_defaults.sql#9`. In [runSemantics](bench/investigation/task15-semantics.mjs), raw equality also bypasses projection. Require checked mode to fail on each restoration in both suites.
- [ ] Compare every successful candidate against the reference with nested lists removed, even on raw equality and key-order-only paths. Reuse each captured outcome once. Project only the legacy reference with [nested-projection](difftest/nested-projection.mts). Keep complete raw accounting and strict exit behavior. Compare exact projected structure, including own keys, order, undefined and holes. Never project candidates, errors, outer lists or current-to-current comparisons. Check expected wrapper paths and IDs, not just totals.
- [ ] Fix [edge comparison](bench/gates.mjs). All ten cases pass each build's individual checks. `nested-query` alone fails across builds. Decode successful reference `outcome.result`, project as `astify` and re-encode for checked comparison. Verified equal that way. Keep raw differences visible, require all IDs exactly once, and keep fresh/reused and mutation checks exact.
- [ ] Keep the manifest, frozen Peggy bundle, oracle, T29 fixture and nine `||` approvals immutable. Verify missing, duplicate, stale, reordered and changed approvals fail. Keep wrong-first/right-second, leaked lists, changed inner column, lost parentheses, changed outer list, wrong error and unrelated-object mutants. Never approve a family of differences.

| Starting comparison | Total | Raw differences | Nested lists only | Approved | Unexplained after projection |
| --- | ---: | ---: | ---: | ---: | ---: |
| Corpus | 25,610 | 1,105 | 1,104 | 1 | 0 |
| Variants | 115,990 | 1,173 | 1,165 | 8 | 0 |
| Edge cases | 10 | 1 | 1 | 0 | 0 |

These counts detect drift. Investigate changes by ID and path. Where Peggy and MySQL disagree, establish the expected behavior with discriminating MySQL 8.4 examples, version and SQL mode. Isolate any new correction for review with narrow regression expectations. Do not silently repin it.

## Scope and public API

- [ ] `SELECT a FROM t WHERE b IN (SELECT c FROM u)` currently gives `a,b,c` from the outer walk. Require `a,b` once each and `c` on a separate inner walk. Cover legacy and current wrappers, a following sibling, correlated and shadowed names, and a non-query object with an `ast` key. Test the local parser in the app and execute a query with an inner-only column.
- [ ] `SELECT a, (SELECT c LIKE -0x01 FROM u) FROM t AS f` hits AST-only. Full parsing declines at `subquery-alias` and Peggy makes the right operand zero with alias `x01`. Require unary minus over `full_hex_string` digits `01`, null inner alias and outer columns `select::null::a` then `select::null::c`. Repeat with `SELECT a FROM t WHERE b IN (SELECT c LIKE -0x01 FROM u AS r)` and `SELECT a FROM t WHERE b IN (SELECT e FROM z) AND b IN (SELECT c LIKE -0x01 FROM u)`. Cross signs, hex/bit spellings, NOT LIKE, arithmetic, explicit aliases and malformed tails. Extend [b80](difftest/b80.mts) with explicit expected trees.
- [ ] Check `astify` against `parse().ast` on every occurrence. For the six AST-only hits that full parsing declines, lock in both outcomes and test signed operands in each shape. Compare full `parse` with projected frozen `parse`, including ordered lists. The only structural difference found among successful corpus parses was `expression/operator_logical_alias.sql#15`. Check list helpers and whitelist denial for inner references. Include location mode, client comments, semicolons, multiple statements, `trimQuery: false`, overrides, mutation and reuse after error. Preserve full error fields and ordered expectation duplicates.

## Types and coverage

- [ ] On default MySQL options, 32 of 25,603 successful calls fail both `isAST` and `isTableColumnAst`. Require zero. Start with 19 SELECTs and one CTAS involving INTERVAL, EXTRACT, CASE, HAVING and LIKE, plus 12 ALTERs in `memory_alter_default*`, `memory_alter_index` and `memory_alter_table_opts`. Examples include `select/having.sql#86`, `expression/function_extract.sql#37` and `memory/memory_alter_default.sql#5`. Report exact failing paths and SQL by route.
- [ ] Check each statement in nonempty arrays, the whole parse envelope and each nested wrapper. Generated guards allow extra properties, so independently reject either nested list key even when undefined. Add strict compile-time positive and negative consumer examples. Run them with `tsc --noEmit` and include them in package checks. The existing source config covers only fast source and `tsx` executes tests without type checking. Avoid broad casts, `any`, optionalizing required keys and guard skips. Fix [type issue reporting](difftest/types-issue.mts) to distinguish arrays from invalid SELECTs.
- [ ] For each changed production require a fast hit, a deliberate fallback and a nearby malformed input. Add deterministic combinations beyond the manifest and minimize failures into retained tests. Exercise long lists, nesting and invalid final tokens. Measure branch coverage of the changed TypeScript and grammar actions separately from route counts. Cover each reachable new branch or explain the gap. Fail on empty groups, lost fast IDs, unexpected acceptance, stale instrumentation or unclassified fallbacks.
