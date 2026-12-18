# MySQL parser blockers

Complete these before timing the [speed experiments](BENCH_TODO.md). Use [the package checks](FAST_PARSER.md#run-the-checks). Remove each task once its regression test passes on a clean checkout.

## 1. Make the release tests self-contained

- [ ] [t29-release-diff.mts](difftest/t29-release-diff.mts) and [b84.mts](difftest/b84.mts) import `bench-results/t29/control.mjs`, which Git ignores. Supply one immutable test fixture built from `6b9c5b723450600544c9843141dea729f64e1ba8`. Verify its SHA-256 against `CONTROL_SHA256` in `difftest/t29-time.mts` before use. Keep the fixture distinct from frozen Peggy and the speed control. Never substitute the candidate if the fixture is missing.
- [ ] Share the loader, create a unique temporary directory for b84’s counted build and check the hook matches exactly once. Verify both suites run independently with an empty `bench-results/`. Prove a corrupt fixture fails before comparison and a missing nested list fails during comparison.

## 2. Make both APIs agree on quoted qualifiers

```sql
SELECT `constructor::x`.a, a LIKE -0x01 FROM t AS `constructor::x`
```

- [ ] Add the reproducer to b84. `astify` returns unary minus over hex `01`. Full `parse` splits the qualifier at `::` in `finishColumnList`, declines on `constructor` and falls back to a numeric zero with alias `x01`. Assert the correct signed hex tree, null alias and equality across APIs. Give these cases independent expectations instead of inheriting the fixture’s fallback.
- [ ] Carry qualifier boundaries separately from the serialized list string. Resolve aliases and check prototype names on whole identifiers. Serialize at the public boundary, preserving order and deduplication. Reject accidental function text in metadata. Cover `toString::b`, `valueOf::z`, ordinary `a::b`, qualified stars, three-part names, real prototype names, repeated columns and alias collisions. Check the full list helpers too.

## 3. Respect overridden parse methods

- [ ] In [parser.js](src/parser.js), comparing `this.parse` to the live `Parser.prototype.parse` misses replacement of the prototype method itself. Capture the original method once. Wrap the prototype in a test and restore it in `finally`. Require exactly one call and the override’s returned AST or error. Retain subclass, instance, other-dialect and unmodified fast-route checks.

## 4. Make intentional corrections machine-checkable

- [ ] Keep a strict mode with the raw frozen comparison and exit status. Add a correction-aware mode for [the gates](bench/gates.mjs) and [timing](bench/mysql.mjs) using the same comparator. Report raw, approved and unexplained counts. Give the checked result its own exit status and keep the official strict score and `target.met` intact. Document both commands. Fail on missing, extra, duplicated or changed exceptions.
- [ ] Key each exception by corpus ID or full source hash, variant and options. Pin exact original and independently verified corrected outcomes. The corpus difference is `expression/operator_logical_alias.sql#15`. In default MySQL 8.4 mode `SELECT 1 && 0 || 1 AS static_precedence` groups as `(1 && 0) || 1`. Check the tree directly. Equal scalar values can hide wrong grouping.
- [ ] In [the semantic sweep](bench/investigation/task15-semantics.mjs), enumerate all eight variant differences. Three are result changes (full, cut50, cut75) and five are dangling `||` errors. Pin the ordered expectations and any changed message. Preserve location, found token and outcome kind. Never exempt an operator or entire statement family.
- [ ] Prove the checked gate rejects the old grouping, a changed error offset, an extra mismatch and a stale exception. Require all 25,610 calls including seven errors, all 115,990 variants and the edge checks to be accounted for.
