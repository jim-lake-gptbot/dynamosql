// Validates a parser variant against the frozen baseline oracle (untimed, correctness only).
//
// Usage (run from the package directory):
//   node bench/investigation/validate-variant.mjs --variant production|plain|trace|counts [--ids <file.json>] [--out <path>]
//
//   production  build/mysql.mjs through Parser.astify, reused parser, as in bench/oracle.mjs. Control run.
//   plain       TEMPORARY /tmp grammar, same generation as production, direct grammar call.
//   trace       TEMPORARY /tmp grammar with peggy trace enabled and a no-op tracer.
//   counts      TEMPORARY /tmp grammar with injected counters (no-op counters installed here).
//   alloc       TEMPORARY /tmp grammar with action and initializer-helper counters (no-op counters installed here).
//   errors      TEMPORARY /tmp grammar with counters and error-builder hooks (no-op counters installed here).
//   --ids       JSON file with an array of IDs or an object with `ids`. Default: the full manifest.
//   --out       result JSON. Default: bench-results/investigation/7/validation-<variant>.json.
//
// Exit 1 on any mismatch with the baseline.

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { astifyLike, assertProductionBuild, BUILD_MJS, loadVariant } from './lib/instrumented-grammar.mjs';
import { INVESTIGATION_DIR, loadBaseline, loadInputs, matchesBaseline, outcomeFromThunk, writeJson } from './lib/common.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));

function argAfter(name) {
  const at = process.argv.indexOf(name);
  if (at === -1) return null;
  if (at + 1 >= process.argv.length) throw new Error(`${name} requires a value`);
  return process.argv[at + 1];
}

const variant = argAfter('--variant');
if (!['production', 'plain', 'trace', 'counts', 'alloc', 'errors'].includes(variant)) {
  throw new Error('--variant must be production, plain, trace, counts, alloc or errors');
}

const buildSha = assertProductionBuild();
const { identitySha256, inputs } = loadInputs();
const baseline = loadBaseline(inputs);

let selected = inputs;
const idsFile = argAfter('--ids');
if (idsFile) {
  const raw = JSON.parse(readFileSync(path.resolve(idsFile), 'utf8'));
  const ids = Array.isArray(raw) ? raw : raw.ids;
  const wanted = new Set(ids);
  selected = inputs.filter((input) => wanted.has(input.id));
  if (selected.length !== wanted.size) throw new Error(`ids file names ${wanted.size} IDs, manifest matched ${selected.length}`);
}

let parseFn;
let tracer;
let counterSource;
let variantInfo = null;
if (variant === 'production') {
  const mod = await import(pathToFileURL(BUILD_MJS).href);
  const parser = new mod.Parser();
  parseFn = (sql) => parser.astify(sql, { database: 'MySQL' });
  counterSource = { build: BUILD_MJS, sha256: buildSha };
} else {
  variantInfo = await loadVariant(variant);
  if (variant === 'trace') tracer = { trace() {} };
  if (['counts', 'alloc', 'errors'].includes(variant)) globalThis.__nspInv = { rule() {}, action() {}, hit() {} };
  const { parse } = variantInfo;
  parseFn = (sql) => astifyLike(parse, sql, tracer);
  counterSource = { tempGrammar: variantInfo.path, sha256: variantInfo.sha256, grammarSha256: variantInfo.grammarSha256 };
}

const mismatches = [];
let ok = 0;
let rejected = 0;
let matched = 0;
const started = Date.now();
for (const input of selected) {
  const outcome = outcomeFromThunk(() => parseFn(input.sql));
  if (outcome.ok) ok += 1;
  else rejected += 1;
  const rec = baseline.byId.get(input.id);
  if (matchesBaseline(outcome, rec)) {
    matched += 1;
  } else if (mismatches.length < 20) {
    mismatches.push({ id: input.id, baselineOk: rec.ok, candidateOk: outcome.ok });
  }
}

const outPath = argAfter('--out') ?? path.join(INVESTIGATION_DIR, '7', `validation-${variant}.json`);
const result = {
  task: 'validation',
  variant,
  build: { path: BUILD_MJS, sha256: buildSha },
  instrumented: counterSource,
  manifestIdentitySha256: identitySha256,
  baselineSha256: baseline.sha256,
  idsSelected: selected.length,
  idsFilter: idsFile ?? 'full manifest',
  ok,
  rejected,
  matchedBaseline: matched,
  mismatches,
  elapsedMsCorrectnessOnly: Date.now() - started,
  note: 'Untimed correctness check. Elapsed ms is not a benchmark measurement.',
};
writeJson(outPath, result);
console.log(JSON.stringify({ variant, idsSelected: selected.length, ok, rejected, matchedBaseline: matched, mismatches: mismatches.length, out: outPath }));
process.exitCode = mismatches.length === 0 ? 0 : 1;
