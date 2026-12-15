// BENCH.md section 3, task 8: statement dispatch in the MySQL grammar.
//
// Untimed. Parses a fixed-seed sample of SELECT, INSERT, UPDATE and DDL inputs through the
// traced copy (bench-results/investigation/8/instrumented/mysql.traced.mjs, made by
// bench/investigation/instrument-mysql.mjs --mode trace). Every traced result is checked
// against the baseline oracle. For the alternatives of start_item -> multiple_stmt ->
// crud_stmt -> cmd_stmt it records each alternative's outcome, the characters its subtree
// scanned (reach minus start), and its rule-call count. No loop is timed.
//
// Usage (from the package directory):
//   node bench/investigation/task8-dispatch.mjs [--out <dir>] [--per-family <n>] [--seed <n>]
// Defaults: out bench-results/investigation/8, 150 per family, seed 8.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCorpusManifest, readFrozenIdentity } from '../manifest.mjs';
import { encodeValue, errorRecord, readOracleFile } from '../oracle.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..', '..'));
const BUILD_PATH = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const EXPECTED_SHA = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';
const COPY_PATH = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '8', 'instrumented', 'mysql.traced.mjs');
const COPY_META = COPY_PATH.replace(/\.mjs$/, '.meta.json');
const ORACLE_PATH = path.join(PACKAGE_DIR, 'bench-results', 'oracle-baseline.jsonl');

const flag = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : process.argv[at + 1];
};
const OUT_DIR = path.resolve(flag('--out', path.join(PACKAGE_DIR, 'bench-results', 'investigation', '8')));
const PER_FAMILY = Number(flag('--per-family', '150'));
const SEED = Number(flag('--seed', '8'));

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
if (sha256(readFileSync(BUILD_PATH)) !== EXPECTED_SHA) throw new Error('build hash mismatch');
const copyMeta = JSON.parse(readFileSync(COPY_META, 'utf8'));
if (copyMeta.source.sha256 !== EXPECTED_SHA || copyMeta.mode !== 'trace') throw new Error('traced copy is not a trace copy of this build');
const copySha = sha256(readFileSync(COPY_PATH));
if (copySha !== copyMeta.copy.sha256) throw new Error('traced copy changed after generation');

const frozen = readFrozenIdentity();
const manifest = buildCorpusManifest();
if (manifest.identitySha256 !== frozen.identitySha256) throw new Error('manifest drift');
const inputs = manifest.inputs;
const oracle = readOracleFile(ORACLE_PATH);
const baseline = new Map(oracle.lines.map((line) => {
  const row = JSON.parse(line);
  return [row.id, row];
}));

const { Parser } = await import(pathToFileURL(COPY_PATH).href);
const parser = new Parser();

function matchesBaseline(id, outcome) {
  const row = baseline.get(id);
  if (outcome.ok) return row.ok === true && JSON.stringify(encodeValue(outcome.value)) === JSON.stringify(row.result);
  return row.ok === false && JSON.stringify(encodeValue(outcome.error)) === JSON.stringify(row.error);
}

function traced(sql) {
  globalThis.__benchTrace = { events: [], stack: [], reach: 0 };
  let outcome;
  try {
    outcome = { ok: true, value: parser.astify(sql, { database: 'MySQL' }) };
  } catch (err) {
    outcome = { ok: false, error: errorRecord(err) };
  }
  return { outcome, events: globalThis.__benchTrace.events };
}

// Leading keyword after removing leading whitespace and comments.
function leadingWord(sql) {
  let s = sql;
  for (;;) {
    const before = s;
    s = s.replace(/^\s+/, '').replace(/^--[^\n]*\n?/, '').replace(/^\/\*[\s\S]*?\*\//, '');
    if (s === before) break;
  }
  const m = s.match(/^([A-Za-z]+)/);
  return m ? m[1].toUpperCase() : (s[0] ?? '(empty)');
}

const FAMILY_OF = (word) => {
  if (word === 'SELECT') return 'SELECT';
  if (word === 'INSERT') return 'INSERT';
  if (word === 'UPDATE') return 'UPDATE';
  if (['CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'RENAME'].includes(word)) return 'DDL';
  return null;
};

// Group inputs by family from their leading keyword, then draw a fixed-seed sample per family.
const byFamily = new Map();
for (const input of inputs) {
  const fam = FAMILY_OF(leadingWord(input.sql));
  if (!fam) continue;
  if (!byFamily.has(fam)) byFamily.set(fam, []);
  byFamily.get(fam).push(input);
}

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

// Analysis of one traced parse.
function children(events, index) {
  return events.map((e, i) => ({ e, i })).filter(({ e }) => e.parent === index).map(({ i }) => i);
}
function subtreeCalls(events, index, kids) {
  let n = 0;
  const stack = [index];
  while (stack.length) {
    const cur = stack.pop();
    for (const c of kids.get(cur) ?? []) { n += 1; stack.push(c); }
  }
  return n;
}

// Choice rules whose alternatives are ordered in the grammar. The walk follows the matched
// path from crud_stmt down through these rules. Sequence rules end the walk.
const CHOICE_RULES = new Set(['crud_stmt', 'cmd_stmt', 'create_stmt', 'alter_stmt']);

function analyze(events, sql) {
  const kids = new Map();
  events.forEach((e, i) => {
    if (e.parent >= 0) {
      if (!kids.has(e.parent)) kids.set(e.parent, []);
      kids.get(e.parent).push(i);
    }
  });
  const altRow = (i) => {
    const e = events[i];
    return {
      name: e.name,
      ok: e.ok,
      start: e.start,
      end: e.end,
      scanned: Math.max(0, e.reach - e.start),
      subtreeCalls: subtreeCalls(events, i, kids),
    };
  };
  const multi = events.findIndex((e) => e.name === 'multiple_stmt');
  const start = events.findIndex((e) => e.name === 'start');
  const startItem = events.findIndex((e) => e.name === 'start_item');
  const crud = (kids.get(multi) ?? []).find((i) => events[i].name === 'crud_stmt');
  if (crud === undefined) return { crud: null };

  // Walk the matched path through choice rules.
  const levels = [];
  let node = crud;
  while (node !== undefined && CHOICE_RULES.has(events[node].name)) {
    const alts = (kids.get(node) ?? []).map(altRow);
    const matchedIndex = alts.findIndex((a) => a.ok);
    const before = matchedIndex === -1 ? alts : alts.slice(0, matchedIndex);
    levels.push({
      node: events[node].name,
      alternatives: alts,
      matched: matchedIndex === -1 ? null : alts[matchedIndex].name,
      failedBeforeMatch: before.filter((a) => !a.ok).map((a) => a.name),
      failedScannedChars: before.filter((a) => !a.ok).reduce((s, a) => s + a.scanned, 0),
      failedSubtreeCalls: before.filter((a) => !a.ok).reduce((s, a) => s + a.subtreeCalls, 0),
    });
    if (matchedIndex === -1) break;
    node = (kids.get(node) ?? [])[matchedIndex];
  }

  // Work after the statement: multiple_stmt's other children (SEMICOLON loop) and start's KW_GO loop.
  const multiTail = (kids.get(multi) ?? []).filter((i) => events[i].name !== 'crud_stmt').map(altRow);
  const startTail = (kids.get(start) ?? []).filter((i) => i !== startItem).map(altRow);
  return {
    levels,
    matchedPath: levels.map((l) => l.matched).filter(Boolean),
    failedScannedChars: levels.reduce((s, l) => s + l.failedScannedChars, 0),
    failedAlternatives: levels.reduce((s, l) => s + l.failedBeforeMatch.length, 0),
    failedSubtreeCalls: levels.reduce((s, l) => s + l.failedSubtreeCalls, 0),
    tail: {
      multiple: multiTail,
      start: startTail,
      tailCalls: multiTail.reduce((s, a) => s + a.subtreeCalls, 0) + startTail.reduce((s, a) => s + a.subtreeCalls, 0),
    },
    totalRuleEvents: events.length,
  };
}

// Sample: fixed seed per family, plus shortest, median and longest of each family.
const rand = mulberry32(SEED);
const selected = [];
for (const fam of ['SELECT', 'INSERT', 'UPDATE', 'DDL']) {
  const pool = byFamily.get(fam) ?? [];
  const chosen = new Set();
  while (chosen.size < Math.min(PER_FAMILY, pool.length)) chosen.add(Math.floor(rand() * pool.length));
  const sorted = [...pool].sort((a, b) => Buffer.byteLength(a.sql, 'utf8') - Buffer.byteLength(b.sql, 'utf8') || (a.id < b.id ? -1 : 1));
  const anchors = [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted[sorted.length - 1]];
  const items = [...[...chosen].map((i) => pool[i]), ...anchors];
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    selected.push({ family: fam, item });
  }
}

const statements = [];
let mismatches = 0;
const anomalies = [];
for (const { family, item } of selected) {
  const bytes = Buffer.byteLength(item.sql, 'utf8');
  const { outcome, events } = traced(item.sql);
  if (!matchesBaseline(item.id, outcome)) mismatches += 1;
  const a = analyze(events, item.sql);
  const row = {
    family,
    id: item.id,
    bytes,
    ok: outcome.ok,
    leadingWord: leadingWord(item.sql),
    sql: item.sql.length > 200 ? `${item.sql.slice(0, 197)}...` : item.sql,
    ...a,
  };
  statements.push(row);
  if (!a.levels) anomalies.push({ id: item.id, reason: 'no crud_stmt call (rejected before dispatch)', ok: outcome.ok });
}
if (mismatches > 0) throw new Error(`${mismatches} traced parses differ from baseline oracle`);

// Per-family table. Counts are over the sampled statements in that family.
const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const median = (xs) => {
  if (!xs.length) return 0;
  const v = [...xs].sort((x, y) => x - y);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

const familyRows = [];
for (const fam of ['SELECT', 'INSERT', 'UPDATE', 'DDL']) {
  const rows = statements.filter((r) => r.family === fam && r.levels);
  // Per (choice rule, alternative) pair.
  const keys = [...new Set(rows.flatMap((r) => r.levels.flatMap((l) => l.alternatives.map((a) => `${l.node} > ${a.name}`))))];
  const perAlt = keys.map((key) => {
    const [node, name] = key.split(' > ');
    const attempts = [];
    let matched = 0;
    for (const r of rows) {
      for (const l of r.levels.filter((lv) => lv.node === node)) {
        for (const a of l.alternatives.filter((x) => x.name === name)) attempts.push(a);
        if (l.matched === name) matched += 1;
      }
    }
    const fails = attempts.filter((a) => !a.ok);
    return {
      choice: node,
      alternative: name,
      attempts: attempts.length,
      matched,
      failures: fails.length,
      meanScannedPerFailure: Number(mean(fails.map((a) => a.scanned)).toFixed(1)),
      maxScannedPerFailure: fails.length ? Math.max(...fails.map((a) => a.scanned)) : 0,
      meanSubtreeCallsPerFailure: Number(mean(fails.map((a) => a.subtreeCalls)).toFixed(1)),
    };
  });
  const matchedDist = {};
  for (const r of rows) {
    const key = r.matchedPath.join(' > ');
    matchedDist[key] = (matchedDist[key] ?? 0) + 1;
  }
  familyRows.push({
    family: fam,
    statementsTraced: rows.length,
    okStatements: rows.filter((r) => r.ok).length,
    meanBytes: Number(mean(rows.map((r) => r.bytes)).toFixed(1)),
    meanRuleEvents: Number(mean(rows.map((r) => r.totalRuleEvents)).toFixed(1)),
    meanFailedScannedCharsPerStatement: Number(mean(rows.map((r) => r.failedScannedChars)).toFixed(1)),
    medianFailedScannedCharsPerStatement: median(rows.map((r) => r.failedScannedChars)),
    meanFailedAlternativesPerStatement: Number(mean(rows.map((r) => r.failedAlternatives)).toFixed(2)),
    meanFailedSubtreeCallsPerStatement: Number(mean(rows.map((r) => r.failedSubtreeCalls)).toFixed(1)),
    meanFailedAlternativeShareOfRuleEvents: Number(mean(rows.map((r) => (r.totalRuleEvents ? r.failedSubtreeCalls / r.totalRuleEvents : 0))).toFixed(3)),
    meanMatchedPathRuleEvents: Number(mean(rows.map((r) => r.totalRuleEvents - r.failedSubtreeCalls)).toFixed(1)),
    meanFailedScannedFractionOfBytes: Number(mean(rows.map((r) => (r.bytes ? r.failedScannedChars / r.bytes : 0))).toFixed(2)),
    matchedPathDistribution: matchedDist,
    perAlternative: perAlt,
    meanTailCallsPerStatement: Number(mean(rows.map((r) => r.tail.tailCalls)).toFixed(1)),
  });
}

// Counterexamples per family. Each one tests a dispatch assumption:
//  - "most failed scanning": the largest characters scanned by failing alternatives (refutes "failures stop at the first token").
//  - "failures cost calls, not characters": the largest failing-alternative rule-call count among statements scanning 0 chars.
//  - "fewest rule events": the cheapest traced statement of the family.
//  - "rarest matched path": a statement on the least common matched path (refutes a single modal route).
const counterexamples = [];
for (const fam of familyRows) {
  const rows = statements.filter((r) => r.family === fam.family && r.levels);
  if (!rows.length) continue;
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  const worstChars = [...rows].sort((a, b) => b.failedScannedChars - a.failedScannedChars || byId(a, b))[0];
  const zeroCharCalls = rows.filter((r) => r.failedScannedChars === 0 && r.failedSubtreeCalls > 0);
  const worstCallsNoChars = [...zeroCharCalls].sort((a, b) => b.failedSubtreeCalls - a.failedSubtreeCalls || byId(a, b))[0];
  const cheapest = [...rows].sort((a, b) => a.totalRuleEvents - b.totalRuleEvents || byId(a, b))[0];
  const pathCount = new Map();
  for (const r of rows) pathCount.set(r.matchedPath.join(' > '), (pathCount.get(r.matchedPath.join(' > ')) ?? 0) + 1);
  const rarest = [...rows].sort((a, b) => pathCount.get(a.matchedPath.join(' > ')) - pathCount.get(b.matchedPath.join(' > ')) || byId(a, b))[0];
  const push = (kind, r, extra) => counterexamples.push({ family: fam.family, kind, id: r.id, bytes: r.bytes, matched: r.matchedPath.join(' > '), ruleEvents: r.totalRuleEvents, failedScannedChars: r.failedScannedChars, failedSubtreeCalls: r.failedSubtreeCalls, ...extra, sql: r.sql });
  if (worstChars && worstChars.failedScannedChars > 0) push('most failed scanning', worstChars);
  if (worstCallsNoChars) push('failing calls with 0 scanned chars', worstCallsNoChars);
  if (cheapest) push('fewest rule events', cheapest);
  if (rarest) push('rarest matched path', rarest, { pathSampleCount: pathCount.get(rarest.matchedPath.join(' > ')) });
}

const result = {
  schema: 'node-sql-parser-investigation/task8-dispatch/v1',
  build: { path: 'build/mysql.mjs', sha256: EXPECTED_SHA },
  tracedCopy: { path: path.relative(PACKAGE_DIR, COPY_PATH), sha256: copySha, sourceSha256: copyMeta.source.sha256 },
  manifest: { identitySha256: manifest.identitySha256, inputs: inputs.length },
  oracle: { path: 'bench-results/oracle-baseline.jsonl', sha256: oracle.sha256 },
  seed: SEED,
  perFamilySample: PER_FAMILY,
  familyPopulations: Object.fromEntries([...byFamily].map(([k, v]) => [k, v.length])),
  statementsTraced: statements.length,
  oracleMismatches: mismatches,
  anomalies,
  families: familyRows,
  counterexamples,
};

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(path.join(OUT_DIR, 'dispatch-families.json'), JSON.stringify(result, null, 2) + '\n');
writeFileSync(path.join(OUT_DIR, 'dispatch-statements.jsonl'), statements.map((r) => JSON.stringify(r)).join('\n') + '\n');

const md = [];
md.push('# Task 8 statement dispatch (bench/investigation/task8-dispatch.mjs)', '');
md.push(`Build \`build/mysql.mjs\` SHA-256 \`${EXPECTED_SHA}\`. Traced copy \`${result.tracedCopy.path}\` SHA-256 \`${copySha}\`. Oracle \`${oracle.sha256}\`.`, '');
md.push(`Family from the leading keyword (comments stripped). Sample: seed ${SEED}, up to ${PER_FAMILY} per family plus shortest, median and longest. Traced statements: ${statements.length}. Oracle mismatches: ${mismatches}. Anomalies: ${anomalies.length}.`, '');
md.push('Estimates are not timings. "Scanned chars" is reach minus start: the furthest input position the subtree reached (successful ends and terminal failures outside lookahead), it estimates the characters a failed alternative examined before it gave up. It can undercount scans inside lookahead (&, !), where peg$fail is not called.', '');
for (const fam of familyRows) {
  md.push(`## ${fam.family} (${fam.statementsTraced} sampled statements of ${result.familyPopulations[fam.family] ?? 0})`, '');
  md.push(`Mean UTF-8 bytes ${fam.meanBytes}; mean rule events ${fam.meanRuleEvents}; failed-alternative scanned chars per statement: mean ${fam.meanFailedScannedCharsPerStatement}, median ${fam.medianFailedScannedCharsPerStatement}; failed alternatives per statement ${fam.meanFailedAlternativesPerStatement}; failed-alternative subtree rule calls per statement ${fam.meanFailedSubtreeCallsPerStatement} (${fam.meanFailedAlternativeShareOfRuleEvents} of rule events); matched-path rule events per statement ${fam.meanMatchedPathRuleEvents}; scanned chars / bytes ${fam.meanFailedScannedFractionOfBytes}; tail rule calls per statement ${fam.meanTailCallsPerStatement}.`, '');
  md.push('| choice rule | alternative | attempts | matched here | failures | mean scanned chars per failure | max scanned chars per failure | mean subtree rule calls per failure |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const a of fam.perAlternative) md.push(`| ${a.choice} | ${a.alternative} | ${a.attempts} | ${a.matched} | ${a.failures} | ${a.meanScannedPerFailure} | ${a.maxScannedPerFailure} | ${a.meanSubtreeCallsPerFailure} |`);
  md.push('', 'Matched path: ' + Object.entries(fam.matchedPathDistribution).map(([k, v]) => `${k} x${v}`).join('; ') + '.', '');
}
md.push('## Counterexamples', '', 'Each row tests one dispatch assumption. Columns: rule events for the whole statement, failing-alternative rule calls, characters scanned by failing alternatives, and the matched path.', '', '| family | kind | ID | bytes | rule events | failing-alternative rule calls | failing scanned chars | matched path | SQL |', '| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |');
for (const c of counterexamples) md.push(`| ${c.family} | ${c.kind} | ${c.id} | ${c.bytes} | ${c.ruleEvents} | ${c.failedSubtreeCalls} | ${c.failedScannedChars} | ${c.matched} | \`${String(c.sql).replace(/\|/g, '\\|').replace(/\n/g, ' ')}\` |`);
writeFileSync(path.join(OUT_DIR, 'dispatch-families.md'), md.join('\n') + '\n');

console.log(JSON.stringify({
  statementsTraced: statements.length,
  oracleMismatches: mismatches,
  anomalies: anomalies.length,
  families: familyRows.map((f) => ({ family: f.family, n: f.statementsTraced, meanFailedScanned: f.meanFailedScannedCharsPerStatement, meanFailedAlts: f.meanFailedAlternativesPerStatement, matchedPath: f.matchedPathDistribution })),
}, null, 2));
