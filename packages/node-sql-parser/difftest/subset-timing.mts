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
//   --engine astify|parse chooses the public API (both need --build); fast-attempt stays src-only.
//   --corpus <dir> is accepted by the driver and forwarded to every worker (same meaning as in
//   bench/mysql.mjs runWorker: default = working-tree corpus, identity assertion still applies).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASELINE_BUILD, PKG_DIR, buildFastBundle } from './build-candidate.mts';

interface ManifestModule {
  readFrozenIdentity: () => { identitySha256: string };
  assertManifestIdentity: (sha: string, corpusDir?: string) => { identitySha256: string, inputs: { id: string, sql: string }[] };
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
const sha256Text = (text: string): string => createHash('sha256').update(text).digest('hex');
// Same digest as bench/route-report.mts: util.inspect of the returned value, then sha256, first 16 hex.
const digestOf = (value: unknown): string => createHash('sha256').update(inspect(value, {
  depth: null, maxArrayLength: null, maxStringLength: null, breakLength: Infinity, compact: false,
})).digest('hex').slice(0, 16);

// Value after a flag, or null when the flag is absent.
const argValue = (name: string): string | null => {
  const at = process.argv.indexOf(name);
  return at === -1 || at + 1 >= process.argv.length ? null : process.argv[at + 1];
};

// Optional corpus override (--corpus <dir>, same meaning as in bench/mysql.mjs corpusDirArg and
// bench/manifest.mjs). Defaults to the working-tree corpus; assertManifestIdentity still ties the
// tree to the frozen identity, so a wrong tree fails loudly.
const corpusDirArg = (): string | undefined => {
  const raw = argValue('--corpus');
  return raw === null ? undefined : path.resolve(raw);
};

// ID list for one named subset in an explicit IDs file (e.g. bench-results/route/subsets.json).
function idsForSubset(idsPath: string, subset: string, manifestIdentitySha256: string): string[] {
  const doc = JSON.parse(readFileSync(idsPath, 'utf8')) as Record<string, unknown>;
  if (doc.manifestIdentitySha256 !== manifestIdentitySha256) throw new Error(`${idsPath} is for another manifest`);
  const list = doc[subset];
  if (!Array.isArray(list) || !list.every((id) => typeof id === 'string')) throw new Error(`${idsPath} has no ID list named ${subset}`);
  return list as string[];
}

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
  const idsPath = argValue('--ids');
  const engine = argValue('--engine') ?? 'astify';
  if (engine !== 'astify' && engine !== 'parse' && engine !== 'fast-attempt') throw new Error(`bad engine ${engine}`);
  // fast-attempt runs tryFast from src/, so it needs no --build. astify and parse need one.
  const build = engine === 'fast-attempt' ? (argValue('--build') ?? '(src fast attempt)') : argAfter('--build');

  const manifestMod = await loadManifest();
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256, corpusDirArg());

  let ids: string[];
  if (subset === 'all') {
    ids = manifest.inputs.map((input) => input.id);
  } else if (idsPath !== null) {
    ids = idsForSubset(idsPath, subset, manifest.identitySha256);
  } else {
    if (subset !== 'hits' && subset !== 'declines') throw new Error(`bad subset ${subset}`);
    const freeze = JSON.parse(readFileSync(SUBSETS_PATH, 'utf8')) as {
      manifestIdentitySha256: string, hits: string[], declines: string[],
    };
    if (freeze.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('subsets.json is for another manifest');
    ids = subset === 'hits' ? freeze.hits : freeze.declines;
  }

  const sqlById = new Map(manifest.inputs.map((input) => [input.id, input.sql]));
  const sqls = ids.map((id) => {
    const sql = sqlById.get(id);
    if (sql === undefined) throw new Error(`id not in manifest: ${id}`);
    return sql;
  });
  if (sqls.length === 0) throw new Error(`subset ${subset} is empty`);

  interface Pass { ok: number, errors: number, elements: number }
  let sweep: () => Pass;
  let outcomeOf: (sql: string) => string;
  if (engine === 'fast-attempt') {
    // Source-only tryFast cost: the fast attempt alone, with no Peggy fallback and no astify wrapper.
    // A decline returns UNSUPPORTED and is counted in `errors`. Any exception is unexpected and
    // propagates. Built from src/ by esbuild, outside the timed interval.
    const fastMod = (await import(pathToFileURL(await buildFastBundle()).href)) as {
      tryFast: (sql: string, opts?: unknown) => unknown, UNSUPPORTED: symbol,
    };
    outcomeOf = (sql: string): string => {
      const r = fastMod.tryFast(sql.trim(), PARSE_OPTIONS);
      return r === fastMod.UNSUPPORTED ? 'UNSUPPORTED' : digestOf(r);
    };
    sweep = (): Pass => {
      let ok = 0;
      let errors = 0;
      for (const sql of sqls) {
        if (fastMod.tryFast(sql.trim(), PARSE_OPTIONS) === fastMod.UNSUPPORTED) errors += 1;
        else ok += 1;
      }
      return { ok, errors, elements: 0 };
    };
  } else {
    const mod = (await import(pathToFileURL(build).href)) as {
      Parser: new () => { astify(sql: string, opts: object): unknown, parse(sql: string, opts: object): unknown },
    };
    const parser = new mod.Parser();
    const parseQuery = (sql: string): unknown[] => {
      const result = engine === 'parse' ? parser.parse(sql, { ...OPTIONS }) : parser.astify(sql, { ...OPTIONS });
      return Array.isArray(result) ? result : [result];
    };
    outcomeOf = (sql: string): string => {
      try {
        return digestOf(parseQuery(sql));
      } catch {
        return 'error';
      }
    };
    // A Peggy rejection is a real outcome for astify, so it is counted as an error here.
    sweep = (): Pass => {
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
  }

  // Fixed expectation for the fast attempt: classify each ID once, outside timing, with the same
  // tryFast call the sweep uses. Every pass must then report exactly that many declines.
  let expectedFastErrors = -1;
  if (engine === 'fast-attempt') {
    const classifier = (await import(pathToFileURL(await buildFastBundle()).href)) as {
      tryFast: (sql: string, opts?: unknown) => unknown, UNSUPPORTED: symbol,
    };
    expectedFastErrors = sqls.filter((sql) => classifier.tryFast(sql.trim(), PARSE_OPTIONS) === classifier.UNSUPPORTED).length;
  }

  const now = (): number => Number(process.hrtime.bigint()) / 1e6;
  // Each pass must account for every call once. On the fast attempt, it must also decline exactly
  // the IDs counted before timing. The check is a comparison on the pass result, made outside the
  // per-call loop.
  const checkPass = (pass: Pass): Pass => {
    if (pass.ok + pass.errors !== sqls.length) throw new Error(`pass counts ${pass.ok}+${pass.errors} != ${sqls.length} calls`);
    if (engine === 'fast-attempt' && pass.errors !== expectedFastErrors) {
      throw new Error(`fast attempt declined ${pass.errors}, expected ${expectedFastErrors} (classified before timing)`);
    }
    return pass;
  };
  for (let w = 0; w < WARMUP_PASSES; w += 1) checkPass(sweep());

  const samples: number[] = [];
  let firstPass: Pass | undefined;
  for (let s = 0; s < SAMPLES; s += 1) {
    let passes = 0;
    const start = now();
    let elapsed = 0;
    do {
      const pass = checkPass(sweep());
      if (firstPass === undefined) firstPass = pass;
      passes += 1;
      elapsed = now() - start;
    } while (elapsed < MIN_SAMPLE_MS);
    samples.push(elapsed / passes);
  }

  // Outcome checksum, computed after timing. Sorted by ID, so any group order gives the same value.
  const outcomeLines = ids.map((id, i) => `${id}\t${outcomeOf(sqls[i])}`).sort();
  const outcomeSha256 = sha256Text(outcomeLines.join('\n'));
  const outcomesPath = argValue('--outcomes');
  if (outcomesPath !== null) writeFileSync(path.resolve(outcomesPath), `${outcomeLines.join('\n')}\n`);

  const sorted = [...samples].sort((x, y) => x - y);
  console.log(JSON.stringify({
    role,
    subset,
    engine,
    build,
    buildSha256: engine === 'fast-attempt' ? null : sha256File(build),
    calls: sqls.length,
    outcomeSha256,
    warmupPasses: WARMUP_PASSES,
    samplesMsPerPass: samples,
    medianMsPerPass: sorted[Math.floor(sorted.length / 2)],
    pass: firstPass,
  }));
}

// Explicit mode: --build <mjs> --ids <json> --subsets <a,b,...> [--engine astify|fast-attempt] [--role <name>] [--out <json>].
// One fresh worker per named subset, in the order given. Every subset must be a key in the IDs file.
async function explicitDriver(): Promise<void> {
  const build = argValue('--build');
  const idsPath = argValue('--ids');
  const subsetsArg = argValue('--subsets');
  const engine = argValue('--engine') ?? 'astify';
  const role = argValue('--role') ?? 'explicit';
  const outPath = argValue('--out');
  if (idsPath === null || subsetsArg === null) throw new Error('explicit mode needs --ids <json> and --subsets <a,b,...>');
  if ((engine === 'astify' || engine === 'parse') && build === null) throw new Error(`--engine ${engine} needs --build <mjs>`);
  const subsetNames = subsetsArg.split(',').map((s) => s.trim()).filter(Boolean);
  if (subsetNames.length === 0) throw new Error('--subsets is empty');

  const manifestMod = await loadManifest();
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256, corpusDirArg());
  const buildSha = build === null ? null : sha256File(path.resolve(build));
  const runs: (WorkerResult & { key: string })[] = [];
  const outcomeDir = outPath === null ? null : `${path.resolve(outPath)}.outcomes`;
  if (outcomeDir !== null) mkdirSync(outcomeDir, { recursive: true });
  // Mirror bench/mysql.mjs runWorker: a driver --corpus override is forwarded so driver and worker
  // see the same tree.
  const rawCorpus = argValue('--corpus');
  for (const [index, subset] of subsetNames.entries()) {
    const args = ['--import', 'tsx', SELF, '--worker', '--role', role, '--subset', subset, '--engine', engine, '--ids', path.resolve(idsPath)];
    if (build !== null) args.push('--build', path.resolve(build));
    if (rawCorpus !== null) args.push('--corpus', path.resolve(rawCorpus));
    if (outcomeDir !== null) args.push('--outcomes', path.join(outcomeDir, `${index}-${subset}.tsv`));
    const out = execFileSync(process.execPath, args, { cwd: PKG_DIR, encoding: 'utf8', timeout: WORKER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    const result = JSON.parse(out) as WorkerResult;
    runs.push({ key: String(index), ...result });
    console.error(`${subset} (${engine}): ${result.medianMsPerPass.toFixed(2)} ms/pass over ${result.calls} calls`);
  }
  // Outcome consistency: an ID that appears in several subsets must have one outcome everywhere.
  // Outcomes are checked outside timing, from the files each worker wrote after sampling.
  let outcomeConsistent: boolean | null = null;
  if (outcomeDir !== null) {
    const seen = new Map<string, string>();
    let consistent = true;
    for (const [index, subset] of subsetNames.entries()) {
      const lines = readFileSync(path.join(outcomeDir, `${index}-${subset}.tsv`), 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        const tab = line.indexOf('\t');
        const id = line.slice(0, tab);
        const outcome = line.slice(tab + 1);
        const prior = seen.get(id);
        if (prior === undefined) seen.set(id, outcome);
        else if (prior !== outcome) consistent = false;
      }
    }
    outcomeConsistent = consistent;
    if (!consistent) throw new Error('an ID has different outcomes across subsets');
  }
  const summary = {
    schema: 'node-sql-parser-subset-timing-explicit/v1',
    manifestIdentitySha256: manifest.identitySha256,
    engine,
    buildSha256: buildSha,
    idsFile: path.resolve(idsPath),
    protocol: { warmupPasses: WARMUP_PASSES, samples: SAMPLES, minSampleMs: MIN_SAMPLE_MS, unit: 'ms per original pass' },
    outcomeConsistent,
    runs: runs.map(({ key, ...rest }) => ({ key, ...rest })),
    msPerPass: Object.fromEntries(runs.map((r) => [r.subset, r.medianMsPerPass])),
  };
  const text = `${JSON.stringify(summary, null, 2)}\n`;
  if (outPath !== null) {
    mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    writeFileSync(path.resolve(outPath), text);
  }
  console.log(JSON.stringify(summary.msPerPass, null, 2));
}

interface WorkerResult {
  role: string,
  subset: string,
  build: string,
  buildSha256: string,
  calls: number,
  outcomeSha256: string,
  warmupPasses: number,
  samplesMsPerPass: number[],
  medianMsPerPass: number,
  pass: { ok: number, errors: number, elements: number },
}

async function driverMain(): Promise<void> {
  if (argValue('--build') !== null || argValue('--ids') !== null) {
    await explicitDriver();
    return;
  }
  const manifestMod = await loadManifest();
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256, corpusDirArg());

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
  const rawCorpusDefault = argValue('--corpus');
  for (const step of plan) {
    const build = step.role === 'control' ? CONTROL_BUILD : BASELINE_BUILD;
    const workerArgs = ['--import', 'tsx', SELF, '--worker', '--role', step.role, '--subset', step.subset, '--build', build];
    if (rawCorpusDefault !== null) workerArgs.push('--corpus', path.resolve(rawCorpusDefault));
    const out = execFileSync(
      process.execPath,
      workerArgs,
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
