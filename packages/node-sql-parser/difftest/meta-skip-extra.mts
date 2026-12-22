// Extra measurements for the astOnly metadata skip (BENCH_TODO.md section 2): retained heap after a
// full pass, malformed-input latency for astify, and full public parse cost on INSERT, UPDATE and
// SELECT statements. Each measurement runs in fresh worker processes, one at a time, with the
// build order alternated between workers.
//
// Driver:  npx tsx difftest/meta-skip-extra.mts [--control <mjs>] [--cand <mjs>] [--out <dir>]
// Worker:  node --expose-gc --import tsx difftest/meta-skip-extra.mts --worker --task <memory|latency|api>
//          --build <mjs> --inputs <json>
//
// Outputs (all under the --out directory, default bench-results/meta-skip):
//   inputs.json    manifest SQL, the malformed set and the valid INSERT/UPDATE/SELECT groups
//   summary.json   per-worker samples and medians for each measurement

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface ParserInstance {
  astify(sql: string, opts: object): unknown;
  parse(sql: string, opts: object): unknown;
}
interface BuildModule {
  Parser: new () => ParserInstance;
}
interface ManifestModule {
  readFrozenIdentity: () => { identitySha256: string };
  assertManifestIdentity: (sha: string) => { identitySha256: string, inputs: { id: string, sql: string }[] };
}
interface InputsFile {
  all: string[];
  malformed: string[];
  groups: { INSERT: string[], UPDATE: string[], SELECT: string[] };
}
type Task = 'memory' | 'latency' | 'api';

const SELF = fileURLToPath(import.meta.url);
const PKG_DIR = path.resolve(path.dirname(SELF), '..');
const OPTS = { database: 'MySQL' };
const MALFORMED_TARGET = 200;
const WARMUP_PASSES = 3;
const SAMPLES = 5;
const MIN_SAMPLE_MS = 500;
const RUNS = 5;
const MEMORY_RUNS = 5;
const MEMORY_PASSES = 3;
const WORKER_TIMEOUT_MS = 300000;

const argValue = (name: string): string | null => {
  const at = process.argv.indexOf(name);
  return at === -1 || at + 1 >= process.argv.length ? null : process.argv[at + 1];
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const KIND = /^\s*(INSERT|UPDATE|SELECT)\b/i;

async function loadParser(build: string): Promise<ParserInstance> {
  const mod = (await import(pathToFileURL(build).href)) as BuildModule;
  return new mod.Parser();
}

// Worker side. Prints one JSON object on stdout.
async function runWorker(): Promise<void> {
  const task = argValue('--task') as Task | null;
  const build = argValue('--build');
  const inputsPath = argValue('--inputs');
  if (!task || !build || !inputsPath) throw new Error('worker needs --task, --build and --inputs');
  const inputs = JSON.parse(readFileSync(inputsPath, 'utf8')) as InputsFile;
  const parser = await loadParser(build);
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error('worker must run with --expose-gc');

  if (task === 'memory') {
    // Fresh process. The baseline is taken after gc and before any parse call. Three full passes
    // follow with results discarded, then gc twice. Retained is the heap delta against that
    // baseline. Peak RSS is the process high-water mark (maxRSS, KB on Linux) at the end.
    gc();
    const base = process.memoryUsage().heapUsed;
    for (let pass = 0; pass < MEMORY_PASSES; pass++) {
      for (const sql of inputs.all) {
        try { parser.astify(sql, OPTS); } catch { /* error inputs are part of the corpus */ }
      }
    }
    gc();
    gc();
    const after = process.memoryUsage().heapUsed;
    const peakRssKb = process.resourceUsage().maxRSS;
    process.stdout.write(JSON.stringify({
      task, build, baselineHeap: base, afterHeap: after, retained: after - base, peakRssKb,
    }));
    return;
  }

  if (task === 'latency') {
    // Each sample is one pass over the malformed set with astify. Reports µs per call.
    const sqls = inputs.malformed;
    const pass = (): void => {
      for (const sql of sqls) {
        try { parser.astify(sql, OPTS); } catch { /* expected: malformed input */ }
      }
    };
    for (let i = 0; i < WARMUP_PASSES; i++) pass();
    const samples: number[] = [];
    for (let i = 0; i < SAMPLES * 5; i++) {
      const t0 = performance.now();
      pass();
      samples.push((performance.now() - t0) * 1000 / sqls.length);
    }
    process.stdout.write(JSON.stringify({ task, build, usPerCall: samples, medianUsPerCall: median(samples) }));
    return;
  }

  // task === 'api': full public parse, per statement group. Each sample repeats whole passes until
  // MIN_SAMPLE_MS has elapsed and reports ms per pass.
  const groups: Record<string, string[]> = inputs.groups;
  const result: Record<string, { msPerPass: number[], median: number }> = {};
  for (const name of ['INSERT', 'UPDATE', 'SELECT']) {
    const sqls = groups[name];
    const pass = (): void => {
      for (const sql of sqls) parser.parse(sql, OPTS);
    };
    for (let i = 0; i < WARMUP_PASSES; i++) pass();
    const msPerPass: number[] = [];
    for (let s = 0; s < SAMPLES; s++) {
      let passes = 0;
      const t0 = performance.now();
      let elapsed = 0;
      do {
        pass();
        passes++;
        elapsed = performance.now() - t0;
      } while (elapsed < MIN_SAMPLE_MS);
      msPerPass.push(elapsed / passes);
    }
    result[name] = { msPerPass, median: median(msPerPass) };
  }
  process.stdout.write(JSON.stringify({ task, build, groups: result }));
}

function runWorkerProcess(task: Task, build: string, inputsPath: string): Record<string, unknown> {
  const out = execFileSync(process.execPath, [
    '--expose-gc', '--import', 'tsx', SELF, '--worker', '--task', task, '--build', build, '--inputs', inputsPath,
  ], { encoding: 'utf8', timeout: WORKER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out) as Record<string, unknown>;
}

// Build order for run i: alternate control-first and cand-first.
function orderFor(i: number, control: string, cand: string): string[] {
  return i % 2 === 0 ? [control, cand] : [cand, control];
}

async function prepareInputs(controlBuild: string, outDir: string): Promise<string> {
  const manifest = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as ManifestModule;
  const frozen = manifest.readFrozenIdentity();
  const { inputs } = manifest.assertManifestIdentity(frozen.identitySha256);
  const parser = await loadParser(controlBuild);

  const groups = { INSERT: [] as string[], UPDATE: [] as string[], SELECT: [] as string[] };
  const valid: { kind: keyof typeof groups, sql: string }[] = [];
  for (const { sql } of inputs) {
    const m = KIND.exec(sql);
    if (!m) continue;
    const kind = m[1].toUpperCase() as keyof typeof groups;
    try {
      parser.parse(sql, OPTS);
      groups[kind].push(sql);
      valid.push({ kind, sql });
    } catch { /* invalid under control: not a timed parse input */ }
  }

  // Malformed set: cut valid statements at 25, 50, 75 or 90 percent of their length, keeping the
  // cuts that the control build rejects. Walk the statements in manifest order and cycle the cut.
  const cuts = [0.25, 0.5, 0.75, 0.9];
  const malformed: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < valid.length && malformed.length < MALFORMED_TARGET; i++) {
    const { sql } = valid[i];
    if (sql.length < 20) continue;
    const cut = sql.slice(0, Math.floor(sql.length * cuts[i % cuts.length])).trimEnd();
    if (cut.length === 0 || seen.has(cut)) continue;
    let rejected = false;
    try { parser.astify(cut, OPTS); } catch { rejected = true; }
    if (rejected) {
      seen.add(cut);
      malformed.push(cut);
    }
  }
  if (malformed.length < MALFORMED_TARGET) throw new Error(`only ${malformed.length} malformed inputs found`);

  mkdirSync(outDir, { recursive: true });
  const inputsPath = path.join(outDir, 'inputs.json');
  const file: InputsFile = { all: inputs.map((x) => x.sql), malformed, groups };
  writeFileSync(inputsPath, JSON.stringify(file));
  return inputsPath;
}

async function runDriver(): Promise<void> {
  const control = path.resolve(argValue('--control') ?? path.join(PKG_DIR, 'bench-results/compare.CLrV0G/control.mjs'));
  const cand = path.resolve(argValue('--cand') ?? path.join(PKG_DIR, 'bench-results/compare.CLrV0G/cand-meta.mjs'));
  const outDir = path.resolve(argValue('--out') ?? path.join(PKG_DIR, 'bench-results/meta-skip'));
  const inputsPath = await prepareInputs(control, outDir);
  const file = JSON.parse(readFileSync(inputsPath, 'utf8')) as InputsFile;
  const summary: Record<string, unknown> = {
    control,
    cand,
    nodeVersion: process.version,
    counts: {
      all: file.all.length,
      malformed: file.malformed.length,
      INSERT: file.groups.INSERT.length,
      UPDATE: file.groups.UPDATE.length,
      SELECT: file.groups.SELECT.length,
    },
  };

  // Retained memory: MEMORY_RUNS fresh workers per build, alternating order.
  const memory: { run: number, build: string, retained: number, baselineHeap: number, afterHeap: number, peakRssKb: number }[] = [];
  for (let run = 0; run < MEMORY_RUNS; run++) {
    for (const build of orderFor(run, control, cand)) {
      const r = runWorkerProcess('memory', build, inputsPath) as { retained: number, baselineHeap: number, afterHeap: number, peakRssKb: number };
      memory.push({ run, build, ...r });
    }
  }
  summary.memory = memory;
  if (process.argv.includes('--memory-only')) {
    const memOnly = path.join(outDir, 'memory-summary.json');
    writeFileSync(memOnly, JSON.stringify(summary, null, 2));
    process.stdout.write(`memory summary written to ${memOnly}\n`);
    return;
  }

  // Malformed-input latency: RUNS fresh workers per build, alternating order.
  const latency: { run: number, build: string, medianUsPerCall: number, usPerCall: number[] }[] = [];
  for (let run = 0; run < RUNS; run++) {
    for (const build of orderFor(run, control, cand)) {
      const r = runWorkerProcess('latency', build, inputsPath) as { medianUsPerCall: number, usPerCall: number[] };
      latency.push({ run, build, ...r });
    }
  }
  summary.latency = latency;

  // Full public parse: RUNS fresh workers per build, alternating order.
  const api: { run: number, build: string, groups: Record<string, { median: number, msPerPass: number[] }> }[] = [];
  for (let run = 0; run < RUNS; run++) {
    for (const build of orderFor(run, control, cand)) {
      const r = runWorkerProcess('api', build, inputsPath) as { groups: Record<string, { median: number, msPerPass: number[] }> };
      api.push({ run, build, groups: r.groups });
    }
  }
  summary.api = api;

  const summaryPath = path.join(outDir, 'summary.json');
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  process.stdout.write(`summary written to ${summaryPath}\n`);
}

if (process.argv.includes('--worker')) {
  await runWorker();
} else {
  await runDriver();
}
