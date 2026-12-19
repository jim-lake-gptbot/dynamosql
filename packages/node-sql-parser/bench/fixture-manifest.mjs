// Fixture manifest for the MySQL statement fixtures in test/types/mysql/*.sql.
//
// Separate from bench/manifest.mjs (the workload corpus). The population is the .sql files in
// test/types/mysql, read the way all-sql-test.spec.ts reads them:
//   content.split(';\n').filter((s) => s.trim().length > 0)
// Files are sorted by name (default string order). Statements are not trimmed or rewritten.
//
// Each entry has the ID `<file>#<ordinal>`, where ordinal is one-based within the file after the split.
// Each entry records:
//   utf8Bytes    UTF-8 byte length of the SQL
//   sha256       SHA-256 of the UTF-8 SQL
//   occurrence   one-based count of this exact SQL string so far in manifest order (duplicates are kept)
//   expected     `ok` or `rejected`, from the reference bench/reference/mysql.mjs. When the tracked
//                file is used, it is checked against its sha256 in bench/reference/identity.json. A
//                candidate build never supplies expectations.
//   reference    sha256 of the reference bundle the expectations came from. bench/baseline/mysql.mjs
//                is recorded separately as speedControl and does not supply expectations.
//
// Identity: SHA-256 over field(TAG), then for each entry in order field(id), field(sql), field(expected).
// field(x) is an 8-byte big-endian UTF-8 byte length followed by the UTF-8 bytes of x.
//
// Commands (run from the package directory):
//   node bench/fixture-manifest.mjs build    write bench/fixture-manifest.json
//   node bench/fixture-manifest.mjs verify   regenerate in memory and compare with the tracked file;
//                                            exit 1 on missing, extra, reordered or changed entries

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(BENCH_DIR, '..');

export const FIXTURE_SCHEMA = 'node-sql-parser-fixture-manifest/v1';
export const FIXTURE_DIR = path.join(PACKAGE_DIR, 'test', 'types', 'mysql');
export const FIXTURE_MANIFEST_PATH = path.join(BENCH_DIR, 'fixture-manifest.json');
const REFERENCE_PATH = path.join(BENCH_DIR, 'reference', 'mysql.mjs');
const REFERENCE_IDENTITY_PATH = path.join(BENCH_DIR, 'reference', 'identity.json');
// Speed control only. Not the source of expectations.
const BASELINE_PATH = path.join(BENCH_DIR, 'baseline', 'mysql.mjs');
const BASELINE_IDENTITY_PATH = path.join(BENCH_DIR, 'baseline', 'identity.json');

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

function field(text) {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  return [length, bytes];
}

// Same split as test/types/mysql/all-sql-test.spec.ts readSqlFile.
export function splitFixture(content) {
  return content.split(';\n').filter((s) => s.trim().length > 0);
}

function assertWellFormed(text, id) {
  // Lone surrogates do not survive UTF-8 encoding, so the hash would not cover the exact string.
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) {
    throw new Error(`lone surrogate in SQL for ${id}`);
  }
}

// Returns the sha256 of the speed-control baseline after checking it against bench/baseline/identity.json.
export function frozenBaselineSha256() {
  const identity = JSON.parse(readFileSync(BASELINE_IDENTITY_PATH, 'utf8'));
  const expected = identity.baseline?.sha256;
  const actual = sha256Hex(readFileSync(BASELINE_PATH));
  if (actual !== expected) {
    throw new Error(`frozen baseline ${BASELINE_PATH} has sha256 ${actual}, expected ${expected}`);
  }
  return actual;
}

// Returns the sha256 of a reference bundle. For the tracked bench/reference/mysql.mjs, the bytes are
// checked against bench/reference/identity.json. Other bundles (a staged copy) are only hashed.
export function referenceSha256(bundlePath = REFERENCE_PATH) {
  const actual = sha256Hex(readFileSync(bundlePath));
  if (bundlePath === REFERENCE_PATH) {
    const identity = JSON.parse(readFileSync(REFERENCE_IDENTITY_PATH, 'utf8'));
    const expected = identity.bundle?.sha256;
    if (actual !== expected) {
      throw new Error(`reference bundle ${REFERENCE_PATH} has sha256 ${actual}, expected ${expected}`);
    }
  }
  return actual;
}

export function outcomeOf(parser, sql) {
  try {
    parser.astify(sql, { database: 'MySQL' });
    return 'ok';
  } catch {
    return 'rejected';
  }
}

// Builds entries, inputs and identity from the fixture directory. Does not write to disk.
// `inputs` holds the exact SQL for each entry, in manifest order, and is not written to the file.
export async function buildFixtureManifest({ dir = FIXTURE_DIR, referenceBundle = REFERENCE_PATH } = {}) {
  const bundleSha = referenceSha256(referenceBundle);
  const { Parser } = await import(pathToFileURL(referenceBundle).href);
  const reference = new Parser();

  const files = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort();
  const entries = [];
  const inputs = [];
  const seen = new Map();
  for (const file of files) {
    const content = readFileSync(path.join(dir, file), 'utf8');
    splitFixture(content).forEach((sql, index) => {
      const ordinal = index + 1;
      const id = `${file}#${ordinal}`;
      assertWellFormed(sql, id);
      const bytes = Buffer.from(sql, 'utf8');
      const occurrence = (seen.get(sql) ?? 0) + 1;
      seen.set(sql, occurrence);
      entries.push({
        id,
        file,
        ordinal,
        occurrence,
        utf8Bytes: bytes.length,
        sha256: sha256Hex(bytes),
        expected: outcomeOf(reference, sql),
      });
      inputs.push({ id, sql });
    });
  }

  const hash = createHash('sha256');
  for (const part of field(FIXTURE_SCHEMA)) hash.update(part);
  inputs.forEach((input, i) => {
    for (const part of field(input.id)) hash.update(part);
    for (const part of field(input.sql)) hash.update(part);
    for (const part of field(entries[i].expected)) hash.update(part);
  });
  const identitySha256 = hash.digest('hex');

  const totals = {
    files: files.length,
    calls: entries.length,
    distinctSql: seen.size,
    totalUtf8Bytes: entries.reduce((sum, e) => sum + e.utf8Bytes, 0),
    expectedOk: entries.filter((e) => e.expected === 'ok').length,
    expectedRejected: entries.filter((e) => e.expected === 'rejected').length,
  };
  return { identitySha256, referenceSha256: bundleSha, totals, entries, inputs };
}

export function manifestBody(manifest) {
  return {
    schema: FIXTURE_SCHEMA,
    identitySha256: manifest.identitySha256,
    identityDefinition:
      'SHA-256 over field(tag) then, per entry in order, field(id), field(sql) and field(expected). field(x) = 8-byte big-endian UTF-8 length + UTF-8 bytes. Tag = schema name.',
    idFormat: '<file>#<one-based ordinal after split>',
    splitRule: "content.split(';\\n').filter((s) => s.trim().length > 0), files sorted by name",
    reference: { file: 'bench/reference/mysql.mjs', sha256: manifest.referenceSha256 },
    speedControl: { file: 'bench/baseline/mysql.mjs', sha256: frozenBaselineSha256() },
    totals: manifest.totals,
    entries: manifest.entries,
  };
}

// Returns a list of problems. Empty when the tracked manifest matches the fresh one.
export function diffManifest(tracked, fresh) {
  const problems = [];
  if (tracked.schema !== FIXTURE_SCHEMA) {
    problems.push(`schema ${tracked.schema} is not ${FIXTURE_SCHEMA}`);
  }
  if (tracked.identitySha256 !== fresh.identitySha256) {
    problems.push(`identity: tracked ${tracked.identitySha256}, fresh ${fresh.identitySha256}`);
  }
  if (tracked.reference?.sha256 !== fresh.referenceSha256) {
    problems.push(
      `reference: tracked ${tracked.reference?.sha256}, current bench/reference/mysql.mjs ${fresh.referenceSha256}`
    );
  }

  const trackedEntries = tracked.entries ?? [];
  const trackedById = new Map();
  for (const entry of trackedEntries) {
    if (trackedById.has(entry.id)) problems.push(`duplicate tracked ID ${entry.id}`);
    trackedById.set(entry.id, entry);
  }
  const freshById = new Map(fresh.entries.map((e) => [e.id, e]));
  for (const entry of fresh.entries) {
    if (!trackedById.has(entry.id)) problems.push(`missing ${entry.id}`);
  }
  for (const entry of trackedEntries) {
    if (!freshById.has(entry.id)) problems.push(`extra ${entry.id}`);
  }

  const sameIdSet = trackedEntries.length === fresh.entries.length && problems.every((p) => !/^(missing|extra|duplicate)/.test(p));
  if (sameIdSet) {
    const at = trackedEntries.findIndex((e, i) => e.id !== fresh.entries[i].id);
    if (at >= 0) {
      problems.push(`reordered at index ${at}: tracked ${trackedEntries[at].id}, fresh ${fresh.entries[at].id}`);
    }
  }

  const compared = ['file', 'ordinal', 'occurrence', 'utf8Bytes', 'sha256', 'expected'];
  for (const entry of fresh.entries) {
    const old = trackedById.get(entry.id);
    if (!old) continue;
    for (const key of compared) {
      if (old[key] !== entry[key]) {
        problems.push(`changed ${entry.id} ${key}: tracked ${JSON.stringify(old[key])}, fresh ${JSON.stringify(entry[key])}`);
      }
    }
  }
  return problems;
}

function writeAtomic(filePath, text) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, filePath);
}

function summaryLines(manifest) {
  const { totals } = manifest;
  return [
    `identity sha256: ${manifest.identitySha256}`,
    `files: ${totals.files}`,
    `calls: ${totals.calls}`,
    `distinct SQL strings: ${totals.distinctSql}`,
    `total UTF-8 bytes (per occurrence): ${totals.totalUtf8Bytes}`,
    `expected ok: ${totals.expectedOk}, expected rejected: ${totals.expectedRejected}`,
  ];
}

async function main() {
  const command = process.argv[2];
  if (command === 'build') {
    const fresh = await buildFixtureManifest();
    writeAtomic(FIXTURE_MANIFEST_PATH, `${JSON.stringify(manifestBody(fresh), null, 2)}\n`);
    console.log(`wrote ${FIXTURE_MANIFEST_PATH}`);
    console.log(summaryLines(fresh).join('\n'));
    return 0;
  }
  if (command === 'verify') {
    const tracked = JSON.parse(readFileSync(FIXTURE_MANIFEST_PATH, 'utf8'));
    const fresh = await buildFixtureManifest();
    const problems = diffManifest(tracked, fresh);
    if (problems.length > 0) {
      for (const problem of problems.slice(0, 50)) console.error(problem);
      console.error(`${problems.length} problem(s); tracked file does not match the fixtures`);
      return 1;
    }
    console.log(`fixture manifest matches tracked file: ${fresh.identitySha256}`);
    console.log(summaryLines(fresh).join('\n'));
    return 0;
  }
  throw new Error('usage: node bench/fixture-manifest.mjs <build|verify>');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}
