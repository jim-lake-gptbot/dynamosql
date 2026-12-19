# Next MySQL parser round after `6fb9a26`

Make the parser produce correct MySQL trees, make the types describe them precisely, and move more work off Peggy. Use the [runbook](FAST_PARSER.md) for commands and update the [acceptance checklist](BENCH_TODO_STATUS.md) as you go. Save the starting build first.

Only `packages/node-sql-parser` is being taken from `fast-parser`. Keep this round's deliverables and checks here. Read DynamoSQL on `master` for consumer behavior. Ignore unrelated app changes on this branch. Small consumer adjustments are acceptable. If needed, document the exact companion change for `master` and cover its contract here so this package can be integrated independently. Avoid a broad engine rewrite.

## 1. Establish what a correct result means

- Use MySQL 8.4 under a recorded SQL mode for supported syntax and semantics. Keep frozen Peggy as a regression detector. Fix demonstrable bugs even when both parsers agree. For each disagreement, minimize the SQL, record independent evidence and assert the intended tree or rejection. See [how to verify a correction](FAST_PARSER.md#verify-a-correction).
- Revisit `expression/operator_logical_alias.sql#15`, signed hex and bit operands in [b80](difftest/b80.mts), `expression/function_edge_cases_error.sql#8` and `LIKE ... ESCAPE 'ab'`. Distinguish invalid syntax from an invalid argument, name resolution, execution errors or unsupported PREPARE. Only syntax failures justify rejection on those grounds. Preserve semantically meaningful grouping, aliases, precision and metadata.
- Check `astify` and `parse().ast`, default and location-enabled paths, nested forms and forced fallbacks. Fix a wrong production fallback while it is reachable. Exact historical expectation arrays are diagnostic. Prioritize correct acceptance, error position and useful errors. Retain unrelated error checks. Keep every intentional difference reviewable.

## 2. Make types and guards describe the emitted AST

- Inventory actual shapes by node kind **and parent field** across both suites below, both APIs and targeted variants. Include rare and optional fields, omitted vs null, array results, nested queries and locations. For each outlier decide whether to fix the producer, refine the declaration or preserve a meaningful distinction. Save representative SQL and assertions.
- Start with [ValueExpr](types/mysql.d.ts). Couple the discriminator to its payload. A boolean with string `"false"` passes today's guard and would evaluate as true. Add a failing mutation test. Preserve decimal spelling such as `1.50`, large integers and signed literals. Trace both null representations before normalizing them. Audit `NumberValue` and its uses separately.
- Tighten `Select.where`, `having`, `ExprList.value`, `AggrFunc.args.expr`, `IntervalExprValue` and join/subquery variants against the inventory. Align internal builders, exported declarations and generated guards. Eliminate unsafe casts in touched producers, starting with [ALTER](src/mysql-fast/alter.ts). Avoid catch-all unions and assertions used just to silence errors.
- Fix generation or its inputs so a fresh `generate:guards:mysql` is repeatable and [the strict project](test/types/mysql/tsconfig.json) checks the generated file. No hand patches, suppressions or disabled strictness. Add positive and negative TypeScript examples and runtime mutations for wrong payloads, missing operands, illegal variants and list shapes. Guard checks belong in tests, outside the parse hot path.

## 3. Make Peggy dependencies visible

- Keep the fixed [DynamoSQL manifest](bench/manifest.identity.json). Add a separate deterministic manifest for every `test/types/mysql/*.sql` fixture, with stable file and occurrence IDs, preserved duplicates and explicit expected outcomes. Verify the [two starting populations](BENCH_TODO_STATUS.md#starting-evidence). Report both independently. Preserve the original benchmark for timing.
- Fix [peggy-blockers](difftest/peggy-blockers.mts), [classify-fallbacks](difftest/classify-fallbacks.mts) and their invocation. Remove ignored-path defaults and old route totals. Verify build and manifest hashes, ordered IDs, multiplicity and outcomes. Join source diagnostics to measured release routes. Capture the first AST-only restart separately from the full decline, with reason, token and offset. Measure repeated work on fixed IDs.
- Add a test-only fast-only mode that traps entry to production Peggy. Distinguish unsupported syntax, native syntax errors and unexpected exceptions. Require positive fast hits for each migrated case and a deliberate fallback control proving the trap works. Cover both APIs, including CTAS. A passing AST-only test can hide a full-parser fallback.
- Classify the remaining calls by feature and disposition. Separate valid supported syntax, missing implementation, genuine rejection, unresolved ambiguity and unknowns. Rank groups by measured warm cost and relevance to DynamoSQL. Track the broader grammar separately.

## 4. Implement and measure

- Move the highest-cost valid groups onto the native parser in small batches. Start by investigating mixed UNION branches, JSON_TABLE, CTAS, derived operands and INSERT expressions. Let the fresh measurements determine order. For each batch test fast hits, neighboring declines, nested and malformed forms, metadata and adversarial variants. Publish IDs entering and leaving Peggy. Keep unresolved cases safe.
- Implement and benchmark scoped window-reference tracking. Then run a separate lexer or AST allocation experiment against a fresh profile. Follow the [experiment protocol](FAST_PARSER.md#performance-experiments). Keep simple AST improvements when they are correct, measured and cheap for consumers to adopt.
- Close the coverage gaps in the checklist. Wire stranded suites into repeatable commands. Finish with the exact final release and report what remains, including failed experiments.

## Exit path for Peggy

This round delivers enforceable fast-only tests and a measured reduction in dependencies. Continue toward zero Peggy calls on supported DynamoSQL workloads, then cover the remaining MySQL fixtures and grammar. Include CTEs, multiple statements, comments and hints, source locations, native errors, metadata APIs and currently Peggy-only statement families. Exercise cases outside both corpora. Keep a feature inventory with explicit unsupported cases.

Remove Peggy from the MySQL production bundle only after a build without it passes the supported API, syntax, rejection and integration tests. Keep the independent reference available for development. Other dialects are out of scope.
