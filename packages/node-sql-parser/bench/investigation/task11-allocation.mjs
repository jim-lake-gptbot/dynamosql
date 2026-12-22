// Task 11: allocation stacks and occurrence counts for AST construction (BENCH.md section 3).
//
// Uses the TEMPORARY alloc build (/tmp/nsp-investigation/alloc). Two measurements per input:
//   exact      action and initializer-helper call counts from injected counters (one per call).
//   sampled    V8 sampling heap profiler (HeapProfiler.startSampling) with samplingInterval 1 byte,
//              which records about one sample per allocation, including allocations that were later collected.
//              Sample counts are approximate allocation counts. Bytes are sampled object sizes.
// Each sample is attributed to the nearest frame of each kind (action peg$fN, rule peg$parse*, initializer
// helper, leaf). Attribution does not time anything. Heap sampling slows the parse, so no timing is reported.
//
// Usage (from the package directory): node bench/investigation/task11-allocation.mjs [--ids <file.json>]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Session } from 'node:inspector/promises';
import { astifyLike, assertProductionBuild, INITIALIZER_HELPERS, loadVariant, renderMysqlGrammar } from './lib/instrumented-grammar.mjs';
import { mapFromFiles } from './lib/action-map.mjs';
import { INVESTIGATION_DIR, loadBaseline, loadInputs, matchesBaseline, outcomeFromThunk, writeJson } from './lib/common.mjs';
import { familyOf } from '../corpus.mjs';

const OUT_DIR = path.join(INVESTIGATION_DIR, '11');
const SCHEMA = 'node-sql-parser-investigation-task11/v1';
const HELPERS = new Set(INITIALIZER_HELPERS);
const argValue = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1];
};

const buildSha = assertProductionBuild();
const loaded = loadInputs();
const baseline = loadBaseline(loaded.inputs);
const idsFile = argValue('--ids') ?? path.join(INVESTIGATION_DIR, '7', 'representative-ids.json');
const rows = JSON.parse(readFileSync(path.resolve(idsFile), 'utf8')).ids;
const wanted = new Set(rows.map((r) => r.id));
const selected = loaded.inputs.filter((input) => wanted.has(input.id));
if (selected.length !== wanted.size) throw new Error('selection does not match manifest');
const recById = new Map(loaded.records.map((r) => [r.id, r]));

// Exact counters installed for the alloc build.
const actionCalls = new Map();
const helperCalls = new Map();
const counters = {
  action: (name) => actionCalls.set(name, (actionCalls.get(name) ?? 0) + 1),
  hit: (name) => helperCalls.set(name, (helperCalls.get(name) ?? 0) + 1),
};
globalThis.__nspInv = counters;

const variant = await loadVariant('alloc');
const mapping = mapFromFiles(variant.path, renderMysqlGrammar());
const session = new Session();
session.connect();

// Tree walk: node id -> { node, parent }.
function indexTree(head) {
  const byId = new Map();
  const stack = [{ node: head, parent: null }];
  while (stack.length > 0) {
    const { node, parent } = stack.pop();
    byId.set(node.id, { node, parent });
    for (const child of node.children ?? []) stack.push({ node: child, parent: node.id });
  }
  return byId;
}

const frameName = (node) => node.callFrame.functionName || '(anon)';

// Returns the names of the frames above a sample's node, innermost first (the root '(root)' is excluded).
function framesOf(byId, nodeId) {
  const names = [];
  let cur = nodeId;
  while (cur !== null && cur !== undefined) {
    const entry = byId.get(cur);
    if (!entry) break;
    const name = frameName(entry.node);
    if (name !== '(root)') names.push(name);
    cur = entry.parent;
  }
  return names;
}

const PEG_F = /^peg\$f\d+$/;
const PEG_RULE = /^peg\$parse\w*$/;

function attribute(frames) {
  const action = frames.find((f) => PEG_F.test(f)) ?? null;
  const rule = frames.find((f) => PEG_RULE.test(f)) ?? null;
  const helper = frames.find((f) => HELPERS.has(f)) ?? null;
  return { action, rule, helper, leaf: frames[0] ?? '(none)' };
}

// Parses without encoding. Returns the value or the thrown error, for comparison after sampling stops.
function parseCapture(sql) {
  try {
    return { threw: false, value: astifyLike(variant.parse, sql) };
  } catch (error) {
    return { threw: true, error };
  }
}

const add = (map, key, bytes) => {
  const cur = map.get(key) ?? { samples: 0, bytes: 0 };
  cur.samples += 1;
  cur.bytes += bytes;
  map.set(key, cur);
};

const totals = { samples: 0, bytes: 0 };
const byAction = new Map();
const byRule = new Map();
const byHelper = new Map();
const byLeaf = new Map();
const byStack = new Map(); // three innermost frames -> counts
const famAgg = new Map();
const perId = [];
let mismatches = 0;
const started = Date.now();

for (const input of selected) {
  actionCalls.clear();
  helperCalls.clear();
  // Sampling covers the parse call only. Encoding and the oracle comparison run after the stop, so
  // harness allocations are not counted as parser allocations.
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: 1,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  const raw = parseCapture(input.sql);
  const { profile } = await session.post('HeapProfiler.stopSampling');
  const outcome = outcomeFromThunk(() => { if (raw.threw) throw raw.error; return raw.value; });
  if (!matchesBaseline(outcome, baseline.byId.get(input.id))) mismatches += 1;

  const tree = indexTree(profile.head);
  const local = { samples: 0, bytes: 0, byAction: new Map(), byRule: new Map(), byHelper: new Map(), byLeaf: new Map() };
  for (const sample of profile.samples) {
    const frames = framesOf(tree, sample.nodeId);
    const a = attribute(frames);
    totals.samples += 1;
    totals.bytes += sample.size;
    local.samples += 1;
    local.bytes += sample.size;
    add(byAction, a.action ?? '(no action frame)', sample.size);
    add(byRule, a.rule ?? '(no rule frame)', sample.size);
    add(byHelper, a.helper ?? '(no helper frame)', sample.size);
    add(byLeaf, a.leaf, sample.size);
    add(byStack, frames.slice(0, 3).join(' < ') || '(none)', sample.size);
    add(local.byAction, a.action ?? '(no action frame)', sample.size);
    add(local.byRule, a.rule ?? '(no rule frame)', sample.size);
    add(local.byHelper, a.helper ?? '(no helper frame)', sample.size);
    add(local.byLeaf, a.leaf, sample.size);
  }
  const family = familyOf(input.id.slice(0, input.id.lastIndexOf('#')));
  const fam = famAgg.get(family) ?? { calls: 0, bytes: 0, samples: 0, actionCalls: 0, helperCalls: 0 };
  fam.calls += 1;
  fam.bytes += recById.get(input.id).utf8Bytes;
  fam.samples += local.samples;
  fam.actionCalls += [...actionCalls.values()].reduce((n, v) => n + v, 0);
  fam.helperCalls += [...helperCalls.values()].reduce((n, v) => n + v, 0);
  famAgg.set(family, fam);
  perId.push({
    id: input.id,
    family,
    utf8Bytes: recById.get(input.id).utf8Bytes,
    ok: outcome.ok,
    sampledAllocations: local.samples,
    sampledBytes: local.bytes,
    actionCalls: Object.fromEntries(actionCalls),
    actionCallTotal: [...actionCalls.values()].reduce((n, v) => n + v, 0),
    helperCalls: Object.fromEntries(helperCalls),
    helperCallTotal: [...helperCalls.values()].reduce((n, v) => n + v, 0),
    sampledByHelper: Object.fromEntries([...local.byHelper].map(([k, v]) => [k, v.samples])),
  });
}
await session.post('HeapProfiler.disable').catch(() => {});

// Exact counts over all selected inputs.
const exactActions = new Map();
const exactHelpers = new Map();
for (const row of perId) {
  for (const [k, v] of Object.entries(row.actionCalls)) exactActions.set(k, (exactActions.get(k) ?? 0) + v);
  for (const [k, v] of Object.entries(row.helperCalls)) exactHelpers.set(k, (exactHelpers.get(k) ?? 0) + v);
}

const actionRows = [...exactActions.entries()].map(([name, calls]) => {
  const map = mapping.mapping[name] ?? { rules: [], firstLine: null, kinds: [] };
  const sampled = byAction.get(name) ?? { samples: 0, bytes: 0 };
  return {
    action: name,
    rules: map.rules,
    grammarLine: map.firstLine,
    kinds: map.kinds,
    exactCalls: calls,
    sampledAllocations: sampled.samples,
    sampledBytes: sampled.bytes,
  };
});
actionRows.sort((a, b) => b.sampledBytes - a.sampledBytes || (a.action < b.action ? -1 : 1));

const ruleRows = [...byRule.entries()].map(([rule, v]) => ({ rule, sampledAllocations: v.samples, sampledBytes: v.bytes }))
  .sort((a, b) => b.sampledBytes - a.sampledBytes);
const helperRows = INITIALIZER_HELPERS.map((name) => ({
  helper: name,
  exactCalls: exactHelpers.get(name) ?? 0,
  sampledAllocationsInside: byHelper.get(name)?.samples ?? 0,
  sampledBytesInside: byHelper.get(name)?.bytes ?? 0,
})).sort((a, b) => b.sampledBytesInside - a.sampledBytesInside);
const leafRows = [...byLeaf.entries()].map(([leaf, v]) => ({ leaf, sampledAllocations: v.samples, sampledBytes: v.bytes }))
  .sort((a, b) => b.sampledBytes - a.sampledBytes).slice(0, 40);
const stackRows = [...byStack.entries()].map(([stack, v]) => ({ innermostThreeFrames: stack, sampledAllocations: v.samples, sampledBytes: v.bytes }))
  .sort((a, b) => b.sampledAllocations - a.sampledAllocations).slice(0, 40);

const famRows = [...famAgg.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([family, f]) => ({
  family,
  calls: f.calls,
  utf8Bytes: f.bytes,
  sampledAllocations: f.samples,
  sampledPerKiB: +(f.samples / (f.bytes / 1024)).toFixed(1),
  actionCalls: f.actionCalls,
  helperCalls: f.helperCalls,
}));

const summary = {
  schema: SCHEMA,
  task: 11,
  build: { path: 'build/mysql.mjs', sha256: buildSha, note: 'oracle check only, not used for counts' },
  instrumented: { tempGrammar: variant.path, sha256: variant.sha256, grammarSha256: variant.grammarSha256, options: variant.options },
  selection: idsFile,
  baselineSha256: baseline.sha256,
  oracleMismatchesInRun: mismatches,
  actionMapping: mapping.stats,
  totals: {
    calls: selected.length,
    utf8Bytes: perId.reduce((n, r) => n + r.utf8Bytes, 0),
    exactActionCalls: [...exactActions.values()].reduce((n, v) => n + v, 0),
    exactHelperCalls: [...exactHelpers.values()].reduce((n, v) => n + v, 0),
    sampledAllocations: totals.samples,
    sampledBytes: totals.bytes,
  },
  actionsByBytes: actionRows.slice(0, 40),
  rulesByBytes: ruleRows.slice(0, 30),
  helpers: helperRows,
  leafFramesByBytes: leafRows,
  innermostStacks: stackRows,
  families: famRows,
  notes: [
    'exactActionCalls and exactHelperCalls count every call (injected counters), so they are exact.',
    'sampledAllocations and sampledBytes come from the sampling heap profiler at interval 1 byte, so they are approximate allocation counts.',
    'Attribution uses the nearest frame of each kind. An allocation made inside a helper called from an action is counted under the helper and under that action.',
    'Samples with no action frame come from the harness or the rule dispatch code.',
    'No timing is reported. Heap sampling slows the parse.',
  ],
  elapsedMsAllocationRunOnly: Date.now() - started,
};

// Fixed per-call allocation: the same sampling, on inputs with almost no grammar work. A parse call
// re-creates every rule and action closure and every expectation constant inside peg$parse (see the static inventory).
const FIXED_INPUTS = ['', 'SELECT 1', 'SELECT id, name FROM users WHERE id = 1 AND name IS NOT NULL'];
const FIXED_REPS = 200;
const fixedPerCall = [];
for (const sql of FIXED_INPUTS) {
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: 1,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  for (let i = 0; i < FIXED_REPS; i += 1) {
    parseCapture(sql);
  }
  const { profile } = await session.post('HeapProfiler.stopSampling');
  const bytes = profile.samples.reduce((n, x) => n + x.size, 0);
  const tree = indexTree(profile.head);
  const leafPeg = profile.samples.filter((x) => frameName(tree.get(x.nodeId).node) === 'peg$parse').length;
  fixedPerCall.push({
    input: sql,
    reps: FIXED_REPS,
    sampledAllocationsPerCall: +(profile.samples.length / FIXED_REPS).toFixed(1),
    sampledBytesPerCall: Math.round(bytes / FIXED_REPS),
    leafPeg$parseSamplesPerCall: +(leafPeg / FIXED_REPS).toFixed(1),
  });
}
await session.post('HeapProfiler.disable').catch(() => {});

summary.fixedPerCall = {
  note: 'Diagnostic estimate, sampled at 1-byte interval over 200 calls per input. Not exact counts.',
  closuresPerParseCall: 'see static inventory: rule functions + action functions + inner helper functions declared inside peg$parse',
  inputs: fixedPerCall,
};

mkdirSync(OUT_DIR, { recursive: true });
writeJson(path.join(OUT_DIR, 'allocation-summary.json'), summary);
writeJson(path.join(OUT_DIR, 'action-map.json'), { stats: mapping.stats, mapping: mapping.mapping, note: 'Generated peg$fN to grammar rule and rendered-grammar line (renderGrammar output).' });
writeFileSync(path.join(OUT_DIR, 'allocation-by-id.jsonl'), `${perId.map((r) => JSON.stringify(r)).join('\n')}\n`);

console.log(JSON.stringify({
  calls: summary.totals.calls,
  utf8Bytes: summary.totals.utf8Bytes,
  exactActionCalls: summary.totals.exactActionCalls,
  exactHelperCalls: summary.totals.exactHelperCalls,
  sampledAllocations: summary.totals.sampledAllocations,
  sampledBytes: summary.totals.sampledBytes,
  oracleMismatches: mismatches,
  actionMapping: mapping.stats,
  topActions: actionRows.slice(0, 5).map((r) => `${r.action}:${r.rules[0] ?? ''}:${r.exactCalls}`),
}));
process.exitCode = mismatches === 0 ? 0 : 1;
