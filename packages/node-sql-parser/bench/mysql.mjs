// MySQL parser benchmark entry point (BENCH.md section 1 and section 2).
//
// Default (no flags, `npm run bench:mysql`): the full timed benchmark. It checks the
// frozen manifest, runs paired fresh worker processes (baseline and candidate, order
// alternating per pair), verifies the build and manifest identity of every process,
// runs the oracle comparison and writes bench-results/timing-<timestamp>.json.
//   Options: --candidate-build <mjs>  candidate build file (explicit path, .mjs);
//            --pairs <n>               process pairs (default 5);
//            --warmup-passes <n>       warm-up passes per process (default 3, min 2);
//            --samples <n>             timed samples per process (default 3, min 3);
//            --passes-per-sample <n>   whole passes per timed sample (default 1);
//            --out <path>              timing JSON path (default bench-results/timing-<timestamp>.json).
//   Without --candidate-build the baseline is run against itself (noise floor).
//
// Worker mode (--worker --manifest-identity <sha256>) regenerates the manifest, fails on any
// mismatch, loads the built MySQL bundle through the package self-reference and runs the smoke parse.
//   --timed                  runs the timed protocol (warm-up, samples) and prints its JSON.
//   --worker --oracle        records the raw astify result for every ID (see below).
//
// Correctness modes (untimed, each in its own worker process):
//   --oracle [--force]
//       Records the raw astify result or exception for every manifest ID to
//       bench-results/oracle-baseline.jsonl, with a meta file holding its SHA-256,
//       build identity and counts. Refuses to replace an existing baseline
//       unless --force.
//   --compare [--baseline <jsonl>] [--candidate-build <mjs>] [--candidate-out <jsonl>]
//       Runs a candidate worker (the checkout build, or the file given by
//       --candidate-build) and compares per-ID outcomes with the baseline.
//       Exits 1 on any difference. Checks the baseline digest against its meta file first.
//   --edge-cases
//       Runs bench/fixtures/edge-cases.json through one reused parser, compares
//       each result with a fresh parser, and runs the shared-state check. Writes
//       bench-results/edge-cases.json. These inputs are not part of the score.
//
// Worker-only flags: --build <mjs> loads an alternate build from an absolute or
// relative file path (used for candidates outside the checkout).

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertManifestIdentity,
  buildCorpusManifest,
  readFrozenIdentity,
} from './manifest.mjs';
import { compareOracles, outcomeCounts, parseRaw, readOracleFile, sweepToFile } from './oracle.mjs';
import { EDGE_FIXTURES_PATH, loadEdgeFixtures, runEdgeCases } from './edge-cases.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const RESULTS_DIR = path.join(PACKAGE_DIR, 'bench-results');
const BASELINE_PATH = path.join(RESULTS_DIR, 'oracle-baseline.jsonl');
const BASELINE_META_PATH = path.join(RESULTS_DIR, 'oracle-baseline.meta.json');
const CANDIDATE_PATH = path.join(RESULTS_DIR, 'oracle-candidate.jsonl');
const EDGE_RESULTS_PATH = path.join(RESULTS_DIR, 'edge-cases.json');
const SELF_SPECIFIER = 'node-sql-parser/build/mysql';
const MAX_BUFFER = 64 * 1024 * 1024;
const META_SCHEMA = 'node-sql-parser-oracle-meta/v1';
const EDGE_SCHEMA = 'node-sql-parser-edge-cases/v1';
const TIMING_SCHEMA = 'node-sql-parser-timing/v1';
const MIB = 1024 * 1024;

// Fixed timing protocol (BENCH.md section 2). Recorded in every timing JSON.
const PROTOCOL = {
  pairs: 5,
  warmupPasses: 3,
  samples: 3,
  passesPerSample: 1,
  minSampleMs: 500,
  targetSpeedup: 10.0,
  driftThresholdPct: 5,
};

const SMOKE_SQL = [
  'SELECT 1',
  'SELECT id, name FROM users WHERE id = 1 AND name IS NOT NULL',
  "INSERT INTO users (id, name) VALUES (1, 'a')",
  "UPDATE users SET name = 'b' WHERE id = 1",
  'DELETE FROM users WHERE id = 1',
  'CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(10))',
];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const sha256File = (filePath) => sha256(readFileSync(filePath));

const isInside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

function git(args) {
  return execFileSync('git', ['-C', PACKAGE_DIR, ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
}

function sourceIdentity(pkg) {
  const status = git(['status', '--porcelain', '--', '.']);
  const trackedDiff = git(['diff', 'HEAD', '--binary', '--', '.']);
  return {
    gitRevision: git(['rev-parse', 'HEAD']).trim(),
    dirty: status.length > 0,
    dirtyEntries: status.split('\n').filter(Boolean),
    // Covers tracked changes only. Untracked files appear in dirtyEntries by path.
    trackedDiffSha256: sha256(trackedDiff),
    trackedDiff: status.length > 0 ? trackedDiff : null,
    lockfile: 'package-lock.json',
    lockfileSha256: sha256(readFileSync(path.join(PACKAGE_DIR, 'package-lock.json'))),
    buildScript: pkg.scripts.build,
    buildConfig: 'rollup.config.js',
  };
}

function readPackageJson() {
  return JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'));
}

// Parses `--flag value` and bare `--flag` tokens after a mode name. `spec` maps each
// allowed flag to 'value' or 'bool'. Unknown flags throw.
function parseFlags(spec) {
  const out = {};
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (!(flag in spec)) throw new Error(`unknown argument: ${flag}`);
    if (spec[flag] === 'bool') {
      out[flag] = true;
    } else {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${flag} requires a value`);
      out[flag] = args[++i];
    }
  }
  return out;
}

// Reads the value after --manifest-identity. Worker mode requires it.
function manifestIdentityArg() {
  const at = process.argv.indexOf('--manifest-identity');
  if (at === -1 || at + 1 >= process.argv.length) {
    throw new Error('worker requires --manifest-identity <sha256>');
  }
  return process.argv[at + 1];
}

function argAfter(name) {
  const at = process.argv.indexOf(name);
  if (at === -1) return null;
  if (at + 1 >= process.argv.length || process.argv[at + 1].startsWith('--')) {
    throw new Error(`${name} requires a value`);
  }
  return process.argv[at + 1];
}

function positiveInt(name, raw, fallback, min) {
  if (raw === undefined || raw === null) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a positive integer, got ${raw}`);
  const value = Number(raw);
  if (value < min) throw new Error(`${name} must be at least ${min}, got ${value}`);
  return value;
}

// Resolves the build a worker loads. Without --build, the package self-reference
// must resolve inside this checkout. With --build, the path must be an existing
// .mjs file supplied by the user; it is resolved with realpath and flagged as external.
function resolveBuild(externalPath) {
  if (externalPath === null) {
    const resolvedUrl = import.meta.resolve(SELF_SPECIFIER);
    const buildPath = realpathSync(fileURLToPath(resolvedUrl));
    if (!isInside(buildPath, PACKAGE_DIR)) {
      throw new Error(`build resolved outside checkout: ${buildPath} (checkout ${PACKAGE_DIR})`);
    }
    return { moduleSpecifier: SELF_SPECIFIER, path: buildPath, sha256: sha256File(buildPath), external: false };
  }
  const absolute = path.resolve(externalPath);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new Error(`candidate build is not an existing file: ${absolute}`);
  }
  const buildPath = realpathSync(absolute);
  if (!buildPath.endsWith('.mjs')) {
    throw new Error(`candidate build must be an .mjs file (the package import export): ${buildPath}`);
  }
  return {
    moduleSpecifier: pathToFileURL(buildPath).href,
    path: buildPath,
    sha256: sha256File(buildPath),
    external: true,
  };
}

function buildSummary(build) {
  const summary = { specifier: build.external ? pathToFileURL(build.path).href : SELF_SPECIFIER, path: build.path, sha256: build.sha256 };
  return build.external ? { ...summary, external: true } : summary;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Reads the baseline oracle meta and returns the per-pass totals every timed pass must reproduce.
function loadOracleExpectations(manifestIdentitySha256) {
  const meta = JSON.parse(readFileSync(BASELINE_META_PATH, 'utf8'));
  if (meta.schema !== META_SCHEMA) throw new Error(`${BASELINE_META_PATH}: unexpected schema ${meta.schema}`);
  if (meta.manifestIdentitySha256 !== manifestIdentitySha256) {
    throw new Error(`baseline oracle was recorded for manifest ${meta.manifestIdentitySha256}, not ${manifestIdentitySha256}`);
  }
  const { calls, ok, error, statements } = meta.counts;
  return { calls, ok, error, statements, oracleSha256: meta.sha256 };
}

// Runs `passes` whole passes over the preloaded SQL in one timed interval. Counters are
// kept per pass and read after the interval. Nothing else happens inside the interval.
function runPasses(sqls, parseQuery, passes) {
  const perPass = [];
  const start = process.hrtime.bigint();
  for (let p = 0; p < passes; p += 1) {
    let ok = 0;
    let rejected = 0;
    let elements = 0;
    for (let i = 0; i < sqls.length; i += 1) {
      try {
        elements += parseQuery(sqls[i]).length;
        ok += 1;
      } catch {
        rejected += 1;
      }
    }
    perPass.push({ ok, rejected, elements });
  }
  const elapsedNs = process.hrtime.bigint() - start;
  return { elapsedNs, perPass };
}

function checkPasses(label, perPass, expected) {
  perPass.forEach((pass, index) => {
    const calls = pass.ok + pass.rejected;
    if (
      calls !== expected.calls ||
      pass.ok !== expected.ok ||
      pass.rejected !== expected.error ||
      pass.elements !== expected.statements
    ) {
      throw new Error(
        `${label} pass ${index + 1}: totals differ from baseline oracle: ${JSON.stringify(pass)} ` +
          `expected calls ${expected.calls}, ok ${expected.ok}, rejected ${expected.error}, elements ${expected.statements}`
      );
    }
  });
}

function recordRun(run, passes) {
  const elapsedMs = Number(run.elapsedNs) / 1e6;
  const memory = process.memoryUsage();
  return {
    passes,
    ns: Number(run.elapsedNs),
    ms: elapsedMs,
    msPerPass: elapsedMs / passes,
    perPass: run.perPass,
    heapUsed: memory.heapUsed,
    rss: memory.rss,
  };
}

// Warm-up passes, then timed samples. Each sample is `passesPerSample` whole passes.
function timedProtocol({ sqls, parseQuery, expected, warmupPasses, samples, passesPerSample, minSampleMs }) {
  const warmup = [];
  for (let i = 0; i < warmupPasses; i += 1) {
    const run = runPasses(sqls, parseQuery, 1);
    checkPasses(`warm-up ${i + 1}`, run.perPass, expected);
    warmup.push(recordRun(run, 1));
  }
  const timed = [];
  for (let i = 0; i < samples; i += 1) {
    const run = runPasses(sqls, parseQuery, passesPerSample);
    checkPasses(`sample ${i + 1}`, run.perPass, expected);
    const record = recordRun(run, passesPerSample);
    if (record.ms < minSampleMs) {
      throw new Error(`sample ${i + 1} took ${record.ms.toFixed(1)} ms, below the ${minSampleMs} ms minimum; raise --passes-per-sample`);
    }
    timed.push(record);
  }
  return { warmup, samples: timed };
}

async function workerMode() {
  const expectedIdentity = manifestIdentityArg();
  const manifest = assertManifestIdentity(expectedIdentity);
  const build = resolveBuild(argAfter('--build'));
  const { Parser } = await import(build.moduleSpecifier);
  const parser = new Parser();
  // Same call and normalization as _astify in apps/dynamosql/src/query.ts.
  function parseQuery(sql) {
    const result = parser.astify(sql, { database: 'MySQL' });
    return Array.isArray(result) ? result : [result];
  }

  const smoke = SMOKE_SQL.map((sql) => {
    try {
      const statements = parseQuery(sql);
      return { sql, ok: true, statements: statements.length, type: statements[0]?.type ?? null };
    } catch (err) {
      return { sql, ok: false, error: String(err?.message ?? err) };
    }
  });
  const failed = smoke.filter((row) => !row.ok);
  if (failed.length > 0) {
    throw new Error(`smoke parse failed: ${JSON.stringify(failed)}`);
  }

  const manifestSummary = { identitySha256: manifest.identitySha256, ...manifest.totals };
  const summary = buildSummary(build);

  if (process.argv.includes('--timed')) {
    const warmupPasses = positiveInt('--warmup-passes', argAfter('--warmup-passes'), PROTOCOL.warmupPasses, 2);
    const samples = positiveInt('--samples', argAfter('--samples'), PROTOCOL.samples, 3);
    const passesPerSample = positiveInt('--passes-per-sample', argAfter('--passes-per-sample'), PROTOCOL.passesPerSample, 1);
    const minSampleMs = positiveInt('--min-sample-ms', argAfter('--min-sample-ms'), PROTOCOL.minSampleMs, 1);
    const expected = loadOracleExpectations(manifest.identitySha256);
    if (expected.calls !== manifest.inputs.length) {
      throw new Error(`baseline oracle has ${expected.calls} calls, manifest has ${manifest.inputs.length}`);
    }
    // Preload every SQL string before the first timed interval.
    const sqls = manifest.inputs.map((input) => input.sql);
    const timed = timedProtocol({ sqls, parseQuery, expected, warmupPasses, samples, passesPerSample, minSampleMs });
    console.log(JSON.stringify({
      manifest: manifestSummary,
      build: summary,
      timed: {
        protocol: { warmupPasses, samples, passesPerSample, minSampleMs, timer: 'process.hrtime.bigint' },
        expected,
        execArgv: process.execArgv,
        ...timed,
      },
    }));
    return;
  }

  if (process.argv.includes('--oracle')) {
    const rawOut = argAfter('--out');
    if (!rawOut) throw new Error('--oracle requires --out <path>');
    const outPath = path.resolve(rawOut);
    // One reused parser for the whole manifest, as in the caller (BENCH.md 1.1). Untimed.
    const counts = sweepToFile({
      parser,
      inputs: manifest.inputs,
      outPath,
      header: { manifestIdentitySha256: manifest.identitySha256, inputCalls: manifest.inputs.length, build: summary },
    });
    console.log(JSON.stringify({ manifest: manifestSummary, build: summary, counts }));
    return;
  }

  if (process.argv.includes('--edge-cases')) {
    const fixtures = loadEdgeFixtures();
    const result = runEdgeCases(Parser, fixtures);
    console.log(
      JSON.stringify({
        manifest: manifestSummary,
        build: summary,
        fixturesSha256: sha256File(EDGE_FIXTURES_PATH),
        ...result,
      })
    );
    return;
  }

  console.log(JSON.stringify({
    manifest: manifestSummary,
    build: summary,
    smoke,
  }));
}

// Runs one fresh worker with the frozen identity and extra arguments. Returns its parsed JSON stdout.
function runWorker(extraArgs) {
  const frozen = readFrozenIdentity();
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), '--worker', '--manifest-identity', frozen.identitySha256, ...extraArgs],
    { cwd: PACKAGE_DIR, encoding: 'utf8', maxBuffer: MAX_BUFFER }
  );
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error(`worker exited ${child.status}\n${child.stderr}${child.stdout}`);
  }
  return JSON.parse(child.stdout);
}

function requireFrozenMatch() {
  const frozen = readFrozenIdentity();
  const current = buildCorpusManifest();
  if (current.identitySha256 !== frozen.identitySha256) {
    throw new Error(`manifest drift: frozen ${frozen.identitySha256}, current ${current.identitySha256}`);
  }
  return frozen;
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, filePath);
}

function oracleMode() {
  const flags = parseFlags({ '--oracle': 'bool', '--force': 'bool' });
  requireFrozenMatch();
  if (existsSync(BASELINE_PATH) && !flags['--force']) {
    throw new Error(`${BASELINE_PATH} exists; pass --force to replace the baseline`);
  }
  const source = sourceIdentity(readPackageJson());
  mkdirSync(RESULTS_DIR, { recursive: true });
  const tmp = `${BASELINE_PATH}.tmp`;
  const worker = runWorker(['--oracle', '--out', tmp]);
  const digest = sha256File(tmp);
  renameSync(tmp, BASELINE_PATH);
  const meta = {
    schema: META_SCHEMA,
    file: path.relative(PACKAGE_DIR, BASELINE_PATH),
    sha256: digest,
    bytes: readFileSync(BASELINE_PATH).length,
    manifestIdentitySha256: worker.manifest.identitySha256,
    build: worker.build,
    source,
    node: process.version,
    counts: worker.counts,
    command: 'node bench/mysql.mjs --oracle',
  };
  writeJsonAtomic(BASELINE_META_PATH, meta);
  console.log(JSON.stringify(meta, null, 2));
}

// Runs the candidate oracle worker and compares it with the baseline. Returns the report and pass flag.
function comparisonReport({ baselinePath, candidateBuild, candidateOut }) {
  const metaPath = baselinePath.replace(/\.jsonl$/, '.meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  if (meta.schema !== META_SCHEMA) throw new Error(`${metaPath}: unexpected schema ${meta.schema}`);
  const baselineDigest = sha256File(baselinePath);
  if (baselineDigest !== meta.sha256) {
    throw new Error(`baseline digest mismatch: file ${baselineDigest}, meta ${meta.sha256}`);
  }

  const workerArgs = ['--oracle', '--out', candidateOut];
  if (candidateBuild) workerArgs.push('--build', candidateBuild);
  const worker = runWorker(workerArgs);

  const baseline = readOracleFile(baselinePath);
  const candidate = readOracleFile(candidateOut);
  if (baseline.header.manifestIdentitySha256 !== candidate.header.manifestIdentitySha256) {
    throw new Error('baseline and candidate were built from different manifests');
  }
  const comparison = compareOracles(baseline, candidate);
  const passed = comparison.sequenceMatch && comparison.differingIds === 0;
  const report = {
    passed,
    baseline: {
      path: baselinePath,
      sha256: baseline.sha256,
      build: baseline.header.build,
      outcomes: outcomeCounts(baseline.lines),
    },
    candidate: {
      path: candidateOut,
      sha256: candidate.sha256,
      build: worker.build,
      outcomes: outcomeCounts(candidate.lines),
    },
    comparison,
  };
  return { report, passed };
}

function compareMode() {
  const flags = parseFlags({
    '--compare': 'bool',
    '--baseline': 'value',
    '--candidate-build': 'value',
    '--candidate-out': 'value',
  });
  requireFrozenMatch();
  const { report, passed } = comparisonReport({
    baselinePath: path.resolve(flags['--baseline'] ?? BASELINE_PATH),
    candidateBuild: flags['--candidate-build'] ? path.resolve(flags['--candidate-build']) : null,
    candidateOut: path.resolve(flags['--candidate-out'] ?? CANDIDATE_PATH),
  });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = passed ? 0 : 1;
}

function edgeMode() {
  parseFlags({ '--edge-cases': 'bool' });
  const frozen = requireFrozenMatch();
  const worker = runWorker(['--edge-cases']);
  const passed = worker.sharedState.passed && worker.counts.reusedVsFreshDiffering === 0;
  const report = {
    schema: EDGE_SCHEMA,
    scored: false,
    manifestIdentitySha256: frozen.identitySha256,
    build: worker.build,
    fixturesSha256: worker.fixturesSha256,
    passed,
    counts: worker.counts,
    sharedState: worker.sharedState,
    cases: worker.cases,
  };
  writeJsonAtomic(EDGE_RESULTS_PATH, report);
  const summary = {
    passed,
    written: path.relative(PACKAGE_DIR, EDGE_RESULTS_PATH),
    counts: worker.counts,
    sharedStatePassed: worker.sharedState.passed,
    cases: worker.cases.map((c) => ({ id: c.id, observed: c.observed, expect: c.expect, reusedVsFresh: c.reusedVsFresh })),
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = passed ? 0 : 1;
}

// ---- Timed benchmark driver -------------------------------------------------

function cpuGovernor() {
  try {
    return readFileSync('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor', 'utf8').trim();
  } catch {
    return null;
  }
}

function environment() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? null,
    logicalCpus: cpus.length,
    cpuGovernor: cpuGovernor(),
    nodeOptions: process.env.NODE_OPTIONS ?? null,
    driverExecArgv: process.execArgv,
  };
}

function loadSnapshot() {
  return {
    at: new Date().toISOString(),
    loadavg: os.loadavg(),
    procLoadavg: readFileSync('/proc/loadavg', 'utf8').trim(),
  };
}

// Stops the run when a worker reports a different build or manifest than the driver expects.
function verifyWorker(worker, build, frozen, protocol, label) {
  const problems = [];
  if (worker.manifest.identitySha256 !== frozen.identitySha256) {
    problems.push(`manifest ${worker.manifest.identitySha256} != frozen ${frozen.identitySha256}`);
  }
  if (worker.build.sha256 !== build.sha256) problems.push(`build sha256 ${worker.build.sha256} != expected ${build.sha256}`);
  if (worker.build.path !== build.path) problems.push(`build path ${worker.build.path} != expected ${build.path}`);
  if (Boolean(worker.build.external) !== build.external) problems.push('build external flag differs');
  const echoed = worker.timed.protocol;
  if (
    echoed.warmupPasses !== protocol.warmupPasses ||
    echoed.samples !== protocol.samples ||
    echoed.passesPerSample !== protocol.passesPerSample ||
    echoed.minSampleMs !== protocol.minSampleMs
  ) {
    problems.push(`worker protocol ${JSON.stringify(echoed)} differs from driver protocol`);
  }
  if (problems.length > 0) throw new Error(`${label}: ${problems.join('; ')}`);
}

function summarizeProcess({ role, pair, position, worker }) {
  const { warmup, samples } = worker.timed;
  const sampleMs = samples.map((s) => s.msPerPass);
  const medianMsPerPass = median(sampleMs);
  const warmupMsPerPass = warmup.map((w) => w.msPerPass);
  const sampleSpreadPct = ((Math.max(...sampleMs) - Math.min(...sampleMs)) / medianMsPerPass) * 100;
  const warmupLastVsSamplePct = ((warmupMsPerPass.at(-1) - medianMsPerPass) / medianMsPerPass) * 100;
  const threshold = PROTOCOL.driftThresholdPct;
  return {
    role,
    pair,
    position,
    build: worker.build,
    manifestIdentitySha256: worker.manifest.identitySha256,
    medianMsPerPass,
    drift: {
      warmupMsPerPass,
      sampleMsPerPass: sampleMs,
      sampleSpreadPct,
      warmupLastVsSampleMedianPct: warmupLastVsSamplePct,
      flagged: Math.abs(sampleSpreadPct) > threshold || Math.abs(warmupLastVsSamplePct) > threshold,
    },
    warmup,
    samples,
    execArgv: worker.timed.execArgv,
  };
}

function aggregateRole(processes, manifest) {
  const medians = processes.map((p) => p.medianMsPerPass);
  const medianMsPerPass = median(medians);
  const minMs = Math.min(...medians);
  const maxMs = Math.max(...medians);
  const perSecond = 1000 / medianMsPerPass;
  return {
    processMedianMsPerPass: medians,
    medianMsPerPass,
    minMsPerPass: minMs,
    maxMsPerPass: maxMs,
    rangeMsPerPass: maxMs - minMs,
    rangePctOfMedian: ((maxMs - minMs) / medianMsPerPass) * 100,
    callsPerSecond: manifest.inputCalls * perSecond,
    mibPerSecond: (manifest.totalUtf8Bytes / MIB) * perSecond,
  };
}

const round = (value, digits) => Number(value.toFixed(digits));

function printSummary(result) {
  const { processes, aggregate, pairedRatios, speedup, oracle, target, load, environment: env, selfRun, protocol, written } = result;
  const lines = [];
  lines.push(`timed MySQL corpus: ${result.manifest.inputCalls} calls, ${result.manifest.totalUtf8Bytes} UTF-8 bytes, manifest ${result.manifest.identitySha256.slice(0, 12)}`);
  lines.push(`protocol: ${protocol.warmupPasses} warm-up passes, ${protocol.samples} samples x ${protocol.passesPerSample} pass, ${protocol.pairs} pairs (${processes.length} processes)`);
  const label = (name, a) =>
    `${name}: median of process medians ${round(a.medianMsPerPass, 1)} ms/pass ` +
    `(range ${round(a.minMsPerPass, 1)}-${round(a.maxMsPerPass, 1)} ms, ${round(a.rangePctOfMedian, 1)}% of median), ` +
    `${round(a.callsPerSecond, 0)} calls/s, ${round(a.mibPerSecond, 2)} MiB/s`;
  lines.push(label(selfRun ? 'baseline (self run)' : 'baseline', aggregate.baseline));
  lines.push(label(selfRun ? 'candidate (same build)' : 'candidate', aggregate.candidate));
  const ratios = pairedRatios.map((p) => round(p.ratio, 3));
  lines.push(`paired ratios baseline/candidate: ${ratios.join(', ')} (min ${round(Math.min(...pairedRatios.map((p) => p.ratio)), 3)}, max ${round(Math.max(...pairedRatios.map((p) => p.ratio)), 3)})`);
  lines.push(`speedup (baseline/candidate medians): ${round(speedup, 2)}x; target >= ${target.targetSpeedup}x: ${target.speedupMeetsTarget ? 'met' : 'NOT met'}`);
  lines.push(`oracle compare vs baseline: ${oracle.passed ? 'passed' : 'FAILED'}, differing IDs ${oracle.comparison.differingIds}, candidate outcomes ok ${oracle.candidate.outcomes.ok ?? '?'} error ${oracle.candidate.outcomes.error ?? '?'}`);
  const flagged = processes.filter((p) => p.drift.flagged).length;
  lines.push(`drift: ${flagged} of ${processes.length} processes flagged (threshold ${PROTOCOL.driftThresholdPct}%)`);
  const [l1b] = load.before.loadavg;
  const [l1a] = load.after.loadavg;
  const notIdle = l1b > 0.5 * env.logicalCpus;
  lines.push(`load avg 1/5/15 before ${load.before.loadavg.map((x) => x.toFixed(2)).join(' ')}, after ${load.after.loadavg.map((x) => x.toFixed(2)).join(' ')}; ${env.logicalCpus} logical CPUs; ${notIdle ? 'NOT idle at start (1-min load above 0.5 per CPU)' : 'idle at start by the 0.5-per-CPU threshold'}; 1-min load after run ${l1a.toFixed(2)}`);
  lines.push(`timing JSON: ${written}`);
  console.log(lines.join('\n'));
}

function timingMode(flags) {
  const protocol = {
    pairs: positiveInt('--pairs', flags['--pairs'], PROTOCOL.pairs, 1),
    warmupPasses: positiveInt('--warmup-passes', flags['--warmup-passes'], PROTOCOL.warmupPasses, 2),
    samples: positiveInt('--samples', flags['--samples'], PROTOCOL.samples, 3),
    passesPerSample: positiveInt('--passes-per-sample', flags['--passes-per-sample'], PROTOCOL.passesPerSample, 1),
    minSampleMs: PROTOCOL.minSampleMs,
  };
  const frozen = requireFrozenMatch();
  const manifestTotals = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'bench', 'manifest.identity.json'), 'utf8')).totals;
  const pkg = readPackageJson();
  const source = sourceIdentity(pkg);
  const baseline = resolveBuild(null);
  const selfRun = !flags['--candidate-build'];
  const candidate = selfRun ? baseline : resolveBuild(flags['--candidate-build']);
  const roles = { baseline, candidate };
  const outPath = flags['--out'] ? path.resolve(flags['--out']) : null;

  const before = loadSnapshot();
  const processes = [];
  for (let pair = 0; pair < protocol.pairs; pair += 1) {
    const order = pair % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
    order.forEach((role, position) => {
      const build = roles[role];
      const extra = [
        '--timed',
        '--warmup-passes', String(protocol.warmupPasses),
        '--samples', String(protocol.samples),
        '--passes-per-sample', String(protocol.passesPerSample),
        '--min-sample-ms', String(protocol.minSampleMs),
      ];
      if (build.external) extra.push('--build', build.path);
      const worker = runWorker(extra);
      verifyWorker(worker, build, frozen, protocol, `pair ${pair + 1} ${role}`);
      processes.push(summarizeProcess({ role, pair, position, worker }));
      process.stderr.write(`pair ${pair + 1}/${protocol.pairs} ${role} ${round(processes.at(-1).medianMsPerPass, 1)} ms/pass\n`);
    });
  }
  const after = loadSnapshot();

  const oracle = comparisonReport({
    baselinePath: BASELINE_PATH,
    candidateBuild: selfRun ? null : candidate.path,
    candidateOut: CANDIDATE_PATH,
  });

  const byRole = (role) => processes.filter((p) => p.role === role).sort((a, b) => a.pair - b.pair);
  const aggregate = {
    baseline: aggregateRole(byRole('baseline'), manifestTotals),
    candidate: aggregateRole(byRole('candidate'), manifestTotals),
  };
  const pairedRatios = byRole('baseline').map((b, i) => {
    const c = byRole('candidate')[i];
    return { pair: b.pair + 1, baselineMsPerPass: b.medianMsPerPass, candidateMsPerPass: c.medianMsPerPass, ratio: b.medianMsPerPass / c.medianMsPerPass };
  });
  const speedup = aggregate.baseline.medianMsPerPass / aggregate.candidate.medianMsPerPass;
  const target = {
    targetSpeedup: PROTOCOL.targetSpeedup,
    speedupMeetsTarget: speedup >= PROTOCOL.targetSpeedup,
    oracleZeroDifferences: oracle.passed,
    met: speedup >= PROTOCOL.targetSpeedup && oracle.passed,
  };
  const ratioValues = pairedRatios.map((p) => p.ratio);
  const written = outPath ?? path.join(RESULTS_DIR, `timing-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const result = {
    schema: TIMING_SCHEMA,
    selfRun,
    protocol: {
      ...protocol,
      timer: 'process.hrtime.bigint',
      timedUnit: 'whole passes over the preloaded manifest, serial calls',
      batch: `${protocol.passesPerSample} whole pass(es) per sample`,
      pairOrder: 'pair i (0-based) runs baseline first when i is even, candidate first when odd',
      driftThresholdPct: PROTOCOL.driftThresholdPct,
    },
    manifest: { identitySha256: frozen.identitySha256, ...manifestTotals },
    build: { baseline: buildSummary(baseline), candidate: buildSummary(candidate) },
    source,
    environment: environment(),
    load: { before, after },
    processes,
    aggregate,
    pairedRatios,
    pairedRatioStats: { min: Math.min(...ratioValues), median: median(ratioValues), max: Math.max(...ratioValues) },
    speedup,
    target,
    oracle: oracle.report,
    written,
  };
  writeJsonAtomic(written, result);
  printSummary(result);
  process.exitCode = oracle.passed ? 0 : 1;
}

function mainMode() {
  const flags = parseFlags({
    '--candidate-build': 'value',
    '--pairs': 'value',
    '--warmup-passes': 'value',
    '--samples': 'value',
    '--passes-per-sample': 'value',
    '--out': 'value',
  });
  timingMode(flags);
}

const MODE_FLAGS = ['--oracle', '--compare', '--edge-cases'];

if (process.argv.includes('--worker')) {
  workerMode().catch((err) => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
} else if (MODE_FLAGS.some((flag) => process.argv.includes(flag))) {
  const mode = MODE_FLAGS.find((flag) => process.argv.includes(flag));
  try {
    if (mode === '--oracle') oracleMode();
    else if (mode === '--compare') compareMode();
    else edgeMode();
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
} else {
  try {
    mainMode();
  } catch (err) {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exitCode = 1;
  }
}
