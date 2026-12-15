// Task 7: count PEG rule entries, failures and repeated visits (BENCH.md section 3).
//
// Uses the TEMPORARY trace build of pegjs/mysql.pegjs (/tmp/nsp-investigation/trace), never build/.
// Peggy emits rule.enter, rule.match and rule.fail events, which are strictly nested. The tracer pairs
// each enter with its exit on a stack, so every visit has an exact outcome.
//   visit index   the n-th time this rule was entered at this offset in this statement (n = 1 is the first).
//   repeated      a visit with index > 1. Peggy caching is off, so each repeat re-parses the same text.
//   failed repeat a repeated visit whose outcome is rule.fail (wasted retry).
// Counts are exact for the selected inputs. Diagnostic estimates (per KiB) are labelled as such.
// No timing is taken in this script.
//
// Usage (from the package directory):
//   node bench/investigation/task7-backtracking.mjs                      representative IDs (default)
//   node bench/investigation/task7-backtracking.mjs --all                full manifest, supplementary run
//   node bench/investigation/task7-backtracking.mjs --ids <file.json>    IDs from a JSON file (array or {ids})

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { astifyLike, assertProductionBuild, loadVariant } from './lib/instrumented-grammar.mjs';
import { familyOf } from '../corpus.mjs';
import { INVESTIGATION_DIR, loadBaseline, loadInputs, matchesBaseline, outcomeFromThunk, writeJson } from './lib/common.mjs';

const OUT_DIR = path.join(INVESTIGATION_DIR, '7');
const SCHEMA = 'node-sql-parser-investigation-task7/v1';
const KIB = 1024;

const argAfter = (name) => {
  const at = process.argv.indexOf(name);
  if (at === -1) return null;
  if (at + 1 >= process.argv.length) throw new Error(`${name} requires a value`);
  return process.argv[at + 1];
};

// Per-statement visit tracker. Pairs enter events with their exit events on a stack.
class VisitTracer {
  constructor() {
    this.reset();
  }

  reset() {
    this.stack = [];
    this.repeatEdges = []; // one record per repeated visit: calling rule, rule, offset, index, outcome
    this.seen = new Map(); // key `${rule}@${offset}` -> visits so far
    this.perRule = new Map(); // rule -> counters
    this.enters = 0;
    this.maxDepth = 0;
    this.unbalanced = 0;
  }

  ruleStats(rule) {
    let s = this.perRule.get(rule);
    if (!s) {
      s = { enter: 0, match: 0, fail: 0, repeated: 0, failedRepeated: 0, maxIndex: 0, maxIndexOffset: -1 };
      this.perRule.set(rule, s);
    }
    return s;
  }

  trace(event) {
    if (event.type === 'rule.enter') {
      const offset = event.location.start.offset;
      const key = `${event.rule}@${offset}`;
      const index = (this.seen.get(key) ?? 0) + 1;
      this.seen.set(key, index);
      const parent = this.stack.length > 0 ? this.stack[this.stack.length - 1].rule : '(start)';
      const edge = index > 1 ? { parent, rule: event.rule, offset, index, outcome: null } : null;
      if (edge) this.repeatEdges.push(edge);
      this.stack.push({ rule: event.rule, offset, index, edge });
      if (this.stack.length > this.maxDepth) this.maxDepth = this.stack.length;
      const s = this.ruleStats(event.rule);
      s.enter += 1;
      if (index > 1) s.repeated += 1;
      if (index > s.maxIndex) {
        s.maxIndex = index;
        s.maxIndexOffset = offset;
      }
      this.enters += 1;
      return;
    }
    const top = this.stack.pop();
    if (!top || top.rule !== event.rule) {
      this.unbalanced += 1;
      return;
    }
    const s = this.ruleStats(event.rule);
    if (event.type === 'rule.match') {
      s.match += 1;
    } else if (event.type === 'rule.fail') {
      s.fail += 1;
      if (top.index > 1) s.failedRepeated += 1;
    } else {
      this.unbalanced += 1;
      return;
    }
    if (top.edge) top.edge.outcome = event.type === 'rule.match' ? 'match' : 'fail';
  }
}

function sqlSnippet(sql, offset, radius = 40) {
  const from = Math.max(0, offset - radius);
  const to = Math.min(sql.length, offset + radius);
  return { offset, snippet: sql.slice(from, to), prefix: from > 0 ? '...' : '', suffix: to < sql.length ? '...' : '' };
}

const buildSha = assertProductionBuild();
const loaded = loadInputs();
const baseline = loadBaseline(loaded.inputs);

let selected;
let selectionLabel;
if (process.argv.includes('--all')) {
  selected = loaded.inputs;
  selectionLabel = 'full manifest (supplementary)';
} else {
  const idsFile = argAfter('--ids') ?? path.join(OUT_DIR, 'representative-ids.json');
  const raw = JSON.parse(readFileSync(path.resolve(idsFile), 'utf8'));
  const ids = new Set(Array.isArray(raw) ? raw : raw.ids.map((r) => r.id));
  selected = loaded.inputs.filter((input) => ids.has(input.id));
  if (selected.length !== ids.size) throw new Error(`selection names ${ids.size} IDs, manifest matched ${selected.length}`);
  selectionLabel = `${path.relative(process.cwd(), path.resolve(idsFile))} (${selected.length} IDs)`;
}

const variant = await loadVariant('trace');
const tracer = new VisitTracer();
const { parse } = variant;

const agg = new Map(); // rule -> totals across selected IDs
const famAgg = new Map(); // family -> { bytes, calls, enters, repeated, failedRepeated, perRule: Map }
const perId = [];
const edgeAgg = new Map(); // `${parent}>${rule}` -> repeated visits caused by that call site
let totalBytes = 0;
let mismatches = 0;
let rejectedIds = 0;
const started = Date.now();

const addTo = (map, rule, field, n) => {
  let s = map.get(rule);
  if (!s) {
    s = { enter: 0, match: 0, fail: 0, repeated: 0, failedRepeated: 0 };
    map.set(rule, s);
  }
  s[field] += n;
};

for (const input of selected) {
  tracer.reset();
  const bytes = Buffer.byteLength(input.sql, 'utf8');
  const outcome = outcomeFromThunk(() => astifyLike(parse, input.sql, tracer));
  if (!matchesBaseline(outcome, baseline.byId.get(input.id))) mismatches += 1;
  if (!outcome.ok) rejectedIds += 1;
  totalBytes += bytes;
  const family = familyOf(input.id.slice(0, input.id.lastIndexOf('#')));

  const rules = {};
  let fam = famAgg.get(family);
  if (!fam) {
    fam = { calls: 0, bytes: 0, enters: 0, repeated: 0, failedRepeated: 0, perRule: new Map() };
    famAgg.set(family, fam);
  }
  fam.calls += 1;
  fam.bytes += bytes;
  for (const [rule, s] of tracer.perRule) {
    rules[rule] = { enter: s.enter, match: s.match, fail: s.fail, repeated: s.repeated, failedRepeated: s.failedRepeated };
    for (const field of ['enter', 'match', 'fail', 'repeated', 'failedRepeated']) {
      addTo(agg, rule, field, s[field]);
      addTo(fam.perRule, rule, field, s[field]);
    }
    fam.enters += s.enter;
    fam.repeated += s.repeated;
    fam.failedRepeated += s.failedRepeated;
  }
  for (const e of tracer.repeatEdges) {
    const key = `${e.parent}>${e.rule}`;
    let g = edgeAgg.get(key);
    if (!g) {
      g = { parent: e.parent, rule: e.rule, repeated: 0, failedRepeated: 0, best: null };
      edgeAgg.set(key, g);
    }
    g.repeated += 1;
    if (e.outcome === 'fail') g.failedRepeated += 1;
    if (!g.best || e.index > g.best.index) g.best = { index: e.index, offset: e.offset, id: input.id, sql: input.sql };
  }
  const idTotals = {
    enter: tracer.enters,
    repeated: [...tracer.perRule.values()].reduce((n, s) => n + s.repeated, 0),
    failedRepeated: [...tracer.perRule.values()].reduce((n, s) => n + s.failedRepeated, 0),
    fail: [...tracer.perRule.values()].reduce((n, s) => n + s.fail, 0),
  };
  perId.push({
    id: input.id,
    family,
    utf8Bytes: bytes,
    ok: outcome.ok,
    maxDepth: tracer.maxDepth,
    unbalancedEvents: tracer.unbalanced,
    totals: idTotals,
    rules,
  });
  // Hotspot examples: the single largest visit index seen for each rule, with the SQL it came from.
  for (const [rule, s] of tracer.perRule) {
    const hot = agg.get(rule);
    if (s.maxIndex > (hot.best?.index ?? 0)) {
      hot.best = { index: s.maxIndex, offset: s.maxIndexOffset, id: input.id, sql: input.sql };
    }
  }
}

// Rank rules by repeated visits. Each rule row also carries its best example.
const ruleRows = [...agg.entries()].map(([rule, s]) => {
  const ex = s.best ? { id: s.best.id, visitIndex: s.best.index, ...sqlSnippet(s.best.sql, s.best.offset) } : null;
  return {
    rule,
    enter: s.enter,
    match: s.match,
    fail: s.fail,
    repeated: s.repeated,
    failedRepeated: s.failedRepeated,
    repeatedPerKiB: +(s.repeated / (totalBytes / KIB)).toFixed(4),
    failedRepeatedPerKiB: +(s.failedRepeated / (totalBytes / KIB)).toFixed(4),
    example: ex,
  };
});
const byRepeats = [...ruleRows].sort((a, b) => b.repeated - a.repeated || (a.rule < b.rule ? -1 : 1));
const byFails = [...ruleRows].sort((a, b) => b.fail - a.fail || (a.rule < b.rule ? -1 : 1));

const totals = {
  calls: selected.length,
  rejectedCalls: rejectedIds,
  utf8Bytes: totalBytes,
  kiB: +(totalBytes / KIB).toFixed(3),
  ruleEntries: ruleRows.reduce((n, r) => n + r.enter, 0),
  ruleMatches: ruleRows.reduce((n, r) => n + r.match, 0),
  ruleFailures: ruleRows.reduce((n, r) => n + r.fail, 0),
  repeatedVisits: ruleRows.reduce((n, r) => n + r.repeated, 0),
  failedRepeatedVisits: ruleRows.reduce((n, r) => n + r.failedRepeated, 0),
  distinctRulesEntered: ruleRows.length,
};
totals.repeatedPerKiB = +(totals.repeatedVisits / totals.kiB).toFixed(4);
totals.failedRepeatedPerKiB = +(totals.failedRepeatedVisits / totals.kiB).toFixed(4);
totals.entriesPerKiB = +(totals.ruleEntries / totals.kiB).toFixed(4);

const edgeRows = [...edgeAgg.values()]
  .sort((a, b) => b.repeated - a.repeated || (a.parent < b.parent ? -1 : a.parent > b.parent ? 1 : a.rule < b.rule ? -1 : 1))
  .map((g) => ({
    callerRule: g.parent,
    calleeRule: g.rule,
    repeated: g.repeated,
    failedRepeated: g.failedRepeated,
    repeatedPerKiB: +(g.repeated / (totalBytes / KIB)).toFixed(4),
    example: g.best ? { id: g.best.id, visitIndex: g.best.index, ...sqlSnippet(g.best.sql, g.best.offset) } : null,
  }));

const families = [...famAgg.entries()]
  .sort((a, b) => (a[0] < b[0] ? -1 : 1))
  .map(([family, f]) => {
    const top = [...f.perRule.entries()].sort((a, b) => b[1].repeated - a[1].repeated || (a[0] < b[0] ? -1 : 1)).slice(0, 5)
      .map(([rule, s]) => ({ rule, repeated: s.repeated, enter: s.enter, fail: s.fail }));
    const kib = f.bytes / KIB;
    return {
      family,
      calls: f.calls,
      utf8Bytes: f.bytes,
      ruleEntries: f.enters,
      repeatedVisits: f.repeated,
      failedRepeatedVisits: f.failedRepeated,
      entriesPerKiB: +(f.enters / kib).toFixed(3),
      repeatedPerKiB: +(f.repeated / kib).toFixed(3),
      failedRepeatedPerKiB: +(f.failedRepeated / kib).toFixed(3),
      topRepeatedRules: top,
    };
  });

const summary = {
  schema: SCHEMA,
  task: 7,
  selection: selectionLabel,
  build: { path: 'build/mysql.mjs', sha256: buildSha, note: 'not used for counts; oracle check only' },
  instrumented: { tempGrammar: variant.path, sha256: variant.sha256, grammarSha256: variant.grammarSha256, peggy: variant.peggyVersion, options: variant.options },
  baselineSha256: baseline.sha256,
  manifestIdentitySha256: loaded.identitySha256,
  oracleMismatchesInRun: mismatches,
  totals,
  topRulesByRepeatedVisits: byRepeats.slice(0, 25),
  topRulesByFailures: byFails.slice(0, 15),
  topCallSitesByRepeatedVisits: edgeRows.slice(0, 40),
  families,
  note: 'Exact counts from trace events. perKiB uses UTF-8 KiB of the selected inputs. No timing taken.',
  elapsedMsCountingOnly: Date.now() - started,
};

const tag = process.argv.includes('--all') ? 'full-corpus' : 'representative';
writeJson(path.join(OUT_DIR, `backtracking-${tag}-summary.json`), summary);
writeJson(path.join(OUT_DIR, `backtracking-${tag}-rule-ranking.json`), { all: ruleRows.sort((a, b) => b.repeated - a.repeated || (a.rule < b.rule ? -1 : 1)) });
writeJson(path.join(OUT_DIR, `backtracking-${tag}-call-sites.json`), { all: edgeRows });
// One line per input, so the raw counts can be re-aggregated without rerunning.
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(path.join(OUT_DIR, `backtracking-${tag}-by-id.jsonl`), perId.map((r) => JSON.stringify(r)).join('\n') + '\n');

console.log(JSON.stringify({
  tag,
  calls: totals.calls,
  kiB: totals.kiB,
  ruleEntries: totals.ruleEntries,
  ruleFailures: totals.ruleFailures,
  repeatedVisits: totals.repeatedVisits,
  failedRepeatedVisits: totals.failedRepeatedVisits,
  mismatches,
  topRepeated: byRepeats.slice(0, 5).map((r) => `${r.rule}:${r.repeated}`),
}));
process.exitCode = mismatches === 0 ? 0 : 1;
