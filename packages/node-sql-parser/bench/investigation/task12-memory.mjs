// BENCH.md section 3, task 12: GC and live memory. Diagnostic only, not the score.
//
// Run under Node flags by the caller (see tasks-5-12-14.md for the exact commands):
//   node --trace-gc ...        GC pauses (run with stdbuf -o0 so V8's stdout lines interleave with markers)
//   node --expose-gc ...       enables global.gc(), used only by --gc-between and the distinct-vs-dup arms
//   node --heap-prof ...       sampling heap profile written at exit (live objects at exit)
//
// Modes (--mode):
//   passes           full-corpus passes. --warm <n> uninstrumented warm-up passes, then --passes <n> measured passes.
//                    Between passes it samples process.memoryUsage(). With --gc-between it calls global.gc()
//                    before each sample (needs --expose-gc). Writes "#MARK pass-start <k>" and "#MARK pass-end <k>"
//                    lines to stdout (fd 1, unbuffered writes) for attributing --trace-gc lines to passes.
//   alloc            inspector HeapProfiler sampling with includeObjectsCollectedByMajor/MinorGC (every allocation
//                    sampled, not only survivors). Sampling runs during pass --warm+1 only; one uninstrumented pass
//                    follows for an overhead comparison. Writes the allocation profile to <out>/alloc-profile.json.
//   distinct-vs-dup  one arm per process (--arm A|B|C|D), N = 23,198 parses (the number of distinct corpus strings),
//                    forced GC and memory sample every --chunk parses. The four arms:
//                      A  distinct corpus SQL strings (first occurrence of each, manifest order)
//                      B  one corpus SQL string (the most frequent duplicate) repeated N times
//                      C  distinct synthetic strings "SELECT c<i>, <i> + 1 FROM t<i> WHERE k = <i>"
//                      D  one synthetic string repeated N times
//                    Retained growth is the least-squares slope of post-GC heapUsed per parsed query.
//
// The corpus, manifest and baseline checks are the same as the other diagnostics (loadInputs, loadBaseline,
// loadProductionParser). Every measured pass is checked against the baseline totals.
// Output: <out>/run.json (or <out>/run-<arm>.json). Stdout carries only the "#MARK" lines and any V8 flag output.

import { mkdirSync, readFileSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import inspector from 'node:inspector/promises';
import { INVESTIGATION_DIR, loadBaseline, loadInputs } from './lib/common.mjs';
import {
  BUILD_SHA256,
  buildRows,
  checkPasses,
  expectedFor,
  loadProductionParser,
  makeParseQuery,
  runSqlPasses,
} from './lib/diag-common.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const argv = process.argv.slice(2);
const argAfter = (name, fallback = null) => {
  const at = argv.indexOf(name);
  if (at === -1) return fallback;
  if (at + 1 >= argv.length || argv[at + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return argv[at + 1];
};
const intArg = (name, fallback, min) => {
  const raw = argAfter(name, String(fallback));
  if (!/^\d+$/.test(raw) || Number(raw) < min) throw new Error(`${name} must be an integer >= ${min}, got ${raw}`);
  return Number(raw);
};
const mark = (text) => writeSync(1, `#MARK ${text}\n`);
const MIB = 1024 * 1024;
const mem = () => {
  const m = process.memoryUsage();
  return { rss: m.rss, heapTotal: m.heapTotal, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers };
};
const gcAvailable = typeof globalThis.gc === 'function';

const mode = argAfter('--mode', 'passes');
const label = argAfter('--label', mode);
const outDir = path.join(INVESTIGATION_DIR, '12', label);
mkdirSync(outDir, { recursive: true });
const gcBetween = argv.includes('--gc-between');
if (gcBetween && !gcAvailable) throw new Error('--gc-between needs --expose-gc');

const inputs = loadInputs();
const baseline = loadBaseline(inputs.inputs);
const { parser, build } = await loadProductionParser();
if (build.sha256 !== BUILD_SHA256) throw new Error('build hash mismatch');
const parseQuery = makeParseQuery(parser);
const rows = buildRows({ records: inputs.records, inputs: inputs.inputs }, baseline);
const allSql = rows.map((r) => r.sql);
const allExpected = expectedFor(rows.map((r) => r.id), baseline);
const baseRecord = { schema: 'node-sql-parser-investigation-task12/v1', diagnostic: true, scored: false, task: 12, label, mode, command: `node ${argv.join(' ')}`, node: process.version, build: { path: path.relative(PACKAGE_DIR, build.path), sha256: build.sha256 }, gcExposed: gcAvailable, execArgv: process.execArgv };

function writeRecord(record) {
  writeFileSync(path.join(outDir, argAfter('--out-name', 'run.json')), `${JSON.stringify(record, null, 2)}\n`);
  console.log(JSON.stringify({ written: path.relative(PACKAGE_DIR, path.join(outDir, argAfter('--out-name', 'run.json'))) }));
}

if (mode === 'passes') {
  const warm = intArg('--warm', 3, 0);
  const passes = intArg('--passes', 5, 1);
  const samples = [{ at: 'before-first-pass', ...mem(), forcedGc: false }];
  const timed = [];
  const total = warm + passes;
  for (let k = 0; k < total; k += 1) {
    const measured = k >= warm;
    const index = k + 1;
    if (measured) mark(`pass-start ${index - warm}`);
    const run = runSqlPasses(allSql, parseQuery, 1);
    if (measured) mark(`pass-end ${index - warm}`);
    checkPasses(`pass ${index}`, run.perPass, allExpected);
    const record = { index, phase: measured ? 'measured' : 'warm', msPerPass: run.ns / 1e6 };
    if (measured) timed.push(record);
    if (gcBetween) globalThis.gc();
    samples.push({ at: `after-pass-${index}`, phase: record.phase, ...mem(), forcedGc: gcBetween });
  }
  const rss = process.resourceUsage().maxRSS;
  writeRecord({ ...baseRecord, protocol: { warm, passes, gcBetween }, timed, samples, peakRssKiB: rss, peakRssMiB: rss / 1024, sqlCalls: allSql.length, expected: allExpected });
} else if (mode === 'alloc') {
  const warm = intArg('--warm', 3, 0);
  const samplingInterval = intArg('--sampling-interval', 32768, 1);
  const session = new inspector.Session();
  session.connect();
  const samples = [];
  for (let k = 0; k < warm; k += 1) {
    const run = runSqlPasses(allSql, parseQuery, 1);
    checkPasses(`warm ${k + 1}`, run.perPass, allExpected);
  }
  // Sampled pass: sampling starts and stops outside the timed interval.
  await session.post('HeapProfiler.enable');
  await session.post('HeapProfiler.startSampling', { samplingInterval, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  const sampled = runSqlPasses(allSql, parseQuery, 1);
  checkPasses('sampled pass', sampled.perPass, allExpected);
  const { profile } = await session.post('HeapProfiler.stopSampling');
  await session.post('HeapProfiler.disable');
  writeFileSync(path.join(outDir, 'alloc-profile.json'), JSON.stringify(profile));
  const plain = runSqlPasses(allSql, parseQuery, 1);
  checkPasses('plain pass', plain.perPass, allExpected);
  writeRecord({ ...baseRecord, protocol: { warm, samplingInterval, includeObjectsCollected: 'major+minor' }, sampledPassMs: sampled.ns / 1e6, plainPassMs: plain.ns / 1e6, samples: [{ at: 'end', ...mem() }], allocProfile: path.relative(PACKAGE_DIR, path.join(outDir, 'alloc-profile.json')), peakRssMiB: process.resourceUsage().maxRSS / 1024 });
} else if (mode === 'distinct-vs-dup') {
  const arm = argAfter('--arm');
  if (!['A', 'B', 'C', 'D'].includes(arm)) throw new Error('--arm must be A, B, C or D');
  const chunk = intArg('--chunk', 2000, 1);
  const seen = new Set();
  const distinctCorpus = [];
  for (const sql of allSql) if (!seen.has(sql)) { seen.add(sql); distinctCorpus.push(sql); }
  const N = distinctCorpus.length;
  const counts = new Map();
  for (const sql of allSql) counts.set(sql, (counts.get(sql) ?? 0) + 1);
  const mostFrequent = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
  const synth = (i) => `SELECT c${i}, ${i} + 1 FROM t${i} WHERE k = ${i}`;
  let sqls;
  let source;
  if (arm === 'A') { sqls = distinctCorpus; source = 'distinct corpus SQL, first occurrence each'; }
  if (arm === 'B') { sqls = Array.from({ length: N }, () => mostFrequent); source = `most frequent corpus SQL x${N}: ${mostFrequent.slice(0, 60)}`; }
  if (arm === 'C') { sqls = Array.from({ length: N }, (_, i) => synth(i)); source = 'distinct synthetic strings'; }
  if (arm === 'D') { sqls = Array.from({ length: N }, () => synth(0)); source = `synthetic string x${N}: ${synth(0)}`; }
  const series = [];
  const sample = (at) => { globalThis.gc(); series.push({ at, parsed: at, ...mem() }); };
  sample(0);
  let ok = 0;
  let rejected = 0;
  let done = 0;
  for (let start = 0; start < N; start += chunk) {
    const end = Math.min(N, start + chunk);
    for (let i = start; i < end; i += 1) {
      try { parseQuery(sqls[i]); ok += 1; } catch { rejected += 1; }
    }
    done = end;
    sample(done);
  }
  // Least-squares slope of post-GC heapUsed against parsed queries (bytes per query), excluding the first sample.
  const pts = series.slice(1);
  const n = pts.length;
  const mx = pts.reduce((s, p) => s + p.parsed, 0) / n;
  const my = pts.reduce((s, p) => s + p.heapUsed, 0) / n;
  const slope = pts.reduce((s, p) => s + (p.parsed - mx) * (p.heapUsed - my), 0) / pts.reduce((s, p) => s + (p.parsed - mx) ** 2, 0);
  writeRecord({ ...baseRecord, arm, source, queries: N, distinctQueries: new Set(sqls).size, ok, rejected, chunk, series, heapUsedSlopeBytesPerQuery: slope, heapUsedFirstMiB: series[1].heapUsed / MIB, heapUsedLastMiB: series.at(-1).heapUsed / MIB, peakRssMiB: process.resourceUsage().maxRSS / 1024 });
} else {
  throw new Error(`unknown --mode ${mode}`);
}
