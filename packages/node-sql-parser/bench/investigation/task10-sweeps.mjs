// Task 10 (BENCH.md section 3): expression-complexity size sweeps. Diagnostic only, outside the score.
//
// Modes (run from the package directory):
//   node bench/investigation/task10-sweeps.mjs build    write bench-results/investigation/10/sweep-points.json
//   node bench/investigation/task10-sweeps.mjs verify   write bench-results/investigation/10/verify.json
//
// Sweeps vary one dimension at a time over synthetic SQL (generated here, not from the corpus):
//   and-predicates   n AND predicates in WHERE
//   in-list-values   IN (...) list with n integer values
//   paren-depth      d nested parentheses around one additive expression
//   join-count       n JOIN clauses in a chain of tables
//   plus-chain       n additions of literal 1 to a column
//
// Anchors are real manifest IDs (baseline outcome ok) chosen from the corpus for each sweep dimension.
// Each anchor is at the minimum, 25th, median, 75th percentile and maximum of its feature among
// corpus IDs with a non-zero value. Feature values are approximate counts on the SQL text with quoted
// text masked. They are used only to pick anchors.
//
// Verification, untimed:
//   (a) the production build, one reused parser, gives the output for each point;
//   (b) a fresh parser instance gives the same encoded output (no shared state);
//   (c) the TEMPORARY trace build (/tmp/nsp-investigation/trace, see lib/instrumented-grammar.mjs)
//       gives the same encoded output and yields the rule.enter count for the point.
// Synthetic points are compared with the production build's own output for the same SQL. Anchors are
// also compared with the baseline oracle record. Structural counts (AND nodes, number nodes, binary
// nodes, FROM items) are compared with the value the generator wrote, as a sanity check on the sweep.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INVESTIGATION_DIR, loadBaseline, loadInputs } from './lib/common.mjs';
import { encodeValue } from '../oracle.mjs';
import { loadProductionParser, buildRows } from './lib/diag-common.mjs';
import { astifyLike, loadVariant } from './lib/instrumented-grammar.mjs';

const OUT_DIR = path.join(INVESTIGATION_DIR, '10');
const SCHEMA_POINTS = 'node-sql-parser-investigation-task10-points/v1';
const SCHEMA_VERIFY = 'node-sql-parser-investigation-task10-verify/v1';
const mode = process.argv[2];

const range = (n) => Array.from({ length: n }, (_, i) => i);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const SWEEPS = [
  {
    id: 'and-predicates',
    dimension: 'AND predicates in WHERE (n)',
    sizes: [1, 2, 4, 8, 16, 32, 64, 128],
    sql: (n) => `SELECT c0 FROM t WHERE ${range(n).map((i) => `c${i} = ${i}`).join(' AND ')}`,
    structural: { label: 'binary nodes with operator AND', expect: (n) => n - 1, count: (ast) => countNodes(ast, (x) => x.operator === 'AND') },
  },
  {
    id: 'in-list-values',
    dimension: 'values in one IN list (n)',
    sizes: [1, 4, 16, 64, 256, 1024, 4096],
    sql: (n) => `SELECT c0 FROM t WHERE c0 IN (${range(n).join(', ')})`,
    structural: { label: 'number literal nodes', expect: (n) => n, count: (ast) => countNodes(ast, (x) => x.type === 'number') },
  },
  {
    id: 'paren-depth',
    dimension: 'nested parentheses around c0 + 1 (d)',
    sizes: [0, 1, 2, 4, 8, 16, 32, 64],
    sql: (d) => `SELECT ${'('.repeat(d)}c0 + 1${')'.repeat(d)} FROM t`,
    structural: { label: 'binary_expr nodes', expect: () => 1, count: (ast) => countNodes(ast, (x) => x.type === 'binary_expr') },
  },
  {
    id: 'join-count',
    dimension: 'JOIN clauses in a chain (n)',
    sizes: [0, 1, 2, 4, 8, 16, 32],
    sql: (n) =>
      `SELECT t0.c0 FROM t0 ${range(n).map((i) => `JOIN t${i + 1} ON t${i}.id = t${i + 1}.id`).join(' ')}`.trim(),
    structural: { label: 'FROM items (tables plus joins)', expect: (n) => n + 1, count: (ast) => (Array.isArray(ast.from) ? ast.from.length : -1) },
  },
  {
    id: 'plus-chain',
    dimension: 'additions of literal 1 to c0 (n)',
    sizes: [1, 2, 4, 8, 16, 32, 64, 128],
    sql: (n) => `SELECT c0 + ${range(n).map(() => '1').join(' + ')} FROM t`,
    structural: { label: 'binary nodes with operator +', expect: (n) => n, count: (ast) => countNodes(ast, (x) => x.operator === '+') },
  },
];

function countNodes(value, pred) {
  let n = 0;
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (v === null || typeof v !== 'object') continue;
    if (!Array.isArray(v) && pred(v)) n += 1;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push(child);
  }
  return n;
}

// Replaces quoted text with spaces (same length), so keyword counts ignore literals.
function maskQuotes(sql) {
  let out = '';
  let quote = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += ' ';
      }
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function maxParenDepth(masked) {
  let depth = 0;
  let max = 0;
  for (const ch of masked) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth > max) max = depth;
  }
  return max;
}

function maxInValues(masked) {
  let max = 0;
  for (const m of masked.matchAll(/\bIN\s*\(([^()]*)\)/gi)) {
    const inner = m[1].trim();
    if (inner.length > 0) max = Math.max(max, inner.split(',').length);
  }
  return max;
}

const FEATURES = [
  { sweep: 'and-predicates', name: 'AND count', value: (masked) => (masked.match(/\bAND\b/gi) ?? []).length },
  { sweep: 'in-list-values', name: 'max IN-list values', value: maxInValues },
  { sweep: 'paren-depth', name: 'max paren depth', value: maxParenDepth },
  { sweep: 'join-count', name: 'JOIN count', value: (masked) => (masked.match(/\bJOIN\b/gi) ?? []).length },
  { sweep: 'plus-chain', name: '+ count', value: (masked) => (masked.match(/\+/g) ?? []).length },
];

function corpusAnchors(rows, baseline) {
  const anchors = [];
  const seenSql = new Set();
  for (const feature of FEATURES) {
    const scored = rows
      .filter((r) => r.ok)
      .map((r) => ({ row: r, value: feature.value(maskQuotes(r.sql)) }))
      .filter((x) => x.value > 0)
      .sort((a, b) => a.value - b.value || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
    if (scored.length === 0) throw new Error(`no corpus IDs with ${feature.name}`);
    const picks = [0, 0.25, 0.5, 0.75, 1].map((q) => scored[Math.min(scored.length - 1, Math.floor(q * scored.length))]);
    for (const pick of picks) {
      if (seenSql.has(pick.row.sql)) continue;
      seenSql.add(pick.row.sql);
      anchors.push({
        id: `corpus:${pick.row.id}`,
        kind: 'corpus',
        sweep: feature.sweep,
        feature: feature.name,
        size: pick.value,
        sourceId: pick.row.id,
        sql: pick.row.sql,
        baselineOk: baseline.byId.get(pick.row.id).ok,
      });
    }
  }
  return anchors;
}

async function buildMode() {
  const loaded = loadInputs();
  const baseline = loadBaseline(loaded.inputs);
  const rows = buildRows(loaded, baseline);
  const points = [];
  for (const sweep of SWEEPS) {
    for (const size of sweep.sizes) {
      points.push({ id: `syn:${sweep.id}:${size}`, kind: 'synthetic', sweep: sweep.id, size, sql: sweep.sql(size) });
    }
  }
  const featureHistogram = {};
  for (const feature of FEATURES) {
    const hist = {};
    for (const r of rows) {
      if (!r.ok) continue;
      const v = feature.value(maskQuotes(r.sql));
      hist[v] = (hist[v] ?? 0) + 1;
    }
    featureHistogram[feature.sweep] = { feature: feature.name, valueToOkCalls: hist, maxValue: Math.max(...Object.keys(hist).map(Number)) };
  }
  points.push(...corpusAnchors(rows, baseline));
  const doc = {
    schema: SCHEMA_POINTS,
    manifestIdentitySha256: loaded.identitySha256,
    featureHistogram,
    sweeps: SWEEPS.map((s) => ({ id: s.id, dimension: s.dimension, sizes: s.sizes, structuralCheck: s.structural.label })),
    points,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(path.join(OUT_DIR, 'sweep-points.json'), `${JSON.stringify(doc, null, 2)}\n`);
  console.log(JSON.stringify({ written: 'bench-results/investigation/10/sweep-points.json', synthetic: points.filter((p) => p.kind === 'synthetic').length, anchors: points.filter((p) => p.kind === 'corpus').length }));
}

function tracerCounter() {
  const c = { enters: 0, repeatedEnters: 0, failEvents: 0, seen: new Map() };
  c.trace = (ev) => {
    if (ev.type === 'rule.enter') {
      c.enters += 1;
      const key = `${ev.rule}@${ev.location.start.offset}`;
      const n = (c.seen.get(key) ?? 0) + 1;
      c.seen.set(key, n);
      if (n > 1) c.repeatedEnters += 1;
    } else if (ev.type === 'rule.fail') {
      c.failEvents += 1;
    }
  };
  return c;
}

const outcomeOf = (fn) => {
  try {
    const value = fn();
    return { ok: true, value, encoded: JSON.stringify(encodeValue(value)) };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), encoded: null };
  }
};

async function verifyMode() {
  const loaded = loadInputs();
  const baseline = loadBaseline(loaded.inputs);
  const pointsDoc = JSON.parse(readFileSync(path.join(OUT_DIR, 'sweep-points.json'), 'utf8'));
  const prod = await loadProductionParser();
  const reused = prod.parser;
  const trace = await loadVariant('trace');
  const normalizedLen = (value) => (Array.isArray(value) ? value.length : 1);
  const sweepById = new Map(SWEEPS.map((s) => [s.id, s]));
  const results = [];
  const firstEncodedBySweep = new Map();

  for (const point of pointsDoc.points) {
    const reusedOut = outcomeOf(() => reused.astify(point.sql, { database: 'MySQL' }));
    const freshParser = new prod.Parser();
    const freshOut = outcomeOf(() => freshParser.astify(point.sql, { database: 'MySQL' }));
    const counter = tracerCounter();
    const traceOut = outcomeOf(() => astifyLike(trace.parse, point.sql, counter));

    const rec = {
      id: point.id,
      kind: point.kind,
      sweep: point.sweep,
      size: point.size,
      sqlBytes: Buffer.byteLength(point.sql, 'utf8'),
      sqlSha256: sha256(point.sql),
      ok: reusedOut.ok,
      error: reusedOut.ok ? null : reusedOut.error,
      statements: reusedOut.ok ? normalizedLen(reusedOut.value) : 0,
      reusedEqFresh: reusedOut.encoded === freshOut.encoded && reusedOut.ok === freshOut.ok,
      reusedEqTrace: reusedOut.encoded === traceOut.encoded && reusedOut.ok === traceOut.ok,
      outputSha256: reusedOut.ok ? sha256(reusedOut.encoded) : null,
      enters: counter.enters,
      repeatedEnters: counter.repeatedEnters,
      failEvents: counter.failEvents,
    };
    if (point.kind === 'synthetic') {
      const sweep = sweepById.get(point.sweep);
      const observed = reusedOut.ok ? sweep.structural.count(reusedOut.value) : null;
      const expected = sweep.structural.expect(point.size);
      rec.structural = { label: sweep.structural.label, expected, observed, pass: observed === expected };
      if (point.sweep === 'paren-depth') {
        if (!firstEncodedBySweep.has(point.sweep) && reusedOut.ok) firstEncodedBySweep.set(point.sweep, reusedOut.encoded);
        rec.sameAsDepthZero = reusedOut.encoded === firstEncodedBySweep.get(point.sweep) ? true : false;
      }
    } else {
      const baseRec = baseline.byId.get(point.sourceId);
      rec.oracle = {
        sourceId: point.sourceId,
        baselineOk: baseRec.ok,
        oracleOutcomeMatch: baseRec.ok ? reusedOut.ok && reusedOut.encoded === JSON.stringify(baseRec.result) : !reusedOut.ok,
      };
    }
    results.push(rec);
  }

  const synthetic = results.filter((r) => r.kind === 'synthetic');
  const anchors = results.filter((r) => r.kind === 'corpus');
  const summary = {
    points: results.length,
    synthetic: synthetic.length,
    anchors: anchors.length,
    syntheticParsedOk: synthetic.filter((r) => r.ok).length,
    syntheticStructuralPass: synthetic.filter((r) => r.structural?.pass).length,
    reusedEqFreshAll: results.every((r) => r.reusedEqFresh),
    reusedEqTraceAll: results.every((r) => r.reusedEqTrace),
    anchorOracleMatch: anchors.filter((r) => r.oracle?.oracleOutcomeMatch === true).length,
  };
  const doc = {
    schema: SCHEMA_VERIFY,
    manifestIdentitySha256: loaded.identitySha256,
    build: prod.build,
    traceVariant: { tempGrammar: trace.path, sha256: trace.sha256, grammarSha256: trace.grammarSha256, options: trace.options },
    summary,
    points: results,
  };
  writeFileSync(path.join(OUT_DIR, 'verify.json'), `${JSON.stringify(doc, null, 2)}\n`);
  console.log(JSON.stringify(summary));
  const bad = results.filter((r) => !r.reusedEqFresh || !r.reusedEqTrace || (r.kind === 'synthetic' && (!r.ok || !r.structural.pass)));
  if (bad.length > 0) {
    console.error(`verification problems: ${bad.map((r) => r.id).join(', ')}`);
    process.exitCode = 1;
  }
}

if (mode === 'build') {
  await buildMode();
} else if (mode === 'verify') {
  await verifyMode();
} else {
  console.error('usage: node bench/investigation/task10-sweeps.mjs build|verify');
  process.exitCode = 1;
}
