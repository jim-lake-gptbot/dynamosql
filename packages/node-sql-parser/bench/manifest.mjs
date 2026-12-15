// Frozen manifest of DynamoSQL parser inputs (BENCH.md section 1, item 5).
//
// Each occurrence gets the ID `<relPath>#<ordinal>`, where relPath is relative
// to the corpus directory with POSIX separators and ordinal is the one-based
// position in the reader's output for that file. The ordinal is taken before
// any rewrite, so it matches the reader's ordering.
//
// The manifest records, per ID, the UTF-8 byte length and SHA-256 of the exact
// parser input. The identity is SHA-256 over a tagged, length-prefixed stream:
//   field(TAG), then for each occurrence in order: field(id), field(sql)
// where field(x) is an 8-byte big-endian UTF-8 byte length followed by the
// UTF-8 bytes of x.
//
// Rewrites: setup/setup.sql and setup/setup_mvcc.sql get the DynamoSQL-side
// rewrite from test/setup/setup.js, `sql.replace(/^INSERT IGNORE INTO/, 'INSERT INTO')`.
// setup.js applies it only to the MVCC list, so it is a no-op for setup.sql
// (which contains no INSERT IGNORE). The MySQL-side ENGINE=mvcc rewrite is not
// applied, and runtime is_heap_insert skips are not modelled.
//
// Commands (run from the package directory):
//   node bench/manifest.mjs freeze   write bench/manifest.identity.json (refuses to overwrite a different identity unless --force)
//   node bench/manifest.mjs verify   regenerate in memory, exit 1 on drift from the frozen identity
//   node bench/manifest.mjs generate write the full manifest to bench-results/manifest.json
// Optional: --corpus <dir> to use another corpus directory (for drift tests).

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORPUS_DIR, loadCorpus } from './corpus.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..'));

export const MANIFEST_SCHEMA = 'node-sql-parser-bench-manifest/v1';
const IDENTITY_TAG = MANIFEST_SCHEMA;
export const FROZEN_IDENTITY_PATH = path.join(BENCH_DIR, 'manifest.identity.json');
export const FULL_MANIFEST_PATH = path.join(PACKAGE_DIR, 'bench-results', 'manifest.json');

// Parser-input rewrites applied after splitting, keyed by corpus-relative path.
// The pattern and replacement mirror test/setup/setup.js (_runMvccTest, ddb_sql).
const REWRITES = new Map([
  [
    'setup/setup.sql',
    [{ name: 'ddb INSERT IGNORE', pattern: /^INSERT IGNORE INTO/, replacement: 'INSERT INTO' }],
  ],
  [
    'setup/setup_mvcc.sql',
    [{ name: 'ddb INSERT IGNORE', pattern: /^INSERT IGNORE INTO/, replacement: 'INSERT INTO' }],
  ],
]);

const REWRITE_NOTES = [
  'setup/setup.sql and setup/setup_mvcc.sql: DynamoSQL-side ^INSERT IGNORE INTO -> INSERT INTO from test/setup/setup.js.',
  'setup.js applies this rewrite only in the MVCC path, so it is a no-op for setup/setup.sql (no INSERT IGNORE in that file).',
  'Not applied: MySQL-side ENGINE=mvcc -> ENGINE=InnoDB. Not modelled: runtime is_heap_insert skips.',
  'IDs use the ordinal before rewrite.',
];

const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');

function field(text) {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  return [length, bytes];
}

function assertWellFormed(text, id) {
  // Lone surrogates do not survive UTF-8 encoding, so the hash would not cover the exact string.
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) {
    throw new Error(`lone surrogate in SQL for ${id}`);
  }
}

function rewriteFor(relPath, raw) {
  let sql = raw;
  let applied = null;
  for (const rule of REWRITES.get(relPath) ?? []) {
    const next = sql.replace(rule.pattern, rule.replacement);
    if (next !== sql) applied = rule.name;
    sql = next;
  }
  return { sql, applied };
}

// Builds records and identity from a loaded corpus (see loadCorpus). Does not touch disk.
// `inputs` holds the exact parser input for each ID, in manifest order. It is
// not written to the manifest file, which keeps hashes only.
export function buildManifest(corpus) {
  const records = [];
  const sqlById = [];
  const inputs = [];
  for (const file of corpus.files) {
    file.statements.forEach((raw, index) => {
      const ordinal = index + 1;
      const id = `${file.relPath}#${ordinal}`;
      const { sql, applied } = rewriteFor(file.relPath, raw);
      assertWellFormed(sql, id);
      const bytes = Buffer.from(sql, 'utf8');
      records.push({
        id,
        file: file.relPath,
        ordinal,
        utf8Bytes: bytes.length,
        sha256: sha256Hex(bytes),
        rewrite: applied,
      });
      sqlById.push(sql);
      inputs.push({ id, sql });
    });
  }

  const hash = createHash('sha256');
  for (const part of field(IDENTITY_TAG)) hash.update(part);
  records.forEach((record, i) => {
    for (const part of field(record.id)) hash.update(part);
    for (const part of field(sqlById[i])) hash.update(part);
  });
  const identitySha256 = hash.digest('hex');

  const distinct = new Set(sqlById);
  const totalUtf8Bytes = records.reduce((sum, r) => sum + r.utf8Bytes, 0);
  const distinctUtf8Bytes = [...distinct].reduce((sum, sql) => sum + Buffer.byteLength(sql, 'utf8'), 0);
  const totals = {
    files: corpus.files.length,
    inputCalls: records.length,
    distinctSql: distinct.size,
    totalUtf8Bytes,
    distinctUtf8Bytes,
    rewrittenCalls: records.filter((r) => r.rewrite !== null).length,
    zeroInputFiles: corpus.files.filter((f) => f.statements.length === 0).map((f) => f.relPath),
  };

  return { identitySha256, totals, records, inputs };
}

// Loads the corpus from disk and builds the manifest. Throws on a missing or empty corpus.
export function buildCorpusManifest(corpusDir = CORPUS_DIR) {
  return buildManifest(loadCorpus(corpusDir));
}

export function readFrozenIdentity(frozenPath = FROZEN_IDENTITY_PATH) {
  const frozen = JSON.parse(readFileSync(frozenPath, 'utf8'));
  if (frozen.schema !== MANIFEST_SCHEMA || !/^[0-9a-f]{64}$/.test(frozen.identitySha256 ?? '')) {
    throw new Error(`invalid frozen manifest identity file: ${frozenPath}`);
  }
  return frozen;
}

// Compares the regenerated manifest with the frozen identity. Returns a result object.
export function checkDrift({ corpusDir = CORPUS_DIR, frozenPath = FROZEN_IDENTITY_PATH } = {}) {
  const frozen = readFrozenIdentity(frozenPath);
  const current = buildCorpusManifest(corpusDir);
  return {
    ok: current.identitySha256 === frozen.identitySha256,
    expected: frozen.identitySha256,
    actual: current.identitySha256,
    totals: current.totals,
    frozenTotals: frozen.totals,
  };
}

// Throws if the regenerated manifest does not match the expected identity.
// Used by the benchmark worker, which receives the expected identity on argv.
export function assertManifestIdentity(expectedIdentitySha256, corpusDir = CORPUS_DIR) {
  if (!/^[0-9a-f]{64}$/.test(expectedIdentitySha256 ?? '')) {
    throw new Error(`expected manifest identity must be 64 lowercase hex characters, got ${expectedIdentitySha256}`);
  }
  const current = buildCorpusManifest(corpusDir);
  if (current.identitySha256 !== expectedIdentitySha256) {
    throw new Error(
      `manifest drift: expected ${expectedIdentitySha256}, got ${current.identitySha256} ` +
        `(calls ${current.totals.inputCalls}, distinct ${current.totals.distinctSql}, bytes ${current.totals.totalUtf8Bytes})`
    );
  }
  return current;
}

function identityFileContents(manifest) {
  return {
    schema: MANIFEST_SCHEMA,
    identitySha256: manifest.identitySha256,
    identityDefinition:
      'SHA-256 over field(tag) then, per occurrence in order, field(id) and field(sql). field(x) = 8-byte big-endian UTF-8 byte length + UTF-8 bytes. Tag = schema name. SQL is the parser input after rewrites.',
    idFormat: '<corpus-relative POSIX path>#<one-based ordinal before rewrite>',
    rewrites: REWRITE_NOTES,
    totals: manifest.totals,
    corpusRoot: '../../apps/dynamosql/test',
  };
}

function summaryLines(manifest) {
  const { totals } = manifest;
  return [
    `identity sha256: ${manifest.identitySha256}`,
    `files: ${totals.files}`,
    `input calls: ${totals.inputCalls}`,
    `distinct SQL strings: ${totals.distinctSql}`,
    `total UTF-8 bytes (per occurrence): ${totals.totalUtf8Bytes}`,
    `total UTF-8 bytes (distinct strings): ${totals.distinctUtf8Bytes}`,
    `rewritten calls: ${totals.rewrittenCalls}`,
    `zero-input files: ${totals.zeroInputFiles.length}`,
  ];
}

function writeAtomic(filePath, text) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, filePath);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, corpusDir: CORPUS_DIR, force: false };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--corpus') {
      opts.corpusDir = path.resolve(rest[++i] ?? '');
    } else if (rest[i] === '--force') {
      opts.force = true;
    } else {
      throw new Error(`unknown argument: ${rest[i]}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.command === 'freeze') {
    const manifest = buildCorpusManifest(opts.corpusDir);
    let previous = null;
    try {
      previous = readFrozenIdentity();
    } catch {
      previous = null;
    }
    if (previous && previous.identitySha256 !== manifest.identitySha256 && !opts.force) {
      throw new Error(
        `refusing to overwrite frozen identity ${previous.identitySha256} with ${manifest.identitySha256}; pass --force`
      );
    }
    writeAtomic(FROZEN_IDENTITY_PATH, `${JSON.stringify(identityFileContents(manifest), null, 2)}\n`);
    console.log(`wrote ${FROZEN_IDENTITY_PATH}`);
    console.log(summaryLines(manifest).join('\n'));
    return 0;
  }
  if (opts.command === 'verify') {
    const result = checkDrift({ corpusDir: opts.corpusDir });
    if (!result.ok) {
      console.error(`manifest drift: frozen ${result.expected}, current ${result.actual}`);
      console.error(`frozen totals: ${JSON.stringify(result.frozenTotals)}`);
      console.error(`current totals: ${JSON.stringify(result.totals)}`);
      return 1;
    }
    console.log(`manifest identity matches frozen value: ${result.expected}`);
    console.log(summaryLines({ identitySha256: result.actual, totals: result.totals }).slice(1).join('\n'));
    return 0;
  }
  if (opts.command === 'generate') {
    const manifest = buildCorpusManifest(opts.corpusDir);
    const body = {
      schema: MANIFEST_SCHEMA,
      identitySha256: manifest.identitySha256,
      rewrites: REWRITE_NOTES,
      totals: manifest.totals,
      records: manifest.records,
    };
    writeAtomic(FULL_MANIFEST_PATH, `${JSON.stringify(body)}\n`);
    console.log(`wrote ${FULL_MANIFEST_PATH} (${manifest.records.length} records)`);
    console.log(summaryLines(manifest).join('\n'));
    return 0;
  }
  throw new Error('usage: node bench/manifest.mjs <freeze|verify|generate> [--corpus <dir>] [--force]');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}

