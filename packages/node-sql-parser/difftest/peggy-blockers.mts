// Peggy blocker analysis (BENCH_TODO section 3). Lists every final-Peggy occurrence from the
// route report, times each one on the control build in one fresh process (20 iterations, median),
// and writes a per-ID table plus a grouping by first decline reason.
//
// Driver: npx tsx difftest/peggy-blockers.mts [--out <dir>]
// Worker: node --expose-gc --import tsx difftest/peggy-blockers.mts --worker --build <mjs> --ids <json>
//
// Outputs (under --out, default bench-results/peggy):
//   peggy-ids.json   one record per final-Peggy occurrence (sql, kind, route, reasons, µs median)
//   groups.json      grouping by first decline reason

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface ParserInstance {
  astify(sql: string, opts: object): unknown;
}
interface BuildModule {
  Parser: new () => ParserInstance;
}
interface Occurrence {
  id: string;
  family: string;
  kind: string;
  bytes: number;
  route: string;
  restart: boolean;
  outcome: string;
  reason: string | null;
  pos: number | null;
  token: string | null;
  astReason: string | null;
  astPos: number | null;
  astToken: string | null;
}
interface RouteReport {
  occurrences: Occurrence[];
}
interface ManifestModule {
  readFrozenIdentity: () => { identitySha256: string };
  assertManifestIdentity: (sha: string) => { identitySha256: string, inputs: { id: string, sql: string }[] };
}
interface PeggyRecord {
  id: string;
  family: string;
  kind: string;
  route: 'direct' | 'restart';
  sql: string;
  reason: string | null;
  pos: number | null;
  token: string | null;
  astReason: string | null;
  astPos: number | null;
  astToken: string | null;
  usMedian: number | null;
  usSamples: number[];
}

const SELF = fileURLToPath(import.meta.url);
const PKG_DIR = path.resolve(path.dirname(SELF), '..');
const OPTS = { database: 'MySQL' };
const ITERATIONS = 20;
const EXPECTED_FAST_US = 14;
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

async function runWorker(): Promise<void> {
  const build = argValue('--build');
  const idsPath = argValue('--ids');
  if (!build || !idsPath) throw new Error('worker needs --build and --ids');
  const ids = JSON.parse(readFileSync(idsPath, 'utf8')) as { id: string, sql: string }[];
  const mod = (await import(pathToFileURL(build).href)) as BuildModule;
  const parser = new mod.Parser();
  // Warm-up over the whole set so JIT state is shared by all IDs before timing.
  for (let w = 0; w < 3; w++) {
    for (const { sql } of ids) {
      try { parser.astify(sql, OPTS); } catch { /* rejected statements are timed too */ }
    }
  }
  const out: Record<string, number[]> = {};
  for (const { id, sql } of ids) {
    const samples: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const t0 = performance.now();
      try { parser.astify(sql, OPTS); } catch { /* same */ }
      samples.push((performance.now() - t0) * 1000);
    }
    out[id] = samples;
  }
  process.stdout.write(JSON.stringify(out));
}

async function runDriver(): Promise<void> {
  const control = path.resolve(argValue('--control') ?? path.join(PKG_DIR, 'bench-results/compare.CLrV0G/control.mjs'));
  const outDir = path.resolve(argValue('--out') ?? path.join(PKG_DIR, 'bench-results/peggy'));
  mkdirSync(outDir, { recursive: true });

  const report = JSON.parse(readFileSync(path.join(PKG_DIR, 'bench-results/route/route-report.json'), 'utf8')) as RouteReport;
  const manifest = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as ManifestModule;
  const { inputs } = manifest.assertManifestIdentity(manifest.readFrozenIdentity().identitySha256);
  const sqlById = new Map<string, string>(inputs.map((x) => [x.id, x.sql]));

  const finalPeggy = report.occurrences.filter((o) => o.route === 'peggy');
  const records: PeggyRecord[] = finalPeggy.map((o) => {
    const sql = sqlById.get(o.id);
    if (sql === undefined) throw new Error(`missing SQL for ${o.id}`);
    return {
      id: o.id,
      family: o.family,
      kind: o.kind,
      route: o.restart ? 'restart' : 'direct',
      sql,
      reason: o.reason,
      pos: o.pos,
      token: o.token,
      astReason: o.astReason,
      astPos: o.astPos,
      astToken: o.astToken,
      usMedian: null,
      usSamples: [],
    };
  });

  const idsPath = path.join(outDir, 'peggy-ids-input.json');
  writeFileSync(idsPath, JSON.stringify(records.map((r) => ({ id: r.id, sql: r.sql }))));
  const raw = execFileSync(process.execPath, [
    '--expose-gc', '--import', 'tsx', SELF, '--worker', '--build', control, '--ids', idsPath,
  ], { encoding: 'utf8', timeout: WORKER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  const timings = JSON.parse(raw) as Record<string, number[]>;
  for (const r of records) {
    r.usSamples = timings[r.id];
    r.usMedian = median(timings[r.id]);
  }

  // Grouping by first decline reason. Restarts report the AST-only decline first, so the group key
  // is the first full-fast decline (reason) and falls back to the AST-only reason when it is absent.
  const groups = new Map<string, { calls: number, usTotal: number, savedUsTotal: number, ids: string[], example: string, reason: string, site: string }>();
  for (const r of records) {
    const key = r.reason ?? r.astReason ?? '(none)';
    let g = groups.get(key);
    if (!g) {
      g = { calls: 0, usTotal: 0, savedUsTotal: 0, ids: [], example: r.sql, reason: key, site: '' };
      groups.set(key, g);
    }
    g.calls++;
    g.usTotal += r.usMedian ?? 0;
    g.savedUsTotal += Math.max(0, (r.usMedian ?? 0) - EXPECTED_FAST_US);
    g.ids.push(r.id);
  }

  writeFileSync(path.join(outDir, 'peggy-ids.json'), JSON.stringify(records, null, 2));
  writeFileSync(path.join(outDir, 'groups.json'), JSON.stringify([...groups.values()], null, 2));
  const totalUs = records.reduce((a, r) => a + (r.usMedian ?? 0), 0);
  process.stdout.write(`peggy ids ${records.length}, control sum of medians ${(totalUs / 1000).toFixed(1)} ms per pass\n`);
  process.stdout.write(`written to ${outDir}\n`);
}

if (process.argv.includes('--worker')) {
  await runWorker();
} else {
  await runDriver();
}
