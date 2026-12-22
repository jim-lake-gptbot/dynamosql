// Task 9: count token-level work on hot inputs (BENCH.md section 3).
//
// Runs the TEMPORARY counts build (/tmp/nsp-investigation/counts), which logs rule entries with their
// offsets, and wraps String.prototype methods to count calls and characters handled. Attribution uses the
// nearest peggy frame in the JS stack: `peg$parse<rule>` (a rule body, i.e. a keyword or identifier check)
// or `peg$f<N>` (a semantic action). Counts are exact per input. Attribution costs time, so this
// script never times anything.
//
// Categories (by rule name, see the grammar in pegjs/common/comment.pegjs and pegjs/mysql.pegjs):
//   whitespace   __, ___, whitespace
//   comment      comment, block_comment, line_comment, pound_sign_comment
//   keyword      KW_* (literal check, case-insensitive for most keywords)
//   identifier   ident_* and quoted identifier rules (quoted subset reported separately)
// "repeated" = a rule entered again at the same offset within one statement (no peggy cache is used).
//
// Inputs:
//   default      the representative IDs from bench-results/investigation/7/representative-ids.json.
//   controlled   supplemental, labelled: one statement written in upper, lower and mixed case, with quoted
//                identifiers, and with comments. Each variant is checked against the production build.
//
// Usage (from the package directory): node bench/investigation/task9-token-work.mjs [--no-controlled]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { astifyLike, assertProductionBuild, BUILD_MJS, loadVariant } from './lib/instrumented-grammar.mjs';
import { INVESTIGATION_DIR, loadBaseline, loadInputs, matchesBaseline, outcomeFromThunk, writeJson } from './lib/common.mjs';
import { familyOf } from '../corpus.mjs';

const OUT_DIR = path.join(INVESTIGATION_DIR, '9');
const SCHEMA = 'node-sql-parser-investigation-task9/v1';
const KIB = 1024;

const CATEGORY_RULES = {
  whitespace: new Set(['__', '___', 'whitespace']),
  comment: new Set(['comment', 'block_comment', 'line_comment', 'pound_sign_comment']),
  identifier: new Set([
    'ident_start', 'ident_part', 'ident_name', 'ident_name_type', 'dollar_ident_name', 'ident_without_kw',
    'unquoted_ident', 'ident', 'column_part', 'quoted_ident', 'double_quoted_ident', 'backticks_quoted_ident',
    'single_quoted_ident',
  ]),
  quoted: new Set(['double_quoted_ident', 'backticks_quoted_ident', 'single_quoted_ident', 'quoted_ident']),
};
const CATEGORIES = ['whitespace', 'comment', 'keyword', 'identifier', 'quoted'];

function categoryOf(rule) {
  if (CATEGORY_RULES.whitespace.has(rule)) return 'whitespace';
  if (CATEGORY_RULES.comment.has(rule)) return 'comment';
  if (rule.startsWith('KW_')) return 'keyword';
  if (CATEGORY_RULES.identifier.has(rule)) return 'identifier';
  return null;
}

// Methods wrapped for counting. `chars` is the length of the receiver (case conversion) or of the result (slicing).
const WRAPPED = {
  toLowerCase: 'receiver',
  toUpperCase: 'receiver',
  substr: 'result',
  substring: 'result',
  slice: 'result',
  charAt: 'none',
  charCodeAt: 'none',
  codePointAt: 'none',
  trim: 'receiver',
};
const PEG_FRAME = /^peg\$(parse\w*|f\d+)$/;

// Per-input accumulators, reset before each statement.
class Accumulator {
  constructor() {
    this.reset();
  }

  reset() {
    this.ruleEntries = 0;
    this.category = Object.fromEntries(CATEGORIES.map((c) => [c, { entries: 0, repeated: 0, distinct: 0 }]));
    this.visits = new Map(); // `${rule}@${offset}` -> visits so far
    this.perRule = new Map(); // rule -> entries
    this.strOps = new Map(); // `${method}|${caller}` -> count
    this.strChars = new Map(); // method -> characters handled
    this.callerCategory = Object.fromEntries(CATEGORIES.map((c) => [c, new Map()])); // category -> method -> count
    this.actions = 0;
  }

  rule(name, pos) {
    this.ruleEntries += 1;
    this.perRule.set(name, (this.perRule.get(name) ?? 0) + 1);
    const key = `${name}@${pos}`;
    const seen = this.visits.get(key) ?? 0;
    this.visits.set(key, seen + 1);
    // `quoted` is a subset of `identifier`, so a quoted rule counts in both.
    const cats = [categoryOf(name)];
    if (CATEGORY_RULES.quoted.has(name)) cats.push('quoted');
    for (const cat of cats) {
      if (!cat) continue;
      this.category[cat].entries += 1;
      if (seen > 0) this.category[cat].repeated += 1;
      else this.category[cat].distinct += 1;
    }
  }
}

const acc = new Accumulator();
globalThis.__nspInv = {
  rule: (name, pos) => acc.rule(name, pos),
  action: () => {
    acc.actions += 1;
  },
  hit: () => {},
};

// Caller attribution from the JS stack. Returns the nearest peggy frame name.
// Reads structured CallSite objects instead of the formatted `stack` string. Formatting the string calls
// String.prototype.slice, which the wrapper would count (a first run did this and inflated `slice` counts).
function callerName() {
  const previous = Error.prepareStackTrace;
  Error.prepareStackTrace = (_, callSites) => callSites;
  const holder = {};
  Error.captureStackTrace(holder, callerName);
  const callSites = holder.stack;
  Error.prepareStackTrace = previous;
  for (const site of callSites) {
    const name = site.getFunctionName();
    if (name && PEG_FRAME.test(name)) return name;
  }
  return '(outside-parser)';
}

// `peg$parse` is the parse entry, `peg$parse<rule>` a rule body, `peg$f<N>` an action or predicate.
// Uses a regex, not String.prototype.slice: the wrapped methods must not call other wrapped methods.
const RULE_FRAME = /^peg\$parse(\w+)$/;
function categoryOfCaller(caller) {
  const m = RULE_FRAME.exec(caller);
  return m ? categoryOf(m[1]) : null;
}

const originals = {};
function installWrappers() {
  Error.stackTraceLimit = 12;
  for (const method of Object.keys(WRAPPED)) {
    originals[method] = String.prototype[method];
    const orig = originals[method];
    const mode = WRAPPED[method];
    String.prototype[method] = function countedCall(...args) {
      const caller = callerName();
      const key = `${method}|${caller}`;
      acc.strOps.set(key, (acc.strOps.get(key) ?? 0) + 1);
      const result = orig.apply(this, args);
      if (mode === 'receiver') acc.strChars.set(method, (acc.strChars.get(method) ?? 0) + this.length);
      if (mode === 'result' && typeof result === 'string') acc.strChars.set(method, (acc.strChars.get(method) ?? 0) + result.length);
      const cat = categoryOfCaller(caller);
      if (cat) {
        const m = acc.callerCategory[cat];
        m.set(method, (m.get(method) ?? 0) + 1);
      }
      return result;
    };
  }
}

function uninstallWrappers() {
  for (const method of Object.keys(WRAPPED)) String.prototype[method] = originals[method];
}

// Converts the accumulator to a JSON-friendly per-input record.
function snapshot(id, family, utf8Bytes, ok, matched) {
  const byCaller = Object.fromEntries(acc.strOps);
  let ops = 0;
  const strByMethod = {};
  for (const [key, n] of acc.strOps) {
    const method = key.split('|')[0];
    strByMethod[method] = (strByMethod[method] ?? 0) + n;
    ops += n;
  }
  const callerCategory = {};
  for (const c of CATEGORIES) callerCategory[c] = Object.fromEntries(acc.callerCategory[c]);
  const callersTop = [...acc.strOps.entries()]
    .map(([key, n]) => ({ key, n }))
    .sort((a, b) => b.n - a.n)
    .slice(0, 12);
  return {
    id,
    family,
    utf8Bytes,
    ok,
    matchedBaseline: matched,
    ruleEntries: acc.ruleEntries,
    actionCalls: acc.actions,
    category: acc.category,
    stringOps: ops,
    stringOpsByMethod: strByMethod,
    stringCharsByMethod: Object.fromEntries(acc.strChars),
    stringOpsByCaller: byCaller,
    callerCategory,
    topCallers: callersTop,
  };
}

function aggregate(records) {
  const total = {
    inputs: records.length,
    utf8Bytes: 0,
    ruleEntries: 0,
    stringOps: 0,
    stringOpsByMethod: {},
    stringCharsByMethod: {},
    category: Object.fromEntries(CATEGORIES.map((c) => [c, { entries: 0, repeated: 0, distinct: 0 }])),
    callerCategory: Object.fromEntries(CATEGORIES.map((c) => [c, {}])),
    callers: {},
  };
  for (const r of records) {
    total.utf8Bytes += r.utf8Bytes;
    total.ruleEntries += r.ruleEntries;
    total.stringOps += r.stringOps;
    for (const [m, n] of Object.entries(r.stringOpsByMethod)) total.stringOpsByMethod[m] = (total.stringOpsByMethod[m] ?? 0) + n;
    for (const [m, n] of Object.entries(r.stringCharsByMethod)) total.stringCharsByMethod[m] = (total.stringCharsByMethod[m] ?? 0) + n;
    for (const c of CATEGORIES) {
      total.category[c].entries += r.category[c].entries;
      total.category[c].repeated += r.category[c].repeated;
      total.category[c].distinct += r.category[c].distinct;
      for (const [m, n] of Object.entries(r.callerCategory[c])) {
        total.callerCategory[c][m] = (total.callerCategory[c][m] ?? 0) + n;
      }
    }
    for (const [key, n] of Object.entries(r.stringOpsByCaller)) total.callers[key] = (total.callers[key] ?? 0) + n;
  }
  total.topCallers = Object.entries(total.callers).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([key, n]) => ({ key, n }));
  total.kiB = +(total.utf8Bytes / KIB).toFixed(3);
  return total;
}

// Groups records by text feature (a statement may fall in several groups). Used for the mixed case, quoting and comment comparison.
function groupRecords(records, rowsById) {
  const groups = { plain: [], mixedCaseKeyword: [], quotedIdentifier: [], comment: [] };
  for (const r of records) {
    const f = rowsById.get(r.id).features;
    if (!f.mixedCaseKeyword && !f.quotedIdentifier && !f.comment) groups.plain.push(r);
    if (f.mixedCaseKeyword) groups.mixedCaseKeyword.push(r);
    if (f.quotedIdentifier) groups.quotedIdentifier.push(r);
    if (f.comment) groups.comment.push(r);
  }
  return groups;
}

// Controlled variants of one statement (supplemental). Verified against the production build below.
const CONTROLLED_BASE = 'select id, name from users where id = 1 and name is not null order by name';
const CONTROLLED = [
  { id: 'controlled/lower', text: CONTROLLED_BASE },
  { id: 'controlled/upper', text: CONTROLLED_BASE.toUpperCase() },
  { id: 'controlled/mixed-case', text: CONTROLLED_BASE.replace(/\b(select|from|where|and|not|null|order)\b/g, (w) => w[0].toUpperCase() + w.slice(1)) },
  { id: 'controlled/quoted-identifiers', text: 'select `id`, `name` from `users` where `id` = 1 and `name` is not null order by `name`' },
  { id: 'controlled/comments', text: 'select id, /* the id */ name -- the name\nfrom users where id = 1 # filter\nand name is not null order by name' },
];

const argValue = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1];
};

const buildSha = assertProductionBuild();
const loaded = loadInputs();
const baseline = loadBaseline(loaded.inputs);
const recById = new Map(loaded.records.map((r) => [r.id, r]));
const idsFile = argValue('--ids') ?? path.join(INVESTIGATION_DIR, '7', 'representative-ids.json');
const selectionRaw = JSON.parse(readFileSync(path.resolve(idsFile), 'utf8'));
const selectionRows = selectionRaw.ids;
const rowsById = new Map(selectionRows.map((r) => [r.id, r]));
const selected = loaded.inputs.filter((input) => rowsById.has(input.id));
if (selected.length !== selectionRows.length) throw new Error('selection does not match manifest');

const variant = await loadVariant('counts');
const { parse } = variant;
const mod = await import(pathToFileURL(BUILD_MJS).href);
const production = new mod.Parser();

installWrappers();
const records = [];
let mismatches = 0;
try {
  for (const input of selected) {
    acc.reset();
    const outcome = outcomeFromThunk(() => astifyLike(parse, input.sql));
    if (!matchesBaseline(outcome, baseline.byId.get(input.id))) mismatches += 1;
    records.push(snapshot(input.id, familyOf(input.id.slice(0, input.id.lastIndexOf('#'))), recById.get(input.id).utf8Bytes, outcome.ok, true));
  }
} finally {
  uninstallWrappers();
}

// Controlled variants: counts through the temp build, equality against the production build.
const controlledRecords = [];
let controlledMismatches = 0;
if (!process.argv.includes('--no-controlled')) {
  installWrappers();
  try {
    for (const c of CONTROLLED) {
      acc.reset();
      const ours = outcomeFromThunk(() => astifyLike(parse, c.text));
      const theirs = outcomeFromThunk(() => production.astify(c.text, { database: 'MySQL' }));
      const same = ours.ok === theirs.ok && ours.encoded === theirs.encoded;
      if (!same) controlledMismatches += 1;
      controlledRecords.push({ ...snapshot(c.id, 'controlled', Buffer.byteLength(c.text, 'utf8'), ours.ok, same), sql: c.text, productionAgrees: same });
    }
  } finally {
    uninstallWrappers();
  }
}

const groups = groupRecords(records, rowsById);
const groupSummary = Object.fromEntries(Object.entries(groups).map(([name, list]) => [name, aggregate(list)]));
const summary = {
  schema: SCHEMA,
  task: 9,
  build: { path: 'build/mysql.mjs', sha256: buildSha },
  instrumented: { tempGrammar: variant.path, sha256: variant.sha256, grammarSha256: variant.grammarSha256, options: variant.options },
  selection: idsFile,
  baselineSha256: baseline.sha256,
  oracleMismatchesInRun: mismatches,
  controlledMismatchesVsProduction: controlledMismatches,
  total: aggregate(records),
  featureGroups: groupSummary,
  controlled: controlledRecords.map(({ id, sql, productionAgrees, ruleEntries, category, stringOps, stringOpsByMethod, stringCharsByMethod, callerCategory }) => ({
    id, sql, productionAgrees, ruleEntries, category, stringOps, stringOpsByMethod, stringCharsByMethod, callerCategory,
  })),
  notes: [
    'Counts are exact for the listed inputs. The counts build wraps String.prototype methods, so counts for other string work in the process are included only if they occur during parsing.',
    'Feature flags are heuristic text checks from the selection file. A statement can fall in several groups.',
    'No timing is taken.',
  ],
};

mkdirSync(OUT_DIR, { recursive: true });
writeJson(path.join(OUT_DIR, 'token-work-summary.json'), summary);
writeJson(path.join(OUT_DIR, 'token-work-controlled.json'), { productionAgrees: controlledMismatches === 0, controlled: controlledRecords });
writeFileSync(path.join(OUT_DIR, 'token-work-by-id.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

console.log(JSON.stringify({
  inputs: records.length,
  kiB: summary.total.kiB,
  ruleEntries: summary.total.ruleEntries,
  stringOps: summary.total.stringOps,
  category: summary.total.category,
  oracleMismatches: mismatches,
  controlledMismatchesVsProduction: controlledMismatches,
}));
process.exitCode = mismatches === 0 && controlledMismatches === 0 ? 0 : 1;
