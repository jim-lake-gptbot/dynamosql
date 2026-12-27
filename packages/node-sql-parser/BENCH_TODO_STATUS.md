# Results for the run after 3705605

[Work order](BENCH_TODO.md) · [Commands](FAST_PARSER.md) · [Prior results](FAST_PARSER_STATUS.md)

Replace this template with measured results. Keep raw profiles and JSON in `bench-results/`. Include the important numbers here so the next reviewer can reproduce the findings without those files.

- Record the starting revision, final changes, Node, CPU, MySQL version, build and manifest hashes, and any deviations from the commands.
- For each experiment give the hypothesis, comparable before/after medians and spread, correctness checks and keep/revert decision. Separate profile runs from timing. Explain any material regression.
- For mixed 1, 1,000 and 10,000 rows on each API, report original, starting and final ms, both ratios, ns/value and peak RSS. Record the control comparisons for varied, expr, late, numbers and params. Score 100× separately at each large size.
- Report frozen full astify and DML astify/parse timings, including the unchanged control, original and final builds. Compare the same IDs. Count fallbacks and restarts, their intersection and the largest remaining costs. Quantify the gap to 100×.
- Record the boundary regression results, native counts, differences, full comparison, type and unit tests, hint checks and round-trip failures by ID. List skipped checks, unverified syntax and remaining high-value work.
