// BENCH.md section 3, task 6 (dynamic part): per-parse counters on the instrumented copy.
//
// Untimed. Parses anchor inputs and a fixed-seed sample once each through the
// instrumented copy (bench-results/investigation/6/instrumented/mysql.counted.mjs,
// built by bench/investigation/instrument-mysql.mjs). Every result is checked against
// the baseline oracle, so the copy must reproduce the recorded outcome. No loop is timed.
//
// Usage (from the package directory):
//   node bench/investigation/task6-dynamic.mjs [--out <dir>] [--sample <n>] [--seed <n>]
// Defaults: out bench-results/investigation/6, sample 300, seed 6.

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCorpusManifest, readFrozenIdentity } from '../manifest.mjs';
import { encodeValue, errorRecord, readOracleFile } from '../oracle.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..', '..'));
const BUILD_PATH = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const EXPECTED_SHA = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';
const COPY_PATH = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '6', 'instrumented', 'mysql.counted.mjs');
const COPY_META = COPY_PATH.replace(/\.mjs$/, '.meta.json');
const ORACLE_PATH = path.join(PACKAGE_DIR, 'bench-results', 'oracle-baseline.jsonl');

const flag = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : process.argv[at + 1];
};
const OUT_DIR = path.resolve(flag('--out', path.join(PACKAGE_DIR, 'bench-results', 'investigation', '6')));
const SAMPLE = Number(flag('--sample', '300'));
const SEED = Number(flag('--seed', '6'));

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
if (sha256(readFileSync(BUILD_PATH)) !== EXPECTED_SHA) throw new Error('build hash mismatch');

// Copy must be the one generated from this build.
const copyMeta = JSON.parse(readFileSync(COPY_META, 'utf8'));
if (copyMeta.source.sha256 !== EXPECTED_SHA) throw new Error('instrumented copy was not made from this build');
const copySha = sha256(readFileSync(COPY_PATH));
if (copySha !== copyMeta.copy.sha256) throw new Error('instrumented copy changed after generation');

// Manifest drift check, then the SQL strings (the manifest in bench-results has no SQL text).
const frozen = readFrozenIdentity();
const manifest = buildCorpusManifest();
if (manifest.identitySha256 !== frozen.identitySha256) throw new Error('manifest drift');
const inputs = manifest.inputs;

// Baseline outcomes, keyed by ID.
const oracle = readOracleFile(ORACLE_PATH);
const baseline = new Map(oracle.lines.map((line) => {
  const row = JSON.parse(line);
  return [row.id, row];
}));
if (baseline.size !== inputs.length) throw new Error('oracle size differs from manifest');

const { Parser: CountedParser } = await import(pathToFileURL(COPY_PATH).href);
// Counters right after import: the grammar IIFE runs at module load, before any parse.
const moduleInitCounts = { ...globalThis.__benchCounts };
const counters = () => globalThis.__benchCounts;
const resetCounters = () => { globalThis.__benchCounts = Object.create(null); };

// Caller-style call: one reused parser, fresh options literal, as in the worker.
const parser = new CountedParser();
function runOne(sql) {
  resetCounters();
  let outcome;
  try {
    outcome = { ok: true, value: parser.astify(sql, { database: 'MySQL' }) };
  } catch (err) {
    outcome = { ok: false, error: errorRecord(err) };
  }
  const counts = { ...counters() };
  return { outcome, counts };
}

// Outcome must match the baseline oracle for this ID, using the oracle encoding.
function matchesBaseline(id, outcome) {
  const row = baseline.get(id);
  if (outcome.ok) {
    return row.ok === true && JSON.stringify(encodeValue(outcome.value)) === JSON.stringify(row.result);
  }
  return row.ok === false && JSON.stringify(encodeValue(outcome.error)) === JSON.stringify(row.error);
}

const sumPrefix = (counts, prefix) => Object.entries(counts).filter(([k]) => k.startsWith(prefix)).reduce((s, [, v]) => s + v, 0);
const summarize = (id, bytes, ok, counts) => ({
  id,
  bytes,
  ok,
  parseCalls: counts['parse:call'] ?? 0,
  initializer: counts['parse:initializer'] ?? 0,
  expectationObjects: (counts['expect:literal'] ?? 0) + (counts['expect:class'] ?? 0) + (counts['expect:any'] ?? 0),
  ruleCalls: sumPrefix(counts, 'rule:'),
  distinctRules: Object.keys(counts).filter((k) => k.startsWith('rule:')).length,
  actionCalls: counts.action ?? 0,
  grammarIifeInCall: counts['module:grammarIife'] ?? 0,
});

// Anchor inputs: shortest, median, 90th percentile and longest successful inputs (by UTF-8 bytes),
// plus the first rejected input in manifest order. Ties break on manifest order.
const byteLen = (sql) => Buffer.byteLength(sql, 'utf8');
const okInputs = inputs.filter((x) => baseline.get(x.id).ok === true).map((x) => ({ ...x, bytes: byteLen(x.sql) }));
const sortedOk = [...okInputs].sort((a, b) => a.bytes - b.bytes || (a.id < b.id ? -1 : 1));
const pick = (q) => sortedOk[Math.min(sortedOk.length - 1, Math.floor(q * sortedOk.length))];
const anchors = [
  ['shortest ok', sortedOk[0]],
  ['median ok', pick(0.5)],
  ['p90 ok', pick(0.9)],
  ['longest ok', sortedOk[sortedOk.length - 1]],
  ['first rejection', inputs.find((x) => baseline.get(x.id).ok === false) && { ...inputs.find((x) => baseline.get(x.id).ok === false), bytes: byteLen(inputs.find((x) => baseline.get(x.id).ok === false).sql) }],
];

// Warm the instrumented module once on an anchor, then parse each anchor once for counts. This is not a timing loop.
const anchorRows = [];
for (const [label, item] of anchors) {
  const { outcome, counts } = runOne(item.sql);
  const match = matchesBaseline(item.id, outcome);
  if (!match) throw new Error(`instrumented copy differs from baseline oracle for ${item.id}`);
  anchorRows.push({ label, ...summarize(item.id, item.bytes, outcome.ok, counts), sql: item.sql.length > 160 ? `${item.sql.slice(0, 157)}...` : item.sql });
}

// Fixed-seed sample (mulberry32). Each sampled ID is parsed once and checked against the oracle.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const chosen = new Set();
while (chosen.size < Math.min(SAMPLE, inputs.length)) chosen.add(Math.floor(rand() * inputs.length));
const sample = [...chosen].sort((a, b) => a - b).map((i) => ({ ...inputs[i], bytes: byteLen(inputs[i].sql) }));

const rows = [];
let mismatches = 0;
const invariantBreaks = [];
for (const item of sample) {
  const { outcome, counts } = runOne(item.sql);
  if (!matchesBaseline(item.id, outcome)) mismatches += 1;
  const s = summarize(item.id, item.bytes, outcome.ok, counts);
  rows.push(s);
  if (s.parseCalls !== 1 || s.initializer !== 1 || s.grammarIifeInCall !== 0) invariantBreaks.push(item.id);
}
if (mismatches > 0) throw new Error(`${mismatches} sampled IDs differ from baseline oracle`);

// Expectation objects must be constant per parse (all peg$e constants run on every call).
const expectValues = new Set(rows.map((r) => r.expectationObjects));
const expectCheck = [...expectValues];

const stats = (values) => {
  const v = [...values].sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  const mean = v.reduce((s, x) => s + x, 0) / v.length;
  return { n: v.length, min: v[0], median: q(0.5), p90: q(0.9), max: v[v.length - 1], mean: Number(mean.toFixed(2)) };
};

// Proxy for the fixed share of per-parse work (counts only, not time).
// Fixed per-parse allocations: 1,727 closures directly under peg$parse, 613 expectation
// objects, 5 initializer object literals and 2 Sets (static counts, build AST inventory).
const FIXED_ALLOCATIONS = 1727 + 613 + 5 + 2;
const perInput = rows.map((r) => ({ bytes: r.bytes, ruleCalls: r.ruleCalls, actionCalls: r.actionCalls }));
const variableEvents = perInput.map((r) => r.ruleCalls + r.actionCalls);
const shareOfSample = (fixed, variable) => fixed / (fixed + variable);
const meanVar = variableEvents.reduce((s, x) => s + x, 0) / variableEvents.length;
const proxy = {
  fixedAllocationsPerParse: FIXED_ALLOCATIONS,
  meanVariableRuleAndActionCallsPerParse: Number(meanVar.toFixed(1)),
  estimatedFixedShareOfCallEvents: {
    label: 'ESTIMATE (count proxy, not timed): fixed allocations / (fixed allocations + rule and action calls), averaged over sampled inputs',
    value: Number((perInput.reduce((s, r) => s + shareOfSample(FIXED_ALLOCATIONS, r.ruleCalls + r.actionCalls), 0) / perInput.length).toFixed(3)),
    shortInput: Number(shareOfSample(FIXED_ALLOCATIONS, anchorRows[0].ruleCalls + anchorRows[0].actionCalls).toFixed(3)),
    longInput: Number(shareOfSample(FIXED_ALLOCATIONS, anchorRows[3].ruleCalls + anchorRows[3].actionCalls).toFixed(3)),
  },
};

const result = {
  schema: 'node-sql-parser-investigation/task6-dynamic/v1',
  build: { path: 'build/mysql.mjs', sha256: EXPECTED_SHA },
  instrumentedCopy: { path: path.relative(PACKAGE_DIR, COPY_PATH), sha256: copySha, sourceSha256: copyMeta.source.sha256 },
  manifest: { identitySha256: manifest.identitySha256, inputs: inputs.length },
  oracle: { path: 'bench-results/oracle-baseline.jsonl', sha256: oracle.sha256 },
  moduleInitCounts,
  seed: SEED,
  sampleSize: sample.length,
  sampleOracleMismatches: mismatches,
  invariantBreaks,
  expectationObjectsPerParseValues: expectCheck,
  anchors: anchorRows,
  sampleStats: {
    ruleCalls: stats(rows.map((r) => r.ruleCalls)),
    actionCalls: stats(rows.map((r) => r.actionCalls)),
    distinctRules: stats(rows.map((r) => r.distinctRules)),
    bytes: stats(rows.map((r) => r.bytes)),
  },
  proxy,
};

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(path.join(OUT_DIR, 'dynamic-counts.json'), JSON.stringify(result, null, 2) + '\n');
writeFileSync(path.join(OUT_DIR, 'dynamic-sample.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

const md = [];
md.push('# Task 6 dynamic counts (bench/investigation/task6-dynamic.mjs)', '');
md.push(`Build \`build/mysql.mjs\` SHA-256 \`${EXPECTED_SHA}\`. Instrumented copy \`${result.instrumentedCopy.path}\` SHA-256 \`${copySha}\`. Oracle \`${oracle.sha256}\`.`, '');
md.push(`Module load (import of the copy, before any parse): ${JSON.stringify(moduleInitCounts)}. Each parse runs the initializer once and the 613 expectation constants on every call, as the anchor table shows.`, '');
md.push(`Sample: seed ${SEED}, ${sample.length} IDs drawn from ${inputs.length}. Mismatches vs baseline oracle: ${mismatches}. Invariant breaks: ${invariantBreaks.length}. Expectation objects per parse across the sample: ${expectCheck.join(', ')}.`, '');
md.push('## Anchor inputs (one parse each, counts are exact)', '', '| anchor | ID | UTF-8 bytes | ok | parse calls | initializer runs | expectation objects | rule calls | distinct rules | action calls |', '| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const r of anchorRows) md.push(`| ${r.label} | ${r.id} | ${r.bytes} | ${r.ok} | ${r.parseCalls} | ${r.initializer} | ${r.expectationObjects} | ${r.ruleCalls} | ${r.distinctRules} | ${r.actionCalls} |`);
md.push('', '## Sample distribution (exact counts over the sample)', '', '| quantity | n | min | median | p90 | max | mean |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const [name, st] of Object.entries(result.sampleStats)) md.push(`| ${name} | ${st.n} | ${st.min} | ${st.median} | ${st.p90} | ${st.max} | ${st.mean} |`);
md.push('', '## Fixed-versus-variable proxy', '', `Fixed allocations per parse (static): ${FIXED_ALLOCATIONS} (1,727 closures + 613 expectation objects + 5 initializer object literals + 2 Sets).`, '');
md.push(`${proxy.estimatedFixedShareOfCallEvents.label}: ${proxy.estimatedFixedShareOfCallEvents.value} averaged over the sample; ${proxy.estimatedFixedShareOfCallEvents.shortInput} for the shortest anchor; ${proxy.estimatedFixedShareOfCallEvents.longInput} for the longest anchor.`, '');
writeFileSync(path.join(OUT_DIR, 'dynamic-counts.md'), md.join('\n') + '\n');

console.log(JSON.stringify({ sample: sample.length, mismatches, invariantBreaks: invariantBreaks.length, expectValues: expectCheck, anchors: anchorRows.map((a) => [a.label, a.id, a.bytes, a.ruleCalls, a.actionCalls]), proxy: proxy.estimatedFixedShareOfCallEvents }, null, 2));
