// MySQL parser benchmark driver (BENCH.md section 1 and section 2).
//
// Builds under test:
//   baseline   bench/baseline/mysql.mjs, the committed pre-fast-path build. Its SHA-256 must
//              match bench/baseline/identity.json; the driver refuses to run otherwise.
//   candidate  build/mysql.mjs (the output of `npm run build`), or the file given by --candidate-build.
//
// Timed run (default, `npm run bench:time`): runs paired fresh worker processes (baseline and
// candidate, order alternating per pair), verifies the build and manifest identity of every
// process, runs the oracle comparison and writes bench-results/timing-<timestamp>.json.
//   Options: --candidate-build <mjs>  candidate build file (.mjs);
//            --pairs <n>               process pairs (default 5);
//            --warmup-passes <n>       warm-up passes per process (default 3, min 2);
//            --samples <n>             timed samples per process (default 3, min 3);
//            --passes-per-sample <n>   whole passes per timed sample (default 1);
//            --out <path>              timing JSON path (default bench-results/timing-<timestamp>.json).
//
// Worker mode (--worker --manifest-identity <sha256> --build <mjs>) regenerates the manifest,
// fails on any mismatch, loads the given build and runs the smoke parse. Workers have no default build.
//   --timed                  runs the timed protocol (warm-up, samples) and prints its JSON.
//   --oracle --out <path>    records the raw astify result for every ID.
//   --edge-cases             runs the edge fixtures.
//
// Correctness modes (untimed, each in its own worker process):
//   --oracle [--force]
//       Regenerates bench-results/oracle-baseline.jsonl from the committed baseline build and
//       writes a meta file. Checks the manifest identity and the body SHA-256 recorded in
//       bench/baseline/identity.json, and writes nothing on mismatch. Refuses to replace an
//       existing baseline unless --force.
//   --compare [--baseline <jsonl>] [--candidate-build <mjs>] [--candidate-out <jsonl>]
//       Runs a candidate worker (build/mysql.mjs, or the file given by --candidate-build) and
//       compares per-ID outcomes with the baseline. Exits 1 on any difference. Materializes the
//       baseline oracle first when it is missing (see ensureBaselineOracle).
//   --edge-cases [--baseline] [--candidate-build <mjs>] [--out <json>]
//       Runs bench/fixtures/edge-cases.json through one reused parser per build, compares each
//       result with a fresh parser, and runs the shared-state check. The default build is the
//       candidate; --baseline selects the committed baseline. These inputs are not part of the score.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  assertManifestIdentity,
  buildCorpusManifest,
  readFrozenIdentity,
} from './manifest.mjs';
import { outcomeCounts, parseRaw, readOracleFile, sweepToFile } from './oracle.mjs';
import { checkCorpusOracles, loadScopedApprovals } from './checked-corrections.mts';
import { familyOf } from './corpus.mjs';
import { EDGE_FIXTURES_PATH, loadEdgeFixtures, runEdgeCases } from './edge-cases.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const RESULTS_DIR = path.join(PACKAGE_DIR, 'bench-results');
const BASELINE_PATH = path.join(RESULTS_DIR, 'oracle-baseline.jsonl');
const BASELINE_META_PATH = path.join(RESULTS_DIR, 'oracle-baseline.meta.json');
const CANDIDATE_PATH = path.join(RESULTS_DIR, 'oracle-candidate.jsonl');
const EDGE_RESULTS_PATH = path.join(RESULTS_DIR, 'edge-cases.json');
const EDGE_BASELINE_RESULTS_PATH = path.join(RESULTS_DIR, 'edge-cases-baseline.json');
const BASELINE_DIR = path.join(PACKAGE_DIR, 'bench', 'baseline');
const BASELINE_BUILD_PATH = path.join(BASELINE_DIR, 'mysql.mjs');
const BASELINE_IDENTITY_PATH = path.join(BASELINE_DIR, 'identity.json');
const BASELINE_GZ_PATH = path.join(BASELINE_DIR, 'oracle-baseline.jsonl.gz');
const DEFAULT_CANDIDATE_BUILD = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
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

// Workers load exactly the build the driver names. There is no default.
function requiredBuildArg() {
  const build = argAfter('--build');
  if (build === null) throw new Error('worker requires --build <mjs>');
  return build;
}

function positiveInt(name, raw, fallback, min) {
  if (raw === undefined || raw === null) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a positive integer, got ${raw}`);
  const value = Number(raw);
  if (value < min) throw new Error(`${name} must be at least ${min}, got ${value}`);
  return value;
}

// Resolves a build file to its realpath and SHA-256. The file must be an existing .mjs file.
function resolveBuild(buildFile) {
  const absolute = path.resolve(buildFile);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new Error(`build is not an existing file: ${absolute}`);
  }
  const buildPath = realpathSync(absolute);
  if (!buildPath.endsWith('.mjs')) {
    throw new Error(`build must be an .mjs file (the package import export): ${buildPath}`);
  }
  return {
    moduleSpecifier: pathToFileURL(buildPath).href,
    path: buildPath,
    sha256: sha256File(buildPath),
  };
}

// The committed baseline. Its SHA-256 is checked against bench/baseline/identity.json on every call.
function resolveBaselineBuild() {
  const identity = readBaselineIdentity();
  const build = resolveBuild(BASELINE_BUILD_PATH);
  if (build.sha256 !== identity.baseline.sha256) {
    throw new Error(
      `baseline build ${build.path} has sha256 ${build.sha256}; bench/baseline/identity.json records ${identity.baseline.sha256}`
    );
  }
  return build;
}

// The candidate: build/mysql.mjs by default, or the explicit --candidate-build path.
function resolveCandidateBuild(override) {
  const requested = override ?? DEFAULT_CANDIDATE_BUILD;
  if (!existsSync(requested)) {
    throw new Error(`candidate build not found: ${path.resolve(requested)} (run npm run build, or pass --candidate-build)`);
  }
  return resolveBuild(requested);
}

function readBaselineIdentity() {
  return JSON.parse(readFileSync(BASELINE_IDENTITY_PATH, 'utf8'));
}

function buildSummary(build) {
  return { specifier: pathToFileURL(build.path).href, path: build.path, sha256: build.sha256 };
}

// SHA-256 over the outcome lines, i.e. everything after the header line. The header holds the
// build path, so this is the path-independent part of an oracle file.
function oracleBodySha256(bytes) {
  const newline = bytes.indexOf(0x0a);
  if (newline === -1) throw new Error('oracle file has no header line');
  return sha256(bytes.subarray(newline + 1));
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Reads the baseline oracle meta and returns the per-pass totals every timed pass must reproduce.
function statementCountOf(outcome) {
  if (!outcome.ok) return 0;
  const value = outcome.value;
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === 'object' && value.$t === 'arr') return value.e.length;
  return 1;
}

function applyCorpusPins(expected) {
  const doc = JSON.parse(readFileSync(new URL('./approved-corrections.json', import.meta.url), 'utf8'));
  const pins = doc.approvals.filter((pin) => pin.scope === 'corpus');
  for (const pin of pins) {
    if (pin.original.ok) expected.ok -= 1;
    else expected.error -= 1;
    if (pin.corrected.ok) expected.ok += 1;
    else expected.error += 1;
    expected.statements += statementCountOf(pin.corrected) - statementCountOf(pin.original);
  }
  expected.correctedBy = pins.map((pin) => pin.id);
}

function loadOracleExpectations(manifestIdentitySha256) {
  ensureBaselineOracle();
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
  const build = resolveBuild(requiredBuildArg());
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
    // --approved-corrections applies every corpus pin in bench/approved-corrections.json to the
    // expected totals: a pin moves one call from its original outcome to its corrected outcome.
    // Without the flag the totals are the raw frozen oracle, as before.
    if (process.argv.includes('--approved-corrections')) applyCorpusPins(expected);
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

// Regenerates the baseline oracle from the committed baseline build. Results are checked against
// bench/baseline/identity.json (manifest identity and body SHA-256). A mismatch throws and leaves
// bench-results/ unchanged. The build path in the header is recorded but not compared.
function oracleMode() {
  const flags = parseFlags({ '--oracle': 'bool', '--force': 'bool' });
  const frozen = requireFrozenMatch();
  if (existsSync(BASELINE_PATH) && !flags['--force']) {
    throw new Error(`${BASELINE_PATH} exists; pass --force to replace the baseline`);
  }
  const identity = readBaselineIdentity();
  if (identity.manifestIdentitySha256 !== frozen.identitySha256) {
    throw new Error(`bench/baseline/identity.json is for manifest ${identity.manifestIdentitySha256}, frozen ${frozen.identitySha256}`);
  }
  resolveBaselineBuild();
  const source = sourceIdentity(readPackageJson());
  mkdirSync(RESULTS_DIR, { recursive: true });
  const tmp = `${BASELINE_PATH}.tmp`;
  const worker = runWorker(['--oracle', '--out', tmp, '--build', BASELINE_BUILD_PATH]);
  const bytes = readFileSync(tmp);
  const bodyDigest = oracleBodySha256(bytes);
  if (bodyDigest !== identity.oracle.bodySha256) {
    unlinkSync(tmp);
    throw new Error(`regenerated oracle body sha256 ${bodyDigest} != recorded ${identity.oracle.bodySha256}; baseline not written`);
  }
  renameSync(tmp, BASELINE_PATH);
  const meta = {
    schema: META_SCHEMA,
    file: path.relative(PACKAGE_DIR, BASELINE_PATH),
    sha256: sha256(bytes),
    bodySha256: bodyDigest,
    bytes: bytes.length,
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

// Derives the counts object that sweepToFile writes, from the raw oracle bytes. Runs outside any
// timed loop. An array result counts its elements (an encoded array is either a plain JSON array or
// {$t: 'arr', e} when it has extra own keys). Every other success counts one statement.
function countsFromOracleBytes(bytes) {
  const lines = bytes.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const counts = { calls: 0, ok: 0, error: 0, statements: 0, families: {} };
  for (const text of lines.slice(1)) {
    const line = JSON.parse(text);
    const family = familyOf(line.id.slice(0, line.id.lastIndexOf('#')));
    const row = counts.families[family] ?? (counts.families[family] = { calls: 0, ok: 0, error: 0, statements: 0 });
    counts.calls += 1;
    row.calls += 1;
    if (line.ok) {
      const result = line.result;
      let statements = 1;
      if (Array.isArray(result)) statements = result.length;
      else if (result !== null && typeof result === 'object' && result.$t === 'arr') statements = result.e.length;
      counts.ok += 1;
      counts.statements += statements;
      row.ok += 1;
      row.statements += statements;
    } else {
      counts.error += 1;
      row.error += 1;
    }
  }
  return counts;
}

// Fills meta.counts when an existing meta file still has counts: null. It checks the oracle file
// against meta.sha256 before it derives anything.
function ensureBaselineCounts() {
  const meta = JSON.parse(readFileSync(BASELINE_META_PATH, 'utf8'));
  if (meta.counts !== null && meta.counts !== undefined) return;
  const bytes = readFileSync(BASELINE_PATH);
  if (sha256(bytes) !== meta.sha256) {
    throw new Error(`${BASELINE_PATH}: sha256 ${sha256(bytes)} != meta sha256 ${meta.sha256}`);
  }
  writeJsonAtomic(BASELINE_META_PATH, { ...meta, counts: countsFromOracleBytes(bytes) });
}

// Ensures bench-results/oracle-baseline.jsonl and its meta exist. When either is missing, it
// decompresses the committed bench/baseline/oracle-baseline.jsonl.gz, checks the gzip SHA-256,
// the decompressed SHA-256 and the manifest identity against bench/baseline/identity.json, and
// writes the pair. The copy is the same bytes as the committed gzip, so it needs no rebuild.
function ensureBaselineOracle() {
  if (existsSync(BASELINE_PATH) && existsSync(BASELINE_META_PATH)) {
    ensureBaselineCounts();
    return;
  }
  const identity = readBaselineIdentity();
  const gz = readFileSync(BASELINE_GZ_PATH);
  if (sha256(gz) !== identity.oracle.gzipSha256) {
    throw new Error(`${BASELINE_GZ_PATH}: gzip sha256 ${sha256(gz)} != recorded ${identity.oracle.gzipSha256}`);
  }
  const bytes = gunzipSync(gz);
  if (sha256(bytes) !== identity.oracle.sha256) {
    throw new Error(`decompressed oracle sha256 ${sha256(bytes)} != recorded ${identity.oracle.sha256}`);
  }
  if (oracleBodySha256(bytes) !== identity.oracle.bodySha256) {
    throw new Error('decompressed oracle body does not match bench/baseline/identity.json');
  }
  const header = JSON.parse(bytes.subarray(0, bytes.indexOf(0x0a)).toString('utf8'));
  if (header.manifestIdentitySha256 !== identity.manifestIdentitySha256) {
    throw new Error('decompressed oracle header records a different manifest identity');
  }
  mkdirSync(RESULTS_DIR, { recursive: true });
  const tmp = `${BASELINE_PATH}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, BASELINE_PATH);
  writeJsonAtomic(BASELINE_META_PATH, {
    schema: META_SCHEMA,
    file: path.relative(PACKAGE_DIR, BASELINE_PATH),
    sha256: identity.oracle.sha256,
    bodySha256: identity.oracle.bodySha256,
    bytes: bytes.length,
    manifestIdentitySha256: identity.manifestIdentitySha256,
    build: { ...header.build, path: BASELINE_BUILD_PATH },
    source: { note: 'materialized from bench/baseline/oracle-baseline.jsonl.gz; see bench/baseline/identity.json' },
    node: null,
    counts: countsFromOracleBytes(bytes),
    command: 'materialized from bench/baseline/oracle-baseline.jsonl.gz',
  });
  process.stderr.write(`materialized ${path.relative(PACKAGE_DIR, BASELINE_PATH)} from the committed gzip\n`);
}

// Runs the candidate oracle worker and compares it with the baseline. Returns the report and pass flag.
let corpusSqlById = null;
// SQL text for a corpus ID, from the frozen manifest. Used by the checked comparison.
function corpusSqlFor(id) {
  if (corpusSqlById === null) {
    const manifest = assertManifestIdentity(readFrozenIdentity().identitySha256);
    corpusSqlById = new Map(manifest.inputs.map((input) => [input.id, input.sql]));
  }
  if (!corpusSqlById.has(id)) throw new Error(`unknown corpus id ${id}`);
  return corpusSqlById.get(id);
}

function comparisonReport({ baselinePath, candidateBuild, candidateOut, checked }) {
  ensureBaselineOracle();
  const metaPath = baselinePath.replace(/\.jsonl$/, '.meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  if (meta.schema !== META_SCHEMA) throw new Error(`${metaPath}: unexpected schema ${meta.schema}`);
  const baselineDigest = sha256File(baselinePath);
  if (baselineDigest !== meta.sha256) {
    throw new Error(`baseline digest mismatch: file ${baselineDigest}, meta ${meta.sha256}`);
  }

  const workerArgs = ['--oracle', '--out', candidateOut, '--build', candidateBuild];
  const worker = runWorker(workerArgs);

  const baseline = readOracleFile(baselinePath);
  const candidate = readOracleFile(candidateOut);
  if (baseline.header.manifestIdentitySha256 !== candidate.header.manifestIdentitySha256) {
    throw new Error('baseline and candidate were built from different manifests');
  }
  // Strict and checked share one comparator. Strict requires zero differing IDs; checked
  // requires every difference to match a pin in bench/approved-corrections.json.
  // Pins are read only in checked mode. Strict mode never opens bench/approved-corrections.json.
  const pins = checked ? loadScopedApprovals('corpus') : [];
  const { comparison, check, projection, accounted, passed: checkedPassed } = checkCorpusOracles(baseline, candidate, corpusSqlFor, pins);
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
    checked: {
      passed: checkedPassed,
      accounted,
      raw: check.raw,
      approved: check.approved,
      unexplained: check.unexplained,
      unexplainedKeys: check.unexplainedKeys,
      changedKeys: check.changedKeys,
      staleKeys: check.staleKeys,
      duplicateKeys: check.duplicateKeys,
      orderMismatch: check.orderMismatch,
      rawDifferingIds: projection.rawDifferingIds,
      explainedByProjection: projection.explainedByProjection,
    },
  };
  return { report, passed };
}

function compareMode() {
  const flags = parseFlags({
    '--compare': 'bool',
    '--checked': 'bool',
    '--baseline': 'value',
    '--candidate-build': 'value',
    '--candidate-out': 'value',
  });
  requireFrozenMatch();
  const candidate = resolveCandidateBuild(flags['--candidate-build'] ? path.resolve(flags['--candidate-build']) : null);
  const { report, passed } = comparisonReport({
    baselinePath: path.resolve(flags['--baseline'] ?? BASELINE_PATH),
    candidateBuild: candidate.path,
    candidateOut: path.resolve(flags['--candidate-out'] ?? CANDIDATE_PATH),
    checked: flags['--checked'],
  });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = (flags['--checked'] ? report.checked.passed : passed) ? 0 : 1;
}

// Edge cases: one worker per build. The default build is the candidate. --baseline runs the
// committed baseline instead. The exit status reflects that build only.
function edgeMode() {
  const flags = parseFlags({ '--edge-cases': 'bool', '--baseline': 'bool', '--candidate-build': 'value', '--out': 'value' });
  const frozen = requireFrozenMatch();
  const useBaseline = Boolean(flags['--baseline']);
  if (useBaseline && flags['--candidate-build']) throw new Error('--baseline and --candidate-build are mutually exclusive');
  const build = useBaseline ? resolveBaselineBuild() : resolveCandidateBuild(flags['--candidate-build'] ? path.resolve(flags['--candidate-build']) : null);
  const worker = runWorker(['--edge-cases', '--build', build.path]);
  const passed = worker.sharedState.passed && worker.counts.reusedVsFreshDiffering === 0;
  const report = {
    schema: EDGE_SCHEMA,
    scored: false,
    role: useBaseline ? 'baseline' : 'candidate',
    manifestIdentitySha256: frozen.identitySha256,
    build: worker.build,
    fixturesSha256: worker.fixturesSha256,
    passed,
    counts: worker.counts,
    sharedState: worker.sharedState,
    cases: worker.cases,
  };
  const outPath = flags['--out'] ? path.resolve(flags['--out']) : useBaseline ? EDGE_BASELINE_RESULTS_PATH : EDGE_RESULTS_PATH;
  writeJsonAtomic(outPath, report);
  const summary = {
    passed,
    role: report.role,
    written: path.relative(PACKAGE_DIR, outPath),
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
  const { processes, aggregate, pairedRatios, speedup, oracle, target, load, environment: env, protocol, written } = result;
  const lines = [];
  lines.push(`timed MySQL corpus: ${result.manifest.inputCalls} calls, ${result.manifest.totalUtf8Bytes} UTF-8 bytes, manifest ${result.manifest.identitySha256.slice(0, 12)}`);
  lines.push(`protocol: ${protocol.warmupPasses} warm-up passes, ${protocol.samples} samples x ${protocol.passesPerSample} pass, ${protocol.pairs} pairs (${processes.length} processes)`);
  const label = (name, a) =>
    `${name}: median of process medians ${round(a.medianMsPerPass, 1)} ms/pass ` +
    `(range ${round(a.minMsPerPass, 1)}-${round(a.maxMsPerPass, 1)} ms, ${round(a.rangePctOfMedian, 1)}% of median), ` +
    `${round(a.callsPerSecond, 0)} calls/s, ${round(a.mibPerSecond, 2)} MiB/s`;
  lines.push(label('baseline', aggregate.baseline));
  lines.push(label('candidate', aggregate.candidate));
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
  const baseline = resolveBaselineBuild();
  const candidate = resolveCandidateBuild(flags['--candidate-build'] ? path.resolve(flags['--candidate-build']) : null);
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
        '--build', build.path,
      ];
      const worker = runWorker(extra);
      verifyWorker(worker, build, frozen, protocol, `pair ${pair + 1} ${role}`);
      processes.push(summarizeProcess({ role, pair, position, worker }));
      process.stderr.write(`pair ${pair + 1}/${protocol.pairs} ${role} ${round(processes.at(-1).medianMsPerPass, 1)} ms/pass\n`);
    });
  }
  const after = loadSnapshot();

  const oracle = comparisonReport({
    baselinePath: BASELINE_PATH,
    candidateBuild: candidate.path,
    candidateOut: CANDIDATE_PATH,
    checked: flags['--checked'],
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
  process.exitCode = (flags['--checked'] ? oracle.report.checked.passed : oracle.passed) ? 0 : 1;
}

function mainMode() {
  const flags = parseFlags({
    '--candidate-build': 'value',
    '--pairs': 'value',
    '--checked': 'bool',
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
