#!/usr/bin/env node
// Reference refresh for the MySQL parser (BENCH_TODO.md section 1, FAST_PARSER.md refresh).
//
// The installed reference is four files that must agree with each other:
//   bench/reference/mysql.mjs         Peggy-only ESM bundle the outcomes were recorded from
//   bench/reference/oracle.jsonl.gz   raw astify outcome for every workload ID, in manifest order (gzip level 9, mtime 0)
//   bench/fixture-manifest.json       fixture SQL inputs and expected ok/rejected, bound to the bundle sha256
//   bench/reference/identity.json     hashes and counts that tie the other three together, plus grammar and toolchain provenance
//
// NSP_REFERENCE_INSTALL_DIR, NSP_FIXTURE_MANIFEST_PATH and NSP_REFERENCE_STAGING_DIR override the install
// directory, the fixture manifest path and the staging directory. The refresh test uses them to work in a temp dir.
//
// Subcommands (run from the package directory):
//   preview  Read-only outside staging. Builds nothing. Stages the four files from
//            bench-results/peggy-build/mysql.mjs, validates the staged set, and reports the installed reference
//            differences: outcome changes by workload ID (SQL and first differing field), fixture input changes
//            and fixture expectation changes. Prints whether write would be refused.
//   write    Stages and validates the set before install. Refuses on a failed bundle check or a changed workload
//            ID sequence. Refuses until --accept-changes when any outcome or fixture change exists. Installs
//            bundle, oracle, fixture manifest, then identity last. Validates the installed set. If install or
//            that validation fails, restores the previous set.
//   verify   Read-only. Validates the installed set (or --dir <path>) against the current workload and fixtures.
//            --quick checks only file hashes and bindings among the four files. It does not decompress the oracle,
//            check IDs or order, scan nested lists or sweep fixture expectations.
//            --grammar also checks grammar provenance and the bundle sha256, and sweeps outcomes when the hash
//            differs. Bundle bytes depend on node, rollup and peggy versions.
//
// Exit codes: 0 pass, 1 check failed (the message names the stale or changed item), 2 usage or runtime error.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { FROZEN_IDENTITY_PATH, buildCorpusManifest, readFrozenIdentity } from './manifest.mjs';
import {
  FIXTURE_MANIFEST_PATH,
  FIXTURE_SCHEMA,
  buildFixtureManifest,
  manifestBody as fixtureManifestBody,
} from './fixture-manifest.mjs';
import { ORACLE_SCHEMA, decodeOutcome, decodeValue, diffValues, sweepToFile } from './oracle.mjs';
import { nestedListOffenders } from './compare.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..'));
const INSTALL_DIR = path.resolve(process.env.NSP_REFERENCE_INSTALL_DIR || path.join(BENCH_DIR, 'reference'));
const FIXTURE_FILE = path.resolve(process.env.NSP_FIXTURE_MANIFEST_PATH || FIXTURE_MANIFEST_PATH);
const STAGING_DIR = path.resolve(
  process.env.NSP_REFERENCE_STAGING_DIR || path.join(PACKAGE_DIR, 'bench-results', 'reference-staging')
);
const PEGGY_BUILD_DIR = path.join(PACKAGE_DIR, 'bench-results', 'peggy-build');
const PEGGY_BUNDLE = path.join(PEGGY_BUILD_DIR, 'mysql.mjs');
const PEGGY_CONFIG = path.join(PACKAGE_DIR, 'rollup.mysql-peggy.config.js');
const PEGJS_DIR = path.join(PACKAGE_DIR, 'pegjs');

const REFERENCE_SCHEMA = 'node-sql-parser-reference/v1';
const GRAMMAR_ENTRY = 'mysql.pegjs';
const BUNDLE_FILE = 'mysql.mjs';
const ORACLE_FILE = 'oracle.jsonl.gz';
const IDENTITY_FILE = 'identity.json';
// Same rule as scripts/grammar.js, used to find the fragments the build inlines.
const IMPORT_LINE = /^([ \t]*)@import[ \t]+'([^']+)';?[ \t]*$/gm;
const SQL_CHARS = 200;
const LIST_LIMIT = 25;
const ROLLUP_TIMEOUT_MS = 240000;

const require = createRequire(import.meta.url);
const { renderGrammar } = require('../scripts/grammar.js');

// A failed check. The message names the item that is stale or changed.
export class CheckError extends Error {}
const fail = (message) => {
  throw new CheckError(message);
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha256File = (file) => sha256(readFileSync(file));
const rel = (file) => {
  const relative = path.relative(PACKAGE_DIR, file);
  return relative.startsWith('..') ? file : relative;
};
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const fmt = (n) => n.toLocaleString('en-US');
const truncate = (text) => (text.length > SQL_CHARS ? `${text.slice(0, SQL_CHARS)}...` : text);
const identityText = (identity) => `${JSON.stringify(identity, null, 2)}\n`;

// NSP_SOURCE_REVISION overrides git for trees without a .git directory (the refresh test copies the package).
function gitHead() {
  if (process.env.NSP_SOURCE_REVISION) return process.env.NSP_SOURCE_REVISION;
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: PACKAGE_DIR, encoding: 'utf8' }).trim();
}

function toolchain() {
  return {
    node: process.version,
    rollup: require('rollup/package.json').version,
    rollupPluginPeggy: require('rollup-plugin-peggy/package.json').version,
    peggy: require('peggy/package.json').version,
  };
}

// Fragments reached through @import from mysql.pegjs. These are the grammar files the build inlines.
function collectImports(source, found) {
  for (const match of source.matchAll(IMPORT_LINE)) {
    const fragment = match[2];
    if (found.has(fragment)) continue;
    found.add(fragment);
    collectImports(readFileSync(path.join(PEGJS_DIR, fragment), 'utf8'), found);
  }
}

function grammarProvenance() {
  const source = readFileSync(path.join(PEGJS_DIR, GRAMMAR_ENTRY), 'utf8');
  const found = new Set([GRAMMAR_ENTRY]);
  collectImports(source, found);
  const inputs = [...found].sort().map((file) => ({
    path: `pegjs/${file}`,
    sha256: sha256File(path.join(PEGJS_DIR, file)),
  }));
  return {
    entry: `pegjs/${GRAMMAR_ENTRY}`,
    expandedSha256: sha256(Buffer.from(renderGrammar(source), 'utf8')),
    inputs,
    inputsSha256: sha256(Buffer.from(JSON.stringify(inputs), 'utf8')),
  };
}

function describeGrammarChange(oldInputs, newInputs) {
  const before = new Map(oldInputs.map((f) => [f.path, f.sha256]));
  const after = new Map(newInputs.map((f) => [f.path, f.sha256]));
  const changed = newInputs.filter((f) => before.has(f.path) && before.get(f.path) !== f.sha256).map((f) => f.path);
  const added = newInputs.filter((f) => !before.has(f.path)).map((f) => f.path);
  const removed = oldInputs.filter((f) => !after.has(f.path)).map((f) => f.path);
  return `changed [${changed.join(', ')}], added [${added.join(', ')}], removed [${removed.join(', ')}]`;
}

export function currentManifest() {
  const manifest = buildCorpusManifest();
  const frozen = readFrozenIdentity();
  if (frozen.identitySha256 !== manifest.identitySha256) {
    fail(
      `workload corpus does not match ${rel(FROZEN_IDENTITY_PATH)} (frozen ${frozen.identitySha256}, ` +
        `current ${manifest.identitySha256}). Run node bench/manifest.mjs verify.`
    );
  }
  return manifest;
}

// Sweeps every workload input through one reused parser of the given bundle.
async function sweep(bundlePath, manifest, outPath) {
  const { Parser } = await import(pathToFileURL(bundlePath).href);
  const counts = sweepToFile({
    parser: new Parser(),
    inputs: manifest.inputs,
    outPath,
    header: {
      manifestIdentitySha256: manifest.identitySha256,
      inputCalls: manifest.inputs.length,
      bundle: { file: BUNDLE_FILE, sha256: sha256File(bundlePath) },
    },
  });
  if (counts.calls !== manifest.inputs.length || counts.ok + counts.error !== counts.calls) {
    fail(`oracle sweep recorded ${counts.calls} of ${manifest.inputs.length} inputs`);
  }
  return { counts, plain: readFileSync(outPath) };
}

// Header line and outcome lines of an uncompressed oracle. `body` is the bytes after the header line.
function splitOracle(plain) {
  const newline = plain.indexOf(0x0a);
  if (newline < 0) fail('oracle file has no header line');
  const header = JSON.parse(plain.subarray(0, newline).toString('utf8'));
  const body = plain.subarray(newline + 1);
  const lines = body.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return { header, body, lines };
}

function bundleCheck() {
  const result = spawnSync(
    process.execPath,
    [
      path.join(BENCH_DIR, 'peggy-build-check.mjs'),
      path.join(PEGGY_BUILD_DIR, 'mysql.js'),
      path.join(PEGGY_BUILD_DIR, 'mysql.js.map'),
    ],
    { encoding: 'utf8', timeout: 60000 }
  );
  const output = `${result.stdout}${result.stderr}`.trim();
  const problems = output.split('\n').filter((line) => line.startsWith('FAIL:')).map((line) => line.slice(5).trim());
  return { ok: result.status === 0, output, problems };
}

// The ESM bundle is what gets installed, so it is checked at the point of staging, not only the CommonJS build.
// The scan is the same one bundleCheck runs. The ESM map must also describe the same Peggy-only modules as the
// CommonJS map from the same build, and the bundle must point at that map.
export function esmProblems({ bundle: stagedBundle, mapPath, cjsMapPath }) {
  const problems = [];
  const scan = spawnSync(process.execPath, [path.join(BENCH_DIR, 'peggy-build-check.mjs'), stagedBundle, mapPath], {
    encoding: 'utf8',
    timeout: 60000,
  });
  if (scan.status !== 0) {
    const failures = `${scan.stdout}${scan.stderr}`.split('\n').filter((line) => line.startsWith('FAIL:'));
    problems.push(`staged ${BUNDLE_FILE} fails the fast-parser scan (${failures.join('; ') || `exit ${scan.status}`})`);
  }
  const text = readFileSync(stagedBundle, 'utf8');
  if (!/\n\/\/# sourceMappingURL=mysql\.mjs\.map\s*$/.test(text)) {
    problems.push(`staged ${BUNDLE_FILE} does not end with sourceMappingURL=mysql.mjs.map`);
  }
  const cjsMap = readJson(cjsMapPath);
  const esmMap = readJson(mapPath);
  if (esmMap.file !== BUNDLE_FILE) problems.push(`ESM map names file ${esmMap.file}, expected ${BUNDLE_FILE}`);
  if (JSON.stringify(esmMap.sources) !== JSON.stringify(cjsMap.sources)) {
    problems.push(`ESM map lists ${esmMap.sources?.length} sources, the CommonJS map lists ${cjsMap.sources?.length}`);
  }
  if (JSON.stringify(esmMap.sourcesContent) !== JSON.stringify(cjsMap.sourcesContent)) {
    problems.push('ESM map sourcesContent differs from the CommonJS map');
  }
  return { ok: problems.length === 0, problems, mapSha256: sha256File(mapPath) };
}

function esmCheck(stagedBundle) {
  return esmProblems({
    bundle: stagedBundle,
    mapPath: path.join(PEGGY_BUILD_DIR, 'mysql.mjs.map'),
    cjsMapPath: path.join(PEGGY_BUILD_DIR, 'mysql.js.map'),
  });
}

// Combines the CommonJS scan with the ESM check on the staged artifact. Both must pass.
function stagedCheck(staged) {
  const cjs = bundleCheck();
  const problems = [];
  if (!cjs.ok) problems.push('CommonJS peggy bundle fails the fast-parser scan (see the peggy-build-check output)');
  problems.push(...staged.esm.problems);
  return { ok: cjs.ok && staged.esm.ok, problems };
}

function buildIdentity({ bundleBytes, plain, gz, manifest, counts, fixture }) {
  const { body } = splitOracle(plain);
  return {
    schema: REFERENCE_SCHEMA,
    sourceRevision: gitHead(),
    bundle: { file: BUNDLE_FILE, sha256: sha256(bundleBytes), bytes: bundleBytes.length },
    oracle: {
      file: ORACLE_FILE,
      schema: ORACLE_SCHEMA,
      compression: 'gzip level 9 (zlib, header mtime 0)',
      gzipSha256: sha256(gz),
      gzipBytes: gz.length,
      sha256: sha256(plain),
      bodySha256: sha256(body),
      bytes: plain.length,
      lines: counts.calls,
    },
    counts: {
      files: manifest.totals.files,
      cases: counts.calls,
      success: counts.ok,
      rejections: counts.error,
      statements: counts.statements,
      distinctSql: manifest.totals.distinctSql,
      totalUtf8Bytes: manifest.totals.totalUtf8Bytes,
    },
    manifest: { file: rel(FROZEN_IDENTITY_PATH), identitySha256: manifest.identitySha256 },
    fixtures: {
      file: rel(FIXTURE_FILE),
      identitySha256: fixture.identitySha256,
      referenceFile: 'bench/reference/mysql.mjs',
      referenceSha256: fixture.referenceSha256,
      calls: fixture.totals.calls,
    },
    grammar: grammarProvenance(),
    toolchain: toolchain(),
  };
}

// Stages the four files in STAGING_DIR. The staged fixture manifest is built against the staged bundle.
async function stage(manifest) {
  if (!existsSync(PEGGY_BUNDLE)) {
    fail(`${rel(PEGGY_BUNDLE)} is missing. Run npm run build:mysql:peggy first.`);
  }
  mkdirSync(STAGING_DIR, { recursive: true });
  const files = {
    bundle: path.join(STAGING_DIR, BUNDLE_FILE),
    oracle: path.join(STAGING_DIR, ORACLE_FILE),
    fixtures: path.join(STAGING_DIR, 'fixture-manifest.json'),
    identity: path.join(STAGING_DIR, IDENTITY_FILE),
  };
  // Checked before the sweep, so a bad ESM artifact is refused without spending time on outcomes.
  const source = esmCheck(PEGGY_BUNDLE);
  if (!source.ok) fail(`${rel(PEGGY_BUNDLE)} is not a Peggy-only ESM bundle: ${source.problems.join('; ')}. Nothing was changed.`);
  copyFileSync(PEGGY_BUNDLE, files.bundle);
  if (sha256File(files.bundle) !== sha256File(PEGGY_BUNDLE)) {
    fail(`staged ${BUNDLE_FILE} bytes differ from ${rel(PEGGY_BUNDLE)} after the copy. Nothing was changed.`);
  }
  const esm = esmCheck(files.bundle);
  if (!esm.ok) fail(`staged ${BUNDLE_FILE} is not a Peggy-only ESM bundle: ${esm.problems.join('; ')}. Nothing was changed.`);
  const { counts, plain } = await sweep(files.bundle, manifest, path.join(STAGING_DIR, 'oracle.jsonl'));
  const gz = gzipSync(plain, { level: 9 });
  writeFileSync(files.oracle, gz);
  const fixture = await buildFixtureManifest({ referenceBundle: files.bundle });
  writeFileSync(files.fixtures, `${JSON.stringify(fixtureManifestBody(fixture), null, 2)}\n`);
  const identity = buildIdentity({ bundleBytes: readFileSync(files.bundle), plain, gz, manifest, counts, fixture });
  writeFileSync(files.identity, identityText(identity));
  return { identity, plain, fixture, files, esm };
}

// Reports which of the four installed files exist. 'none' is a first install, 'all' is a complete reference, and
// 'partial' is any other subset. A partial set has no trustworthy baseline, so write and preview refuse it.
export function installState({ dir, fixturePath }) {
  const files = [
    [BUNDLE_FILE, path.join(dir, BUNDLE_FILE)],
    [ORACLE_FILE, path.join(dir, ORACLE_FILE)],
    ['fixture manifest', fixturePath],
    [IDENTITY_FILE, path.join(dir, IDENTITY_FILE)],
  ];
  const present = files.filter(([, file]) => existsSync(file)).map(([label]) => label);
  const missing = files.filter(([, file]) => !existsSync(file)).map(([, file]) => rel(file));
  let state = 'partial';
  if (present.length === 0) state = 'none';
  else if (missing.length === 0) state = 'all';
  return { state, present, missing };
}

function partialMessage(install) {
  return (
    `the installed reference in ${rel(INSTALL_DIR)} is partial (missing ${install.missing.join(', ')}; ` +
    `present ${install.present.join(', ')}). Restore the missing files, or remove the remaining ones to start a ` +
    'first install.'
  );
}

// Refuses a partial installed set before anything is staged or written.
function requireWholeInstall() {
  const install = installState({ dir: INSTALL_DIR, fixturePath: FIXTURE_FILE });
  if (install.state === 'partial') fail(`${partialMessage(install)} Nothing was changed.`);
  return install;
}

// Reads the installed set. Returns null for a first install (no installed files). Refuses a partial set.
function readInstalled(install) {
  if (install.state === 'none') return null;
  return {
    identity: readJson(path.join(INSTALL_DIR, IDENTITY_FILE)),
    plain: gunzipSync(readFileSync(path.join(INSTALL_DIR, ORACLE_FILE))),
    fixture: readJson(FIXTURE_FILE),
  };
}

// Compares fixture inputs and expectations of a tracked fixture manifest with a fresh one.
// Input drift (SQL text, occurrence or order) does not depend on the bundle. Expectation drift does.
function fixtureDrift(tracked, fresh) {
  const inputs = [];
  const expectations = [];
  const trackedEntries = tracked.entries ?? [];
  const trackedById = new Map(trackedEntries.map((e) => [e.id, e]));
  const freshIds = new Set(fresh.entries.map((e) => e.id));
  fresh.entries.forEach((entry, i) => {
    const before = trackedById.get(entry.id);
    if (!before) {
      inputs.push(`added ${entry.id}`);
    } else if (before.sha256 !== entry.sha256 || before.utf8Bytes !== entry.utf8Bytes || before.occurrence !== entry.occurrence) {
      inputs.push(`changed ${entry.id}`);
    } else if (before.expected !== entry.expected) {
      expectations.push({ id: entry.id, sql: fresh.inputs[i].sql, from: before.expected, to: entry.expected });
    }
  });
  for (const entry of trackedEntries) {
    if (!freshIds.has(entry.id)) inputs.push(`removed ${entry.id}`);
  }
  if (inputs.length === 0 && trackedEntries.map((e) => e.id).join('\n') !== fresh.entries.map((e) => e.id).join('\n')) {
    inputs.push('entry order changed');
  }
  return { inputs, expectations };
}

// Compares installed and staged oracle lines by workload ID. Returns the changed IDs with the first
// differing field. A changed ID sequence is reported as sequenceProblem and no outcomes are compared.
function reviewOutcomes(installedPlain, stagedPlain, manifest) {
  const before = splitOracle(installedPlain);
  const after = splitOracle(stagedPlain);
  const sqlById = new Map(manifest.inputs.map(({ id, sql }) => [id, sql]));
  const review = { installedCases: before.lines.length, stagedCases: after.lines.length, sequenceProblem: null, identical: 0, changes: [] };
  if (before.lines.length !== after.lines.length) {
    review.sequenceProblem = `installed has ${fmt(before.lines.length)} outcomes, staged has ${fmt(after.lines.length)}`;
    return review;
  }
  for (let i = 0; i < before.lines.length; i += 1) {
    const oldLine = before.lines[i];
    const newLine = after.lines[i];
    if (oldLine === newLine) {
      review.identical += 1;
      continue;
    }
    const a = JSON.parse(oldLine);
    const b = JSON.parse(newLine);
    if (a.id !== b.id) {
      review.sequenceProblem = `index ${i}: installed ${a.id}, staged ${b.id}`;
      return review;
    }
    const diffs = diffValues(decodeOutcome(a), decodeOutcome(b));
    const first = diffs[0] ?? { path: '(key order only)', baseline: '', candidate: '' };
    review.changes.push({
      id: a.id,
      sql: sqlById.get(a.id) ?? '',
      path: first.path,
      installed: first.baseline,
      staged: first.candidate,
      differingFields: diffs.length,
    });
  }
  return review;
}

function printCommittedDiff(installed, staged) {
  const old = installed.identity;
  const rows = [
    ['bundle sha256', old.bundle.sha256, staged.bundle.sha256],
    ['oracle gzip sha256', old.oracle.gzipSha256, staged.oracle.gzipSha256],
    ['cases', old.counts.cases, staged.counts.cases],
    ['success', old.counts.success, staged.counts.success],
    ['rejections', old.counts.rejections, staged.counts.rejections],
    ['manifest identity', old.manifest.identitySha256, staged.manifest.identitySha256],
    ['fixture identity', old.fixtures.identitySha256, staged.fixtures.identitySha256],
    ['grammar expanded sha256', old.grammar?.expandedSha256, staged.grammar.expandedSha256],
    ['toolchain', JSON.stringify(old.toolchain), JSON.stringify(staged.toolchain)],
  ];
  console.log(`\n${rel(INSTALL_DIR)} compared with staged`);
  for (const [label, before, after] of rows) {
    console.log(`  ${label.padEnd(24)} ${before === after ? 'same' : `CHANGED ${before} -> ${after}`}`);
  }
}

function printChanges(review, drift) {
  console.log(`\noutcomes by workload ID, installed ${fmt(review.installedCases)}, staged ${fmt(review.stagedCases)}`);
  if (review.sequenceProblem) {
    console.log(`  ID sequence MISMATCH: ${review.sequenceProblem}`);
  } else {
    console.log(`  ID sequence: identical. Identical outcome lines ${fmt(review.identical)}, changed ${fmt(review.changes.length)}`);
  }
  for (const change of review.changes.slice(0, LIST_LIMIT)) {
    console.log(`  ${change.id}: ${truncate(change.sql)}`);
    console.log(`    first field ${change.path}: installed ${change.installed}, staged ${change.staged} (${change.differingFields} field(s) differ)`);
  }
  if (review.changes.length > LIST_LIMIT) console.log(`  ... ${fmt(review.changes.length - LIST_LIMIT)} more not listed`);
  console.log(`\nfixture inputs changed: ${fmt(drift.inputs.length)}`);
  for (const item of drift.inputs.slice(0, LIST_LIMIT)) console.log(`  ${item}`);
  console.log(`fixture expectations changed: ${fmt(drift.expectations.length)}`);
  for (const item of drift.expectations.slice(0, LIST_LIMIT)) {
    console.log(`  ${item.id}: ${truncate(item.sql)}  installed ${item.from}, staged ${item.to}`);
  }
}

// Decides what write must refuse. `hard` blocks regardless of flags. `changes` need --accept-changes.
function assessStaged({ check, installed, staged, manifest }) {
  const hard = [];
  const changes = [];
  if (!check.ok) hard.push(`bundle check failed: ${check.problems.join('; ')}`);
  let review = null;
  let drift = { inputs: [], expectations: [] };
  if (installed) {
    if (installed.identity.manifest.identitySha256 !== manifest.identitySha256) {
      hard.push('the workload corpus changed since the installed reference; a workload refresh is a separate review');
    }
    review = reviewOutcomes(installed.plain, staged.plain, manifest);
    if (review.sequenceProblem) {
      hard.push(`workload ID sequence differs from the installed oracle (${review.sequenceProblem})`);
    } else if (review.changes.length > 0) {
      changes.push(`${fmt(review.changes.length)} outcome change(s)`);
    }
    drift = fixtureDrift(installed.fixture, staged.fixture);
    if (drift.inputs.length > 0) changes.push(`${fmt(drift.inputs.length)} fixture input change(s)`);
    if (drift.expectations.length > 0) changes.push(`${fmt(drift.expectations.length)} fixture expectation change(s)`);
  }
  return { hard, changes, review, drift };
}

// Validates one set of four files against each other and the current workload. Throws CheckError on any mismatch.
// `dir` holds the bundle, oracle and identity. `fixturePath` is the fixture manifest for that set.
export async function validateSet({ dir, fixturePath, manifest }) {
  const identityPath = path.join(dir, IDENTITY_FILE);
  if (!existsSync(identityPath)) {
    fail(`${rel(identityPath)} is missing. Create the reference with npm run reference:preview, then npm run reference:write.`);
  }
  const identity = readJson(identityPath);
  if (identity.schema !== REFERENCE_SCHEMA) fail(`${rel(identityPath)} has schema ${identity.schema}, expected ${REFERENCE_SCHEMA}.`);
  if (identity.manifest.identitySha256 !== manifest.identitySha256) {
    fail(
      `${rel(identityPath)} names workload identity ${identity.manifest.identitySha256}, but the current corpus is ` +
        `${manifest.identitySha256}. The workload changed; refresh the reference.`
    );
  }

  const bundlePath = path.join(dir, BUNDLE_FILE);
  if (!existsSync(bundlePath)) fail(`${rel(bundlePath)} is missing.`);
  const bundleBytes = readFileSync(bundlePath);
  const bundleSha = sha256(bundleBytes);
  if (bundleSha !== identity.bundle.sha256 || bundleBytes.length !== identity.bundle.bytes) {
    fail(
      `${rel(bundlePath)} has sha256 ${bundleSha} (${bundleBytes.length} bytes), but ${IDENTITY_FILE} says ` +
        `${identity.bundle.sha256} (${identity.bundle.bytes} bytes). The bundle or the identity is stale.`
    );
  }

  const gzPath = path.join(dir, ORACLE_FILE);
  if (!existsSync(gzPath)) fail(`${rel(gzPath)} is missing.`);
  const gz = readFileSync(gzPath);
  if (sha256(gz) !== identity.oracle.gzipSha256) {
    fail(
      `${rel(gzPath)} has gzip sha256 ${sha256(gz)}, but ${IDENTITY_FILE} says ${identity.oracle.gzipSha256}. ` +
        'The oracle changed without a matching identity update, or the file is stale.'
    );
  }
  const plain = gunzipSync(gz);
  if (sha256(plain) !== identity.oracle.sha256) {
    fail(`${rel(gzPath)} decompresses to sha256 ${sha256(plain)}, but ${IDENTITY_FILE} says ${identity.oracle.sha256}.`);
  }
  const { header, body, lines } = splitOracle(plain);
  if (sha256(body) !== identity.oracle.bodySha256) {
    fail(`${rel(gzPath)} outcome body sha256 ${sha256(body)} does not match ${IDENTITY_FILE} (${identity.oracle.bodySha256}).`);
  }
  if (header.schema !== ORACLE_SCHEMA) fail(`${rel(gzPath)} header schema is ${header.schema}, expected ${ORACLE_SCHEMA}.`);
  if (header.manifestIdentitySha256 !== manifest.identitySha256) {
    fail(`${rel(gzPath)} header names workload identity ${header.manifestIdentitySha256}, current is ${manifest.identitySha256}.`);
  }
  if (lines.length !== identity.counts.cases || lines.length !== manifest.inputs.length) {
    fail(
      `${rel(gzPath)} has ${fmt(lines.length)} outcome lines; ${IDENTITY_FILE} says ${fmt(identity.counts.cases)} and the workload has ${fmt(manifest.inputs.length)}.`
    );
  }
  let success = 0;
  let nestedOffenders = 0;
  let firstOffender = null;
  for (let i = 0; i < lines.length; i += 1) {
    const outcome = JSON.parse(lines[i]);
    if (outcome.id !== manifest.inputs[i].id) {
      fail(
        `${rel(gzPath)} line ${i + 1} has ID ${outcome.id} where the workload order has ${manifest.inputs[i].id}. ` +
          'IDs were reordered, dropped or added.'
      );
    }
    if (outcome.ok) {
      success += 1;
      const found = nestedListOffenders(decodeValue(outcome.result));
      nestedOffenders += found.length;
      if (found.length > 0 && firstOffender === null) firstOffender = { id: outcome.id, path: found[0] };
    }
  }
  if (firstOffender !== null) {
    fail(
      `${rel(gzPath)} has ${fmt(nestedOffenders)} nested select node(s) carrying tableList or columnList. ` +
        `The first is ${firstOffender.id} at ${firstOffender.path} (JSON path from the outcome result). ` +
        'Only the top-level statement may carry these keys; nested query wrappers must not.'
    );
  }
  if (success !== identity.counts.success || lines.length - success !== identity.counts.rejections) {
    fail(
      `outcome counts are success ${fmt(success)}, rejections ${fmt(lines.length - success)}; ${IDENTITY_FILE} says ` +
        `${fmt(identity.counts.success)} and ${fmt(identity.counts.rejections)}.`
    );
  }
  if (identity.counts.distinctSql !== manifest.totals.distinctSql) {
    fail(`${IDENTITY_FILE} says ${identity.counts.distinctSql} distinct SQL, the workload has ${manifest.totals.distinctSql}.`);
  }

  if (!existsSync(fixturePath)) fail(`${rel(fixturePath)} is missing.`);
  const tracked = readJson(fixturePath);
  if (tracked.schema !== FIXTURE_SCHEMA) fail(`${rel(fixturePath)} has schema ${tracked.schema}, expected ${FIXTURE_SCHEMA}.`);
  // Input drift is checked first. It names fixture SQL that changed, whatever the bundle is.
  const fresh = await buildFixtureManifest({ referenceBundle: bundlePath });
  const drift = fixtureDrift(tracked, fresh);
  if (drift.inputs.length > 0) {
    fail(
      `fixture inputs differ from ${rel(fixturePath)} (${drift.inputs.slice(0, 5).join(', ')}). ` +
        'Review the fixture change, then refresh the reference.'
    );
  }
  if (drift.expectations.length > 0) {
    const first = drift.expectations[0];
    fail(
      `${fmt(drift.expectations.length)} fixture expectation(s) differ from the bundle in ${rel(dir)}; ` +
        `first is ${first.id} (installed ${first.from}, bundle ${first.to}).`
    );
  }
  if (tracked.reference?.sha256 !== bundleSha) {
    fail(`${rel(fixturePath)} binds reference ${tracked.reference?.sha256}, but ${rel(bundlePath)} is ${bundleSha}.`);
  }
  if (identity.fixtures.referenceSha256 !== bundleSha) {
    fail(`${IDENTITY_FILE} records fixture reference ${identity.fixtures.referenceSha256}, but the bundle is ${bundleSha}.`);
  }
  if (identity.fixtures.identitySha256 !== tracked.identitySha256 || fresh.identitySha256 !== tracked.identitySha256) {
    fail(
      `${IDENTITY_FILE} names fixture identity ${identity.fixtures.identitySha256}, ${rel(fixturePath)} is ` +
        `${tracked.identitySha256}, and the fixtures give ${fresh.identitySha256}. Refresh the reference.`
    );
  }
  return { identity, bundleSha, cases: lines.length, success, fixtureIdentity: tracked.identitySha256 };
}

// Validates the staged set and turns a validation failure into a refusal for preview to print.
async function stagedValidationMessage(staged, manifest) {
  try {
    await validateSet({ dir: STAGING_DIR, fixturePath: staged.files.fixtures, manifest });
    return null;
  } catch (err) {
    if (err instanceof CheckError) return err.message;
    throw err;
  }
}

async function preview() {
  const manifest = currentManifest();
  const install = requireWholeInstall();
  const staged = await stage(manifest);
  const check = stagedCheck(staged);
  const { identity } = staged;
  console.log(`staged in ${rel(STAGING_DIR)}`);
  console.log(`  bundle sha256        ${identity.bundle.sha256}  (${identity.bundle.bytes} bytes)`);
  console.log(`  oracle gzip sha256   ${identity.oracle.gzipSha256}  (${identity.oracle.gzipBytes} bytes)`);
  console.log(`  fixture identity     ${identity.fixtures.identitySha256} (reference ${identity.fixtures.referenceSha256})`);
  console.log(`  cases ${fmt(identity.counts.cases)}, success ${fmt(identity.counts.success)}, rejections ${fmt(identity.counts.rejections)}`);
  console.log(`  bundle check: ${check.ok ? 'OK' : `FAIL (${check.problems.join('; ')})`}`);
  console.log(`  ESM artifact and map: ${staged.esm.ok ? 'OK' : `FAIL (${staged.esm.problems.join('; ')})`} (map sha256 ${staged.esm.mapSha256})`);
  const stagedProblem = await stagedValidationMessage(staged, manifest);
  console.log(`  staged set validates: ${stagedProblem === null ? 'yes' : `NO (${stagedProblem})`}`);

  const installed = readInstalled(install);
  if (!installed) {
    console.log(`\nno complete installed reference in ${rel(INSTALL_DIR)} and ${rel(FIXTURE_FILE)}; nothing to compare`);
  } else {
    printCommittedDiff(installed, identity);
  }
  const gate = assessStaged({ check, installed, staged, manifest });
  if (gate.review) printChanges(gate.review, gate.drift);

  const blockers = [...gate.hard];
  if (stagedProblem !== null) blockers.push(`staged set does not validate: ${stagedProblem}`);
  if (blockers.length > 0) {
    console.log(`\nwrite would be refused: ${blockers.join('; ')}`);
  } else if (gate.changes.length > 0) {
    console.log(`\nwrite needs --accept-changes after review: ${gate.changes.join(', ')}`);
  } else {
    console.log('\nwrite would be allowed (no outcome or fixture changes)');
  }
  return 0;
}

// Copies each new file to a temporary name and renames it over the target. Returns a rollback that restores
// the files that existed before, or removes the ones that did not.
function installSet(stagedFiles) {
  const targets = [
    { from: stagedFiles.bundle, to: path.join(INSTALL_DIR, BUNDLE_FILE) },
    { from: stagedFiles.oracle, to: path.join(INSTALL_DIR, ORACLE_FILE) },
    { from: stagedFiles.fixtures, to: FIXTURE_FILE },
    // The identity is installed last, so an interrupted write leaves a mismatch that verify reports.
    { from: stagedFiles.identity, to: path.join(INSTALL_DIR, IDENTITY_FILE) },
  ];
  const backupDir = path.join(STAGING_DIR, 'previous');
  rmSync(backupDir, { recursive: true, force: true });
  mkdirSync(backupDir, { recursive: true });
  mkdirSync(INSTALL_DIR, { recursive: true });
  const prior = targets.map(({ to }, i) => {
    const existed = existsSync(to);
    const backup = path.join(backupDir, String(i));
    if (existed) copyFileSync(to, backup);
    return { to, existed, backup };
  });
  const rollback = () => {
    for (const { to, existed, backup } of [...prior].reverse()) {
      if (existed) copyFileSync(backup, to);
      else rmSync(to, { force: true });
    }
  };
  // NSP_REFERENCE_TEST_FAIL_INSTALL_AFTER is test-only. It names a target basename and makes the install throw
  // right after that target is renamed, so the rollback can be tested. Unset in normal use.
  const failAfter = process.env.NSP_REFERENCE_TEST_FAIL_INSTALL_AFTER;
  try {
    for (const { from, to } of targets) {
      const tmp = `${to}.tmp`;
      copyFileSync(from, tmp);
      renameSync(tmp, to);
      if (failAfter && path.basename(to) === failAfter) {
        throw new Error(`injected failure after ${failAfter} (NSP_REFERENCE_TEST_FAIL_INSTALL_AFTER)`);
      }
    }
  } catch (err) {
    for (const { to } of targets) rmSync(`${to}.tmp`, { force: true });
    try {
      rollback();
    } catch (restoreErr) {
      fail(`install failed (${err.message}) and restoring the previous set failed (${restoreErr.message}). Repair ${rel(INSTALL_DIR)} before use.`);
    }
    fail(`install failed (${err.message}). The previous set was restored.`);
  }
  return rollback;
}

async function write({ acceptChanges }) {
  const manifest = currentManifest();
  const install = requireWholeInstall();
  const staged = await stage(manifest);
  const check = stagedCheck(staged);
  const installed = readInstalled(install);
  const gate = assessStaged({ check, installed, staged, manifest });
  if (gate.hard.length > 0) fail(`not writing ${rel(INSTALL_DIR)}: ${gate.hard.join('; ')}. Nothing was changed.`);
  if (gate.changes.length > 0 && !acceptChanges) {
    fail(
      `not writing ${rel(INSTALL_DIR)}: ${gate.changes.join(', ')}. Review them with npm run reference:preview, ` +
        'then rerun with --accept-changes. Nothing was changed.'
    );
  }
  try {
    await validateSet({ dir: STAGING_DIR, fixturePath: staged.files.fixtures, manifest });
  } catch (err) {
    if (err instanceof CheckError) fail(`not writing ${rel(INSTALL_DIR)}: the staged set is invalid (${err.message}). Nothing was changed.`);
    throw err;
  }
  const rollback = installSet(staged.files);
  try {
    await validateSet({ dir: INSTALL_DIR, fixturePath: FIXTURE_FILE, manifest });
  } catch (err) {
    rollback();
    if (err instanceof CheckError) fail(`installed set failed validation (${err.message}). The previous set was restored.`);
    throw err;
  }
  for (const [label, file] of [
    [BUNDLE_FILE, path.join(INSTALL_DIR, BUNDLE_FILE)],
    [ORACLE_FILE, path.join(INSTALL_DIR, ORACLE_FILE)],
    ['fixture manifest', FIXTURE_FILE],
    [IDENTITY_FILE, path.join(INSTALL_DIR, IDENTITY_FILE)],
  ]) {
    console.log(`wrote ${rel(file)} (${label})  sha256 ${sha256File(file)}  ${readFileSync(file).length} bytes`);
  }
  console.log(`cases ${fmt(staged.identity.counts.cases)}, success ${fmt(staged.identity.counts.success)}, rejections ${fmt(staged.identity.counts.rejections)}`);
  if (gate.changes.length > 0) console.log(`accepted changes: ${gate.changes.join(', ')}`);
  return 0;
}

function rebuildPeggyBundle() {
  const rollupBin = path.join(path.dirname(require.resolve('rollup/package.json')), 'dist', 'bin', 'rollup');
  const result = spawnSync(process.execPath, [rollupBin, '-c', PEGGY_CONFIG], {
    cwd: PACKAGE_DIR,
    encoding: 'utf8',
    timeout: ROLLUP_TIMEOUT_MS,
  });
  if (result.error) fail(`rollup did not run: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`rollup failed (exit ${result.status}): ${`${result.stdout}${result.stderr}`.trim().slice(-2000)}`);
  }
}

async function verifyGrammar(identity, manifest, prebuiltBundle) {
  const provenance = grammarProvenance();
  if (provenance.expandedSha256 !== identity.grammar.expandedSha256 || provenance.inputsSha256 !== identity.grammar.inputsSha256) {
    fail(
      `grammar sources differ from the reference: ${describeGrammarChange(identity.grammar.inputs, provenance.inputs)}. ` +
        'Review the grammar change, then refresh the reference.'
    );
  }
  let bundlePath = PEGGY_BUNDLE;
  if (prebuiltBundle) {
    if (!existsSync(prebuiltBundle)) fail(`prebuilt Peggy bundle ${rel(prebuiltBundle)} is missing.`);
    bundlePath = prebuiltBundle;
  } else {
    rebuildPeggyBundle();
  }
  const rebuiltSha = sha256File(bundlePath);
  // Identical bytes produce identical outcomes, so a matching hash needs no second sweep.
  if (rebuiltSha === identity.bundle.sha256) return { rebuiltSha, provenance, swept: false };
  mkdirSync(STAGING_DIR, { recursive: true });
  const { plain } = await sweep(bundlePath, manifest, path.join(STAGING_DIR, 'verify-oracle.jsonl'));
  const outcomesMatch = sha256(splitOracle(plain).body) === identity.oracle.bodySha256;
  const toolchainNote = `reference toolchain ${JSON.stringify(identity.toolchain)}, current ${JSON.stringify(toolchain())}`;
  if (!outcomesMatch) {
    fail(
      `bundle hash and outcomes both differ from the reference: rebuilt ${rebuiltSha}, identity ${identity.bundle.sha256}. ` +
        `Grammar sources match the reference, so the reference oracle may be stale or edited (${toolchainNote}).`
    );
  }
  fail(
    `only the bundle hash differs: rebuilt ${rebuiltSha}, identity ${identity.bundle.sha256}. ` +
      `Grammar sources match, and the rebuilt bundle's outcomes match the reference. ` +
      `Bundle bytes depend on the same toolchain (${toolchainNote}).`
  );
}

// Cheap check of the four installed files without decompressing the oracle. Compares byte hashes
// and the bindings between files. It skips the corpus rebuild, the outcome body, the ID and order
// checks, the nested-list scan and the fixture expectation sweep. Run full verify for those.
export function quickValidateSet({ dir, fixturePath }) {
  const identityPath = path.join(dir, IDENTITY_FILE);
  if (!existsSync(identityPath)) {
    fail(`${rel(identityPath)} is missing. Create the reference with npm run reference:preview, then npm run reference:write.`);
  }
  const identity = readJson(identityPath);
  if (identity.schema !== REFERENCE_SCHEMA) fail(`${rel(identityPath)} has schema ${identity.schema}, expected ${REFERENCE_SCHEMA}.`);
  const frozen = readFrozenIdentity();
  if (identity.manifest.identitySha256 !== frozen.identitySha256) {
    fail(
      `${rel(identityPath)} names workload identity ${identity.manifest.identitySha256}, but ${rel(FROZEN_IDENTITY_PATH)} ` +
        `freezes ${frozen.identitySha256}. The workload changed; refresh the reference.`
    );
  }

  const bundlePath = path.join(dir, BUNDLE_FILE);
  if (!existsSync(bundlePath)) fail(`${rel(bundlePath)} is missing.`);
  const bundleBytes = readFileSync(bundlePath);
  const bundleSha = sha256(bundleBytes);
  if (bundleSha !== identity.bundle.sha256 || bundleBytes.length !== identity.bundle.bytes) {
    fail(
      `${rel(bundlePath)} has sha256 ${bundleSha} (${bundleBytes.length} bytes), but ${IDENTITY_FILE} says ` +
        `${identity.bundle.sha256} (${identity.bundle.bytes} bytes). The bundle or the identity is stale.`
    );
  }

  const gzPath = path.join(dir, ORACLE_FILE);
  if (!existsSync(gzPath)) fail(`${rel(gzPath)} is missing.`);
  const gzSha = sha256File(gzPath);
  if (gzSha !== identity.oracle.gzipSha256) {
    fail(
      `${rel(gzPath)} has gzip sha256 ${gzSha}, but ${IDENTITY_FILE} says ${identity.oracle.gzipSha256}. ` +
        'The oracle changed without a matching identity update, or the file is stale.'
    );
  }

  if (!existsSync(fixturePath)) fail(`${rel(fixturePath)} is missing.`);
  const tracked = readJson(fixturePath);
  if (tracked.schema !== FIXTURE_SCHEMA) fail(`${rel(fixturePath)} has schema ${tracked.schema}, expected ${FIXTURE_SCHEMA}.`);
  if (tracked.reference?.sha256 !== bundleSha) {
    fail(`${rel(fixturePath)} binds reference ${tracked.reference?.sha256}, but ${rel(bundlePath)} is ${bundleSha}.`);
  }
  if (identity.fixtures.referenceSha256 !== bundleSha) {
    fail(`${IDENTITY_FILE} records fixture reference ${identity.fixtures.referenceSha256}, but the bundle is ${bundleSha}.`);
  }
  if (identity.fixtures.identitySha256 !== tracked.identitySha256) {
    fail(
      `${IDENTITY_FILE} names fixture identity ${identity.fixtures.identitySha256}, but ${rel(fixturePath)} is ` +
        `${tracked.identitySha256}. Refresh the reference.`
    );
  }
  return { identity, bundleSha, gzSha };
}

async function verifyQuick({ dir }) {
  const { identity, bundleSha, gzSha } = quickValidateSet({ dir, fixturePath: FIXTURE_FILE });
  console.log(`reference OK (quick): ${rel(dir)}`);
  console.log(`  bundle sha256        ${bundleSha}`);
  console.log(`  oracle gzip sha256   ${gzSha}`);
  console.log(`  manifest identity    ${identity.manifest.identitySha256}`);
  console.log(`  fixture identity     ${identity.fixtures.identitySha256}`);
  console.log('  not checked          oracle contents, IDs, nested lists, fixture expectations, grammar (run verify)');
  return 0;
}

async function verify({ dir, grammar, peggyBundle, quick }) {
  if (quick) return verifyQuick({ dir });
  const manifest = currentManifest();
  const { identity, bundleSha, cases, success } = await validateSet({ dir, fixturePath: FIXTURE_FILE, manifest });
  console.log(`reference OK: ${rel(dir)}`);
  console.log(`  bundle sha256        ${bundleSha}`);
  console.log(`  oracle gzip sha256   ${identity.oracle.gzipSha256}`);
  console.log(`  manifest identity    ${manifest.identitySha256}`);
  console.log(`  fixture identity     ${identity.fixtures.identitySha256}`);
  console.log(`  cases ${fmt(cases)}, success ${fmt(success)}, rejections ${fmt(cases - success)}, distinct SQL ${fmt(manifest.totals.distinctSql)}`);
  console.log('  IDs in workload order: yes');
  if (grammar) {
    const { rebuiltSha, provenance, swept } = await verifyGrammar(identity, manifest, peggyBundle);
    console.log(`  grammar expanded     ${provenance.expandedSha256} (${provenance.inputs.length} files, matches)`);
    console.log(`  rebuilt bundle       ${rebuiltSha} (matches)`);
    console.log(
      swept === false
        ? '  rebuilt outcomes     not swept (bundle hash equals the reference, so outcomes are identical)'
        : '  rebuilt outcomes     match the reference body'
    );
  } else {
    console.log('  grammar              not checked (run with --grammar)');
  }
  return 0;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['preview', 'write', 'verify'].includes(command)) {
    throw new Error('usage: node bench/reference.mjs <preview|write|verify> [--dir <path>] [--grammar] [--quick] [--peggy-bundle <path>] [--accept-changes]');
  }
  const opts = { command, dir: INSTALL_DIR, dirGiven: false, grammar: false, peggyBundle: null, acceptChanges: false, quick: false };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--dir' && i + 1 < rest.length) {
      opts.dir = path.resolve(rest[(i += 1)]);
      opts.dirGiven = true;
    } else if (rest[i] === '--grammar') {
      opts.grammar = true;
    } else if (rest[i] === '--peggy-bundle' && i + 1 < rest.length) {
      opts.peggyBundle = path.resolve(rest[(i += 1)]);
    } else if (rest[i] === '--quick') {
      opts.quick = true;
    } else if (rest[i] === '--accept-changes') {
      opts.acceptChanges = true;
    } else {
      throw new Error(`unknown argument: ${rest[i]}`);
    }
  }
  if (command !== 'verify' && (opts.dirGiven || opts.grammar || opts.peggyBundle || opts.quick)) {
    throw new Error('--dir, --grammar, --peggy-bundle and --quick apply to verify only');
  }
  if (command !== 'write' && opts.acceptChanges) throw new Error('--accept-changes applies to write only');
  if (opts.peggyBundle && !opts.grammar) throw new Error('--peggy-bundle needs --grammar');
  if (opts.quick && (opts.grammar || opts.peggyBundle)) throw new Error('--quick does not combine with --grammar or --peggy-bundle');
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.command === 'preview') return preview();
  if (opts.command === 'write') return write(opts);
  return verify(opts);
}

// Importing this module (the refresh test does) must not run the CLI.
const isEntry = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  try {
    process.exitCode = await main();
  } catch (err) {
    if (err instanceof CheckError) {
      console.error(`FAIL: ${err.message}`);
      console.error(`rerun: node bench/reference.mjs ${process.argv.slice(2).join(' ')}`.trimEnd());
      process.exitCode = 1;
    } else {
      console.error(err.message);
      process.exitCode = 2;
    }
  }
}
