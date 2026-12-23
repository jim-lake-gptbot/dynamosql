# Fast parser results

[Work order](BENCH_TODO.md) · [Commands](FAST_PARSER.md)

## Starting point at `d592e46`

Node 24.24.0, 46 positive SQL fixture files. This diagnostic ran `wrapMysql` from source with default options and the Peggy trap. The committed `bench/reference/mysql.mjs` classified statements and supplied comparison results. All native results matched by deep equality. Recheck with built public APIs and current standalone Peggy before editing. Counts are native hits over fixture occurrences, including duplicates. TABLE is split out from SELECT. WITH counts under its outer statement.

| Family | Calls | Native astify | Native parse |
| --- | ---: | ---: | ---: |
| INSERT | 78 | 62 | 62 |
| REPLACE | 23 | 19 | 19 |
| UPDATE | 235 | 204 | 204 |
| DELETE | 184 | 131 | 131 |
| SELECT | 1,397 | 1,277 | 1,274 |
| TABLE | 1 | 0 | 0 |
| VALUES | 1 | 0 | 0 |
| CALL | 22 | 0 | 0 |
| LOAD DATA | 16 | 0 | 0 |
| Total | 1,957 | 1,693 | 1,690 |

Start with `insert.sql#5` and `replace.sql#8` for the 13 partition misses, `insert.sql#21` for four ROW misses and `insert.sql#61` for the SET alias. The last two INSERT misses are `optimizer-hints.sql#15` and `quoted-names-and-numeric-vars.sql#16`. Large ordinary VALUES already routes natively. Its cost per cell is the first optimization target.

## Fill in during implementation

- Record revision, Node, CPU, MySQL version, workload identities and exact commands. State any missing checks.
- For each insert shape, size and API, record original, starting and final median ms, spread, both ratios, rows/s, ns/value and peak RSS. Mark each primary result against 100×. Include one-row regressions and late-expression behavior.
- Give before/after native counts for both APIs, new declines, differences and remaining misses by reason with one fixture ID each. List untested grammar branches separately.
- Record full workload and DML timings, top remaining costs, accepted and discarded changes, test totals and failures. Do not mark the target met without valid measurements.
