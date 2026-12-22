// Peggy blocker analysis (BENCH_TODO section 3).
//
// Driver:  node --import tsx difftest/peggy-blockers.mts --build <mjs> --routes <route-report.json> --out <dir>
// Worker:  node --expose-gc --import tsx difftest/peggy-blockers.mts --worker --build <mjs> --ids <json>
//
// All three driver arguments are required. Nothing is defaulted. subsets.json is read from the directory
// that holds --routes. Expected counts come from the route report and the corpus manifest, not from constants.
//
// Final routes come only from the release route report (bench/route-report.mts output). Source
// tryFast (src/mysql-fast.ts, with its diag argument) supplies the first full-fast decline reason,
// position and token for each occurrence. Final routes are never inferred from tryFast.
// The AST-only restart reason is not exposed: parseSelectAstOnly returns RESTART and drops the
// decline, so astReason, astPos and astToken are null in every record.
//
// The driver times the fallback IDs (every occurrence that source tryFast declines whose final route is
// peggy or ast-only) on the --build bundle, one uninstrumented worker process, warm-up excluded, a fresh
// parse per iteration.
//
// Checks that stop the run with a nonzero exit: build sha256 against the route report and subsets.json,
// manifest identity, occurrence count, manifest order, duplicate IDs, outcomes, route counts, restart
// lists, and the source tryFast decline set.
//
// Outputs (in --out):
//   peggy-ids.json     one record per fallback occurrence (final route, restart, full decline, us median)
//   groups.json        groups by first full-decline reason and by family, sorted by measured ms
//   provenance.json    build, route report and manifest hashes that the measurement used (read by classify-fallbacks.mts)
// A printed summary covers the checks and the top 15 reason groups.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCorpusManifest, readFrozenIdentity } from '../bench/manifest.mjs';

type Route = 'ast-only' | 'full' | 'peggy' | 'exception';
const ROUTES: readonly Route[] = ['ast-only', 'full', 'peggy', 'exception'];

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
  restartCounts: Record<string, number>;
  occurrences: Occurrence[];
}
interface Subsets {
  schema: string;
  manifestIdentitySha256: string;
  buildSha256: string;
  all: string[];
  hits: string[];
  declines: string[];
  restarts: string[];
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
const ROUTE_REPORT_SCHEMA = 'node-sql-parser-route-report/v3';
const SUBSETS_SCHEMA = 'node-sql-parser-route-subsets/v3';
const PROVENANCE_SCHEMA = 'node-sql-parser-peggy-blockers/v1';
const OPTS = { database: 'MySQL' };
const ITERATIONS = 20;
const WARMUP_PASSES = 3;
const WORKER_TIMEOUT_MS = 240000;

const argValue = (name: string): string | null => {
  const at = process.argv.indexOf(name);
  return at === -1 || at + 1 >= process.argv.length ? null : process.argv[at + 1];
};
const requireArg = (name: string): string => {
  const v = argValue(name);
  if (!v || v.startsWith('--')) throw new Error(`missing required argument ${name} <path>`);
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

  // Hashes, schemas and manifest identity.
  const buildSha = sha256(readFileSync(buildPath));
  const routesSha = sha256(readFileSync(routesPath));
  const report = JSON.parse(readFileSync(routesPath, 'utf8')) as RouteReport;
  const subsets = JSON.parse(readFileSync(subsetsPath, 'utf8')) as Subsets;
  const frozenSha = readFrozenIdentity().identitySha256;
  const manifest = buildCorpusManifest();
  check(manifest.identitySha256 === frozenSha, 'corpus manifest does not match bench/manifest.identity.json');
  check(report.schema === ROUTE_REPORT_SCHEMA, `route report schema is ${report.schema}, expected ${ROUTE_REPORT_SCHEMA}`);
  check(subsets.schema === SUBSETS_SCHEMA, `subsets.json schema is ${subsets.schema}, expected ${SUBSETS_SCHEMA}`);
  check(report.manifestIdentitySha256 === frozenSha, 'route report manifest identity differs from the frozen identity');
  check(subsets.manifestIdentitySha256 === frozenSha, 'subsets.json manifest identity differs from the frozen identity');
  check(report.buildSha256 === buildSha,
    `stale route report: build sha256 ${buildSha} differs from route report ${report.buildSha256}`);
  check(report.controlSha256 === buildSha, 'route report control sha256 differs from the build');
  check(subsets.buildSha256 === buildSha, `subsets.json build sha256 ${subsets.buildSha256} differs from the build ${buildSha}`);
  check(report.distinctSql === manifest.totals.distinctSql,
    `route report distinct SQL ${report.distinctSql} differs from the manifest ${manifest.totals.distinctSql}`);

  // Multiplicity and manifest order.
  const occ = report.occurrences;
  const manifestIds = manifest.inputs.map((x) => x.id);
  check(manifest.inputs.length === report.calls,
    `manifest has ${manifest.inputs.length} inputs, route report calls is ${report.calls}`);
  check(occ.length === report.calls, `route report lists ${occ.length} occurrences, calls is ${report.calls}`);
  occ.forEach((o, i) => check(o.id === manifestIds[i], `manifest order differs at index ${i} (${o.id})`));
  check(new Set(occ.map((o) => o.id)).size === occ.length, 'duplicate occurrence IDs in route report');
  check(JSON.stringify(subsets.all) === JSON.stringify(manifestIds), 'subsets.json "all" is not the manifest order');
  const sqlById = new Map<string, string>(manifest.inputs.map((x) => [x.id, x.sql]));

  // Outcomes, routes and restarts, recounted from the occurrences.
  const count = (pred: (o: Occurrence) => boolean): number => occ.filter(pred).length;
  const okCount = count((o) => o.outcome === 'ok');
  const rejectedCount = count((o) => o.outcome === 'rejected');
  check(okCount + rejectedCount === occ.length, `${occ.length - okCount - rejectedCount} occurrences are neither ok nor rejected`);
  check(count((o) => o.outcome === 'rejected' && o.route !== 'peggy') === 0, 'a rejection was not routed to Peggy');
  const routeCount = (r: Route): number => count((o) => o.route === r);
  for (const r of ROUTES) {
    check(report.routeCounts[r] === routeCount(r),
      `routeCounts.${r} is ${report.routeCounts[r]}, occurrences give ${routeCount(r)}`);
  }
  const peggyIds = occ.filter((o) => o.route === 'peggy').map((o) => o.id);
  const restartIds = occ.filter((o) => o.restart).map((o) => o.id);
  const hitIds = occ.filter((o) => o.route === 'ast-only' || o.route === 'full').map((o) => o.id);
  const peggyDirect = count((o) => o.route === 'peggy' && !o.restart);
  const peggyRestart = count((o) => o.route === 'peggy' && o.restart);
  check(report.restartCounts.peggy === peggyRestart,
    `restartCounts.peggy is ${report.restartCounts.peggy}, occurrences give ${peggyRestart}`);
  check(JSON.stringify(subsets.declines) === JSON.stringify(peggyIds),
    'subsets.json declines differ from the Peggy finals in manifest order');
  check(JSON.stringify(subsets.restarts) === JSON.stringify(restartIds),
    'subsets.json restarts differ from the restart occurrences in manifest order');
  check(JSON.stringify(subsets.hits) === JSON.stringify(hitIds),
    'subsets.json hits differ from the AST-only and full finals in manifest order');

  // Source full-fast declines, from the same revision (src/mysql-fast.ts).
  const src = (await import(pathToFileURL(SRC_TRYFAST).href)) as SourceTryFast;
  const fallbacks: Fallback[] = [];
  for (const o of occ) {
    const sql = sqlById.get(o.id);
    if (sql === undefined) throw new Error(`missing SQL for ${o.id}`);
    const diag: Diag = {};
    if (src.tryFast(sql, undefined, diag) === src.UNSUPPORTED) fallbacks.push({ occ: o, sql, diag });
  }
  for (const f of fallbacks) {
    check(f.occ.route === 'peggy' || f.occ.route === 'ast-only',
      `${f.occ.id} is declined by source tryFast but its final route is ${f.occ.route}`);
    check(typeof f.diag.reason === 'string' && f.diag.reason.length > 0, `no full decline reason for ${f.occ.id}`);
  }
  const declinedIds = new Set(fallbacks.map((f) => f.occ.id));
  for (const id of peggyIds) check(declinedIds.has(id), `Peggy final ${id} is accepted by source tryFast`);
  const astOnlyDeclined = fallbacks.filter((f) => f.occ.route === 'ast-only').map((f) => f.occ.id);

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
  writeFileSync(path.join(outDir, 'provenance.json'), JSON.stringify({
    schema: PROVENANCE_SCHEMA,
    buildSha256: buildSha,
    routesSha256: routesSha,
    manifestIdentitySha256: frozenSha,
    peggyFinals: peggyIds.length,
    peggyDirect,
    peggyRestart,
    astOnlyDeclined: astOnlyDeclined.length,
  }, null, 1));

  const totalMs = records.reduce((a, r) => a + r.usMedian / 1000, 0);
  const lines: string[] = [];
  lines.push(`build ${buildSha.slice(0, 12)} ${path.basename(buildPath)}, route report ${path.basename(routesPath)}`);
  lines.push(`checks passed: build sha256 and schemas, manifest identity and order, ${occ.length} unique IDs, ${okCount} ok / ${rejectedCount} rejected`);
  lines.push(`finals: ast-only ${routeCount('ast-only')}, full ${routeCount('full')}, peggy ${peggyIds.length} (direct ${peggyDirect}, restart ${peggyRestart})`);
  lines.push(`source tryFast declines ${fallbacks.length} = Peggy finals ${peggyIds.length} + AST-only finals declined by source ${astOnlyDeclined.length}`);
  lines.push(`fallback IDs timed ${records.length}, warm release median sum ${totalMs.toFixed(2)} ms per pass`);
  lines.push('');
  lines.push('top 15 groups by measured ms (first full-fast decline reason)');
  lines.push('  ms       calls  peggy  ast  restart  reason');
  for (const g of byReason.slice(0, 15)) {
    lines.push(`  ${g.measuredMs.toFixed(3).padStart(8)} ${String(g.calls).padStart(5)} ${String(g.peggyFinal).padStart(6)} ${String(g.astOnlyFinal).padStart(4)} ${String(g.restartCalls).padStart(8)}  ${g.key}`);
  }
  lines.push('');
  lines.push(`written to ${outDir}: peggy-ids.json, groups.json, provenance.json`);
  console.log(lines.join('\n'));
}

if (process.argv.includes('--worker')) {
  await runWorker();
} else {
  await runDriver();
}
