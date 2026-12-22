// BENCH.md section 3, task 15: memory check of one build, same method as task 12 `passes --gc-between`.
//
//   node --expose-gc bench/investigation/task15-memory.mjs --build <mjs> --label <name> [--warm 3] [--passes 6]
//
// Runs <warm> uninstrumented full passes, then <passes> measured passes over the frozen manifest
// (preloaded SQL, caller normalization, per-pass totals checked against the baseline oracle meta).
// After every pass, global.gc() runs and process.memoryUsage() is sampled outside the timed interval.
// Output: bench-results/investigation/15/memory/<label>.json. Untimed for the score; the pass
// times are recorded only to show that the memory run ran at the usual speed.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertManifestIdentity, readFrozenIdentity } from '../manifest.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const argAfter = (name, fallback = null) => {
  const at = process.argv.indexOf(name);
  if (at === -1) return fallback;
  if (at + 1 >= process.argv.length || process.argv[at + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return process.argv[at + 1];
};
const intArg = (name, fallback) => {
  const raw = argAfter(name, String(fallback));
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer`);
  return Number(raw);
};
if (typeof globalThis.gc !== 'function') throw new Error('run with node --expose-gc');
const buildArg = argAfter('--build');
const label = argAfter('--label');
if (!buildArg || !label) throw new Error('usage: --build <mjs> --label <name> [--warm n] [--passes n]');
const warm = intArg('--warm', 3);
const passes = intArg('--passes', 6);
const buildPath = realpathSync(path.resolve(buildArg));
const buildSha = createHash('sha256').update(readFileSync(buildPath)).digest('hex');

const frozen = readFrozenIdentity();
const manifest = assertManifestIdentity(frozen.identitySha256);
const meta = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'bench-results', 'oracle-baseline.meta.json'), 'utf8'));
const expected = meta.counts;
const sqls = manifest.inputs.map((input) => input.sql);

const { Parser } = await import(pathToFileURL(buildPath).href);
const parser = new Parser();
function parseQuery(sql) {
  const result = parser.astify(sql, { database: 'MySQL' });
  return Array.isArray(result) ? result : [result];
}

function onePass() {
  let ok = 0;
  let rejected = 0;
  let elements = 0;
  const start = process.hrtime.bigint();
  for (let i = 0; i < sqls.length; i += 1) {
    try {
      elements += parseQuery(sqls[i]).length;
      ok += 1;
    } catch {
      rejected += 1;
    }
  }
  const ns = Number(process.hrtime.bigint() - start);
  if (ok !== expected.ok || rejected !== expected.error || elements !== expected.statements || ok + rejected !== expected.calls) {
    throw new Error(`pass totals differ from baseline oracle: ok ${ok} rejected ${rejected} elements ${elements}`);
  }
  return ns / 1e6;
}

const sample = (at, phase) => {
  globalThis.gc();
  const m = process.memoryUsage();
  return { at, phase, heapUsedMiB: m.heapUsed / 1048576, heapTotalMiB: m.heapTotal / 1048576, rssMiB: m.rss / 1048576 };
};

const samples = [sample('before-first-pass', 'before')];
const timing = [];
for (let k = 1; k <= warm + passes; k += 1) {
  const phase = k <= warm ? 'warm' : 'measured';
  const ms = onePass();
  timing.push({ index: k, phase, msPerPass: ms });
  samples.push(sample(`after-pass-${k}`, phase));
}
const measured = samples.filter((s) => s.phase === 'measured');
const afterWarm = samples.find((s) => s.at === `after-pass-${warm}`);
const last = measured.at(-1);
const first = measured[0];
const n = measured.length;
// Least-squares slope of post-GC heapUsed over the measured passes, in KiB per pass.
const xs = measured.map((_, i) => i + 1);
const ys = measured.map((s) => s.heapUsedMiB * 1024);
const mx = xs.reduce((a, b) => a + b, 0) / n;
const my = ys.reduce((a, b) => a + b, 0) / n;
const slopeKiBPerPass = xs.reduce((acc, x, i) => acc + (x - mx) * (ys[i] - my), 0) / xs.reduce((acc, x) => acc + (x - mx) ** 2, 0);
const peakRssMiB = process.resourceUsage().maxRSS / 1024;

const record = {
  schema: 'node-sql-parser-task15-memory/v1',
  scored: false,
  label,
  build: { path: path.relative(PACKAGE_DIR, buildPath), sha256: buildSha },
  manifestIdentitySha256: frozen.identitySha256,
  protocol: { warm, passes, gc: 'global.gc() before each sample; sample outside the timed interval' },
  node: process.version,
  execArgv: process.execArgv,
  summary: {
    postWarmupHeapUsedMiB: afterWarm.heapUsedMiB,
    postWarmupRssMiB: afterWarm.rssMiB,
    lastMeasuredHeapUsedMiB: last.heapUsedMiB,
    lastMeasuredRssMiB: last.rssMiB,
    heapUsedGrowthMiBOverMeasured: last.heapUsedMiB - first.heapUsedMiB,
    heapUsedSlopeKiBPerPass: slopeKiBPerPass,
    rssGrowthMiBOverMeasured: last.rssMiB - first.rssMiB,
    peakRssMiB,
    meanMeasuredMsPerPass: timing.filter((t) => t.phase === 'measured').reduce((a, t) => a + t.msPerPass, 0) / passes,
  },
  timing,
  samples,
};
const outDir = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '15', 'memory');
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, `${label}.json`), `${JSON.stringify(record, null, 2)}\n`);
console.log(JSON.stringify({ label, build: record.build.sha256, summary: record.summary }, null, 2));
