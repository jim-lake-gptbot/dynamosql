# Structured MySQL optimizer hints and fast parser fixes

Work only in `packages/node-sql-parser/` on `fast-parser`. Start at `03bdfd0`. Implement this work, follow the [runbook](FAST_PARSER.md) and fill in the [checklist](BENCH_TODO_STATUS.md). Leave merging to the maintainer.

**Type correctness is the permanent corpus requirement.** Expected-valid inputs must parse. Check every statement from `astify()` and `parse().ast` plus the complete `parse()` wrapper against the public MySQL guards. Stop corpus review there. Use focused tests for SQL meaning, hint ownership and serialization. Skip historical AST comparisons, baseline refreshes, application code and downstream tests.

## Fix the regressions first

1. Restore `table: (From & { addition?: boolean })[] | null` on `Delete` in [mysql.d.ts](types/mysql.d.ts). The parser and serializer still use it. Regenerate and commit guards. Add strict compile checks for narrowed access and runtime mutation tests for missing and malformed targets. A green corpus alone missed the deleted field.
2. Fix [parseCte and parseUnionChainAt](src/mysql-fast/select.ts). The CTE reader parses the first branch twice. On the second read, [readHints](src/mysql-fast/tokens.ts) sees buffered tokens and loses the first hint. Parse each branch once. Stop a nested chain at its closing parenthesis. The current end-of-input scan reads into the outer query and declines its hint before the owner can consume it. Keep full trailing-input checks at the top level. Cover [both reproductions](BENCH_TODO_STATUS.md#cte-regressions) on both APIs.

## Parse the hint once for consumers

Replace the raw `{ name, args: string }` API with a public `OptimizerHint` discriminated union. Use uppercase literal `name` values and an optional ordered `optimizer_hints` array on the owning statement or SELECT block. Omit the property when empty. Narrowing on `name` must expose usable fields with no casts, string parsing or catch-all string member. Keep unrelated AST shapes stable.

Implement one small shared reader outside `src/mysql-fast/` for the native parser and [MySQL grammar](pegjs/mysql.pegjs). Retire duplicate body decoders. Use the [MySQL 8.4 hint grammar](https://github.com/mysql/mysql-server/blob/mysql-8.4.0/sql/sql_hints.yy) for accepted argument forms and [the manual](https://dev.mysql.com/doc/refman/8.4/en/optimizer-hints.html) for examples. Map lexer names to SQL spellings such as `MERGE`. Leave optimizer decisions, name resolution and execution to consumers.

### Placement and recovery

- Only the opening `SELECT`, `INSERT`, `REPLACE`, `UPDATE` or `DELETE` of a statement or query block opens a window. Check the first non-whitespace position once, before modifiers. Zero whitespace is legal. Only literal `/*+` opens a hint. The first `*/` ends it, even inside quotes.
- At most one comment per window. Any intervening token, ordinary comment, line comment or version comment closes it. Treat every properly terminated misplaced or additional hint as an ordinary comment, even with a malformed body. Never parse its contents, reject SQL for it, move it or emit it. `EXPLAIN`, `FOR UPDATE` and `ON DUPLICATE KEY UPDATE` open no window. Each nested SELECT opens its own.
- Parentheses are mandatory. Multiple hints may touch or have whitespace between them. No comma between hints. On a syntax error or unknown name, keep the complete valid prefix and stop reading hints at that error. Ignore the rest of that comment without rejecting the SQL. Preserve duplicate and conflicting valid hints in order. Keep unterminated-comment errors, offsets, parameter counts and metadata correct.

### Argument forms and fields

Use family-specific productions. This sketch covers shared syntax. Follow the server grammar for optional lists, allowed strategy names and numeric ranges.

```ebnf
comment   := '/*+' ws* hint (ws* hint)* ws* '*/'
hint      := NAME ws* '(' family_args ')'
block     := '@' ident
table     := ident [block]
tables    := table (',' table)* | block ident (',' ident)*
indexArgs := (table | block ident) [ident (',' ident)*]
assignment := ident '=' (number | scaled_number | ident | string)
```

Respect token boundaries and quoting. A leading `@qb` scopes the list. A suffix `t@qb` scopes one table. Do not mix both forms or accept schema-qualified `db.t`. Preserve identifier case and distinguish quoted strings, identifiers, numeric values and scale. Avoid precision loss for large integers.

| Family | Public fields besides name |
| --- | --- |
| JOIN_PREFIX, JOIN_ORDER, JOIN_SUFFIX and table hints such as BKA, MERGE and their negative forms | `queryBlock?`, ordered `tables: { table: string, queryBlock?: string }[]` |
| JOIN_FIXED_ORDER | `queryBlock?` |
| Index hints such as INDEX, NO_INDEX, JOIN_INDEX, MRR, NO_ICP and NO_RANGE_OPTIMIZATION | `queryBlock?`, one structured `table`, ordered `indexes: string[]` |
| SEMIJOIN and NO_SEMIJOIN | `queryBlock?`, typed `strategies` list |
| SUBQUERY | `queryBlock?`, one typed `strategy` |
| QB_NAME, RESOURCE_GROUP | `queryBlock` or `group` respectively |
| MAX_EXECUTION_TIME | numeric `value` in milliseconds |
| SET_VAR | `variable` and typed `value`, including `{ type: 'number', value: 16, scale: 'M' }` for `16M` |

Use [one formatter](src/util.js) for all five verbs. Serialize from structured fields alone, escaping identifiers and values correctly. Emit one comment immediately after its owner. Reject embedded comment terminators. Test editing parsed values before printing. Preserve normal index hints, version comments, source locations and other dialects.

## Improve speed without changing meaning

- Hints must run natively wherever the plain query is fast. No hint-induced Peggy calls, second parses or restarts. Keep AST-only SELECTs on that route. Preserve hints on independently necessary fallbacks.
- Reuse the existing whitespace scan and comment boundary. Avoid a second whitespace pass, global hint search, per-token hint checks and hint allocations on plain SQL. Decode directly from bounded input offsets. Keep ordinary comment handling independent.
- Remove `selectAstWithHints` reconstruction and `withHintsAfterType` key copying. Build each AST once and attach hints only when present. Property order has no compatibility role. Avoid copying full ASTs to format them.
- Measure the effect on short queries, joins, CTEs and writes. Retain simple measured improvements. Defer unrelated rewrites.
