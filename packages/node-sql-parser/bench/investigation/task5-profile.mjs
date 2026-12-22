// BENCH.md section 3, task 5 (CPU profile) and the overhead control for tasks 5 and 14.
//
// Diagnostic only. Not part of the frozen score. The default `npm run bench:mysql` path is not touched.
//
// One process runs one selection of corpus IDs (--family <name> or all). It uses the same parse call
// and normalization as bench/mysql.mjs, checks every pass against the baseline oracle, and runs:
//   --warm <n>      uninstrumented warm-up passes (default 3)
//   --profiled <n>  timed passes, each wrapped in its own CPU profile (default 2)
// The profiler is the V8 sampling profiler driven through node:inspector (Profiler.start / Profiler.stop).
// It is the same sampler that `node --cpu-prof` uses. Gating it around each profiled pass means warm-up,
// module loading and manifest work are not in the profile. Each profiled pass writes one .cpuprofile file.
//
// --control  runs the same schedule with no profiler. Its profiled-slot passes give the uninstrumented
//            reference for the overhead calculation in the summary.
// --interval-us <n>  sampling interval (default 1000 µs, V8 default for Node).
//
// Usage (from the package directory):
//   node bench/investigation/task5-profile.mjs --label full --family all --warm 3 --profiled 2
//   node bench/investigation/task5-profile.mjs --label expression --family expression --warm 3 --profiled 2
//   node bench/investigation/task5-profile.mjs --label memory --family memory --warm 3 --profiled 2
//   node bench/investigation/task5-profile.mjs --control --label control-expression --family expression --warm 3 --profiled 2
//
// Output: bench-results/investigation/<task>/<label>/run.json and pass-<k>.cpuprofile (profiled passes only).
// --task <n> sets the output directory (default 5). --markers writes "#MARK pass <k> <phase>" lines to stdout (task 14).
// Also prints the run JSON to stdout.

import { mkdirSync, readFileSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import inspector from 'node:inspector/promises';
import {
  BUILD_SHA256,
  buildRows,
  checkPasses,
  expectedFor,
  loadProductionParser,
  makeParseQuery,
  runSqlPasses,
} from './lib/diag-common.mjs';
import { INVESTIGATION_DIR, loadBaseline, loadInputs } from './lib/common.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const argv = process.argv.slice(2);
const argAfter = (name, fallback = null) => {
  const at = argv.indexOf(name);
  if (at === -1) return fallback;
  if (at + 1 >= argv.length || argv[at + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return argv[at + 1];
};
const intArg = (name, fallback, min) => {
  const raw = argAfter(name, String(fallback));
  if (!/^\d+$/.test(raw) || Number(raw) < min) throw new Error(`${name} must be an integer >= ${min}, got ${raw}`);
  return Number(raw);
};

const label = argAfter('--label');
if (!label || !/^[A-Za-z0-9._-]+$/.test(label)) throw new Error('--label <name> is required (letters, digits, ._-)');
const family = argAfter('--family', 'all');
const warm = intArg('--warm', 3, 0);
const profiled = intArg('--profiled', 2, 0);
const intervalUs = intArg('--interval-us', 1000, 1);
const control = argv.includes('--control');
const task = intArg('--task', 5, 1);
const markers = argv.includes('--markers');
const outDir = path.join(INVESTIGATION_DIR, String(task), label);

const inputs = loadInputs();
const baseline = loadBaseline(inputs.inputs);
const { parser, build } = await loadProductionParser();
if (build.sha256 !== BUILD_SHA256) throw new Error('build hash mismatch');
const rows = buildRows({ records: inputs.records, inputs: inputs.inputs }, baseline);
const selected = family === 'all' ? rows : rows.filter((r) => r.family === family);
if (selected.length === 0) throw new Error(`no corpus IDs for family ${family}`);
const sqls = selected.map((r) => r.sql);
const expected = expectedFor(selected.map((r) => r.id), baseline);
const parseQuery = makeParseQuery(parser);

const session = new inspector.Session();
session.connect();
await session.post('Profiler.enable');
await session.post('Profiler.setSamplingInterval', { interval: intervalUs });

mkdirSync(outDir, { recursive: true });
const passes = [];
const total = warm + profiled;
for (let k = 0; k < total; k += 1) {
  const isProfiled = k >= warm;
  const phase = isProfiled ? 'profiled' : 'warm';
  // Optional marker on stdout, written before the timed interval, for attributing trace lines to passes.
  if (markers) writeSync(1, `#MARK pass ${k + 1} ${phase}\n`);
  if (isProfiled && !control) await session.post('Profiler.start');
  // Only the parse loop is inside the timed interval. Profiler start and stop are outside it.
  const run = runSqlPasses(sqls, parseQuery, 1);
  checkPasses(`pass ${k + 1}`, run.perPass, expected);
  if (isProfiled && !control) {
    const { profile } = await session.post('Profiler.stop');
    const file = path.join(outDir, `pass-${k - warm + 1}.cpuprofile`);
    writeFileSync(file, JSON.stringify(profile));
    passes.push({ index: k + 1, phase, msPerPass: run.ns / 1e6, profile: path.relative(PACKAGE_DIR, file), sampleCount: profile.samples.length });
  } else {
    passes.push({ index: k + 1, phase: control && isProfiled ? 'control-timed' : phase, msPerPass: run.ns / 1e6 });
  }
}
await session.post('Profiler.disable');
session.disconnect();

const record = {
  schema: `node-sql-parser-investigation-task${task}/v1`,
  diagnostic: true,
  scored: false,
  task,
  label,
  control,
  command: `node ${path.relative(PACKAGE_DIR, fileURLToPath(import.meta.url))} ${argv.join(' ')}`,
  node: process.version,
  v8: process.versions.v8,
  build: { path: path.relative(PACKAGE_DIR, build.path), sha256: build.sha256 },
  selection: { family, idFilter: family === 'all' ? 'none (all manifest IDs)' : `family == ${family}`, calls: selected.length },
  expected,
  protocol: { warm, profiled, intervalUs, profiler: control ? 'none' : 'inspector Profiler (same sampler as --cpu-prof), gated per profiled pass' },
  passes,
};
writeFileSync(path.join(outDir, 'run.json'), `${JSON.stringify(record, null, 2)}\n`);
console.log(JSON.stringify(record, null, 2));
