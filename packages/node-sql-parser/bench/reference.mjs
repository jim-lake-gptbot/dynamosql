#!/usr/bin/env node
// Reference refresh for the MySQL parser (BENCH_TODO.md section 2, FAST_PARSER.md refresh).
//
// The reference is three tracked files in bench/reference/:
//   mysql.mjs         Peggy-only ESM bundle the outcomes were recorded from
//   oracle.jsonl.gz  raw astify outcome for every workload ID, in manifest order (gzip level 9, mtime 0)
//   identity.json    hashes, counts, workload and fixture identities, grammar and toolchain provenance
//
// Subcommands (run from the package directory):
//   preview  Read-only for tracked files. Builds nothing. Sweeps the staged bundle at
//            bench-results/peggy-build/mysql.mjs into bench-results/reference-staging/, prints totals,
//            the difference from the committed bench/reference/ and the cause review against the old
//            reference bench/baseline/oracle-baseline.jsonl.gz.
//   write    Re-stages the same artifacts. Refuses unless the bundle check passes, the workload and
//            fixture identities match, every old ID is present in the same order, and no changed
//            outcome is unclassified (cause "other"). Then installs the artifacts into bench/reference/.
//   verify   Read-only. Checks bench/reference/ (or --dir <path>) for internal consistency, the current
//            workload identity and the tracked fixture manifest identity.
//            --grammar also rebuilds the Peggy-only bundle, checks grammar provenance and the bundle
//            sha256, and re-sweeps the outcomes. Bundle bytes depend on the same node, rollup and peggy
//            versions, so a different toolchain can fail the bundle hash while outcomes still match.
//
// Exit codes: 0 pass, 1 check failed (the message names the stale or changed item), 2 usage error.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { FROZEN_IDENTITY_PATH, buildCorpusManifest, readFrozenIdentity } from './manifest.mjs';
import { FIXTURE_MANIFEST_PATH, buildFixtureManifest, referenceSha256 } from './fixture-manifest.mjs';
import { ORACLE_SCHEMA, decodeOutcome, decodeValue, diffValues, sweepToFile } from './oracle.mjs';
import { nestedListOffenders } from './compare.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..'));
const REFERENCE_DIR = path.join(BENCH_DIR, 'reference');
const STAGING_DIR = path.join(PACKAGE_DIR, 'bench-results', 'reference-staging');
const PEGGY_BUILD_DIR = path.join(PACKAGE_DIR, 'bench-results', 'peggy-build');
const PEGGY_BUNDLE = path.join(PEGGY_BUILD_DIR, 'mysql.mjs');
const PEGGY_CONFIG = path.join(PACKAGE_DIR, 'rollup.mysql-peggy.config.js');
const PEGJS_DIR = path.join(PACKAGE_DIR, 'pegjs');
const OLD_ORACLE = path.join(BENCH_DIR, 'baseline', 'oracle-baseline.jsonl.gz');
const OLD_IDENTITY = path.join(BENCH_DIR, 'baseline', 'identity.json');

const REFERENCE_SCHEMA = 'node-sql-parser-reference/v1';
const GRAMMAR_ENTRY = 'mysql.pegjs';
const BUNDLE_FILE = 'mysql.mjs';
const ORACLE_FILE = 'oracle.jsonl.gz';
const IDENTITY_FILE = 'identity.json';
// Same rule as scripts/grammar.js, used to find the fragments the build inlines.
const IMPORT_LINE = /^([ \t]*)@import[ \t]+'([^']+)';?[ \t]*$/gm;
// Review causes. "other" must be zero before write is allowed.
const CAUSES = ['nested-list', 'precedence', 'trim', 'ctas-tail', 'union-placement', 'other'];
const NESTED_KEY = /\.(tableList|columnList)$/;
const EXAMPLES = 3;
const SQL_CHARS = 200;
const PATHS_PER_CAUSE = 3;
const ROLLUP_TIMEOUT_MS = 240000;
const SWEEP_TIMEOUT_NOTE = 'oracle sweep';

const require = createRequire(import.meta.url);
const { renderGrammar } = require('../scripts/grammar.js');

// A failed check. The message names the item that is stale or changed.
class CheckError extends Error {}
const fail = (message) => {
  throw new CheckError(message);
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha256File = (file) => sha256(readFileSync(file));
const rel = (file) => path.relative(PACKAGE_DIR, file);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const fmt = (n) => n.toLocaleString('en-US');
const truncate = (text) => (text.length > SQL_CHARS ? `${text.slice(0, SQL_CHARS)}...` : text);

function gitHead() {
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

function currentManifest() {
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
    fail(`${SWEEP_TIMEOUT_NOTE} recorded ${counts.calls} of ${manifest.inputs.length} inputs`);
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
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}`.trim() };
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
      file: rel(FIXTURE_MANIFEST_PATH),
      identitySha256: fixture.identitySha256,
      referenceFile: 'bench/reference/mysql.mjs',
      referenceSha256: fixture.referenceSha256,
      calls: fixture.totals.calls,
    },
    grammar: grammarProvenance(),
    toolchain: toolchain(),
  };
}

const identityText = (identity) => `${JSON.stringify(identity, null, 2)}\n`;

// Copies the Peggy-only bundle into staging, sweeps it, and writes the staged oracle and identity.
async function stage(manifest) {
  if (!existsSync(PEGGY_BUNDLE)) {
    fail(`${rel(PEGGY_BUNDLE)} is missing. Run npm run build:mysql:peggy first.`);
  }
  mkdirSync(STAGING_DIR, { recursive: true });
  const bundlePath = path.join(STAGING_DIR, BUNDLE_FILE);
  copyFileSync(PEGGY_BUNDLE, bundlePath);
  const plainPath = path.join(STAGING_DIR, 'oracle.jsonl');
  const { counts, plain } = await sweep(bundlePath, manifest, plainPath);
  const gz = gzipSync(plain, { level: 9 });
  writeFileSync(path.join(STAGING_DIR, ORACLE_FILE), gz);
  const fixture = await buildFixtureManifest({ referenceBundle: bundlePath });
  const identity = buildIdentity({ bundleBytes: readFileSync(bundlePath), plain, gz, manifest, counts, fixture });
  writeFileSync(path.join(STAGING_DIR, IDENTITY_FILE), identityText(identity));
  return { identity, plain, bundlePath };
}

// Compares the old reference oracle with the new one, line by line. Lines that differ are decoded and
// classified by cause. The keyword rules are a triage aid for human review; the printed diff paths and
// examples are the evidence.
function classifyCause(diffs, sql) {
  if (diffs.length === 0) return 'other';
  const nestedOnly = diffs.every(
    (d) =>
      NESTED_KEY.test(d.path) &&
      d.path !== '$.tableList' &&
      d.path !== '$.columnList' &&
      d.baseline === 'present' &&
      d.candidate === 'missing'
  );
  if (nestedOnly) return 'nested-list';
  if (/\|\||&&/.test(sql)) return 'precedence';
  if (/\btrim\s*\(/i.test(sql)) return 'trim';
  if (/\bcreate\s+table\b/i.test(sql) && /\bas\b/i.test(sql)) return 'ctas-tail';
  if (/\bunion\b/i.test(sql)) return 'union-placement';
  return 'other';
}

function keepShortest(list, item) {
  if (list.length < EXAMPLES) {
    list.push(item);
  } else if (item.sql.length < list[list.length - 1].sql.length) {
    list[list.length - 1] = item;
  } else {
    return;
  }
  list.sort((x, y) => x.sql.length - y.sql.length);
}

function reviewAgainstOld(newPlain, manifest) {
  const oldOracle = splitOracle(gunzipSync(readFileSync(OLD_ORACLE)));
  const newOracle = splitOracle(newPlain);
  const sqlById = new Map(manifest.inputs.map(({ id, sql }) => [id, sql]));
  const review = {
    oldCases: oldOracle.lines.length,
    newCases: newOracle.lines.length,
    manifestSame: oldOracle.header.manifestIdentitySha256 === newOracle.header.manifestIdentitySha256,
    sequenceOk: true,
    sequenceProblem: null,
    identical: 0,
    changed: 0,
    causes: new Map(CAUSES.map((cause) => [cause, { count: 0, examples: [], paths: new Map() }])),
  };
  if (review.oldCases !== review.newCases) {
    review.sequenceOk = false;
    review.sequenceProblem = `old has ${review.oldCases} outcomes, new has ${review.newCases}`;
    return review;
  }
  for (let i = 0; i < review.oldCases; i += 1) {
    const oldLine = oldOracle.lines[i];
    const newLine = newOracle.lines[i];
    if (oldLine === newLine) {
      review.identical += 1;
      continue;
    }
    review.changed += 1;
    const a = JSON.parse(oldLine);
    const b = JSON.parse(newLine);
    if (a.id !== b.id) {
      if (review.sequenceOk) {
        review.sequenceOk = false;
        review.sequenceProblem = `index ${i}: old ${a.id}, new ${b.id}`;
      }
      continue;
    }
    const diffs = diffValues(decodeOutcome(a), decodeOutcome(b));
    const sql = sqlById.get(a.id) ?? '';
    const cause = classifyCause(diffs, sql);
    const entry = review.causes.get(cause);
    entry.count += 1;
    keepShortest(entry.examples, { id: a.id, sql });
    const patterns = diffs.length === 0 ? ['(key order only)'] : diffs.map((d) => d.path.replace(/\[\d+\]/g, '[*]'));
    for (const pattern of new Set(patterns)) entry.paths.set(pattern, (entry.paths.get(pattern) ?? 0) + 1);
  }
  return review;
}

function printReview(review, oldLabel) {
  console.log(`\nreview against ${oldLabel}`);
  console.log(`  old outcomes ${fmt(review.oldCases)}, new outcomes ${fmt(review.newCases)}, same workload identity: ${review.manifestSame ? 'yes' : 'NO'}`);
  console.log(
    `  ID sequence (order and multiplicity): ${review.sequenceOk ? 'identical, every old ID present' : `MISMATCH at ${review.sequenceProblem}`}`
  );
  console.log(`  identical outcome lines: ${fmt(review.identical)}, changed: ${fmt(review.changed)}`);
  console.log('\n  cause            count  top diff paths (count)');
  for (const cause of CAUSES) {
    const entry = review.causes.get(cause);
    const top = [...entry.paths]
      .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
      .slice(0, PATHS_PER_CAUSE)
      .map(([pattern, count]) => `${pattern} (${fmt(count)})`)
      .join('; ');
    console.log(`  ${cause.padEnd(16)} ${fmt(entry.count).padStart(6)}  ${top}`);
  }
  for (const cause of CAUSES) {
    const entry = review.causes.get(cause);
    if (entry.examples.length === 0) continue;
    console.log(`\n  ${cause}: shortest examples`);
    for (const { id, sql } of entry.examples) console.log(`    ${id}: ${truncate(sql)}`);
  }
  console.log(`\n  other: ${review.causes.get('other').count}`);
}

function printCommittedDiff(identity) {
  const committedPath = path.join(REFERENCE_DIR, IDENTITY_FILE);
  if (!existsSync(committedPath)) {
    console.log('\ncommitted bench/reference/: none yet');
    return;
  }
  const old = readJson(committedPath);
  const rows = [
    ['bundle sha256', old.bundle.sha256, identity.bundle.sha256],
    ['oracle gzip sha256', old.oracle.gzipSha256, identity.oracle.gzipSha256],
    ['cases', old.counts.cases, identity.counts.cases],
    ['success', old.counts.success, identity.counts.success],
    ['rejections', old.counts.rejections, identity.counts.rejections],
    ['manifest identity', old.manifest.identitySha256, identity.manifest.identitySha256],
    ['grammar expanded sha256', old.grammar.expandedSha256, identity.grammar.expandedSha256],
    ['toolchain', JSON.stringify(old.toolchain), JSON.stringify(identity.toolchain)],
  ];
  console.log('\ncommitted bench/reference/ compared with staged');
  for (const [label, before, after] of rows) {
    console.log(`  ${label.padEnd(24)} ${before === after ? 'same' : `CHANGED ${before} -> ${after}`}`);
  }
}

// Returns the reason write must refuse, or null.
function writeBlocker({ check, review, identity }) {
  if (!check.ok) return 'bundle check failed (see the peggy-build-check output above)';
  if (!review.sequenceOk) return `old and new ID sequence differ (${review.sequenceProblem})`;
  const other = review.causes.get('other').count;
  if (other > 0) return `${fmt(other)} changed outcome(s) are unclassified (cause other); review them before writing`;
  const trackedFixtures = readJson(FIXTURE_MANIFEST_PATH);
  if (trackedFixtures.identitySha256 !== identity.fixtures.identitySha256) {
    return `${rel(FIXTURE_MANIFEST_PATH)} is ${trackedFixtures.identitySha256}, but the fixtures give ${identity.fixtures.identitySha256}; run node bench/fixture-manifest.mjs verify`;
  }
  if (trackedFixtures.reference?.sha256 !== identity.fixtures.referenceSha256) {
    return `${rel(FIXTURE_MANIFEST_PATH)} binds reference ${trackedFixtures.reference?.sha256}, but the staged bundle is ${identity.fixtures.referenceSha256}; run node bench/fixture-manifest.mjs build after installing`;
  }
  return null;
}

async function preview() {
  const manifest = currentManifest();
  const staged = await stage(manifest);
  const check = bundleCheck();
  const { identity } = staged;
  console.log(`staged in ${rel(STAGING_DIR)}`);
  console.log(`  bundle sha256        ${identity.bundle.sha256}  (${identity.bundle.bytes} bytes)`);
  console.log(`  oracle gzip sha256   ${identity.oracle.gzipSha256}  (${identity.oracle.gzipBytes} bytes)`);
  console.log(`  oracle body sha256   ${identity.oracle.bodySha256}`);
  console.log(`  cases ${fmt(identity.counts.cases)}, success ${fmt(identity.counts.success)}, rejections ${fmt(identity.counts.rejections)}, distinct SQL ${fmt(identity.counts.distinctSql)}`);
  console.log(`  manifest identity    ${identity.manifest.identitySha256}`);
  console.log(`  fixture identity     ${identity.fixtures.identitySha256} (reference ${identity.fixtures.referenceSha256})`);
  console.log(`  grammar expanded     ${identity.grammar.expandedSha256} (${identity.grammar.inputs.length} files)`);
  console.log(`  bundle check: ${check.ok ? 'OK' : 'FAIL'}`);
  printCommittedDiff(identity);
  const oldLabel = `bench/baseline/oracle-baseline.jsonl.gz (${readJson(OLD_IDENTITY).sourceRevision})`;
  const review = reviewAgainstOld(staged.plain, manifest);
  printReview(review, oldLabel);
  const blocker = writeBlocker({ check, review, identity });
  console.log(blocker ? `\nwrite would be refused: ${blocker}` : '\nwrite would be allowed');
  return 0;
}

function install(from, to) {
  const tmp = `${to}.tmp`;
  copyFileSync(from, tmp);
  renameSync(tmp, to);
}

async function write() {
  const manifest = currentManifest();
  const staged = await stage(manifest);
  const check = bundleCheck();
  const review = reviewAgainstOld(staged.plain, manifest);
  const blocker = writeBlocker({ check, review, identity: staged.identity });
  if (blocker) fail(`not writing bench/reference/: ${blocker}. Nothing was changed.`);
  mkdirSync(REFERENCE_DIR, { recursive: true });
  install(staged.bundlePath, path.join(REFERENCE_DIR, BUNDLE_FILE));
  install(path.join(STAGING_DIR, ORACLE_FILE), path.join(REFERENCE_DIR, ORACLE_FILE));
  // The identity is installed last, so an interrupted write leaves a mismatch that verify reports.
  install(path.join(STAGING_DIR, IDENTITY_FILE), path.join(REFERENCE_DIR, IDENTITY_FILE));
  for (const file of [BUNDLE_FILE, ORACLE_FILE, IDENTITY_FILE]) {
    const target = path.join(REFERENCE_DIR, file);
    console.log(`wrote ${rel(target)}  sha256 ${sha256File(target)}  ${readFileSync(target).length} bytes`);
  }
  console.log(`cases ${fmt(staged.identity.counts.cases)}, success ${fmt(staged.identity.counts.success)}, rejections ${fmt(staged.identity.counts.rejections)}`);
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
  if (
    provenance.expandedSha256 !== identity.grammar.expandedSha256 ||
    provenance.inputsSha256 !== identity.grammar.inputsSha256
  ) {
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
  const toolchainNow = toolchain();
  if (rebuiltSha !== identity.bundle.sha256) {
    const toolchainNote = `reference toolchain ${JSON.stringify(identity.toolchain)}, current ${JSON.stringify(toolchainNow)}`;
    if (outcomesMatch) {
      fail(
        `only the bundle hash differs: rebuilt ${rebuiltSha}, identity ${identity.bundle.sha256}. ` +
          `Grammar sources match, and the rebuilt bundle's outcomes match the reference. ` +
          `Bundle bytes depend on the same toolchain (${toolchainNote}).`
      );
    }
    fail(
      `bundle hash and outcomes both differ from the reference: rebuilt ${rebuiltSha}, identity ${identity.bundle.sha256}. ` +
        `Grammar sources match the reference, so the reference oracle may be stale or edited (${toolchainNote}).`
    );
  }
  if (!outcomesMatch) {
    fail(
      `rebuilt bundle matches the reference bundle hash but its outcomes differ from ${ORACLE_FILE}. ` +
        'The reference oracle was edited without a matching identity, or the sweep is broken.'
    );
  }
  return { rebuiltSha, provenance };
}

async function verify({ dir, grammar, peggyBundle }) {
  const identityPath = path.join(dir, IDENTITY_FILE);
  if (!existsSync(identityPath)) {
    fail(`${rel(identityPath)} is missing. Create the reference with npm run reference:preview, then npm run reference:write.`);
  }
  const identity = readJson(identityPath);
  if (identity.schema !== REFERENCE_SCHEMA) {
    fail(`${rel(identityPath)} has schema ${identity.schema}, expected ${REFERENCE_SCHEMA}.`);
  }
  const manifest = currentManifest();
  if (identity.manifest.identitySha256 !== manifest.identitySha256) {
    fail(
      `${rel(identityPath)} names workload identity ${identity.manifest.identitySha256}, but the current corpus is ` +
        `${manifest.identitySha256}. The workload changed; refresh the reference.`
    );
  }

  const fixtureTracked = readJson(FIXTURE_MANIFEST_PATH);
  const fixtureFresh = await buildFixtureManifest();
  if (fixtureTracked.identitySha256 !== fixtureFresh.identitySha256) {
    fail(
      `${rel(FIXTURE_MANIFEST_PATH)} does not match the fixtures (tracked ${fixtureTracked.identitySha256}, ` +
        `current ${fixtureFresh.identitySha256}). Run node bench/fixture-manifest.mjs verify.`
    );
  }
  if (identity.fixtures.identitySha256 !== fixtureTracked.identitySha256) {
    fail(
      `${rel(identityPath)} names fixture manifest ${identity.fixtures.identitySha256}, but ` +
        `${rel(FIXTURE_MANIFEST_PATH)} is ${fixtureTracked.identitySha256}. Refresh the reference.`
    );
  }
  if (identity.fixtures.referenceSha256 !== referenceSha256()) {
    fail(
      `${rel(identityPath)} records fixture reference sha256 ${identity.fixtures.referenceSha256}, but ` +
        `bench/reference/mysql.mjs is ${referenceSha256()}. Refresh the reference.`
    );
  }
  if (fixtureTracked.reference?.sha256 !== identity.fixtures.referenceSha256) {
    fail(
      `${rel(FIXTURE_MANIFEST_PATH)} binds reference ${fixtureTracked.reference?.sha256}, but ${rel(identityPath)} ` +
        `records ${identity.fixtures.referenceSha256}. Run node bench/fixture-manifest.mjs build after a reference write.`
    );
  }

  const bundlePath = path.join(dir, BUNDLE_FILE);
  if (!existsSync(bundlePath)) fail(`${rel(bundlePath)} is missing.`);
  const bundleSha = sha256File(bundlePath);
  if (bundleSha !== identity.bundle.sha256) {
    fail(`${rel(bundlePath)} has sha256 ${bundleSha}, but ${IDENTITY_FILE} says ${identity.bundle.sha256}. The bundle or the identity is stale.`);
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

  console.log(`reference OK: ${rel(dir)}`);
  console.log(`  bundle sha256        ${bundleSha}`);
  console.log(`  oracle gzip sha256   ${identity.oracle.gzipSha256}`);
  console.log(`  manifest identity    ${manifest.identitySha256}`);
  console.log(`  fixture identity     ${fixtureTracked.identitySha256}`);
  console.log(`  cases ${fmt(lines.length)}, success ${fmt(success)}, rejections ${fmt(lines.length - success)}, distinct SQL ${fmt(manifest.totals.distinctSql)}`);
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
    throw new Error('usage: node bench/reference.mjs <preview|write|verify> [--dir <path>] [--grammar]');
  }
  const opts = { command, dir: REFERENCE_DIR, dirGiven: false, grammar: false, peggyBundle: null };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--dir' && i + 1 < rest.length) {
      opts.dir = path.resolve(rest[(i += 1)]);
      opts.dirGiven = true;
    } else if (rest[i] === '--grammar') {
      opts.grammar = true;
    } else if (rest[i] === '--peggy-bundle' && i + 1 < rest.length) {
      opts.peggyBundle = path.resolve(rest[(i += 1)]);
    } else {
      throw new Error(`unknown argument: ${rest[i]}`);
    }
  }
  if (command !== 'verify' && (opts.dirGiven || opts.grammar || opts.peggyBundle)) {
    throw new Error('--dir, --grammar and --peggy-bundle apply to verify only');
  }
  if (opts.peggyBundle && !opts.grammar) throw new Error('--peggy-bundle needs --grammar');
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.command === 'preview') return preview();
  if (opts.command === 'write') return write();
  return verify(opts);
}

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
