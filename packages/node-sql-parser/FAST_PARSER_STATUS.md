# What 3705605 achieved

[Next work](BENCH_TODO.md) · [Run commands](FAST_PARSER.md) · [New results](BENCH_TODO_STATUS.md)

The [previous measurements](https://github.com/jim-lake/dynamosql/blob/3705605ff993347d04fc5adc45342e0a32ba4d3d/packages/node-sql-parser/BENCH_TODO_STATUS.md) used Node 24.22.1 on Neoverse V3. Ratios compare with the original Peggy build. The starting fast parser for that run was `654361d`. The new control is `3705605`.

| Workload | Reported result | Interpretation |
| --- | --- | --- |
| Mixed 1,000 rows, astify / parse | 111.4× / 109.7× | 2.79× / 2.74× over the starting fast parser |
| Mixed 10,000 rows, astify / parse | 73.6× / 73.9× | 6.609 / 6.594 ms. Need about 26% less time for 100× on that machine. |
| 1,000 rows, numbers / parameters, astify | 156.2× / 224.0× | Simple cells already exceed target. |
| Frozen DML, 19,491 calls | ~15.1× astify / 11.65× parse | Separate from the generated inserts. |
| Frozen full pass, 28,142 calls | 11.06× astify | About 190 ms. At 100× the same pass would take about 21 ms. |

The fast literal cursor, bounded token retention and decimal handling produced the clearest gains. The reported 10.85× to 11.06× comparison measures the last window check optimization, not the entire commit. The original full-pass control timing was not reported. The prior run also reported 144 Peggy calls, 207 SELECT restarts, 2,310 passing type tests, 1,762 passing Mocha tests with one pending, and ten pre-existing round-trip failures. MySQL 8.4 validation was skipped. The 8,651 calls labeled `ddl` are the entire non-DML complement, including other commands and rejections.

## Independent source review

On Node 24.24.0, a source adapter for `wrapMysql` and the committed Peggy reference reproduced 2,152/2,152 native DML fixture calls on each API with zero differences. This covers nine fixture families. Cases outside the fixtures still decline or differ. The [four boundary examples](BENCH_TODO.md) were native mismatches on both APIs and declined on the prior source.

CPU sampling over `select.sql` points to `lexToken`, `TokenStream.at` and `parseSelectBlock` on both APIs, plus metadata conversion on `parse`. An isolated prototype crossing literal row boundaries reduced median time in each of three 1,000-row trials. Results at 10,000 rows were inconsistent. Treat these as leads only. No prototype or source-adapter timings are release results.
