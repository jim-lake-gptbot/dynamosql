// Task 13: error paths and expected-token tracking (BENCH.md section 3).
//
// Runs one input set per process, so accepted and rejected inputs are never mixed:
//   --set accepted               corpus inputs that the baseline accepts (from representative-ids.json)
//   --set rejected               the 7 corpus rejections (expression/function_statement_digest_text_error.sql,
//                                expression/functions_error.sql, expression/variables_error.sql)
//   --set supplemental-accepted  caller edge cases from bench/fixtures/edge-cases.json with expect "ok". Labelled supplemental.
//   --set supplemental-rejected  edge-case rejections plus extra malformed statements written for this task. Labelled supplemental.
//
// Counts come from the TEMPORARY errors build (/tmp/nsp-investigation/errors), which counts calls to peg$ helpers,
// expectation pushes, error builders and rule entries. Baseline error details come from the oracle for corpus
// inputs and from build/mysql.mjs (read only, through Parser.astify) for supplemental inputs.
// A sampled allocation share (V8 sampling heap profiler, interval 1 byte) is reported for each set as an
// allocation proxy. No time is measured, so no time shares are reported.
//
// Usage (from the package directory): node bench/investigation/task13-errors.mjs --set <name>

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Session } from 'node:inspector/promises';
import { astifyLike, assertProductionBuild, BUILD_MJS, loadVariant } from './lib/instrumented-grammar.mjs';
import { encodeValue, errorRecord } from '../oracle.mjs';
import { EDGE_FIXTURES_PATH } from '../edge-cases.mjs';
import { INVESTIGATION_DIR, loadBaseline, loadInputs, matchesBaseline, writeJson } from './lib/common.mjs';

const OUT_DIR = path.join(INVESTIGATION_DIR, '13');
const SCHEMA = 'node-sql-parser-investigation-task13/v1';
const SETS = ['accepted', 'rejected', 'supplemental-accepted', 'supplemental-rejected'];
const argValue = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1];
};
const setName = argValue('--set');
if (!SETS.includes(setName)) throw new Error(`--set must be one of ${SETS.join(', ')}`);

// Extra malformed statements for supplemental-rejected. Expected results are not known in advance;
// the production build is the reference.
const EXTRA_REJECTED = [
  { id: 'extra/missing-column', sql: 'SELECT FROM t' },
  { id: 'extra/dangling-operator', sql: 'SELECT 1 +' },
  { id: 'extra/unterminated-string', sql: "SELECT 'unterminated" },
  { id: 'extra/dangling-where', sql: 'SELECT * FROM t WHERE' },
  { id: 'extra/unclosed-paren', sql: 'CREATE TABLE t (id INT' },
  { id: 'extra/unterminated-backtick', sql: 'SELECT `unterminated' },
  { id: 'extra/unterminated-comment', sql: 'SELECT 1 /* open comment' },
  { id: 'extra/unclosed-values', sql: 'INSERT INTO t VALUES (1' },
  { id: 'extra/misspelled-keyword', sql: 'SELEC 1' },
  { id: 'extra/error-on-line-two', sql: 'SELECT 1;\nSELECT FROM' },
];

const HELPER_KEYS = [
  'peg$fail', 'fail.push', 'silent.inc', 'peg$literalExpectation', 'peg$classExpectation',
  'peg$anyExpectation', 'peg$endExpectation', 'peg$otherExpectation', 'peg$buildSimpleError',
  'peg$buildStructuredError', 'peg$computeLocation', 'peg$computePosDetails', 'buildMessage',
  'SyntaxError.constructor', 'peg$throw', 'peg$parse',
];
const FRAMES_OF_INTEREST = [
  'peg$fail', 'peg$literalExpectation', 'peg$classExpectation', 'peg$anyExpectation', 'peg$endExpectation',
  'peg$otherExpectation', 'peg$buildStructuredError', 'peg$buildSimpleError', 'buildMessage', 'peg$computeLocation',
  'peg$computePosDetails', 'peg$throw',
];

// Per-input counters, reset before each call.
let hits = new Map();
let ruleEntries = 0;
let actionCalls = 0;
globalThis.__nspInv = {
  rule: () => {
    ruleEntries += 1;
  },
  action: () => {
    actionCalls += 1;
  },
  hit: (name) => hits.set(name, (hits.get(name) ?? 0) + 1),
};
const resetCounters = () => {
  hits = new Map();
  ruleEntries = 0;
  actionCalls = 0;
};

function loadSet() {
  if (setName === 'accepted' || setName === 'rejected') {
    const loaded = loadInputs();
    const baseline = loadBaseline(loaded.inputs);
    const rep = JSON.parse(readFileSync(path.join(INVESTIGATION_DIR, '7', 'representative-ids.json'), 'utf8')).ids;
    const wanted = new Set(rep.filter((r) => (setName === 'accepted' ? r.ok : !r.ok)).map((r) => r.id));
    const inputs = loaded.inputs.filter((i) => wanted.has(i.id)).map((i) => ({ id: i.id, sql: i.sql, source: 'corpus' }));
    return { inputs, baseline };
  }
  const fixtures = JSON.parse(readFileSync(EDGE_FIXTURES_PATH, 'utf8'));
  if (setName === 'supplemental-accepted') {
    return {
      inputs: fixtures.filter((f) => f.expect === 'ok').map((f) => ({ id: `edge/${f.id}`, sql: f.sql, source: 'supplemental: bench/fixtures/edge-cases.json' })),
      baseline: null,
    };
  }
  const fromFixtures = fixtures.filter((f) => f.expect === 'error').map((f) => ({ id: `edge/${f.id}`, sql: f.sql, source: 'supplemental: bench/fixtures/edge-cases.json' }));
  const extra = EXTRA_REJECTED.map((e) => ({ id: e.id, sql: e.sql, source: 'supplemental: written for task 13' }));
  return { inputs: [...fromFixtures, ...extra], baseline: null };
}

const buildSha = assertProductionBuild();
const { inputs, baseline } = loadSet();
if (inputs.length === 0) throw new Error(`set ${setName} is empty`);
const variant = await loadVariant('errors');
const mod = await import(pathToFileURL(BUILD_MJS).href);
const production = new mod.Parser();

// Parses one input and returns the raw result or error, with a snapshot of the counters. No encoding here,
// so sampled allocations are parser allocations only.
function parseCapture(sql, parse) {
  resetCounters();
  try {
    return { threw: false, value: astifyLike(parse, sql), counters: snapshot() };
  } catch (error) {
    return { threw: true, error, counters: snapshot() };
  }
}

// Turns a captured parse into the oracle encoding and error record (after sampling stops).
function outcomeOf(cap) {
  if (!cap.threw) return { ok: true, encoded: JSON.stringify(encodeValue(cap.value)), counters: cap.counters };
  const rec = errorRecord(cap.error);
  return {
    ok: false,
    encoded: JSON.stringify(encodeValue(rec)),
    error: { name: rec.name, message: rec.message, location: rec.location },
    counters: cap.counters,
    expectedCount: Array.isArray(cap.error.expected) ? cap.error.expected.length : null,
    distinctExpected: Array.isArray(cap.error.expected) ? new Set(cap.error.expected.map((e) => JSON.stringify(e))).size : null,
  };
}

function snapshot() {
  const out = Object.fromEntries(HELPER_KEYS.map((k) => [k, hits.get(k) ?? 0]));
  out.ruleEntries = ruleEntries;
  out.actionCalls = actionCalls;
  return out;
}

// Sampled allocation share for the set. Each parse is sampled on its own, so harness work is excluded.
const session = new Session();
session.connect();
const captures = [];
for (const input of inputs) {
  await session.post('HeapProfiler.startSampling', { samplingInterval: 1, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  const cap = parseCapture(input.sql, variant.parse);
  const { profile } = await session.post('HeapProfiler.stopSampling');
  captures.push({ input, cap, profile: profile });
}
await session.post('HeapProfiler.disable').catch(() => {});

let mismatchesVsBaseline = 0;
let mismatchesVsProduction = 0;
const perInput = [];
for (const { input, cap } of captures) {
  const ours = outcomeOf(cap);
  let theirs;
  try {
    const value = production.astify(input.sql, { database: 'MySQL' });
    theirs = { ok: true, encoded: JSON.stringify(encodeValue(value)) };
  } catch (err) {
    const rec = errorRecord(err);
    theirs = { ok: false, encoded: JSON.stringify(encodeValue(rec)), error: { name: rec.name, message: rec.message, location: rec.location } };
  }
  let baselineAgrees = null;
  if (baseline && baseline.byId.has(input.id)) {
    baselineAgrees = matchesBaseline(ours, baseline.byId.get(input.id));
    if (!baselineAgrees) mismatchesVsBaseline += 1;
  }
  const productionAgrees = ours.ok === theirs.ok && ours.encoded === theirs.encoded;
  if (!productionAgrees) mismatchesVsProduction += 1;
  perInput.push({
    id: input.id,
    source: input.source,
    utf8Bytes: Buffer.byteLength(input.sql, 'utf8'),
    sql: input.sql,
    ok: ours.ok,
    error: ours.error ?? null,
    expectedCount: ours.expectedCount ?? null,
    distinctExpected: ours.distinctExpected ?? null,
    counters: ours.counters,
    baselineAgrees,
    productionAgrees,
    productionError: theirs.error ?? null,
  });
}

// Inclusive allocation counts over every sampled parse.
const tree = new Map();
const walk = (node, parent) => {
  tree.set(node.id, { name: node.callFrame.functionName || '(anon)', parent, node });
  for (const child of node.children ?? []) walk(child, node.id);
};
const framesAbove = (id) => {
  const names = [];
  let cur = id;
  while (cur !== null && cur !== undefined) {
    const e = tree.get(cur);
    if (!e) break;
    names.push(e.name);
    cur = e.parent;
  }
  return names;
};
const inclusive = Object.fromEntries(FRAMES_OF_INTEREST.map((f) => [f, { samples: 0, bytes: 0 }]));
let totalSamples = 0;
let totalBytes = 0;
for (const { profile } of captures) {
  tree.clear();
  walk(profile.head, null);
  for (const s of profile.samples) {
    const names = framesAbove(s.nodeId);
    totalSamples += 1;
    totalBytes += s.size;
    for (const f of FRAMES_OF_INTEREST) {
      if (names.includes(f)) {
        inclusive[f].samples += 1;
        inclusive[f].bytes += s.size;
      }
    }
  }
}

// Set totals.
const sum = (fn) => perInput.reduce((n, r) => n + fn(r), 0);
const accepted = perInput.filter((r) => r.ok);
const rejected = perInput.filter((r) => !r.ok);
const sumCounter = (list, key) => list.reduce((n, r) => n + (r.counters[key] ?? 0), 0);
const totals = {
  inputs: perInput.length,
  accepted: accepted.length,
  rejected: rejected.length,
  utf8Bytes: sum((r) => r.utf8Bytes),
  counters: Object.fromEntries(HELPER_KEYS.concat(['ruleEntries', 'actionCalls']).map((k) => [k, sumCounter(perInput, k)])),
  countersPerInputAccepted: accepted.length ? Object.fromEntries(HELPER_KEYS.concat(['ruleEntries']).map((k) => [k, +(sumCounter(accepted, k) / accepted.length).toFixed(2)])) : null,
  countersPerInputRejected: rejected.length ? Object.fromEntries(HELPER_KEYS.concat(['ruleEntries']).map((k) => [k, +(sumCounter(rejected, k) / rejected.length).toFixed(2)])) : null,
  sampledAllocations: totalSamples,
  sampledBytes: totalBytes,
  inclusiveAllocationShare: Object.fromEntries(FRAMES_OF_INTEREST.map((f) => [f, {
    samples: inclusive[f].samples,
    sampleShare: totalSamples ? +(inclusive[f].samples / totalSamples).toFixed(4) : null,
    bytes: inclusive[f].bytes,
    byteShare: totalBytes ? +(inclusive[f].bytes / totalBytes).toFixed(4) : null,
  }])),
};

const summary = {
  schema: SCHEMA,
  task: 13,
  set: setName,
  build: { path: 'build/mysql.mjs', sha256: buildSha, note: 'reference for supplemental inputs; corpus inputs use the oracle' },
  instrumented: { tempGrammar: variant.path, sha256: variant.sha256, grammarSha256: variant.grammarSha256, options: variant.options, injected: variant.injected },
  inputSource: setName.startsWith('supplemental') ? 'supplemental (labelled, not corpus)' : 'DynamoSQL corpus, representative-ids.json',
  baselineSha256: baseline?.sha256 ?? null,
  mismatchesVsBaselineOracle: mismatchesVsBaseline,
  mismatchesVsProductionBuild: mismatchesVsProduction,
  totals,
  rejections: perInput.filter((r) => !r.ok).map((r) => ({
    id: r.id,
    sql: r.sql,
    message: r.error.message,
    name: r.error.name,
    location: r.error.location,
    expectedEntries: r.expectedCount,
    distinctExpected: r.distinctExpected,
    productionAgrees: r.productionAgrees,
    baselineAgrees: r.baselineAgrees,
  })),
  notes: [
    'Counters are exact per call. Helper counts include the per-call prologue, where peggy creates expectation constants at the start of every parse.',
    'allocation shares are sampled proxies, not time shares. No timing was run.',
    'expectedEntries is the length of the raw expected array that peggy passes to the error builder. distinctExpected removes duplicates.',
  ],
};

mkdirSync(OUT_DIR, { recursive: true });
writeJson(path.join(OUT_DIR, `${setName}-summary.json`), summary);
writeFileSync(path.join(OUT_DIR, `${setName}-by-input.jsonl`), `${perInput.map((r) => JSON.stringify(r)).join('\n')}\n`);
console.log(JSON.stringify({
  set: setName,
  inputs: perInput.length,
  accepted: accepted.length,
  rejected: rejected.length,
  peg$failCalls: totals.counters['peg$fail'],
  expectationPushes: totals.counters['fail.push'],
  errorBuilds: totals.counters['peg$buildStructuredError'],
  mismatchesVsBaselineOracle: mismatchesVsBaseline,
  mismatchesVsProductionBuild: mismatchesVsProduction,
}));
process.exitCode = mismatchesVsBaseline === 0 && mismatchesVsProduction === 0 ? 0 : 1;
