// T29 control timing of the eligible subset and the full pass (BENCH_TODO.md section 1, bullet 3).
//
// Driver:  npx tsx difftest/t29-time.mts
//   1. Checks the control build hash and the frozen manifest identity, and reads the eligible IDs
//      (class a) from bench-results/t29/classes.json.
//   2. Runs REPEATS rounds. Each round starts one fresh process for the eligible subset and one for the full
//      pass, alternating the starting order. Each process reports the median of SAMPLES samples.
//   3. Writes bench-results/t29/control-timing.json with the per-process medians and the across-round medians.
//
// Worker (spawned by the driver): --worker --subset <eligible|full> --build <mjs>
//   Same call and option normalization as bench/mysql.mjs workerMode: astify(sql, { database: 'MySQL' }) with a
//   fresh options object per call, array results wrapped in an array. Each process runs WARMUP_PASSES passes,
//   then SAMPLES samples. A sample repeats whole passes over the subset until MIN_SAMPLE_MS has elapsed and
//   reports ms per pass.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PKG_DIR } from './build-candidate.mts';

interface ManifestModule {
  readFrozenIdentity: () => { identitySha256: string };
  assertManifestIdentity: (sha: string) => { identitySha256: string, inputs: { id: string, sql: string }[] };
}

const SELF = fileURLToPath(import.meta.url);
const T29_DIR = path.join(PKG_DIR, 'bench-results', 't29');
const CONTROL_BUILD = path.join(T29_DIR, 'control.mjs');
const CONTROL_SHA256 = 'f258a4bd40830a131ca6ccf2678ce74289312138abedf242b266b0d18926a1bf';
const CLASSES_PATH = path.join(T29_DIR, 'classes.json');
const RESULT_PATH = path.join(T29_DIR, 'control-timing.json');
const WARMUP_PASSES = 3;
const SAMPLES = 5;
const MIN_SAMPLE_MS = 500;
const REPEATS = 3;
const OPTIONS = { database: 'MySQL' };
const WORKER_TIMEOUT_MS = 240000;

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
const median = (xs: number[]): number => {
  const sorted = [...xs].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)];
};

async function loadManifest(): Promise<ManifestModule> {
  return (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as ManifestModule;
}

async function workerMain(): Promise<void> {
  const argAfter = (name: string): string => {
    const at = process.argv.indexOf(name);
    if (at === -1 || at + 1 >= process.argv.length) throw new Error(`worker requires ${name}`);
    return process.argv[at + 1];
  };
  const subset = argAfter('--subset');
  const build = argAfter('--build');
  if (subset !== 'eligible' && subset !== 'full') throw new Error(`bad subset ${subset}`);

  const manifestMod = await loadManifest();
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256);
  const classes = JSON.parse(readFileSync(CLASSES_PATH, 'utf8')) as { manifestIdentitySha256: string, a: string[] };
  if (classes.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('classes.json is for another manifest');

  const sqlById = new Map(manifest.inputs.map((input) => [input.id, input.sql]));
  const ids = subset === 'full' ? manifest.inputs.map((input) => input.id) : classes.a;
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

  console.log(JSON.stringify({
    subset,
    build,
    buildSha256: sha256File(build),
    calls: sqls.length,
    warmupPasses: WARMUP_PASSES,
    samplesMsPerPass: samples,
    medianMsPerPass: median(samples),
    pass: firstPass,
  }));
}

interface WorkerResult {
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
  const classes = JSON.parse(readFileSync(CLASSES_PATH, 'utf8')) as { manifestIdentitySha256: string, a: string[], counts: object };
  if (classes.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('classes.json is for another manifest');

  const runs: { round: number, subset: string, result: WorkerResult }[] = [];
  for (let round = 0; round < REPEATS; round += 1) {
    const order = round % 2 === 0 ? ['eligible', 'full'] : ['full', 'eligible'];
    for (const subset of order) {
      const out = execFileSync(
        process.execPath,
        ['--import', 'tsx', SELF, '--worker', '--subset', subset, '--build', CONTROL_BUILD],
        { cwd: PKG_DIR, encoding: 'utf8', timeout: WORKER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      );
      const result = JSON.parse(out) as WorkerResult;
      runs.push({ round, subset, result });
      console.error(`round ${round} ${subset}: ${result.medianMsPerPass.toFixed(2)} ms/pass (samples ${result.samplesMsPerPass.map((x) => x.toFixed(1)).join(', ')})`);
    }
  }

  const eligibleMs = runs.filter((r) => r.subset === 'eligible').map((r) => r.result.medianMsPerPass);
  const fullMs = runs.filter((r) => r.subset === 'full').map((r) => r.result.medianMsPerPass);
  const medianEligible = median(eligibleMs);
  const medianFull = median(fullMs);
  const result = {
    schema: 'node-sql-parser-t29-control-timing/v1',
    manifestIdentitySha256: manifest.identitySha256,
    controlSha256: controlSha,
    eligibleCalls: classes.a.length,
    fullCalls: manifest.inputs.length,
    protocol: { warmupPasses: WARMUP_PASSES, samples: SAMPLES, minSampleMs: MIN_SAMPLE_MS, rounds: REPEATS, unit: 'ms per original pass', order: 'alternating per round' },
    runs,
    medianEligibleMsPerPass: medianEligible,
    medianFullMsPerPass: medianFull,
    eligibleShareOfFullPct: (100 * medianEligible) / medianFull,
    eligibleMsPerPassRange: [Math.min(...eligibleMs), Math.max(...eligibleMs)],
    fullMsPerPassRange: [Math.min(...fullMs), Math.max(...fullMs)],
  };
  mkdirSync(T29_DIR, { recursive: true });
  writeFileSync(RESULT_PATH, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({
    medianEligibleMsPerPass: medianEligible,
    medianFullMsPerPass: medianFull,
    eligibleShareOfFullPct: result.eligibleShareOfFullPct,
    eligibleMsPerPassRange: result.eligibleMsPerPassRange,
    fullMsPerPassRange: result.fullMsPerPassRange,
  }, null, 2));
}

if (process.argv.includes('--worker')) {
  await workerMain();
} else {
  await driverMain();
}
