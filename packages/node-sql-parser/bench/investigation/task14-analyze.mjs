// BENCH.md section 3, task 14: JIT events per pass from --trace-opt --trace-deopt output.
// Diagnostic only. Reads bench-results/investigation/14/<label>/raw-trace.log (written by task5-profile.mjs --markers
// under stdbuf -o0) and the untraced runs next to it, and writes summary.json and summary.md in bench-results/investigation/14/.
//
// Events are attributed to the pass whose "#MARK pass <k> <phase>" line came before them.
//   deopt:      "[bailout (kind: K, reason: R)): begin. deoptimizing ... <JSFunction NAME ...>"
//   turbofan:   "[completed optimizing ... <JSFunction NAME ...> (target TURBOFAN_JS)]"
//   maglev:     "[completed compiling ... (target MAGLEV) ...]" (counted per pass, no function name kept)
// Timing: passes[] from the run.json files (traced and untraced). The trace itself slows passes, so the untraced
// trend is the one to read for timing. Both are recorded.

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const DIR = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '14');
const MARK_RE = /^#MARK pass (\d+) (\w+)$/;
const DEOPT_RE = /^\[bailout \(kind: ([^,]+), reason: (.*?)\): begin\. deoptimizing .*?<JSFunction ([^ >]*)/;
const TF_RE = /^\[completed optimizing .*?<JSFunction ([^ >]*).*\(target TURBOFAN_JS\)\]/;
const MAGLEV_RE = /^\[completed compiling .*\(target MAGLEV\)/;
const fnName = (raw) => (raw === '' || raw.startsWith('(sfi')) ? '(anonymous)' : raw;

function analyzeTrace(label) {
  const file = path.join(DIR, label, 'raw-trace.log');
  const lines = readFileSync(file, 'utf8').split('\n');
  let pass = 0;
  const perPass = new Map();
  const bucket = (p) => {
    if (!perPass.has(p)) perPass.set(p, { deopt: 0, turbofan: 0, maglev: 0, deoptReasons: new Map(), deoptFns: new Map(), tfFns: new Map(), deoptKinds: new Map() });
    return perPass.get(p);
  };
  const deoptLines = [];
  const tfLines = [];
  for (const line of lines) {
    const mk = MARK_RE.exec(line);
    if (mk) { pass = Number(mk[1]); bucket(pass); continue; }
    const d = DEOPT_RE.exec(line);
    if (d) {
      const b = bucket(pass);
      const kind = d[1].trim();
      const reason = d[2].trim();
      const fn = fnName(d[3]);
      b.deopt += 1;
      b.deoptReasons.set(reason, (b.deoptReasons.get(reason) ?? 0) + 1);
      b.deoptKinds.set(kind, (b.deoptKinds.get(kind) ?? 0) + 1);
      b.deoptFns.set(fn, (b.deoptFns.get(fn) ?? 0) + 1);
      deoptLines.push(`pass ${pass}: ${line.slice(0, 400)}`);
      continue;
    }
    const t = TF_RE.exec(line);
    if (t) {
      const b = bucket(pass);
      const fn = fnName(t[1]);
      b.turbofan += 1;
      b.tfFns.set(fn, (b.tfFns.get(fn) ?? 0) + 1);
      tfLines.push(`pass ${pass}: ${line.slice(0, 300)}`);
      continue;
    }
    if (MAGLEV_RE.test(line)) bucket(pass).maglev += 1;
  }
  const rank = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ key: k, count: v }));
  const passes = [...perPass.entries()].sort((a, b) => a[0] - b[0]).map(([p, b]) => ({
    pass: p,
    deopt: b.deopt,
    deoptKinds: rank(b.deoptKinds, 5),
    deoptReasons: rank(b.deoptReasons, 8),
    deoptFunctions: rank(b.deoptFns, 8),
    turbofanOptimized: b.turbofan,
    turbofanFunctions: rank(b.tfFns, 8),
    maglevCompiles: b.maglev,
  }));
  return { label, file: path.relative(PACKAGE_DIR, file), lines: lines.length, markers: [...perPass.keys()].filter((k) => k > 0).length, passes, deoptLines, tfLines };
}

function timingOf(label) {
  const file = path.join(DIR, label, 'run.json');
  if (!existsSync(file)) return null;
  const r = JSON.parse(readFileSync(file, 'utf8'));
  return { label, selection: r.selection, passesMs: r.passes.map((p) => Number(p.msPerPass.toFixed(1))) };
}

// GC main-thread time per pass from a --trace-gc run with the same markers (gc-full, gc-expression).
// Pause = first "a / b ms" value; Mark-Compact incremental steps are added ("+ X ms in N steps").
const GC_RE = /\] +([\d.]+) ms: (Scavenge|Mark-Compact|Mark-Sweep|Minor Mark-Compact|[A-Za-z -]+?) ([\d.]+) \(([\d.]+)\) -> ([\d.]+) \(([\d.]+)\) MB, .*?([\d.]+) \/ ([\d.]+) ms/;
function gcPerPass(label) {
  const file = path.join(DIR, label, 'trace-gc.log');
  if (!existsSync(file)) return null;
  let pass = 0;
  const out = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const mk = MARK_RE.exec(line);
    if (mk) { pass = Number(mk[1]); continue; }
    const m = GC_RE.exec(line);
    if (!m) continue;
    const step = /\+ ([\d.]+) ms in \d+ steps/.exec(line);
    const row = out.get(pass) ?? { pass, gcLines: 0, gcMainThreadMs: 0 };
    row.gcLines += 1;
    row.gcMainThreadMs += Number(m[7]) + (step ? Number(step[1]) : 0);
    out.set(pass, row);
  }
  return [...out.values()].sort((a, b) => a.pass - b.pass).map((r) => ({ ...r, gcMainThreadMs: Number(r.gcMainThreadMs.toFixed(1)) }));
}
const gcTraces = { 'gc-full': gcPerPass('gc-full'), 'gc-expression': gcPerPass('gc-expression') };

const traces = ['trace-full', 'trace-expression'].map(analyzeTrace);
const timing = {
  'trace-full': { traced: timingOf('trace-full'), untraced: timingOf('notrace-all') },
  'trace-expression': { traced: timingOf('trace-expression'), untraced: timingOf('notrace-expression') },
};

// Filtered copies of the trace (deopts and TurboFan optimizations only). Raw traces are kept as written.
for (const t of traces) {
  writeFileSync(path.join(DIR, t.label, 'deopt-lines.txt'), `${t.deoptLines.join('\n')}\n`);
  writeFileSync(path.join(DIR, t.label, 'turbofan-lines.txt'), `${t.tfLines.join('\n')}\n`);
}
const summary = {
  schema: 'node-sql-parser-investigation-task14/v1',
  diagnostic: true,
  scored: false,
  flags: ['--trace-opt', '--trace-deopt'],
  traces: traces.map(({ deoptLines, tfLines, ...rest }) => ({ ...rest, deoptLineFile: `${rest.label}/deopt-lines.txt`, turbofanLineFile: `${rest.label}/turbofan-lines.txt` })),
  timingMs: timing,
  gcMainThreadMsPerPass: gcTraces,
};
writeFileSync(path.join(DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

const md = ['# Task 14 analysis (diagnostic)', ''];
for (const t of traces) {
  md.push(`## ${t.label} (${t.file})`, '', `Trace lines: ${t.lines}. Pass markers: ${t.markers}.`, '');
  md.push('| pass | deopts | deopt kinds | deopt reasons (top) | deopt functions (top) | TurboFan optimized | Maglev compiles |', '| ---: | ---: | --- | --- | --- | ---: | ---: |');
  for (const p of t.passes) {
    md.push(`| ${p.pass} | ${p.deopt} | ${p.deoptKinds.map((k) => `${k.key} ${k.count}`).join('; ')} | ${p.deoptReasons.slice(0, 4).map((k) => `${k.key} ${k.count}`).join('; ')} | ${p.deoptFunctions.slice(0, 4).map((k) => `${k.key} ${k.count}`).join('; ')} | ${p.turbofanOptimized} | ${p.maglevCompiles} |`);
  }
  md.push('');
}
md.push('## GC main-thread time per pass (--trace-gc run, same schedule)', '');
for (const [name, rows] of Object.entries(gcTraces)) {
  if (!rows) continue;
  md.push(`- ${name}: ${rows.map((r) => `pass ${r.pass}: ${r.gcMainThreadMs} ms in ${r.gcLines} GC lines`).join('; ')}`);
}
md.push('');
md.push('## Timing trend (ms per full pass; pass 1 is the first timed pass after module load, no warm-up before it)', '');
md.push('| run | pass 1 | pass 2 | pass 3 | pass 4 |', '| --- | ---: | ---: | ---: | ---: |');
for (const [name, pair] of Object.entries(timing)) {
  for (const kind of ['untraced', 'traced']) {
    const t = pair[kind];
    if (t) md.push(`| ${name} ${kind} | ${t.passesMs.join(' | ')} |`);
  }
}
md.push('');
writeFileSync(path.join(DIR, 'summary.md'), `${md.join('\n')}\n`);
console.log(md.join('\n'));
