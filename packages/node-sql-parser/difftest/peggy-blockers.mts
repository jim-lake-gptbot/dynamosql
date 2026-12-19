// Peggy blocker analysis (BENCH_TODO section 3).
//
// Driver:  node --import tsx difftest/peggy-blockers.mts --build <mjs> --routes <route-report.json> --out <dir>
// Worker:  node --expose-gc --import tsx difftest/peggy-blockers.mts --worker --build <mjs> --ids <json>
//
// Final routes come only from the release route report (bench/route-report.mts output). Source
// tryFast (src/mysql-fast.ts, with its diag argument) supplies the first full-fast decline reason,
// position and token for each occurrence. Final routes are never inferred from tryFast.
// The AST-only restart reason is not exposed: parseSelectAstOnly returns RESTART and drops the
// decline, so astReason, astPos and astToken are null in every record.
//
// The driver times the fallback IDs (every occurrence that source tryFast declines) on the --build
// bundle, one uninstrumented worker process, warm-up excluded, a fresh parse per iteration.
//
// Outputs (in --out):
//   peggy-ids.json   one record per fallback occurrence (final route, restart, full decline, us median)
//   groups.json      groups by first full-decline reason and by family, sorted by measured ms
// A printed summary covers the checks and the top 15 reason groups.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCorpusManifest, readFrozenIdentity } from '../bench/manifest.mjs';

type Route = 'ast-only' | 'full' | 'peggy' | 'exception';

interface Occurrence {
  id: string;
  family: string;
  kind: string;
  bytes: number;
  route: Route;
  restart: boolean;
  outcome: 'ok' | 'rejected' | 'exception';
  digest: string;
}
interface RouteReport {
  schema: string;
  manifestIdentitySha256: string;
  buildSha256: string;
  controlSha256: string;
  calls: number;
  distinctSql: number;
  routeCounts: Record<string, number>;
  occurrences: Occurrence[];
}
interface Subsets {
  declines: string[];
  hits: string[];
}
interface Diag {
  reason?: string;
  pos?: number | null;
  token?: string | null;
}
interface SourceTryFast {
  tryFast: (input: unknown, parseOptions?: unknown, diag?: Diag) => unknown;
  UNSUPPORTED: unknown;
}
interface ParserInstance {
  astify(sql: string, opts: object): unknown;
}
interface BuildModule {
  Parser: new () => ParserInstance;
}
interface Fallback {
  occ: Occurrence;
  sql: string;
  diag: Diag;
}
interface PeggyRecord {
  id: string;
  family: string;
  kind: string;
  route: Route;
  direct: 'direct' | 'restart';
  outcome: string;
  sqlChars: number;
  bytes: number;
  fullReason: string;
  fullPos: number | null;
  fullToken: string | null;
  astReason: null;
  astPos: null;
  astToken: null;
  usMedian: number;
}
interface Group {
  key: string;
  calls: number;
  peggyFinal: number;
  astOnlyFinal: number;
  restartCalls: number;
  measuredMs: number;
  ids: string[];
}

const SELF = fileURLToPath(import.meta.url);
const PKG_DIR = path.resolve(path.dirname(SELF), '..');
const SRC_TRYFAST = path.join(PKG_DIR, 'src', 'mysql-fast.ts');
const OPTS = { database: 'MySQL' };
const ITERATIONS = 20;
const WARMUP_PASSES = 3;
const WORKER_TIMEOUT_MS = 240000;

const EXPECT = {
  calls: 25610,
  distinctSql: 23198,
  ok: 25603,
  rejected: 7,
  astOnly: 13941,
  full: 11180,
  peggy: 489,
  peggyDirect: 267,
  peggyRestart: 222,
  sourceDeclines: 495,
};
// Calls that succeed AST-only although source tryFast declines them in full.
const SPECIAL_AST_FINALS = [
  'join/join_on_subquery.sql#36',
  'join/join_on_subquery.sql#37',
  'select/derived_table.sql#32',
  'select/select_list_subquery.sql#11',
  'select/subquery.sql#43',
  'select/subquery.sql#44',
];

const argValue = (name: string): string | null => {
  const at = process.argv.indexOf(name);
  return at === -1 || at + 1 >= process.argv.length ? null : process.argv[at + 1];
};
const requireArg = (name: string): string => {
  const v = argValue(name);
  if (!v) throw new Error(`missing required argument ${name} <path>`);
  return v;
};
const requireFile = (p: string, label: string): string => {
  const abs = path.resolve(p);
  if (!existsSync(abs)) throw new Error(`${label} does not exist: ${abs}`);
  return abs;
};
const check = (ok: boolean, message: string): void => {
  if (!ok) throw new Error(`CHECK FAILED: ${message}`);
};
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function runWorker(): Promise<void> {
  const build = requireArg('--build');
  const idsPath = requireArg('--ids');
  const ids = JSON.parse(readFileSync(idsPath, 'utf8')) as { id: string; sql: string }[];
  const mod = (await import(pathToFileURL(path.resolve(build)).href)) as BuildModule;
  const parser = new mod.Parser();
  for (let w = 0; w < WARMUP_PASSES; w++) {
    for (const { sql } of ids) {
      try { parser.astify(sql, OPTS); } catch { /* rejected statements are warmed too */ }
    }
  }
  const out: Record<string, number[]> = {};
  for (const { id, sql } of ids) {
    const samples: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const t0 = performance.now();
      try { parser.astify(sql, OPTS); } catch { /* rejected statements are timed too */ }
      samples.push((performance.now() - t0) * 1000);
    }
    out[id] = samples;
  }
  process.stdout.write(JSON.stringify(out));
}

async function runDriver(): Promise<void> {
  const buildPath = requireFile(requireArg('--build'), '--build');
  const routesPath = requireFile(requireArg('--routes'), '--routes');
  const outDir = path.resolve(requireArg('--out'));
  const subsetsPath = requireFile(path.join(path.dirname(routesPath), 'subsets.json'), 'subsets.json next to --routes');
  mkdirSync(outDir, { recursive: true });

  // Hashes and manifest identity.
  const buildSha = sha256(readFileSync(buildPath));
  const report = JSON.parse(readFileSync(routesPath, 'utf8')) as RouteReport;
  const subsets = JSON.parse(readFileSync(subsetsPath, 'utf8')) as Subsets;
  const frozenSha = readFrozenIdentity().identitySha256;
  const manifest = buildCorpusManifest();
  check(manifest.identitySha256 === frozenSha, 'corpus manifest does not match bench/manifest.identity.json');
  check(report.manifestIdentitySha256 === frozenSha, 'route report manifest identity differs from the frozen identity');
  check(manifest.totals.distinctSql === EXPECT.distinctSql, `distinct SQL ${manifest.totals.distinctSql}`);
  check(report.buildSha256 === buildSha, `build sha256 ${buildSha} differs from route report ${report.buildSha256}`);
  check(report.controlSha256 === buildSha, 'route report control sha256 differs from the build');

  // Manifest order and multiplicity.
  const occ = report.occurrences;
  check(report.calls === EXPECT.calls && occ.length === EXPECT.calls, `expected ${EXPECT.calls} occurrences, got ${occ.length}`);
  check(manifest.inputs.length === EXPECT.calls, `manifest has ${manifest.inputs.length} inputs`);
  occ.forEach((o, i) => check(o.id === manifest.inputs[i].id, `manifest order differs at index ${i} (${o.id})`));
  check(new Set(occ.map((o) => o.id)).size === EXPECT.calls, 'duplicate occurrence IDs in route report');
  const sqlById = new Map<string, string>(manifest.inputs.map((x) => [x.id, x.sql]));

  // Outcomes and final routes.
  const count = (pred: (o: Occurrence) => boolean): number => occ.filter(pred).length;
  check(count((o) => o.outcome === 'ok') === EXPECT.ok, 'successes differ from 25,603');
  check(count((o) => o.outcome === 'rejected') === EXPECT.rejected, 'rejections differ from 7');
  check(count((o) => o.outcome === 'exception') === 0, 'exceptions present');
  check(count((o) => o.outcome === 'rejected' && o.route !== 'peggy') === 0, 'a rejection was not routed to Peggy');
  check(count((o) => o.route === 'ast-only') === EXPECT.astOnly, 'AST-only finals differ from 13,941');
  check(count((o) => o.route === 'full') === EXPECT.full, 'full finals differ from 11,180');
  check(count((o) => o.route === 'peggy') === EXPECT.peggy, 'Peggy finals differ from 489');
  check(count((o) => o.route === 'peggy' && !o.restart) === EXPECT.peggyDirect, 'direct Peggy finals differ from 267');
  check(count((o) => o.route === 'peggy' && o.restart) === EXPECT.peggyRestart, 'restarted Peggy finals differ from 222');
  check(JSON.stringify(subsets.declines.slice().sort()) === JSON.stringify(occ.filter((o) => o.route === 'peggy').map((o) => o.id).sort()),
    'subsets.json declines differ from the Peggy finals');

  // Source full-fast declines, from the same revision (src/mysql-fast.ts).
  const src = (await import(pathToFileURL(SRC_TRYFAST).href)) as SourceTryFast;
  const fallbacks: Fallback[] = [];
  for (const o of occ) {
    const sql = sqlById.get(o.id);
    if (sql === undefined) throw new Error(`missing SQL for ${o.id}`);
    const diag: Diag = {};
    if (src.tryFast(sql, undefined, diag) === src.UNSUPPORTED) fallbacks.push({ occ: o, sql, diag });
  }
  check(fallbacks.length === EXPECT.sourceDeclines, `source tryFast declines ${fallbacks.length}, expected ${EXPECT.sourceDeclines}`);
  const expectedDeclined = new Set<string>([
    ...occ.filter((o) => o.route === 'peggy').map((o) => o.id),
    ...SPECIAL_AST_FINALS,
  ]);
  const declinedIds = new Set(fallbacks.map((f) => f.occ.id));
  check(declinedIds.size === expectedDeclined.size && [...declinedIds].every((id) => expectedDeclined.has(id)),
    'source declines are not exactly the Peggy finals plus the six AST-only specials');
  for (const id of SPECIAL_AST_FINALS) {
    const o = occ.find((x) => x.id === id);
    check(o !== undefined && o.route === 'ast-only', `${id} is not an AST-only final`);
  }
  for (const f of fallbacks) check(typeof f.diag.reason === 'string' && f.diag.reason.length > 0, `no full decline reason for ${f.occ.id}`);

  // Measure the fallback IDs on the release build, one worker, warm.
  const idsPath = path.join(outDir, 'peggy-ids-input.json');
  writeFileSync(idsPath, JSON.stringify(fallbacks.map((f) => ({ id: f.occ.id, sql: f.sql }))));
  const raw = execFileSync(process.execPath, [
    '--expose-gc', '--import', 'tsx', SELF, '--worker', '--build', buildPath, '--ids', idsPath,
  ], { encoding: 'utf8', timeout: WORKER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  const timings = JSON.parse(raw) as Record<string, number[]>;

  const records: PeggyRecord[] = fallbacks.map((f) => {
    const samples = timings[f.occ.id];
    check(Array.isArray(samples) && samples.length === ITERATIONS, `no ${ITERATIONS} samples for ${f.occ.id}`);
    return {
      id: f.occ.id,
      family: f.occ.family,
      kind: f.occ.kind,
      route: f.occ.route,
      direct: f.occ.restart ? 'restart' : 'direct',
      outcome: f.occ.outcome,
      sqlChars: f.sql.length,
      bytes: f.occ.bytes,
      fullReason: f.diag.reason as string,
      fullPos: f.diag.pos ?? null,
      fullToken: f.diag.token ?? null,
      astReason: null,
      astPos: null,
      astToken: null,
      usMedian: median(samples),
    };
  });

  const toGroups = (keyOf: (r: PeggyRecord) => string): Group[] => {
    const map = new Map<string, Group>();
    for (const r of records) {
      const key = keyOf(r);
      let g = map.get(key);
      if (!g) {
        g = { key, calls: 0, peggyFinal: 0, astOnlyFinal: 0, restartCalls: 0, measuredMs: 0, ids: [] };
        map.set(key, g);
      }
      g.calls += 1;
      if (r.route === 'peggy') g.peggyFinal += 1;
      if (r.route === 'ast-only') g.astOnlyFinal += 1;
      if (r.direct === 'restart') g.restartCalls += 1;
      g.measuredMs += r.usMedian / 1000;
      g.ids.push(r.id);
    }
    return [...map.values()].sort((a, b) => b.measuredMs - a.measuredMs);
  };
  const byReason = toGroups((r) => r.fullReason);
  const byFamily = toGroups((r) => r.family);

  writeFileSync(path.join(outDir, 'peggy-ids.json'), JSON.stringify(records, null, 1));
  writeFileSync(path.join(outDir, 'groups.json'), JSON.stringify({ byReason, byFamily }, null, 1));

  const totalMs = records.reduce((a, r) => a + r.usMedian / 1000, 0);
  const lines: string[] = [];
  lines.push(`build ${buildSha.slice(0, 12)} ${path.basename(buildPath)}, route report ${path.basename(routesPath)}`);
  lines.push(`checks passed: hashes, manifest identity and order, ${EXPECT.calls} unique IDs, ${EXPECT.ok} ok / ${EXPECT.rejected} rejected`);
  lines.push(`finals: ast-only ${EXPECT.astOnly}, full ${EXPECT.full}, peggy ${EXPECT.peggy} (direct ${EXPECT.peggyDirect}, restart ${EXPECT.peggyRestart})`);
  lines.push(`source tryFast declines ${fallbacks.length} = Peggy finals ${EXPECT.peggy} + ${SPECIAL_AST_FINALS.length} AST-only specials`);
  lines.push(`fallback IDs timed ${records.length}, warm release median sum ${totalMs.toFixed(2)} ms per pass`);
  lines.push('');
  lines.push('top 15 groups by measured ms (first full-fast decline reason)');
  lines.push('  ms       calls  peggy  ast  restart  reason');
  for (const g of byReason.slice(0, 15)) {
    lines.push(`  ${g.measuredMs.toFixed(3).padStart(8)} ${String(g.calls).padStart(5)} ${String(g.peggyFinal).padStart(6)} ${String(g.astOnlyFinal).padStart(4)} ${String(g.restartCalls).padStart(8)}  ${g.key}`);
  }
  lines.push('');
  lines.push(`written to ${outDir}: peggy-ids.json, groups.json`);
  console.log(lines.join('\n'));
}

if (process.argv.includes('--worker')) {
  await runWorker();
} else {
  await runDriver();
}
