// Sequential driver for the task 2, 3, 4 and 10 timing diagnostics (BENCH.md section 3).
//
// Diagnostic only. The frozen score is `npm run bench:mysql`, which this driver does not touch.
//
//   node bench/investigation/diag-driver.mjs run <task...>        run the worker processes for tasks (2 3 4 10)
//   node bench/investigation/diag-driver.mjs aggregate <task...>  write bench-results/investigation/<n>/summary.json
//
// Each step is one fresh node process. Steps run one after another. Before each step the driver
// checks with pgrep/ps that no other node bench or sql-parser process is running, and it records
// /proc/loadavg before and after. Raw stdout goes to bench-results/investigation/<n>/raw/<label>.json,
// and each step is logged in bench-results/investigation/<n>/run-log.json.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INVESTIGATION_DIR } from './lib/common.mjs';
import { buildCorpusManifest, readFrozenIdentity } from '../manifest.mjs';
import { median, rotate } from './lib/diag-common.mjs';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKER = 'bench/investigation/diag-worker.mjs';
const SWEEP_SCRIPT = 'bench/investigation/task10-sweeps.mjs';
const DEFAULT_TIMING_JSON = 'bench-results/timing-2026-12-14T16-53-47-842Z.json';
const MAX_BUFFER = 512 * 1024 * 1024;
const range = (n) => Array.from({ length: n }, (_, i) => i);

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

function taskDir(task) {
  return path.join(INVESTIGATION_DIR, String(task));
}

function plan(task) {
  if (task === 2) {
    return [
      ...range(5).map((k) => ({ label: `groups-${k}`, args: ['--mode', 'groups', '--rotate', String(k), ...(k % 2 ? ['--reverse'] : [])] })),
      ...range(3).map((k) => ({ label: `ids-${k}`, args: ['--mode', 'ids', '--rounds', '5'] })),
    ];
  }
  if (task === 3) {
    const variants = ['canonical', 'distinct', 'shuffle'];
    return range(5).flatMap((r) =>
      rotate(variants, r).map((v) => ({ label: `order-${v}-r${r}`, args: ['--mode', 'order', '--order', v, '--seed', '8'] }))
    );
  }
  if (task === 4) {
    const steps = range(5).flatMap((k) => {
      const first = k % 2 === 0 ? 'pure' : 'normalized';
      const second = first === 'pure' ? 'normalized' : 'pure';
      return [first, second].map((v) => ({ label: `floor-${v}-${k}`, args: ['--mode', 'floor', '--variant', v] }));
    });
    return [...steps, ...range(3).map((k) => ({ label: `norm-real-${k}`, args: ['--mode', 'norm-real', '--start', k % 2 ? 'normalized' : 'raw'] }))];
  }
  if (task === 10) {
    return [
      { label: 'task10-build', script: SWEEP_SCRIPT, args: ['build'] },
      { label: 'task10-verify', script: SWEEP_SCRIPT, args: ['verify'] },
      ...range(3).map((k) => ({ label: `sweep-${k}`, args: ['--mode', 'sweep', '--rotate', String(k)] })),
    ];
  }
  throw new Error(`no plan for task ${task}`);
}

function loadSnapshot() {
  return { at: new Date().toISOString(), procLoadavg: readFileSync('/proc/loadavg', 'utf8').trim(), cpus: os.cpus().length };
}

// Fails if another node process that looks like a bench or parser run is alive. The driver and
// its own children are excluded by pid. Kiro's own agent process is excluded by name.
function busyCheck() {
  let out = '';
  try {
    out = execFileSync('ps', ['-eo', 'pid,comm,args'], { encoding: 'utf8' });
  } catch (err) {
    throw new Error(`ps failed: ${err.message}`);
  }
  const hits = out
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => {
      const [pid, comm] = line.split(/\s+/);
      if (Number(pid) === process.pid) return false;
      if (comm !== 'node') return false;
      if (/kiro/i.test(line)) return false;
      return /bench|diag-|sql-parser|dynamosql|sweeps|mysql\.mjs/.test(line);
    });
  if (hits.length > 0) throw new Error(`refusing to time: other bench or parser process running:\n${hits.join('\n')}`);
  return { checkedAt: new Date().toISOString(), otherBenchProcesses: 0 };
}

function runStep(task, step, logPath, runLog) {
  const dir = taskDir(task);
  const rawDir = path.join(dir, 'raw');
  mkdirSync(rawDir, { recursive: true });
  const busy = busyCheck();
  const before = loadSnapshot();
  const script = step.script ?? WORKER;
  const started = new Date().toISOString();
  const child = spawnSync(process.execPath, [script, ...step.args], { cwd: PACKAGE_DIR, encoding: 'utf8', maxBuffer: MAX_BUFFER });
  const ended = new Date().toISOString();
  const after = loadSnapshot();
  const stdoutPath = path.join(rawDir, `${step.label}${step.script ? '.log' : '.json'}`);
  writeFileSync(stdoutPath, child.stdout ?? '');
  writeFileSync(path.join(rawDir, `${step.label}.stderr.txt`), child.stderr ?? '');
  const entry = {
    label: step.label,
    command: `node ${script} ${step.args.join(' ')}`,
    cwd: 'packages/node-sql-parser',
    startedAt: started,
    endedAt: ended,
    exitCode: child.status,
    signal: child.signal,
    busyCheck: busy,
    loadBefore: before,
    loadAfter: after,
    stdout: path.relative(PACKAGE_DIR, stdoutPath),
  };
  runLog.push(entry);
  writeFileSync(logPath, `${JSON.stringify(runLog, null, 2)}\n`);
  if (child.status !== 0) {
    throw new Error(`${step.label} exited ${child.status}: ${(child.stderr || '').slice(0, 2000)}`);
  }
  if (!step.script) {
    const doc = JSON.parse(child.stdout);
    if (doc.schema !== 'node-sql-parser-diag/v1') throw new Error(`${step.label}: unexpected schema ${doc.schema}`);
    entry.manifestIdentitySha256 = doc.manifestIdentitySha256;
    entry.build = doc.build;
    writeFileSync(logPath, `${JSON.stringify(runLog, null, 2)}\n`);
  }
}

function run(tasks) {
  for (const task of tasks) {
    const dir = taskDir(task);
    mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'run-log.json');
    const runLog = existsSync(logPath) ? readJson(logPath) : [];
    for (const step of plan(task)) {
      process.stderr.write(`task ${task}: ${step.label}\n`);
      runStep(task, step, logPath, runLog);
    }
    process.stderr.write(`task ${task}: ${plan(task).length} steps done\n`);
  }
}

// ---- aggregation -------------------------------------------------------------

const rawOf = (task, label) => readJson(path.join(taskDir(task), 'raw', `${label}.json`));
const rawSummary = (values) => ({ median: median(values), min: Math.min(...values), max: Math.max(...values), values });
const rangePct = (s) => ((s.max - s.min) / s.median) * 100;

function aggregateTask2() {
  const runs = range(5).map((k) => rawOf(2, `groups-${k}`));
  const names = runs[0].groups.map((g) => ({ kind: g.kind, name: g.name, calls: g.calls, rejected: g.rejected, statements: g.statements, utf8Bytes: g.utf8Bytes }));
  const groups = names.map((meta) => {
    const per = runs.map((run) => run.groups.find((g) => g.name === meta.name));
    const ms = rawSummary(per.map((g) => g.medianMsPerPass));
    return {
      ...meta,
      passesPerSample: per.map((g) => g.passesPerSample),
      processMedianMsPerPass: ms,
      rangePctOfMedian: rangePct(ms),
      usPerCall: (ms.median * 1000) / meta.calls,
      sampleSpreadPctMedian: median(per.map((g) => g.spreadPctOfMedian)),
    };
  });
  const full = rawSummary(runs.map((r) => r.fullReference.medianMsPerPass));
  const sumFamPerRun = runs.map((r) => r.groups.filter((g) => g.kind === 'family').reduce((s, g) => s + g.medianMsPerPass, 0));
  const sumBandPerRun = runs.map((r) => r.groups.filter((g) => g.kind === 'band').reduce((s, g) => s + g.medianMsPerPass, 0));
  const withinRunFam = runs.map((r, i) => (sumFamPerRun[i] / r.fullReference.medianMsPerPass - 1) * 100);
  const withinRunBand = runs.map((r, i) => (sumBandPerRun[i] / r.fullReference.medianMsPerPass - 1) * 100);
  const famRows = groups.filter((g) => g.kind === 'family');
  const bandRows = groups.filter((g) => g.kind === 'band');
  for (const g of groups) g.shareOfFullPassPct = (g.processMedianMsPerPass.median / full.median) * 100;

  // Per-ID sweep: each distinct SQL timed per call over 5 rounds, in 3 processes.
  const idRuns = range(3).map((k) => rawOf(2, `ids-${k}`));
  const distinctMeta = idRuns[0].perId.map((x) => ({ id: x.id, family: x.family, utf8Bytes: x.utf8Bytes, occurrences: x.occurrences, ok: x.ok }));
  const perIdRows = distinctMeta.map((meta, i) => {
    const usValues = idRuns.map((run) => run.perId[i].meanNsPerCall / 1000);
    const us = median(usValues);
    return { ...meta, usPerCallMedian: us, usPerCallRangePct: rangePct(rawSummary(usValues)), estTotalMsPerPass: (us * meta.occurrences) / 1000 };
  });
  const idsPassEstimates = idRuns.map((run) => run.perId.reduce((s, x, i) => s + (x.meanNsPerCall / 1000) * distinctMeta[i].occurrences / 1000, 0));
  const idsRoundMs = rawSummary(idRuns.map((run) => median(run.roundMs)));
  const idsTotal = perIdRows.reduce((s, r) => s + r.estTotalMsPerPass, 0);
  const sortedById = [...perIdRows].sort((a, b) => b.estTotalMsPerPass - a.estTotalMsPerPass);
  let cum = 0;
  const top = sortedById.slice(0, 25).map((r) => {
    cum += r.estTotalMsPerPass;
    return {
      id: r.id,
      family: r.family,
      utf8Bytes: r.utf8Bytes,
      occurrences: r.occurrences,
      usPerCall: r.usPerCallMedian,
      estMsPerPass: r.estTotalMsPerPass,
      sharePct: (r.estTotalMsPerPass / idsTotal) * 100,
      cumulativeSharePct: (cum / idsTotal) * 100,
    };
  });
  const idsFamily = {};
  for (const r of perIdRows) idsFamily[r.family] = (idsFamily[r.family] ?? 0) + r.estTotalMsPerPass;
  // Family totals per occurrence: each occurrence is charged to its own family, using the per-call
  // estimate of its SQL string (median over processes). Read from the frozen manifest, no timing.
  const manifest = buildCorpusManifest();
  if (manifest.identitySha256 !== readFrozenIdentity().identitySha256) throw new Error('manifest drift during aggregation');
  const shaById = new Map(manifest.records.map((r) => [r.id, r.sha256]));
  const usBySha = new Map(perIdRows.map((r) => [shaById.get(r.id), r.usPerCallMedian]));
  const occFamilyMs = {};
  let occTotalMs = 0;
  for (const rec of manifest.records) {
    const us = usBySha.get(rec.sha256);
    if (us === undefined) throw new Error(`no per-ID estimate for ${rec.id}`);
    const fam = rec.file.includes('/') ? rec.file.split('/')[0] : '(root)';
    occFamilyMs[fam] = (occFamilyMs[fam] ?? 0) + us / 1000;
    occTotalMs += us / 1000;
  }
  const idsFamilyRank = Object.entries(occFamilyMs).sort((a, b) => b[1] - a[1]).map(([family, ms]) => ({ family, estMsPerPass: ms }));
  const distinctRoundMs = median(idRuns.map((run) => median(run.roundMs)));
  const distinctEstSumMs = perIdRows.reduce((s, r) => s + r.usPerCallMedian / 1000, 0);
  const duplicateEstMs = occTotalMs - distinctEstSumMs;

  const samples = {};
  for (const run of idRuns) {
    for (const s of run.samples) {
      samples[s.id] ??= { id: s.id, family: s.family, utf8Bytes: s.utf8Bytes, reasons: s.reasons, batchCalls: [], sweepNs: [], batchNs: [] };
      samples[s.id].batchCalls.push(s.batchCalls);
      samples[s.id].sweepNs.push(s.sweepMeanNsPerCall);
      samples[s.id].batchNs.push(s.batchNsPerCall);
    }
  }
  const sampleRows = Object.values(samples).map((s) => ({
    id: s.id,
    family: s.family,
    utf8Bytes: s.utf8Bytes,
    reasons: s.reasons,
    batchCalls: median(s.batchCalls),
    sweepUsPerCall: median(s.sweepNs) / 1000,
    batchUsPerCall: median(s.batchNs) / 1000,
    batchOverSweepRatio: median(s.batchNs) / median(s.sweepNs),
  }));

  return {
    task: 2,
    protocol: { groups: 'per process: 3 warm-up passes and 3 samples per group, batched to >= 500 ms per sample, 1 full-corpus reference with the frozen 3+3 protocol; 5 processes, rotated group order' },
    groups,
    families: famRows,
    bands: bandRows,
    fullReference: { processMedianMsPerPass: full, rangePctOfMedian: rangePct(full), processes: runs.length },
    reconciliation: {
      familySumMedianMs: median(sumFamPerRun),
      bandSumMedianMs: median(sumBandPerRun),
      familySumOverFullPct: withinRunFam,
      bandSumOverFullPct: withinRunBand,
      familySumOverFullMedianPct: (median(sumFamPerRun) / full.median - 1) * 100,
      bandSumOverFullMedianPct: (median(sumBandPerRun) / full.median - 1) * 100,
    },
    perIdTiming: {
      processes: idRuns.length,
      rounds: idRuns[0].rounds,
      distinctSql: idRuns[0].distinctSql,
      timerPairNsMedian: median(idRuns.map((r) => r.timerPairNs)),
      roundFullPassMs: idsRoundMs,
      estPassFromPerIdMs: rawSummary(idsPassEstimates),
      estPassFromPerIdOverFullMedianPct: (median(idsPassEstimates) / full.median - 1) * 100,
      distinctOnlyRoundMs: distinctRoundMs,
      distinctEstSumMs: distinctEstSumMs,
      duplicateEstMsPerPass: duplicateEstMs,
      duplicateEstimateNote: 'duplicates are charged the per-call estimate of their first occurrence (assumption)',
      occurrenceWeightedEstMsPerPass: occTotalMs,
      occurrenceWeightedOverFullMedianPct: (occTotalMs / full.median - 1) * 100,
      topIdsByEstimatedMsPerPass: top,
      familyEstimatedMsPerPass: idsFamilyRank,
    },
    batchSamples: sampleRows,
    medianBatchOverSweepRatio: median(sampleRows.map((r) => r.batchOverSweepRatio)),
  };
}

function aggregateTask3() {
  const variants = ['canonical', 'distinct', 'shuffle'];
  const rounds = range(5);
  const runs = {};
  for (const v of variants) runs[v] = rounds.map((r) => rawOf(3, `order-${v}-r${r}`));
  const perVariant = {};
  for (const v of variants) {
    const ms = rawSummary(runs[v].map((r) => r.medianMsPerPass));
    const first = runs[v][0];
    perVariant[v] = {
      calls: first.calls,
      distinctSql: first.distinctSql,
      duplicateCalls: first.duplicateCalls,
      duplicateSharePct: (first.duplicateCalls / first.calls) * 100,
      seed: first.seed,
      orderSha256Identical: runs[v].every((r) => r.orderSha256 === first.orderSha256),
      orderSha256: first.orderSha256,
      processMedianMsPerPass: ms,
      rangePctOfMedian: rangePct(ms),
      callsPerSecond: rawSummary(runs[v].map((r) => r.callsPerSecondMedian)),
      usPerCall: rawSummary(runs[v].map((r) => r.usPerCallMedian)),
      timerPairNsMedian: median(runs[v].map((r) => r.timerPairNs)),
    };
  }
  const paired = rounds.map((r) => {
    const c = runs.canonical[r].medianMsPerPass;
    return {
      round: r,
      canonicalMs: c,
      distinctMs: runs.distinct[r].medianMsPerPass,
      shuffleMs: runs.shuffle[r].medianMsPerPass,
      distinctOverCanonical: runs.distinct[r].medianMsPerPass / c,
      shuffleOverCanonical: runs.shuffle[r].medianMsPerPass / c,
    };
  });
  // Family ranking: Task 2 group medians (occurrence-weighted) against per-call attribution per order.
  const t2 = aggregateTask2();
  const groupRank = [...t2.families].sort((a, b) => b.processMedianMsPerPass.median - a.processMedianMsPerPass.median).map((g) => g.name);
  const attrRank = {};
  for (const v of variants) {
    const fams = Object.keys(runs[v][0].attribution);
    const per = {};
    for (const f of fams) per[f] = median(runs[v].map((r) => r.attribution[f].ms));
    const total = Object.values(per).reduce((a, b) => a + b, 0);
    attrRank[v] = Object.entries(per)
      .sort((a, b) => b[1] - a[1])
      .map(([family, ms]) => ({ family, medianMs: ms, sharePct: (ms / total) * 100 }));
  }
  const rankOf = (list) => new Map(list.map((name, i) => [name, i + 1]));
  const gRank = rankOf(groupRank);
  const changes = {};
  for (const v of variants) {
    const order = attrRank[v].map((x) => x.family);
    const vr = rankOf(order);
    changes[v] = {
      rankShifts: groupRank
        .map((name) => ({ family: name, groupRank: gRank.get(name), orderRank: vr.get(name) }))
        .filter((x) => x.orderRank !== undefined && x.orderRank !== x.groupRank),
      top5Unchanged: JSON.stringify(order.slice(0, 5)) === JSON.stringify(groupRank.slice(0, 5)),
    };
  }
  return {
    task: 3,
    protocol: 'per process: frozen 3 warm-up + 3 samples of one whole pass over the given order; then one attribution pass with per-call timers (family sums). 5 rounds, order of variants rotated each round.',
    perVariant,
    paired,
    pairedMedian: {
      distinctOverCanonical: median(paired.map((p) => p.distinctOverCanonical)),
      shuffleOverCanonical: median(paired.map((p) => p.shuffleOverCanonical)),
      distinctOverCanonicalRange: [Math.min(...paired.map((p) => p.distinctOverCanonical)), Math.max(...paired.map((p) => p.distinctOverCanonical))],
      shuffleOverCanonicalRange: [Math.min(...paired.map((p) => p.shuffleOverCanonical)), Math.max(...paired.map((p) => p.shuffleOverCanonical))],
    },
    groupRankingTask2: t2.families.map((f) => ({ family: f.name, processMedianMsPerPass: f.processMedianMsPerPass.median })).sort((a, b) => b.processMedianMsPerPass - a.processMedianMsPerPass),
    attributionRanking: attrRank,
    rankingChanges: changes,
  };
}

function aggregateTask4() {
  const pure = range(5).map((k) => rawOf(4, `floor-pure-${k}`));
  const norm = range(5).map((k) => rawOf(4, `floor-normalized-${k}`));
  const realRuns = range(3).map((k) => rawOf(4, `norm-real-${k}`));
  const pureMs = rawSummary(pure.map((r) => r.medianMsPerPass));
  const normMs = rawSummary(norm.map((r) => r.medianMsPerPass));
  const real = realRuns.map((r) => ({
    start: r.start,
    rawMs: r.medianMsPerPass.raw,
    normalizedMs: r.medianMsPerPass.normalized,
    rawOverNormalized: r.medianMsPerPass.raw / r.medianMsPerPass.normalized,
    sampleRawMs: r.sampleMsPerPass.raw,
    sampleNormalizedMs: r.sampleMsPerPass.normalized,
  }));
  const baselineMs = readJson(path.join(PACKAGE_DIR, DEFAULT_TIMING_JSON)).aggregate.baseline.medianMsPerPass;
  const target = baselineMs / 10;
  return {
    task: 4,
    baselineMsPerPassFromDefaultRun: baselineMs,
    targetMsPerPass: target,
    floorPure: {
      processMedianMsPerPass: pureMs,
      nsPerCallMedian: median(pure.map((r) => r.nsPerCallMedian)),
      rangePctOfMedian: rangePct(pureMs),
      fractionOfBaselinePct: (pureMs.median / baselineMs) * 100,
      fractionOfTargetPct: (pureMs.median / target) * 100,
    },
    floorNormalized: {
      processMedianMsPerPass: normMs,
      nsPerCallMedian: median(norm.map((r) => r.nsPerCallMedian)),
      rangePctOfMedian: rangePct(normMs),
      fractionOfBaselinePct: (normMs.median / baselineMs) * 100,
      fractionOfTargetPct: (normMs.median / target) * 100,
      normalizationOverPureMs: normMs.median - pureMs.median,
    },
    realRawVsNormalized: {
      processes: real,
      medianRawOverNormalized: median(real.map((x) => x.rawOverNormalized)),
      medianRawMs: median(real.map((x) => x.rawMs)),
      medianNormalizedMs: median(real.map((x) => x.normalizedMs)),
    },
  };
}

function aggregateTask10() {
  const points = readJson(path.join(taskDir(10), 'sweep-points.json'));
  const verify = readJson(path.join(taskDir(10), 'verify.json'));
  const runs = range(3).map((k) => rawOf(10, `sweep-${k}`));
  const vById = new Map(verify.points.map((p) => [p.id, p]));
  const rows = points.points.map((p) => {
    const v = vById.get(p.id);
    const us = rawSummary(runs.map((run) => run.points.find((x) => x.id === p.id).usPerCallMedian));
    return {
      id: p.id,
      kind: p.kind,
      sweep: p.sweep,
      size: p.size,
      feature: p.feature ?? null,
      sourceId: p.sourceId ?? null,
      sqlBytes: v.sqlBytes,
      statements: v.statements,
      ok: v.ok,
      ruleEnters: v.enters,
      repeatedEnters: v.repeatedEnters,
      usPerCallMedian: us.median,
      usPerCallRangePct: rangePct(us),
      nsPerRuleEnter: (us.median * 1000) / v.enters,
    };
  });
  const bySweep = {};
  for (const r of rows.filter((x) => x.kind === 'synthetic')) {
    (bySweep[r.sweep] ??= []).push(r);
  }
  const slopes = {};
  const marginal = {};
  for (const [sweep, list] of Object.entries(bySweep)) {
    const sorted = [...list].sort((a, b) => a.size - b.size);
    const last = sorted[sorted.length - 1];
    const prev = sorted[sorted.length - 2];
    const dSize = last.size - prev.size;
    const dUs = last.usPerCallMedian - prev.usPerCallMedian;
    const dEnters = last.ruleEnters - prev.ruleEnters;
    marginal[sweep] = {
      fromSize: prev.size,
      toSize: last.size,
      usPerUnit: dUs / dSize,
      ruleEntersPerUnit: dEnters / dSize,
      nsPerRuleEnterMarginal: (dUs * 1000) / dEnters,
    };
    slopes[sweep] = sorted.slice(1).map((r, i) => {
      const prev = sorted[i];
      const sizeRatio = r.size / prev.size;
      const usRatio = r.usPerCallMedian / prev.usPerCallMedian;
      const enterRatio = r.ruleEnters / prev.ruleEnters;
      const exponent = prev.size > 0 ? Math.log(usRatio) / Math.log(sizeRatio) : null;
      const enterExponent = prev.size > 0 ? Math.log(enterRatio) / Math.log(sizeRatio) : null;
      return { from: prev.size, to: r.size, timeExponent: exponent, enterExponent };
    });
  }
  return { task: 10, protocol: 'per point: frozen warm-up of 3 batches and 3 samples, batch sized to about 200 ms; 3 processes with rotated point order', points: rows, marginalAtLargestSizes: marginal, timeExponentBetweenAdjacentSizes: slopes, verifySummary: verify.summary, featureHistogram: points.featureHistogram };
}

function aggregate(tasks) {
  const builders = { 2: aggregateTask2, 3: aggregateTask3, 4: aggregateTask4, 10: aggregateTask10 };
  for (const task of tasks) {
    const summary = builders[task]();
    mkdirSync(taskDir(task), { recursive: true });
    writeFileSync(path.join(taskDir(task), 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    process.stderr.write(`wrote ${path.relative(PACKAGE_DIR, path.join(taskDir(task), 'summary.json'))}\n`);
  }
}

const [command, ...rest] = process.argv.slice(2);
const tasks = rest.map((t) => Number(t));
try {
  if (!['2', '3', '4', '10'].some((t) => tasks.includes(Number(t)))) throw new Error('tasks must be 2, 3, 4 or 10');
  if (command === 'run') run(tasks);
  else if (command === 'aggregate') aggregate(tasks);
  else throw new Error('usage: node bench/investigation/diag-driver.mjs run|aggregate <tasks...>');
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
}
