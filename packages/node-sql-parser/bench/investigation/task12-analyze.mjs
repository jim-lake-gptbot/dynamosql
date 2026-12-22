// BENCH.md section 3, task 12: analysis of the runs written by task12-memory.mjs.
// Diagnostic only. Reads bench-results/investigation/12/ and writes bench-results/investigation/12/analysis.json and analysis.md.
//
// GC time per pass: each --trace-gc line carries its pause ("a / b ms", first number is the pause on the
// main thread; the second is external callback time). Mark-Compact lines also report incremental marking
// steps ("+ X ms in N steps"). Both are summed per pass. A GC line belongs to the pass whose
// "#MARK pass-start k" and "#MARK pass-end k" bracket it. Lines before "pass-start 1" are warm-up GC.
//
// Heap profiles: Node's --heap-prof file (sampled objects alive at exit) and the inspector allocation
// profile (every sampled allocation, including those later collected). Both are trees of selfSize in bytes.

import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INVESTIGATION_DIR } from './lib/common.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const DIR = path.join(INVESTIGATION_DIR, '12');
const readRun = (p) => JSON.parse(readFileSync(path.join(DIR, p, 'run.json'), 'utf8'));
const fmt = (x, d = 2) => Number(x.toFixed(d));
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// ---- trace-gc ---------------------------------------------------------------------------------
const traceRun = readRun('trace-gc');
const controlRun = readRun('control');
const traceLines = readFileSync(path.join(DIR, 'trace-gc', 'stdout.log'), 'utf8').split('\n');
const GC_RE = /\] +([\d.]+) ms: (Scavenge|Mark-Compact|Mark-Sweep|Minor Mark-Compact|[A-Za-z -]+?) ([\d.]+) \(([\d.]+)\) -> ([\d.]+) \(([\d.]+)\) MB, .*?([\d.]+) \/ ([\d.]+) ms/;
const STEP_RE = /\+ ([\d.]+) ms in \d+ steps/;
const buckets = new Map(); // pass label -> { scavenges, markCompacts, pauseMs, incrementalMs, externalMs }
const bucketOf = (k) => {
  if (!buckets.has(k)) buckets.set(k, { scavenges: 0, markCompacts: 0, pauseMs: 0, incrementalMs: 0, externalMs: 0, lines: 0 });
  return buckets.get(k);
};
let current = 'warm-up';
const gcEvents = [];
for (const line of traceLines) {
  const mk = /^#MARK pass-(start|end) (\d+)$/.exec(line);
  if (mk) {
    current = mk[1] === 'start' ? `pass ${mk[2]}` : 'between';
    continue;
  }
  const m = GC_RE.exec(line);
  if (!m) continue;
  const type = m[2];
  const pauseMs = Number(m[7]);
  const externalMs = Number(m[8]);
  const step = STEP_RE.exec(line);
  const incrementalMs = step ? Number(step[1]) : 0;
  const bucket = bucketOf(current === 'between' ? 'between (should be empty)' : current);
  bucket.lines += 1;
  if (type === 'Scavenge') bucket.scavenges += 1;
  else bucket.markCompacts += 1;
  bucket.pauseMs += pauseMs;
  bucket.incrementalMs += incrementalMs;
  bucket.externalMs += externalMs;
  gcEvents.push({ at: fmt(Number(m[1]), 1), type, bucket: current, pauseMs, incrementalMs, externalMs, beforeMB: Number(m[3]), afterMB: Number(m[5]) });
}
const passLabels = traceRun.timed.map((_, i) => `pass ${i + 1}`);
const gcPerPass = passLabels.map((label, i) => {
  const b = buckets.get(label) ?? { scavenges: 0, markCompacts: 0, pauseMs: 0, incrementalMs: 0, externalMs: 0, lines: 0 };
  const ms = traceRun.timed[i].msPerPass;
  const gcMain = b.pauseMs + b.incrementalMs;
  return {
    pass: i + 1,
    passMs: fmt(ms, 1),
    gcLines: b.lines,
    scavenges: b.scavenges,
    markCompacts: b.markCompacts,
    gcPauseMs: fmt(b.pauseMs, 1),
    gcIncrementalMs: fmt(b.incrementalMs, 1),
    gcMainThreadMs: fmt(gcMain, 1),
    gcSharePct: fmt((gcMain / ms) * 100, 2),
    externalCallbackMs: fmt(b.externalMs, 2),
  };
});
const warm = buckets.get('warm-up') ?? { scavenges: 0, markCompacts: 0, pauseMs: 0, incrementalMs: 0, lines: 0 };
const warmUp = { gcLines: warm.lines, scavenges: warm.scavenges, markCompacts: warm.markCompacts, gcMainThreadMs: fmt(warm.pauseMs + warm.incrementalMs, 1), note: 'three uninstrumented warm-up passes (before the first pass marker)' };
const traceTimedPassesMs = traceRun.timed.map((t) => t.msPerPass);
const controlPassesMs = controlRun.timed.map((t) => t.msPerPass);

// ---- memory samples ---------------------------------------------------------------------------
const MIB = 1024 * 1024;
const mibOf = (b) => fmt(b / MIB, 2);
const liveRun = readRun('live-gc');
const liveSamples = liveRun.samples.map((s) => ({ at: s.at, phase: s.phase ?? '', heapUsedMiB: mibOf(s.heapUsed), heapTotalMiB: mibOf(s.heapTotal), rssMiB: mibOf(s.rss), externalMiB: mibOf(s.external), forcedGc: s.forcedGc }));
const measuredLive = liveSamples.filter((s) => s.phase === 'measured');
const xs = measuredLive.map((_, i) => i + 1);
const slopeOf = (ys) => {
  const mx = mean(xs);
  const my = mean(ys);
  return xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
};
const liveTrend = {
  method: 'global.gc() then process.memoryUsage() after each of 6 measured passes (warm-up passes 1-3 not in the fit)',
  heapUsedMiB: measuredLive.map((s) => Number(s.heapUsedMiB)),
  slopeHeapUsedKiBPerPass: fmt(slopeOf(measuredLive.map((s) => Number(s.heapUsedMiB))) * 1024, 1),
  rssMiBAfterEachPass: measuredLive.map((s) => Number(s.rssMiB)),
};
const peakRssMiB = fmt(Math.max(...[traceRun, controlRun, liveRun].map((r) => r.peakRssMiB)), 1);

// ---- distinct vs duplicate arms -------------------------------------------------------------------
const arms = ['A', 'B', 'C', 'D'].map((arm) => {
  const r = readRun(`dvd-${arm}`);
  return {
    arm,
    source: r.source,
    queries: r.queries,
    distinctQueries: r.distinctQueries,
    ok: r.ok,
    rejected: r.rejected,
    heapUsedFirstMiB: fmt(r.heapUsedFirstMiB, 2),
    heapUsedLastMiB: fmt(r.heapUsedLastMiB, 2),
    slopeBytesPerQuery: fmt(r.heapUsedSlopeBytesPerQuery, 2),
    netChangeMiB: fmt(r.heapUsedLastMiB - r.heapUsedFirstMiB, 2),
    chunkToChunkRangeMiB: fmt(Math.max(...r.series.slice(1).map((x) => x.heapUsed / MIB)) - Math.min(...r.series.slice(1).map((x) => x.heapUsed / MIB)), 2),
    peakRssMiB: fmt(r.peakRssMiB, 1),
  };
});

// ---- heap profiles ----------------------------------------------------------------------------------
const frameLabel = (f) => {
  const name = f.functionName || '(anonymous)';
  const file = (f.url || '').replace(/^file:\/\//, '').replace(PACKAGE_DIR + '/', '');
  return file ? `${name} (${file}:${f.lineNumber + 1})` : name;
};
function summarizeTree(head) {
  const selfBy = new Map();
  const inclBy = new Map();
  let total = 0;
  const walk = (node, path) => {
    const key = frameLabel(node.callFrame);
    const size = node.selfSize ?? 0;
    total += size;
    selfBy.set(key, (selfBy.get(key) ?? 0) + size);
    const onPath = new Set(path);
    const subtree = (n) => (n.selfSize ?? 0) + (n.children ?? []).reduce((s, c) => s + subtree(c), 0);
    if (!onPath.has(key)) {
      inclBy.set(key, (inclBy.get(key) ?? 0) + subtree(node));
    }
    for (const c of node.children ?? []) walk(c, [...path, key]);
  };
  walk(head, []);
  const rank = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]);
  return { totalBytes: total, self: rank(selfBy), inclusive: rank(inclBy) };
}
const heapFile = readdirSync(path.join(DIR, 'heap-prof')).find((f) => f.endsWith('.heapprofile'));
const heapSummary = summarizeTree(JSON.parse(readFileSync(path.join(DIR, 'heap-prof', heapFile), 'utf8')).head);
const allocSummary = summarizeTree(JSON.parse(readFileSync(path.join(DIR, 'alloc', 'alloc-profile.json'), 'utf8')).head);
const topN = (list, n, total) => list.slice(0, n).map(([k, bytes]) => ({ frame: k, bytes, mib: fmt(bytes / MIB, 3), sharePct: fmt((bytes / total) * 100, 2) }));

// ---- overhead ----------------------------------------------------------------------------------------
const alloc = readRun('alloc');
const heapRun = readRun('heap-prof');
const overhead = {
  traceGc: { tracedMeanMs: fmt(mean(traceTimedPassesMs), 1), controlMeanMs: fmt(mean(controlPassesMs), 1), pct: fmt((mean(traceTimedPassesMs) / mean(controlPassesMs) - 1) * 100, 2) },
  heapProf: { heapProfMeanMs: fmt(mean(heapRun.timed.map((t) => t.msPerPass)), 1), controlMeanMs: fmt(mean(controlPassesMs.slice(0, 2)), 1), pct: fmt((mean(heapRun.timed.map((t) => t.msPerPass)) / mean(controlPassesMs.slice(0, 2)) - 1) * 100, 2), note: 'controlMean uses the first two measured control passes' },
  allocSampling: { sampledPassMs: fmt(alloc.sampledPassMs, 1), plainPassMs: fmt(alloc.plainPassMs, 1), controlMedianMs: fmt(median(controlPassesMs), 1), sampledVsControlMedianPct: fmt((alloc.sampledPassMs / median(controlPassesMs) - 1) * 100, 2), samplingIntervalBytes: alloc.protocol.samplingInterval },
};

const result = {
  schema: 'node-sql-parser-investigation-task12-analysis/v1',
  diagnostic: true,
  scored: false,
  build: traceRun.build,
  sqlCalls: traceRun.sqlCalls,
  gcPerPass,
  warmUp,
  gcTotalsMeasuredPasses: {
    gcMainThreadMs: fmt(gcPerPass.reduce((s, p) => s + p.gcMainThreadMs, 0), 1),
    passMs: fmt(gcPerPass.reduce((s, p) => s + p.passMs, 0), 1),
    sharePct: fmt((gcPerPass.reduce((s, p) => s + p.gcMainThreadMs, 0) / gcPerPass.reduce((s, p) => s + p.passMs, 0)) * 100, 2),
  },
  peakRssMiB,
  peakRssSources: { traceGc: traceRun.peakRssMiB, control: controlRun.peakRssMiB, liveGc: liveRun.peakRssMiB },
  liveTrend,
  liveSamples,
  distinctVsDuplicate: arms,
  heapProfileAtExit: { totalMiB: fmt(heapSummary.totalBytes / MIB, 3), topSelf: topN(heapSummary.self, 15, heapSummary.totalBytes), topInclusive: topN(heapSummary.inclusive, 10, heapSummary.totalBytes) },
  allocationProfile: { totalMiB: fmt(allocSummary.totalBytes / MIB, 1), topSelf: topN(allocSummary.self, 20, allocSummary.totalBytes), topInclusive: topN(allocSummary.inclusive, 10, allocSummary.totalBytes) },
  overhead,
  gcEventsCount: gcEvents.length,
};
writeFileSync(path.join(DIR, 'analysis.json'), `${JSON.stringify(result, null, 2)}\n`);

const md = [];
md.push('# Task 12 analysis (diagnostic)', '');
md.push('## GC time per measured pass (trace-gc run, uninstrumented control in the overhead table)', '');
md.push('| pass | pass ms | GC lines | scavenges | mark-compacts | GC main-thread ms (pause + incremental) | GC share % |', '| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
gcPerPass.forEach((p) => md.push(`| ${p.pass} | ${p.passMs} | ${p.gcLines} | ${p.scavenges} | ${p.markCompacts} | ${p.gcMainThreadMs} | ${p.gcSharePct} |`));
md.push('', `Warm-up (3 passes, before the first pass marker): ${warmUp.gcLines} GC lines, ${warmUp.scavenges} scavenges, ${warmUp.markCompacts} mark-compacts, ${warmUp.gcMainThreadMs} ms.`);
md.push(`Measured passes total: ${result.gcTotalsMeasuredPasses.gcMainThreadMs} ms of GC in ${result.gcTotalsMeasuredPasses.passMs} ms (${result.gcTotalsMeasuredPasses.sharePct}%).`, '');
md.push(`Peak RSS: ${peakRssMiB} MiB (max of the trace-gc, control and live-gc processes; ${JSON.stringify(result.peakRssSources)}).`, '');
md.push('## Post-warm-up live memory (global.gc() before each sample, live-gc run)', '');
md.push('| sample | phase | heapUsed MiB | heapTotal MiB | rss MiB | external MiB |', '| --- | --- | ---: | ---: | ---: | ---: |');
liveSamples.forEach((s) => md.push(`| ${s.at} | ${s.phase} | ${s.heapUsedMiB} | ${s.heapTotalMiB} | ${s.rssMiB} | ${s.externalMiB} |`));
md.push('', `Fit over the 6 measured passes: heapUsed slope ${result.liveTrend.slopeHeapUsedKiBPerPass} KiB per pass.`, '');
md.push('## Distinct vs duplicate parses (23,198 parses per arm, one process per arm, forced GC every 2,000 parses)', '');
md.push('| arm | input | distinct strings | ok | rejected | heapUsed after chunk 1 MiB | heapUsed after last chunk MiB | net change MiB | range of samples 2..end MiB | slope bytes per query | peak RSS MiB |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
arms.forEach((a) => md.push(`| ${a.arm} | ${a.source} | ${a.distinctQueries} | ${a.ok} | ${a.rejected} | ${a.heapUsedFirstMiB} | ${a.heapUsedLastMiB} | ${a.netChangeMiB} | ${a.chunkToChunkRangeMiB} | ${a.slopeBytesPerQuery} | ${a.peakRssMiB} |`));
md.push('', 'Samples are taken after global.gc(). The chunk-to-chunk range is the noise floor. A slope below about 100 bytes per query is within that floor.');
md.push('', '## Allocation hotspots (inspector sampling, every allocation counted, sampling interval 32 KiB, one measured pass)', '');
md.push(`Sampled allocation total: ${result.allocationProfile.totalMiB} MiB. Self bytes:`, '', '| # | frame | MiB | share % |', '| ---: | --- | ---: | ---: |');
result.allocationProfile.topSelf.forEach((r, i) => md.push(`| ${i + 1} | ${r.frame} | ${r.mib} | ${r.sharePct} |`));
md.push('', 'Inclusive bytes (function on the stack, counted once per path):', '', '| # | frame | MiB | share % |', '| ---: | --- | ---: | ---: |');
result.allocationProfile.topInclusive.forEach((r, i) => md.push(`| ${i + 1} | ${r.frame} | ${r.mib} | ${r.sharePct} |`));
md.push('', '## Live objects at exit (--heap-prof file, sampled at 32 KiB; objects alive when the profile is written)', '');
md.push(`Total sampled live bytes: ${result.heapProfileAtExit.totalMiB} MiB. Self bytes:`, '', '| # | frame | MiB | share % |', '| ---: | --- | ---: | ---: |');
result.heapProfileAtExit.topSelf.forEach((r, i) => md.push(`| ${i + 1} | ${r.frame} | ${r.mib} | ${r.sharePct} |`));
md.push('', '## Overhead of the instrumented runs against uninstrumented passes', '');
md.push(`- trace-gc: ${overhead.traceGc.tracedMeanMs} ms per pass vs control ${overhead.traceGc.controlMeanMs} ms (${overhead.traceGc.pct}%). One process each, so process-to-process noise applies.`);
md.push(`- heap-prof (32 KiB sampling): ${overhead.heapProf.heapProfMeanMs} ms vs ${overhead.heapProf.controlMeanMs} ms (${overhead.heapProf.pct}%).`);
md.push(`- inspector allocation sampling (32 KiB, one pass): ${overhead.allocSampling.sampledPassMs} ms vs control median ${overhead.allocSampling.controlMedianMs} ms (${overhead.allocSampling.sampledVsControlMedianPct}%). The plain pass after it took ${overhead.allocSampling.plainPassMs} ms.`, '');
writeFileSync(path.join(DIR, 'analysis.md'), `${md.join('\n')}\n`);
console.log(md.join('\n'));
