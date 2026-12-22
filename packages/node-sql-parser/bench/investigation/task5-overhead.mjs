// Overhead of the CPU profiler (BENCH.md section 3, task 5), from paired runs written by task5-profile.mjs.
//
// Diagnostic only. For each selection (full, expression, memory) it pairs a profiled process with a control
// process (same schedule, no profiler). Compared passes: the two passes in the timed slots (index 4 and 5).
// Overhead per pair = mean(profiled slot passes) / mean(control slot passes) - 1.
//
// Usage: node bench/investigation/task5-overhead.mjs   (writes bench-results/investigation/5/overhead.json and .md)

import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INVESTIGATION_DIR } from './lib/common.mjs';
import { median } from './lib/diag-common.mjs';

const DIR = path.join(INVESTIGATION_DIR, '5');
const readRun = (label) => JSON.parse(readFileSync(path.join(DIR, label, 'run.json'), 'utf8'));
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;

// Replicate 0 is the first run (labels full / expression / memory and control-*). Replicates 1-3 are ovh-*.
const replicateLabels = {
  full: [['full', 'control-full'], ['ovh-full-r1-prof', 'ovh-full-r1-ctl'], ['ovh-full-r2-prof', 'ovh-full-r2-ctl'], ['ovh-full-r3-prof', 'ovh-full-r3-ctl']],
  expression: [['expression', 'control-expression'], ['ovh-expression-r1-prof', 'ovh-expression-r1-ctl'], ['ovh-expression-r2-prof', 'ovh-expression-r2-ctl'], ['ovh-expression-r3-prof', 'ovh-expression-r3-ctl']],
  memory: [['memory', 'control-memory'], ['ovh-memory-r1-prof', 'ovh-memory-r1-ctl'], ['ovh-memory-r2-prof', 'ovh-memory-r2-ctl'], ['ovh-memory-r3-prof', 'ovh-memory-r3-ctl']],
};

const out = { schema: 'node-sql-parser-investigation-task5-overhead/v1', diagnostic: true, scored: false, selections: {} };
const md = ['# Task 5: profiler overhead (paired runs)', '', 'Slot passes are the two passes after 3 warm-up passes (index 4 and 5). Overhead = profiled slot mean / control slot mean - 1.', ''];
for (const [sel, pairs] of Object.entries(replicateLabels)) {
  const rows = pairs.map(([prof, ctl], i) => {
    const p = readRun(prof);
    const c = readRun(ctl);
    const profSlot = p.passes.filter((x) => x.index >= 4).map((x) => x.msPerPass);
    const ctlSlot = c.passes.filter((x) => x.index >= 4).map((x) => x.msPerPass);
    const warm3Prof = p.passes.find((x) => x.index === 3).msPerPass;
    const warm3Ctl = c.passes.find((x) => x.index === 3).msPerPass;
    return {
      replicate: i,
      profiledRun: prof,
      controlRun: ctl,
      profiledSlotMs: profSlot.map((v) => Number(v.toFixed(1))),
      controlSlotMs: ctlSlot.map((v) => Number(v.toFixed(1))),
      overheadPct: Number(((mean(profSlot) / mean(ctlSlot) - 1) * 100).toFixed(2)),
      warm3Ms: { profiledProcess: Number(warm3Prof.toFixed(1)), controlProcess: Number(warm3Ctl.toFixed(1)) },
      profiledSamples: p.passes.filter((x) => x.profile).map((x) => x.sampleCount),
    };
  });
  const pct = rows.map((r) => r.overheadPct);
  out.selections[sel] = {
    rows,
    medianOverheadPct: Number(median(pct).toFixed(2)),
    rangeOverheadPct: [Math.min(...pct), Math.max(...pct)],
    meanOverheadPct: Number(mean(pct).toFixed(2)),
  };
  md.push(`## ${sel}`, '', '| replicate | profiled slot ms | control slot ms | overhead % | warm pass 3 ms (profiled proc / control proc) | samples per profiled pass |', '| ---: | --- | --- | ---: | --- | --- |');
  rows.forEach((r) => md.push(`| ${r.replicate} | ${r.profiledSlotMs.join(', ')} | ${r.controlSlotMs.join(', ')} | ${r.overheadPct} | ${r.warm3Ms.profiledProcess} / ${r.warm3Ms.controlProcess} | ${r.profiledSamples.join(', ')} |`));
  md.push('', `Median ${out.selections[sel].medianOverheadPct}%, range ${Math.min(...pct)}% to ${Math.max(...pct)}% over ${pct.length} pairs.`, '');
}
writeFileSync(path.join(DIR, 'overhead.json'), `${JSON.stringify(out, null, 2)}\n`);
writeFileSync(path.join(DIR, 'overhead.md'), `${md.join('\n')}\n`);
console.log(md.join('\n'));
