// Selects the representative ID set for tasks 7, 9, 11 and 13 (BENCH.md section 3).
// Reads the frozen manifest and baseline oracle only. Writes bench-results/investigation/7/representative-ids.json.
//
// Usage (from the package directory): node bench/investigation/select-representative.mjs

import path from 'node:path';
import { assertProductionBuild } from './lib/instrumented-grammar.mjs';
import { INVESTIGATION_DIR, loadBaseline, loadInputs, selectRepresentative, writeJson } from './lib/common.mjs';

const buildSha = assertProductionBuild();
const loaded = loadInputs();
const baseline = loadBaseline(loaded.inputs);
const selection = selectRepresentative({ inputs: loaded.inputs, records: loaded.records, baseline });

const outPath = path.join(INVESTIGATION_DIR, '7', 'representative-ids.json');
writeJson(outPath, {
  schema: 'node-sql-parser-investigation-selection/v1',
  build: { path: 'build/mysql.mjs', sha256: buildSha },
  manifestIdentitySha256: loaded.identitySha256,
  baselineSha256: baseline.sha256,
  criteria: {
    family: 'top-level directory; median and longest input by UTF-8 bytes per family',
    error: 'every baseline rejection',
    feature: 'quantile picks (25, 50, 75, 100 %) by UTF-8 bytes among inputs with the flag',
    frequent: 'the 3 most repeated SQL strings; first occurrence',
    longest: 'the 5 longest inputs in the corpus by UTF-8 bytes',
    featureFlagsAreHeuristic: true,
  },
  totalSelected: selection.totalSelected,
  totalBytes: selection.totalBytes,
  ids: selection.rows,
});
console.log(JSON.stringify({ totalSelected: selection.totalSelected, totalBytes: selection.totalBytes, out: outPath }));
