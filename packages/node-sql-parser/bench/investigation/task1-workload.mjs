// BENCH.md section 3, task 1: map the workload.
//
// Untimed and parser-free. Reads the frozen manifest (bench-results/manifest.json)
// and the baseline oracle (bench-results/oracle-baseline.jsonl), joins them by ID,
// and groups calls by fixture family, raw AST statement type (or rejection),
// byte-length band and duplicate frequency. Arrays get both call and statement counts.
//
// Usage (from the package directory):
//   node bench/investigation/task1-workload.mjs [--out <dir>]
// Default out: bench-results/investigation/1

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeValue, readOracleFile } from '../oracle.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..', '..'));
const RESULTS = path.join(PACKAGE_DIR, 'bench-results');
const MANIFEST_PATH = path.join(RESULTS, 'manifest.json');
const ORACLE_PATH = path.join(RESULTS, 'oracle-baseline.jsonl');
const META_PATH = path.join(RESULTS, 'oracle-baseline.meta.json');
const BUILD_PATH = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const EXPECTED_BUILD_SHA = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';
const EXPECTED = { calls: 25610, ok: 25603, rejected: 7, bytes: 1532878, files: 631 };

const argOut = process.argv.indexOf('--out');
const OUT_DIR = argOut === -1 ? path.join(RESULTS, 'investigation', '1') : path.resolve(process.argv[argOut + 1]);

const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

// Byte bands on the per-call UTF-8 length.
const BANDS = [
  [1, 32], [33, 64], [65, 128], [129, 256], [257, 512], [513, 1024], [1025, 4096], [4097, Infinity],
];
const bandOf = (n) => BANDS.find(([lo, hi]) => n >= lo && n <= hi);
const bandLabel = ([lo, hi]) => (hi === Infinity ? `${lo}+` : `${lo}-${hi}`);

// Duplicate-frequency buckets on the number of occurrences of the same SQL string.
const DUP = [
  [1, 1], [2, 2], [3, 4], [5, 9], [10, 49], [50, Infinity],
];
const dupOf = (c) => DUP.find(([lo, hi]) => c >= lo && c <= hi);
const dupLabel = ([lo, hi]) => (lo === hi ? `${lo}` : hi === Infinity ? `${lo}+` : `${lo}-${hi}`);

function statementTypes(value) {
  if (Array.isArray(value)) return value.map((stmt) => stmt?.type ?? '(none)');
  return [value?.type ?? '(none)'];
}

// Shape of the raw result: rejection, single object, or array of N statements.
function shapeOf(value) {
  if (Array.isArray(value)) return `array[${value.length}]`;
  return 'object';
}

function bump(map, key, init) {
  if (!map.has(key)) map.set(key, init());
  return map.get(key);
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const records = manifest.records;
const meta = JSON.parse(readFileSync(META_PATH, 'utf8'));
const buildSha = sha256File(BUILD_PATH);
if (buildSha !== EXPECTED_BUILD_SHA) throw new Error(`build hash ${buildSha} != ${EXPECTED_BUILD_SHA}`);
if (meta.build.sha256 !== buildSha) throw new Error('oracle meta build hash differs from build/mysql.mjs');

const oracle = readOracleFile(ORACLE_PATH);
if (oracle.header.manifestIdentitySha256 !== meta.manifestIdentitySha256) throw new Error('oracle header identity mismatch');

// Join by ID. The manifest ID order is the reference order.
const byId = new Map();
for (const line of oracle.lines) {
  const row = JSON.parse(line);
  if (byId.has(row.id)) throw new Error(`duplicate oracle ID ${row.id}`);
  byId.set(row.id, row);
}
if (byId.size !== records.length) throw new Error(`oracle has ${byId.size} IDs, manifest ${records.length}`);

const calls = [];
for (const rec of records) {
  const row = byId.get(rec.id);
  if (!row) throw new Error(`manifest ID missing from oracle: ${rec.id}`);
  const ok = row.ok === true;
  const value = ok ? decodeValue(row.result) : null;
  const types = ok ? statementTypes(value) : [];
  calls.push({
    id: rec.id,
    family: rec.file.includes('/') ? rec.file.split('/')[0] : '(root)',
    file: rec.file,
    bytes: rec.utf8Bytes,
    sha256: rec.sha256,
    ok,
    shape: ok ? shapeOf(value) : 'rejected',
    types,
    statements: ok ? types.length : 0,
    errorName: ok ? null : row.error?.e?.find(([k]) => k === 'name')?.[1] ?? null,
  });
}

// Reconciliation against the frozen manifest totals and the oracle meta counts.
const totals = {
  files: new Set(calls.map((c) => c.file)).size,
  calls: calls.length,
  ok: calls.filter((c) => c.ok).length,
  rejected: calls.filter((c) => !c.ok).length,
  statements: calls.reduce((s, c) => s + c.statements, 0),
  bytes: calls.reduce((s, c) => s + c.bytes, 0),
};
const checks = [
  ['calls vs manifest.totals.inputCalls', totals.calls, manifest.totals.inputCalls],
  ['calls vs expected 25610', totals.calls, EXPECTED.calls],
  ['ok vs oracle meta', totals.ok, meta.counts.ok],
  ['ok vs expected 25603', totals.ok, EXPECTED.ok],
  ['rejected vs oracle meta', totals.rejected, meta.counts.error],
  ['rejected vs expected 7', totals.rejected, EXPECTED.rejected],
  ['statements vs oracle meta', totals.statements, meta.counts.statements],
  ['bytes vs manifest.totals.totalUtf8Bytes', totals.bytes, manifest.totals.totalUtf8Bytes],
  ['bytes vs expected 1532878', totals.bytes, EXPECTED.bytes],
  ['files vs manifest.totals.files', totals.files, manifest.totals.files],
];
const failed = checks.filter(([, a, b]) => a !== b);
if (failed.length) throw new Error(`reconciliation failed: ${JSON.stringify(failed)}`);

// Duplicate counts per exact SQL string (manifest sha256 identifies the string).
const occurrences = new Map();
for (const c of calls) occurrences.set(c.sha256, (occurrences.get(c.sha256) ?? 0) + 1);
const distinctCount = occurrences.size;
if (distinctCount !== manifest.totals.distinctSql) throw new Error(`distinct ${distinctCount} != ${manifest.totals.distinctSql}`);
for (const c of calls) c.dupOccurrences = occurrences.get(c.sha256);

function group(keyFn) {
  const out = new Map();
  for (const c of calls) {
    const key = keyFn(c);
    const row = bump(out, key, () => ({ key, calls: 0, statements: 0, ok: 0, rejected: 0, bytes: 0, distinctSql: new Set() }));
    row.calls += 1;
    row.statements += c.statements;
    row.ok += c.ok ? 1 : 0;
    row.rejected += c.ok ? 0 : 1;
    row.bytes += c.bytes;
    row.distinctSql.add(c.sha256);
  }
  return [...out.values()].map((r) => ({
    key: r.key,
    calls: r.calls,
    callShare: r.calls / totals.calls,
    statements: r.statements,
    ok: r.ok,
    rejected: r.rejected,
    bytes: r.bytes,
    byteShare: r.bytes / totals.bytes,
    distinctSql: r.distinctSql.size,
  }));
}

const byFamily = group((c) => c.family).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

// Statement type: one row per (type, shape). Rejections are their own rows.
// For arrays, the per-call statement count is the array length, and each element type is counted.
const byType = new Map();
for (const c of calls) {
  const label = c.ok ? c.types.join('+') : 'rejected';
  const row = bump(byType, label, () => ({ type: label, calls: 0, statements: 0, bytes: 0, shapes: new Set() }));
  row.calls += 1;
  row.statements += c.statements;
  row.bytes += c.bytes;
  row.shapes.add(c.shape);
}
// Object vs array: one-element arrays and bare objects are both one statement, so keep both shapes.
const typeRows = [...byType.values()]
  .map((r) => ({ type: r.type, shapes: [...r.shapes].sort(), calls: r.calls, callShare: r.calls / totals.calls, statements: r.statements, bytes: r.bytes, byteShare: r.bytes / totals.bytes }))
  .sort((a, b) => b.calls - a.calls || (a.type < b.type ? -1 : 1));

const shapeRows = group((c) => c.shape).sort((a, b) => b.calls - a.calls);

const bandRows = BANDS.map((band) => {
  const sel = calls.filter((c) => bandOf(c.bytes) === band);
  const calls_ = sel.length;
  const bytes = sel.reduce((s, c) => s + c.bytes, 0);
  return {
    band: bandLabel(band),
    calls: calls_,
    callShare: calls_ / totals.calls,
    ok: sel.filter((c) => c.ok).length,
    rejected: sel.filter((c) => !c.ok).length,
    statements: sel.reduce((s, c) => s + c.statements, 0),
    bytes,
    byteShare: bytes / totals.bytes,
  };
});

const dupRows = DUP.map((bucket) => {
  const sel = calls.filter((c) => dupOf(c.dupOccurrences) === bucket);
  const distinct = new Set(sel.map((c) => c.sha256));
  const bytes = sel.reduce((s, c) => s + c.bytes, 0);
  return {
    occurrences: dupLabel(bucket),
    calls: sel.length,
    callShare: sel.length / totals.calls,
    distinctSql: distinct.size,
    bytes,
    byteShare: bytes / totals.bytes,
  };
});
const duplicateShare = (totals.calls - distinctCount) / totals.calls;

// Largest and smallest inputs by bytes (ID anchors for later tasks).
const bySizeDesc = [...calls].sort((a, b) => b.bytes - a.bytes || (a.id < b.id ? -1 : 1));
const longest = bySizeDesc.slice(0, 5).map((c) => ({ id: c.id, bytes: c.bytes, ok: c.ok, shape: c.shape }));

// Family x statement type cross-tab, for the families that carry rejections or arrays.
const arrays = calls.filter((c) => c.shape.startsWith('array'));

const result = {
  schema: 'node-sql-parser-investigation/task1-workload/v1',
  build: { path: 'build/mysql.mjs', sha256: buildSha },
  manifest: { identitySha256: manifest.identitySha256, path: 'bench-results/manifest.json' },
  oracle: { path: 'bench-results/oracle-baseline.jsonl', sha256: oracle.sha256, meta: 'bench-results/oracle-baseline.meta.json' },
  totals,
  reconciliation: checks.map(([label, actual, expected]) => ({ check: label, actual, expected, match: actual === expected })),
  duplicateShare,
  distinctSql: distinctCount,
  bandsUtf8: BANDS.map(bandLabel),
  duplicateBuckets: DUP.map(dupLabel),
  byFamily,
  byStatementType: typeRows,
  byShape: shapeRows,
  byteBands: bandRows,
  duplicateFrequency: dupRows,
  arrayCalls: { calls: arrays.length, statements: arrays.reduce((s, c) => s + c.statements, 0) },
  longestInputs: longest,
  rejections: calls.filter((c) => !c.ok).map((c) => ({ id: c.id, bytes: c.bytes, errorName: c.errorName })),
};

// Stable output: convert Sets already removed. Write JSON and a short markdown table set.
mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, 'workload.json');
writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n');

const pct = (x) => `${(x * 100).toFixed(2)}%`;
const md = [];
md.push('# Task 1: workload map', '');
md.push(`Build SHA-256: \`${buildSha}\`. Manifest identity: \`${manifest.identitySha256}\`. Oracle SHA-256: \`${oracle.sha256}\`.`, '');
md.push('## Reconciliation', '', '| check | actual | expected | match |', '| --- | ---: | ---: | --- |');
for (const r of result.reconciliation) md.push(`| ${r.check} | ${r.actual} | ${r.expected} | ${r.match ? 'yes' : 'NO'} |`);
md.push('', `Distinct SQL strings: ${distinctCount}. Duplicate occurrences: ${totals.calls - distinctCount} (${pct(duplicateShare)} of calls).`, '');
md.push('## By family', '', '| family | calls | call share | statements | ok | rejected | UTF-8 bytes | byte share | distinct SQL |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const r of byFamily) md.push(`| ${r.key} | ${r.calls} | ${pct(r.callShare)} | ${r.statements} | ${r.ok} | ${r.rejected} | ${r.bytes} | ${pct(r.byteShare)} | ${r.distinctSql} |`);
md.push('', '## By raw statement type (ok calls) and rejections', '', '| type | shapes | calls | call share | statements | UTF-8 bytes | byte share |', '| --- | --- | ---: | ---: | ---: | ---: | ---: |');
for (const r of typeRows) md.push(`| ${r.type} | ${r.shapes.join(', ')} | ${r.calls} | ${pct(r.callShare)} | ${r.statements} | ${r.bytes} | ${pct(r.byteShare)} |`);
md.push('', '## By byte band (UTF-8 per call)', '', '| band | calls | call share | ok | rejected | statements | UTF-8 bytes | byte share |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const r of bandRows) md.push(`| ${r.band} | ${r.calls} | ${pct(r.callShare)} | ${r.ok} | ${r.rejected} | ${r.statements} | ${r.bytes} | ${pct(r.byteShare)} |`);
md.push('', '## By duplicate frequency (occurrences of the same SQL string)', '', '| occurrences | calls | call share | distinct SQL | UTF-8 bytes | byte share |', '| --- | ---: | ---: | ---: | ---: | ---: |');
for (const r of dupRows) md.push(`| ${r.occurrences} | ${r.calls} | ${pct(r.callShare)} | ${r.distinctSql} | ${r.bytes} | ${pct(r.byteShare)} |`);
md.push('', '## Rejections', '', '| ID | bytes | error |', '| --- | ---: | --- |');
for (const r of result.rejections) md.push(`| ${r.id} | ${r.bytes} | ${r.errorName} |`);
md.push('', '## Longest inputs', '', '| ID | bytes | ok | shape |', '| --- | ---: | --- | --- |');
for (const r of longest) md.push(`| ${r.id} | ${r.bytes} | ${r.ok} | ${r.shape} |`);
writeFileSync(path.join(OUT_DIR, 'workload.md'), md.join('\n') + '\n');

console.log(`reconciled: ${checks.length} checks, 0 mismatches`);
console.log(`families ${byFamily.length}, statement types ${typeRows.length}, distinct ${distinctCount}, duplicate share ${pct(duplicateShare)}`);
console.log(`wrote ${jsonPath}`);
