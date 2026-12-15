// BENCH.md section 3, task 15: collects the task 15 artifacts into one JSON summary (untimed).
//
//   node bench/investigation/task15-summarize.mjs
//
// For each run folder under bench-results/investigation/15/ it reads timing.json (paired ratios, medians,
// ranges, calls/s, MiB/s, process build hashes, drift flags), semantics.json (untimed semantic check), the
// memory record from bench-results/investigation/15/memory/<label>.json, and, when present, the candidate
// oracle copy. The candidate oracle is compared line by line with the baseline oracle (untimed). Every
// differing ID is written to affected-ids.json in the run folder.
// Output: bench-results/investigation/15/summary.json

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffValues, decodeValue } from '../oracle.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const ROOT = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '15');
const BASELINE_ORACLE = path.join(PACKAGE_DIR, 'bench-results', 'oracle-baseline.jsonl');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

function timingSummary(file) {
  const t = readJson(file);
  const byRole = (role) => t.processes.filter((p) => p.role === role).map((p) => ({
    pair: p.pair + 1,
    position: p.position,
    buildSha256: p.build.sha256,
    medianMsPerPass: p.medianMsPerPass,
    sampleMsPerPass: p.samples.map((s) => s.msPerPass),
    warmupMsPerPass: p.warmup.map((w) => w.msPerPass),
    flagged: p.drift.flagged,
  }));
  return {
    selfRun: t.selfRun,
    protocol: t.protocol,
    loadBefore: t.load.before.procLoadavg,
    loadAfter: t.load.after.procLoadavg,
    baselineBuildSha256: t.build.baseline.sha256,
    candidateBuildSha256: t.build.candidate.sha256,
    baselineProcesses: byRole('baseline'),
    candidateProcesses: byRole('candidate'),
    pairedRatios: t.pairedRatios.map((p) => Number(p.ratio.toFixed(4))),
    pairedRatioMin: Number(t.pairedRatioStats.min.toFixed(4)),
    pairedRatioMedian: Number(t.pairedRatioStats.median.toFixed(4)),
    pairedRatioMax: Number(t.pairedRatioStats.max.toFixed(4)),
    baselineMedianMsPerPass: t.aggregate.baseline.medianMsPerPass,
    baselineRangeMsPerPass: [t.aggregate.baseline.minMsPerPass, t.aggregate.baseline.maxMsPerPass],
    candidateMedianMsPerPass: t.aggregate.candidate.medianMsPerPass,
    candidateRangeMsPerPass: [t.aggregate.candidate.minMsPerPass, t.aggregate.candidate.maxMsPerPass],
    speedupOfMedians: Number(t.speedup.toFixed(4)),
    baselineCallsPerSecond: Math.round(t.aggregate.baseline.callsPerSecond),
    candidateCallsPerSecond: Math.round(t.aggregate.candidate.callsPerSecond),
    baselineMiBPerSecond: Number(t.aggregate.baseline.mibPerSecond.toFixed(3)),
    candidateMiBPerSecond: Number(t.aggregate.candidate.mibPerSecond.toFixed(3)),
    flaggedProcesses: t.processes.filter((p) => p.drift.flagged).length,
    oracle: {
      passed: t.oracle.comparison.sequenceMatch && t.oracle.comparison.differingIds === 0,
      differingIds: t.oracle.comparison.differingIds,
      identicalIds: t.oracle.comparison.identicalIds,
      orderOnlyIds: t.oracle.comparison.orderOnlyIds,
      outcomeKindChanges: t.oracle.comparison.outcomeKindChanges,
      candidateOutcomes: t.oracle.candidate.outcomes,
      firstDifferingIds: t.oracle.comparison.firstDifferingIds.map((d) => ({
        id: d.id,
        pathCount: d.pathCount,
        paths: d.paths.slice(0, 3).map((p) => p.path ?? p),
      })),
      topPaths: t.oracle.comparison.topPaths,
    },
  };
}

// Compares the candidate oracle file with the baseline oracle, line by line, and returns every differing ID.
function affectedIds(candidatePath) {
  const base = readFileSync(BASELINE_ORACLE, 'utf8').split('\n');
  const cand = readFileSync(candidatePath, 'utf8').split('\n');
  base.pop();
  cand.pop();
  const out = { candidateFile: path.relative(PACKAGE_DIR, candidatePath), lines: base.length, identicalText: 0, differingText: [] };
  for (let i = 1; i < base.length; i += 1) {
    if (base[i] === cand[i]) {
      out.identicalText += 1;
      continue;
    }
    const a = JSON.parse(base[i]);
    const b = JSON.parse(cand[i]);
    const decodedA = a.ok ? { ok: true, result: decodeValue(a.result) } : { ok: false, error: decodeValue(a.error) };
    const decodedB = b.ok ? { ok: true, result: decodeValue(b.result) } : { ok: false, error: decodeValue(b.error) };
    const diffs = diffValues(decodedA, decodedB);
    out.differingText.push({ id: a.id, orderOnly: diffs.length === 0, paths: diffs.slice(0, 5).map((d) => d.path) });
  }
  out.differingTextCount = out.differingText.length;
  return out;
}

const summary = { schema: 'node-sql-parser-task15-summary/v1', scored: false, baselineOracleSha256: sha256(readFileSync(BASELINE_ORACLE)), runs: {} };
const dirs = readdirSync(ROOT).filter((d) => statSync(path.join(ROOT, d)).isDirectory() && d !== 'probes' && d !== 'semantics' && d !== 'memory');
for (const dir of dirs.sort()) {
  const folder = path.join(ROOT, dir);
  const entry = {};
  if (existsSync(path.join(folder, 'timing.json'))) entry.timing = timingSummary(path.join(folder, 'timing.json'));
  if (existsSync(path.join(folder, 'semantics.json'))) entry.semantics = readJson(path.join(folder, 'semantics.json')).counts;
  const probeMeta = path.join(ROOT, 'probes', dir.replace(/-r2$/, ''), 'probe-meta.json');
  if (existsSync(probeMeta)) entry.probeMeta = readJson(probeMeta);
  const memLabel = `${dir}-candidate`;
  const memFile = path.join(ROOT, 'memory', `${memLabel}.json`);
  if (existsSync(memFile) && dir !== 'selfrun') entry.memory = readJson(memFile).summary;
  const cand = path.join(folder, 'oracle-candidate.jsonl');
  if (existsSync(cand)) {
    const affected = affectedIds(cand);
    writeFileSync(path.join(folder, 'affected-ids.json'), `${JSON.stringify(affected, null, 2)}\n`);
    entry.oracleTextCompare = { identicalText: affected.identicalText, differingText: affected.differingTextCount, orderOnlyText: affected.differingText.filter((d) => d.orderOnly).length, file: path.relative(PACKAGE_DIR, path.join(folder, 'affected-ids.json')) };
  }
  summary.runs[dir] = entry;
}
// Baseline memory (self-run of the baseline, same script) for the comparison.
const baseMem = path.join(ROOT, 'memory');
summary.memoryRuns = existsSync(baseMem) ? readdirSync(baseMem).sort().map((f) => ({ file: f, summary: readJson(path.join(baseMem, f)).summary })) : [];
writeFileSync(path.join(ROOT, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(`wrote ${path.relative(PACKAGE_DIR, path.join(ROOT, 'summary.json'))} (${Object.keys(summary.runs).length} runs)`);
