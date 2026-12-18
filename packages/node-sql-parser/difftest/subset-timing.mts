// Subset timing for the T28 control (BENCH_TODO.md section 2, third bullet).
//
// Driver:  npx tsx difftest/subset-timing.mts
//   1. Checks the control and baseline build hashes and the frozen manifest identity.
//   2. Classifies every manifest occurrence (manifest order, duplicates kept) as a fast hit or a
//      decline, using a fresh esbuild of src/mysql-fast.ts (same method as time-handled.mts).
//      Writes the two ID lists to bench-results/t28/subsets.json.
//   3. Runs five fresh worker processes, one per measurement, and writes
//      bench-results/t28/subset-timing.json.
//
// Worker (spawned by the driver): --worker --role <control|baseline> --subset <all|hits|declines> --build <mjs>
//   Same call and option normalization as bench/mysql.mjs workerMode: astify(sql, { database: 'MySQL' }),
//   array results wrapped in an array. Each process runs 3 warm-up passes, then 5 samples. A sample
//   repeats whole passes over the subset until 500 ms has elapsed and reports ms per pass.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASELINE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts';

interface ManifestModule {
  readFrozenIdentity: () => { identitySha256: string };
  assertManifestIdentity: (sha: string) => { identitySha256: string, inputs: { id: string, sql: string }[] };
}

const SELF = fileURLToPath(import.meta.url);
const T28_DIR = path.join(PKG_DIR, 'bench-results', 't28');
const CONTROL_BUILD = path.join(T28_DIR, 'control.mjs');
const CONTROL_SHA256 = 'f8dc8543637b29c6a16a5eba1c5654f37a42c383ff56ec16e3a0a635eea04827';
const SUBSETS_PATH = path.join(T28_DIR, 'subsets.json');
const RESULT_PATH = path.join(T28_DIR, 'subset-timing.json');
const WARMUP_PASSES = 3;
const SAMPLES = 5;
const MIN_SAMPLE_MS = 500;
const PARSE_OPTIONS = { includeLocations: false };
const OPTIONS = { database: 'MySQL' };
const WORKER_TIMEOUT_MS = 120000;

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

async function loadManifest(): Promise<ManifestModule> {
  return (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as ManifestModule;
}

async function workerMain(): Promise<void> {
  const argAfter = (name: string): string => {
    const at = process.argv.indexOf(name);
    if (at === -1 || at + 1 >= process.argv.length) throw new Error(`worker requires ${name}`);
    return process.argv[at + 1];
  };
  const role = argAfter('--role');
  const subset = argAfter('--subset');
  const build = argAfter('--build');
  if (subset !== 'all' && subset !== 'hits' && subset !== 'declines') throw new Error(`bad subset ${subset}`);

  const manifestMod = await loadManifest();
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256);
  const freeze = JSON.parse(readFileSync(SUBSETS_PATH, 'utf8')) as {
    manifestIdentitySha256: string, hits: string[], declines: string[],
  };
  if (freeze.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('subsets.json is for another manifest');

  const sqlById = new Map(manifest.inputs.map((input) => [input.id, input.sql]));
  const ids = subset === 'all' ? manifest.inputs.map((input) => input.id) : subset === 'hits' ? freeze.hits : freeze.declines;
  const sqls = ids.map((id) => {
    const sql = sqlById.get(id);
    if (sql === undefined) throw new Error(`id not in manifest: ${id}`);
    return sql;
  });

  const mod = (await import(pathToFileURL(build).href)) as { Parser: new () => { astify(sql: string, opts: object): unknown } };
  const parser = new mod.Parser();
  const parseQuery = (sql: string): unknown[] => {
    const result = parser.astify(sql, { ...OPTIONS });
    return Array.isArray(result) ? result : [result];
  };

  interface Pass { ok: number, errors: number, elements: number }
  const sweep = (): Pass => {
    let ok = 0;
    let errors = 0;
    let elements = 0;
    for (const sql of sqls) {
      try {
        elements += parseQuery(sql).length;
        ok += 1;
      } catch {
        errors += 1;
      }
    }
    return { ok, errors, elements };
  };

  const now = (): number => Number(process.hrtime.bigint()) / 1e6;
  for (let w = 0; w < WARMUP_PASSES; w += 1) sweep();

  const samples: number[] = [];
  let firstPass: Pass | undefined;
  for (let s = 0; s < SAMPLES; s += 1) {
    let passes = 0;
    const start = now();
    let elapsed = 0;
    do {
      const pass = sweep();
      if (firstPass === undefined) firstPass = pass;
      passes += 1;
      elapsed = now() - start;
    } while (elapsed < MIN_SAMPLE_MS);
    samples.push(elapsed / passes);
  }

  const sorted = [...samples].sort((x, y) => x - y);
  console.log(JSON.stringify({
    role,
    subset,
    build,
    buildSha256: sha256File(build),
    calls: sqls.length,
    warmupPasses: WARMUP_PASSES,
    samplesMsPerPass: samples,
    medianMsPerPass: sorted[Math.floor(sorted.length / 2)],
    pass: firstPass,
  }));
}

interface WorkerResult {
  role: string,
  subset: string,
  build: string,
  buildSha256: string,
  calls: number,
  warmupPasses: number,
  samplesMsPerPass: number[],
  medianMsPerPass: number,
  pass: { ok: number, errors: number, elements: number },
}

async function driverMain(): Promise<void> {
  const manifestMod = await loadManifest();
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256);

  const controlSha = sha256File(CONTROL_BUILD);
  if (controlSha !== CONTROL_SHA256) throw new Error(`control sha256 ${controlSha} != expected ${CONTROL_SHA256}`);
  const baselineSha = sha256File(BASELINE_BUILD);
  const identity = JSON.parse(readFileSync(path.join(PKG_DIR, 'bench/baseline/identity.json'), 'utf8')) as {
    baseline: { sha256: string },
  };
  if (baselineSha !== identity.baseline.sha256) throw new Error(`baseline sha256 ${baselineSha} != identity.json`);

  // Classification: same method as difftest/time-handled.mts (fresh src/mysql-fast.ts bundle, trimmed SQL).
  const fastBundle = await buildFastBundle();
  const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(fastBundle).href)) as {
    tryFast: (sql: string, opts?: unknown) => unknown, UNSUPPORTED: symbol,
  };
  const hits: string[] = [];
  const declines: string[] = [];
  for (const input of manifest.inputs) {
    if (tryFast(input.sql.trim(), PARSE_OPTIONS) === UNSUPPORTED) declines.push(input.id);
    else hits.push(input.id);
  }
  mkdirSync(T28_DIR, { recursive: true });
  const freeze = {
    schema: 'node-sql-parser-t28-subsets/v1',
    manifestIdentitySha256: manifest.identitySha256,
    controlSha256: controlSha,
    baselineSha256: baselineSha,
    classifier: 'src/mysql-fast.ts bundled by esbuild, tryFast(sql.trim(), { includeLocations: false }) === UNSUPPORTED',
    calls: manifest.inputs.length,
    hitCount: hits.length,
    declineCount: declines.length,
    hits,
    declines,
  };
  writeFileSync(SUBSETS_PATH, `${JSON.stringify(freeze, null, 2)}\n`);

  // Five fresh processes, run one at a time.
  const plan: { key: string, role: 'control' | 'baseline', subset: 'all' | 'hits' | 'declines' }[] = [
    { key: 'a', role: 'control', subset: 'hits' },
    { key: 'b', role: 'control', subset: 'declines' },
    { key: 'c', role: 'baseline', subset: 'declines' },
    { key: 'd', role: 'control', subset: 'all' },
    { key: 'e', role: 'baseline', subset: 'hits' },
  ];
  const runs: (WorkerResult & { key: string })[] = [];
  for (const step of plan) {
    const build = step.role === 'control' ? CONTROL_BUILD : BASELINE_BUILD;
    const out = execFileSync(
      process.execPath,
      ['--import', 'tsx', SELF, '--worker', '--role', step.role, '--subset', step.subset, '--build', build],
      { cwd: PKG_DIR, encoding: 'utf8', timeout: WORKER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    );
    const result = JSON.parse(out) as WorkerResult;
    runs.push({ key: step.key, ...result });
    console.error(`${step.key} ${step.role} ${step.subset}: ${result.medianMsPerPass.toFixed(2)} ms/pass`);
  }

  const by = (key: string): WorkerResult => {
    const run = runs.find((r) => r.key === key);
    if (!run) throw new Error(`missing run ${key}`);
    return run;
  };
  const a = by('a').medianMsPerPass;
  const b = by('b').medianMsPerPass;
  const c = by('c').medianMsPerPass;
  const d = by('d').medianMsPerPass;
  const e = by('e').medianMsPerPass;
  const countsAgree = by('a').pass.ok + by('b').pass.ok === by('d').pass.ok
    && by('a').pass.errors + by('b').pass.errors === by('d').pass.errors
    && by('a').pass.elements + by('b').pass.elements === by('d').pass.elements;

  const result = {
    schema: 'node-sql-parser-t28-subset-timing/v1',
    manifestIdentitySha256: manifest.identitySha256,
    controlSha256: controlSha,
    baselineSha256: baselineSha,
    calls: manifest.inputs.length,
    hitCount: hits.length,
    declineCount: declines.length,
    protocol: { warmupPasses: WARMUP_PASSES, samples: SAMPLES, minSampleMs: MIN_SAMPLE_MS, unit: 'ms per original pass' },
    runs: runs.map(({ key, ...rest }) => ({ key, ...rest })),
    msPerPass: { a_controlHits: a, b_controlDeclines: b, c_baselineDeclines: c, d_controlFull: d, e_baselineHits: e },
    sumAB_minus_D: { sumAB: a + b, full: d, discrepancyMs: a + b - d, discrepancyPct: (100 * (a + b - d)) / d },
    fastPathOverheadOnDeclines: { controlDeclinesMinusBaselineDeclines: b - c, pct: (100 * (b - c)) / c },
    controlCountsSumToFull: countsAgree,
  };
  writeFileSync(RESULT_PATH, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result.msPerPass, null, 2));
  console.log(JSON.stringify({ sumAB_minus_D: result.sumAB_minus_D, fastPathOverheadOnDeclines: result.fastPathOverheadOnDeclines, controlCountsSumToFull: countsAgree }, null, 2));
}

if (process.argv.includes('--worker')) {
  await workerMain();
} else {
  await driverMain();
}
