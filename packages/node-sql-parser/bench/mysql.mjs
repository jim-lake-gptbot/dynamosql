// MySQL parser benchmark driver (BENCH.md section 1 and section 2).
//
// Builds under test:
//   candidate  build/mysql.mjs (the output of `npm run build`), or the file given by --candidate-build.
//   baseline   bench/baseline/mysql.mjs, the committed pre-fast-path build. Used only as the speed
//              control in timed runs. Its SHA-256 must match bench/baseline/identity.json.
//
// The reference for correctness is the committed bench/reference/ (read by readReference() in
// ./compare.mjs, which verifies every hash and count before use).
//
// Timed run (default, `npm run bench:time`): runs paired fresh worker processes (baseline and
// candidate, order alternating per pair). Each worker checks its outcome totals: the candidate
// against bench/reference/identity.json, the baseline against totals computed from the hash-checked
// baseline oracle (see "Baseline oracle" below). The driver then runs the strict comparison of the
// candidate with the reference and writes bench-results/timing-<timestamp>.json.
//   Options: --candidate-build <mjs>  candidate build file (.mjs);
//            --pairs <n>               process pairs (default 5);
//            --warmup-passes <n>       warm-up passes per process (default 3, min 2);
//            --samples <n>             timed samples per process (default 3, min 3);
//            --passes-per-sample <n>   whole passes per timed sample (default 1);
//            --min-sample-ms <n>       minimum timed sample length (default 500; lower it only for
//                                      wiring proofs, never for scored runs);
//            --expect <reference|baseline>
//                                      totals source for the baseline role (default baseline). The
//                                      candidate role always verifies against the committed reference.
//            --baseline-oracle <path> --baseline-oracle-identity <path>
//                                      explicit sidecar oracle files for the baseline role (both or
//                                      neither); forwarded to the baseline worker;
//            --corpus <dir>            corpus directory for every manifest regeneration (default
//                                      ../../apps/dynamosql/test, the working tree; forwarded to all
//                                      workers). The regenerated identity must still match
//                                      bench/manifest.identity.json or the run refuses to start;
//            --out <path>              timing JSON path (default bench-results/timing-<timestamp>.json).
//
// Baseline oracle: the committed bench/baseline/oracle-baseline.jsonl.gz records the 25,610-call
// manifest that bench/baseline/identity.json pins (bd3d81f3...). When the current manifest identity
// differs, the baseline role instead verifies against a sidecar oracle recorded from the same
// hash-checked committed baseline build over the current manifest:
//   node bench/mysql.mjs --oracle-baseline
//     Untimed single sweep of the committed baseline build (sha256 checked against
//     bench/baseline/identity.json before use) over the current manifest. Writes
//     bench-results/oracle-baseline-<manifest8>.jsonl + .jsonl.gz (gzip level 9, mtime 0) and the
//     sidecar bench-results/oracle-baseline-identity.json, keyed by BOTH the baseline build sha256
//     and the manifest identitySha256, plus oracle gzip/plain/body sha256s (bodySha256 uses the
//     existing oracleBodySha256 convention) and a line count. Rerun it whenever the corpus manifest
//     is re-frozen. It touches no committed file. --corpus is accepted (the recorded manifest must
//     still equal the frozen identity; the tree used is recorded in the sidecar as corpusDir).
//   Auto-discovery: baselineExpectations loads
//   bench-results/oracle-baseline-<manifest8>.jsonl.gz (or .jsonl) plus
//   bench-results/oracle-baseline-identity.json when the current manifest does not match the
//   committed pin, unless --baseline-oracle/--baseline-oracle-identity name them. It validates:
//   sidecar manifest hash == current manifest identity, sidecar baseline build sha ==
//   bench/baseline/identity.json baseline sha, gzip/plain/body hashes and line count == sidecar.
//   When the current manifest matches the committed pin, the committed files are used exactly as
//   before and the sidecar is never consulted. Candidate correctness checks are independent of all
//   of this (they use bench/reference/ only).
//
// Worker mode (--worker --manifest-identity <sha256> --build <mjs>, or --baseline-build to select
// the hash-checked committed baseline instead of --build) regenerates the manifest, fails on any
// mismatch, loads the chosen build and runs the smoke parse. Workers have no default build.
//   --timed                  runs the timed protocol (warm-up, samples) and prints its JSON.
//                            --expect reference|baseline selects the totals to verify (default reference).
//                            --baseline-oracle / --baseline-oracle-identity are honored as above.
//   --oracle --out <path>    records the raw astify result for every ID.
//   --edge-cases             runs the edge fixtures.
//
// Correctness modes (untimed, each in its own worker process):
//   --compare [--candidate-build <mjs>] [--candidate-out <jsonl>]
//       Runs a candidate worker (build/mysql.mjs, or the file given by --candidate-build) and
//       compares every outcome line with the committed reference via compareOutcomeLines. Exits 1
//       on any difference and prints the first 5 differing IDs with their SQL (cut to 200 characters).
//   --edge-cases [--baseline] [--candidate-build <mjs>] [--out <json>]
//       Runs bench/fixtures/edge-cases.json through one reused parser per build, compares each
//       result with a fresh parser, and runs the shared-state check. The default build is the
//       candidate; --baseline selects the committed baseline. These inputs are not part of the score.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import {
  assertManifestIdentity,
  buildCorpusManifest,
  readFrozenIdentity,
} from './manifest.mjs';
import { readOracleFile, sweepToFile } from './oracle.mjs';
import { compareOutcomeLines, readReference, referenceExpectations } from './compare.mjs';
import { EDGE_FIXTURES_PATH, loadEdgeFixtures, runEdgeCases } from './edge-cases.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const RESULTS_DIR = path.join(PACKAGE_DIR, 'bench-results');
const CANDIDATE_PATH = path.join(RESULTS_DIR, 'oracle-candidate.jsonl');
const EDGE_RESULTS_PATH = path.join(RESULTS_DIR, 'edge-cases.json');
const EDGE_BASELINE_RESULTS_PATH = path.join(RESULTS_DIR, 'edge-cases-baseline.json');
const BASELINE_DIR = path.join(PACKAGE_DIR, 'bench', 'baseline');
const BASELINE_BUILD_PATH = path.join(BASELINE_DIR, 'mysql.mjs');
const BASELINE_IDENTITY_PATH = path.join(BASELINE_DIR, 'identity.json');
const BASELINE_GZ_PATH = path.join(BASELINE_DIR, 'oracle-baseline.jsonl.gz');
const BASELINE_ORACLE_SCHEMA = 'node-sql-parser-baseline-oracle-identity/v1';
const BASELINE_ORACLE_IDENTITY_PATH = path.join(RESULTS_DIR, 'oracle-baseline-identity.json');
const DEFAULT_CANDIDATE_BUILD = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const MAX_BUFFER = 64 * 1024 * 1024;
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
  targetSpeedup: 100.0,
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

// Optional corpus override (--corpus <dir>, same meaning as in bench/manifest.mjs). Defaults to the
// working-tree corpus. Every manifest regeneration (driver check and worker assert) uses it, and
// assertManifestIdentity still ties the tree to the expected identity, so a wrong tree fails loudly.
function corpusDirArg() {
  const raw = argAfter('--corpus');
  return raw === null ? undefined : path.resolve(raw);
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

// Outcome totals for one list of oracle outcome lines (header removed).
function outcomeTotals(lines) {
  const totals = { calls: lines.length, ok: 0, error: 0, statements: 0 };
  for (const text of lines) {
    const line = JSON.parse(text);
    if (!line.ok) {
      totals.error += 1;
      continue;
    }
    totals.ok += 1;
    const result = line.result;
    if (Array.isArray(result)) totals.statements += result.length;
    else if (result !== null && typeof result === 'object' && result.$t === 'arr') totals.statements += result.e.length;
    else totals.statements += 1;
  }
  return totals;
}

// Totals of the baseline oracle. The committed bench/baseline/oracle-baseline.jsonl.gz is used when
// the current manifest matches bench/baseline/identity.json. When the manifest identity differs, the
// sidecar oracle recorded for the current manifest (see oracleBaselineMode / --oracle-baseline) is
// used instead. Every file is hash-checked before anything is counted; nothing committed is written.
function baselineExpectations(manifestIdentitySha256) {
  const identity = readBaselineIdentity();
  if (identity.manifestIdentitySha256 === manifestIdentitySha256) return committedBaselineExpectations(identity);
  return sidecarBaselineExpectations(identity, manifestIdentitySha256);
}

// The committed path, unchanged: gzip, decompressed bytes and body are each checked against
// bench/baseline/identity.json before anything is counted.
function committedBaselineExpectations(identity) {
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
  const lines = bytes.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const { calls, ok, error, statements } = outcomeTotals(lines.slice(1));
  return { calls, ok, error, statements, oracleSha256: identity.oracle.sha256 };
}

// Sidecar oracle location for the current manifest: the explicit --baseline-oracle and
// --baseline-oracle-identity flags (both or neither), otherwise the auto-discovered
// bench-results/oracle-baseline-<manifest8>.jsonl.gz (or .jsonl) plus
// bench-results/oracle-baseline-identity.json.
function resolveBaselineOraclePaths(identity, manifestIdentitySha256) {
  const rawOracle = argAfter('--baseline-oracle');
  const rawIdentity = argAfter('--baseline-oracle-identity');
  if (rawOracle !== null || rawIdentity !== null) {
    if (rawOracle === null || rawIdentity === null) {
      throw new Error('--baseline-oracle and --baseline-oracle-identity must be given together');
    }
    return { oraclePath: path.resolve(rawOracle), identityPath: path.resolve(rawIdentity) };
  }
  const prefix = manifestIdentitySha256.slice(0, 8);
  const candidates = [
    path.join(RESULTS_DIR, `oracle-baseline-${prefix}.jsonl.gz`),
    path.join(RESULTS_DIR, `oracle-baseline-${prefix}.jsonl`),
    path.join(RESULTS_DIR, 'oracle-baseline.jsonl.gz'),
    path.join(RESULTS_DIR, 'oracle-baseline.jsonl'),
  ];
  const oraclePath = candidates.find((candidate) => existsSync(candidate));
  if (!oraclePath) {
    throw new Error(
      `bench/baseline/identity.json is for manifest ${identity.manifestIdentitySha256}, not ${manifestIdentitySha256}, ` +
        `and no sidecar baseline oracle exists. Expected ${candidates[0]} (or .jsonl) plus ` +
        `${BASELINE_ORACLE_IDENTITY_PATH}. Record both with: node bench/mysql.mjs --oracle-baseline`
    );
  }
  if (!existsSync(BASELINE_ORACLE_IDENTITY_PATH)) {
    throw new Error(`baseline oracle ${oraclePath} has no sidecar at ${BASELINE_ORACLE_IDENTITY_PATH}`);
  }
  return { oraclePath, identityPath: BASELINE_ORACLE_IDENTITY_PATH };
}

// Loads and verifies the sidecar baseline oracle for the current manifest. Validates: the sidecar
// manifest hash == the current manifest identity, the sidecar baseline build hash == the committed
// bench/baseline/identity.json baseline sha256, the oracle gzip/plain/body hashes == the sidecar
// (the oracleBodySha256 convention covers the body), the byte count and the outcome line count.
function sidecarBaselineExpectations(identity, manifestIdentitySha256) {
  const { oraclePath, identityPath } = resolveBaselineOraclePaths(identity, manifestIdentitySha256);
  const sidecar = JSON.parse(readFileSync(identityPath, 'utf8'));
  if (sidecar.schema !== BASELINE_ORACLE_SCHEMA) {
    throw new Error(`${identityPath}: unexpected schema ${sidecar.schema}, expected ${BASELINE_ORACLE_SCHEMA}`);
  }
  if (sidecar.manifestIdentitySha256 !== manifestIdentitySha256) {
    throw new Error(`${identityPath}: manifest ${sidecar.manifestIdentitySha256} != current ${manifestIdentitySha256}`);
  }
  if (sidecar.baseline?.sha256 !== identity.baseline.sha256) {
    throw new Error(
      `${identityPath}: baseline build sha256 ${sidecar.baseline?.sha256} != ` +
        `bench/baseline/identity.json ${identity.baseline.sha256}`
    );
  }
  const oracle = sidecar.oracle ?? {};
  const compressed = oraclePath.endsWith('.gz');
  const raw = readFileSync(oraclePath);
  if (compressed && sha256(raw) !== oracle.gzipSha256) {
    throw new Error(`${oraclePath}: gzip sha256 ${sha256(raw)} != sidecar ${oracle.gzipSha256}`);
  }
  const bytes = compressed ? gunzipSync(raw) : raw;
  if (sha256(bytes) !== oracle.sha256) {
    throw new Error(`${oraclePath}: decompressed sha256 ${sha256(bytes)} != sidecar ${oracle.sha256}`);
  }
  if (oracleBodySha256(bytes) !== oracle.bodySha256) {
    throw new Error(`${oraclePath}: outcome body does not match sidecar bodySha256`);
  }
  if (bytes.length !== oracle.bytes) {
    throw new Error(`${oraclePath}: ${bytes.length} decompressed bytes, sidecar says ${oracle.bytes}`);
  }
  const lines = bytes.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length - 1 !== oracle.lines) {
    throw new Error(`${oraclePath}: ${lines.length - 1} outcome lines, sidecar says ${oracle.lines}`);
  }
  const { calls, ok, error, statements } = outcomeTotals(lines.slice(1));
  return { calls, ok, error, statements, oracleSha256: oracle.sha256, oraclePath, identityPath };
}

// Totals every timed pass must reproduce. 'reference' is the committed reference (bench/reference/);
// 'baseline' is the committed pre-fast-path oracle.
function expectationsFor(which, manifestIdentitySha256) {
  if (which === 'baseline') return baselineExpectations(manifestIdentitySha256);
  return referenceExpectations(readReference());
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
  const manifest = assertManifestIdentity(expectedIdentity, corpusDirArg());
  if (process.argv.includes('--baseline-build') && argAfter('--build') !== null) {
    throw new Error('--baseline-build and --build are mutually exclusive');
  }
  // --baseline-build selects the committed, hash-checked baseline build instead of an explicit --build.
  const build = process.argv.includes('--baseline-build') ? resolveBaselineBuild() : resolveBuild(requiredBuildArg());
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
    const expectWhich = argAfter('--expect') ?? 'reference';
    if (expectWhich !== 'reference' && expectWhich !== 'baseline') {
      throw new Error(`--expect must be reference or baseline, got ${expectWhich}`);
    }
    const expected = expectationsFor(expectWhich, manifest.identitySha256);
    if (expected.calls !== manifest.inputs.length) {
      throw new Error(`${expectWhich} totals have ${expected.calls} calls, manifest has ${manifest.inputs.length}`);
    }
    // Preload every SQL string before the first timed interval.
    const sqls = manifest.inputs.map((input) => input.sql);
    const timed = timedProtocol({ sqls, parseQuery, expected, warmupPasses, samples, passesPerSample, minSampleMs });
    console.log(JSON.stringify({
      manifest: manifestSummary,
      build: summary,
      timed: {
        protocol: { warmupPasses, samples, passesPerSample, minSampleMs, timer: 'process.hrtime.bigint' },
        expectWhich,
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
// A --corpus override on the driver is forwarded so driver and worker see the same tree.
function runWorker(extraArgs) {
  const frozen = readFrozenIdentity();
  const rawCorpus = argAfter('--corpus');
  const passthrough = rawCorpus === null ? [] : ['--corpus', path.resolve(rawCorpus)];
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), '--worker', '--manifest-identity', frozen.identitySha256, ...passthrough, ...extraArgs],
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
  const current = buildCorpusManifest(corpusDirArg());
  if (current.identitySha256 !== frozen.identitySha256) {
    throw new Error(
      `manifest drift: frozen ${frozen.identitySha256}, current ${current.identitySha256} ` +
        `(current calls ${current.totals.inputCalls}, pinned ${frozen.totals?.inputCalls}). ` +
        'Point --corpus at the corpus tree the manifest was frozen from, or rerun node bench/manifest.mjs freeze ' +
        'and refresh the reference and baseline oracle.'
    );
  }
  return frozen;
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, filePath);
}

// Runs the candidate oracle worker and compares every outcome line with the committed reference.
// Strict: passes only when the ID sequence and every line text are identical.
let corpusSqlById = null;
// SQL text for a corpus ID, from the frozen manifest. Used to print differing IDs.
function corpusSqlFor(id) {
  if (corpusSqlById === null) {
    const manifest = assertManifestIdentity(readFrozenIdentity().identitySha256, corpusDirArg());
    corpusSqlById = new Map(manifest.inputs.map((input) => [input.id, input.sql]));
  }
  if (!corpusSqlById.has(id)) throw new Error(`unknown corpus id ${id}`);
  return corpusSqlById.get(id);
}

function strictComparison(candidateBuild, candidateOut) {
  const reference = readReference();
  const worker = runWorker(['--oracle', '--out', candidateOut, '--build', candidateBuild]);
  const candidate = readOracleFile(candidateOut);
  if (candidate.header.manifestIdentitySha256 !== reference.header.manifestIdentitySha256) {
    throw new Error('reference and candidate were built from different manifests');
  }
  const comparison = compareOutcomeLines(reference.lines, candidate.lines);
  return {
    passed: comparison.passed,
    reference: { bundleSha256: reference.bundleSha256, totals: reference.totals },
    candidate: { path: candidateOut, sha256: candidate.sha256, build: worker.build, outcomes: outcomeTotals(candidate.lines) },
    comparison,
  };
}

function compareMode() {
  const flags = parseFlags({
    '--compare': 'bool',
    '--candidate-build': 'value',
    '--candidate-out': 'value',
    '--corpus': 'value',
  });
  requireFrozenMatch();
  const candidate = resolveCandidateBuild(flags['--candidate-build'] ? path.resolve(flags['--candidate-build']) : null);
  const candidateOut = path.resolve(flags['--candidate-out'] ?? CANDIDATE_PATH);
  const report = strictComparison(candidate.path, candidateOut);
  if (!report.passed) {
    const { comparison } = report;
    process.stderr.write(
      `candidate differs from reference: ${comparison.differingIds} differing IDs` +
        (comparison.sequenceMismatchAt ? `, ID sequence diverges at index ${comparison.sequenceMismatchAt.index}` : '') +
        '\n'
    );
    for (const diff of comparison.firstDifferingIds) {
      const sql = corpusSqlFor(diff.id).slice(0, 200);
      process.stderr.write(`  ${diff.id} reference ${diff.reference} candidate ${diff.candidate} sql ${JSON.stringify(sql)}\n`);
    }
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.passed ? 0 : 1;
}

// Edge cases: one worker per build. The default build is the candidate. --baseline runs the
// committed baseline instead. The exit status reflects that build only.
function edgeMode() {
  const flags = parseFlags({ '--edge-cases': 'bool', '--baseline': 'bool', '--candidate-build': 'value', '--out': 'value', '--corpus': 'value' });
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

// Driver mode: record the baseline oracle for the CURRENT manifest from the committed, hash-checked
// baseline build (untimed, one sweep). Writes bench-results/oracle-baseline-<manifest8>.jsonl and its
// gzip (level 9, mtime 0) plus the sidecar bench-results/oracle-baseline-identity.json, keyed by both
// the baseline build sha256 and the manifest identitySha256. No committed file is written.
function oracleBaselineMode() {
  parseFlags({ '--oracle-baseline': 'bool', '--corpus': 'value' });
  const frozen = requireFrozenMatch();
  const build = resolveBaselineBuild();
  const prefix = frozen.identitySha256.slice(0, 8);
  const plainPath = path.join(RESULTS_DIR, `oracle-baseline-${prefix}.jsonl`);
  const gzPath = `${plainPath}.gz`;
  const worker = runWorker(['--oracle', '--out', plainPath, '--baseline-build']);
  const problems = [];
  if (worker.manifest.identitySha256 !== frozen.identitySha256) {
    problems.push(`worker manifest ${worker.manifest.identitySha256} != frozen ${frozen.identitySha256}`);
  }
  if (worker.build.sha256 !== build.sha256 || worker.build.path !== build.path) {
    problems.push(`worker build ${worker.build.path} ${worker.build.sha256} != committed baseline ${build.path} ${build.sha256}`);
  }
  const oracle = readOracleFile(plainPath);
  if (oracle.header.manifestIdentitySha256 !== frozen.identitySha256) {
    problems.push('oracle header names a different manifest');
  }
  if (oracle.lines.length !== worker.counts.calls) {
    problems.push(`oracle file has ${oracle.lines.length} outcome lines, sweep counted ${worker.counts.calls}`);
  }
  if (worker.counts.calls !== frozen.totals.inputCalls) {
    problems.push(`sweep recorded ${worker.counts.calls} calls, bench/manifest.identity.json pins ${frozen.totals.inputCalls}`);
  }
  if (problems.length > 0) throw new Error(`baseline oracle sweep: ${problems.join('; ')}`);
  const bytes = readFileSync(plainPath);
  const gz = gzipSync(bytes, { level: 9, mtime: 0 });
  if (Buffer.compare(gunzipSync(gz), bytes) !== 0) throw new Error('gzip round-trip check failed');
  writeFileSync(gzPath, gz);
  const sidecar = {
    schema: BASELINE_ORACLE_SCHEMA,
    recordedAt: new Date().toISOString(),
    manifestIdentitySha256: frozen.identitySha256,
    manifestTotals: frozen.totals,
    baseline: {
      file: path.relative(PACKAGE_DIR, build.path),
      sha256: build.sha256,
      bytes: statSync(build.path).size,
    },
    baselineIdentityFile: 'bench/baseline/identity.json',
    oracle: {
      file: path.relative(PACKAGE_DIR, gzPath),
      plainFile: path.relative(PACKAGE_DIR, plainPath),
      compression: 'gzip level 9 (zlib, header mtime 0)',
      gzipSha256: sha256(gz),
      gzipBytes: gz.length,
      sha256: sha256(bytes),
      bodySha256: oracleBodySha256(bytes),
      bytes: bytes.length,
      lines: oracle.lines.length,
      totals: {
        calls: worker.counts.calls,
        ok: worker.counts.ok,
        error: worker.counts.error,
        statements: worker.counts.statements,
      },
    },
    note:
      'Untimed expected outcomes of the committed hash-checked baseline build over the current corpus ' +
      'manifest, recorded by node bench/mysql.mjs --oracle-baseline. The committed bench/baseline/ files ' +
      'are for the older manifest they pin and are preserved untouched. baselineExpectations() prefers ' +
      'this sidecar only when the current manifest identity differs from the committed pin.',
  };
  const corpusDir = corpusDirArg();
  sidecar.corpusDir = corpusDir ?? '../../apps/dynamosql/test (working tree)';
  writeJsonAtomic(BASELINE_ORACLE_IDENTITY_PATH, sidecar);
  console.log(JSON.stringify({
    manifest: sidecar.manifestIdentitySha256,
    baseline: sidecar.baseline,
    oracle: sidecar.oracle,
    written: [plainPath, gzPath, BASELINE_ORACLE_IDENTITY_PATH].map((p) => path.relative(PACKAGE_DIR, p)),
  }, null, 2));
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
  const expectBaseline = flags['--expect'] ?? 'baseline';
  if (expectBaseline !== 'reference' && expectBaseline !== 'baseline') {
    throw new Error(`--expect must be reference or baseline, got ${expectBaseline}`);
  }
  if ((flags['--baseline-oracle'] === undefined) !== (flags['--baseline-oracle-identity'] === undefined)) {
    throw new Error('--baseline-oracle and --baseline-oracle-identity must be given together');
  }
  const protocol = {
    pairs: positiveInt('--pairs', flags['--pairs'], PROTOCOL.pairs, 1),
    warmupPasses: positiveInt('--warmup-passes', flags['--warmup-passes'], PROTOCOL.warmupPasses, 2),
    samples: positiveInt('--samples', flags['--samples'], PROTOCOL.samples, 3),
    passesPerSample: positiveInt('--passes-per-sample', flags['--passes-per-sample'], PROTOCOL.passesPerSample, 1),
    minSampleMs: positiveInt('--min-sample-ms', flags['--min-sample-ms'], PROTOCOL.minSampleMs, 1),
  };
  const frozen = requireFrozenMatch();
  // Check the totals sources (hashes included) before spending time on any worker.
  const baselineTotalsCheck = expectationsFor(expectBaseline, frozen.identitySha256);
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
        '--expect', role === 'baseline' ? expectBaseline : 'reference',
        '--warmup-passes', String(protocol.warmupPasses),
        '--samples', String(protocol.samples),
        '--passes-per-sample', String(protocol.passesPerSample),
        '--min-sample-ms', String(protocol.minSampleMs),
        '--build', build.path,
      ];
      if (role === 'baseline' && flags['--baseline-oracle']) {
        extra.push('--baseline-oracle', path.resolve(flags['--baseline-oracle']));
        extra.push('--baseline-oracle-identity', path.resolve(flags['--baseline-oracle-identity']));
      }
      const worker = runWorker(extra);
      verifyWorker(worker, build, frozen, protocol, `pair ${pair + 1} ${role}`);
      processes.push(summarizeProcess({ role, pair, position, worker }));
      process.stderr.write(`pair ${pair + 1}/${protocol.pairs} ${role} ${round(processes.at(-1).medianMsPerPass, 1)} ms/pass\n`);
    });
  }
  const after = loadSnapshot();

  const oracle = strictComparison(candidate.path, CANDIDATE_PATH);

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
    expect: { baseline: expectBaseline, candidate: 'reference' },
    baselineTotalsCheck,
    source,
    environment: environment(),
    load: { before, after },
    processes,
    aggregate,
    pairedRatios,
    pairedRatioStats: { min: Math.min(...ratioValues), median: median(ratioValues), max: Math.max(...ratioValues) },
    speedup,
    target,
    oracle,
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
    '--min-sample-ms': 'value',
    '--expect': 'value',
    '--baseline-oracle': 'value',
    '--baseline-oracle-identity': 'value',
    '--corpus': 'value',
    '--out': 'value',
  });
  timingMode(flags);
}

const MODE_FLAGS = ['--compare', '--edge-cases', '--oracle-baseline'];

if (process.argv.includes('--worker')) {
  workerMode().catch((err) => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
} else if (MODE_FLAGS.some((flag) => process.argv.includes(flag))) {
  const mode = MODE_FLAGS.find((flag) => process.argv.includes(flag));
  try {
    if (mode === '--compare') compareMode();
    else if (mode === '--edge-cases') edgeMode();
    else oracleBaselineMode();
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
