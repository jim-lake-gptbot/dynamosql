// Paired timing of the candidate fast path against the baseline Peggy parser on the corpus.
// Usage (run with tsx, no other work concurrently):
//   npx tsx difftest/time-handled.mts            full paired timing run
//   npx tsx difftest/time-handled.mts --profile  candidate astify on HANDLED for ~4 s, for node --cpu-prof

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildFastBundle } from './build-candidate.mts';

const BASE_DIR = '/home/jlake/sandbox/dynamosql/packages/node-sql-parser';
const CAND_DIR = '/home/jlake/sandbox/dynamosql-cand/packages/node-sql-parser';
const BASE_BUILD = path.join(BASE_DIR, 'build/mysql.mjs');
const CAND_BUILD = path.join(CAND_DIR, 'build/mysql.mjs');

const WARMUP_PASSES = 3;
const REPEATS = Number(process.env.TIMING_REPEATS ?? 5);
const MIN_BATCH_MS = 500;
const OPTIONS = { database: 'MySQL' };
const PARSE_OPTIONS = { includeLocations: false }; // what the candidate wrapper receives from DEFAULT_OPT

const profileOnly = process.argv.includes('--profile');

const { buildCorpusManifest } = (await import(pathToFileURL(path.join(BASE_DIR, 'bench/manifest.mjs')).href)) as { buildCorpusManifest: () => { inputs: { sql: string }[] } };
type ParserCtor = new () => { astify(sql: string, opts: unknown): unknown }
const { Parser: BaseParser } = (await import(pathToFileURL(BASE_BUILD).href)) as { Parser: ParserCtor }
const { Parser: CandParser } = (await import(pathToFileURL(CAND_BUILD).href)) as { Parser: ParserCtor }
const FAST_BUNDLE = await buildFastBundle();
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as { tryFast: (sql: string, opts?: unknown) => unknown, UNSUPPORTED: symbol }

const manifest = buildCorpusManifest();
const calls = manifest.inputs.map((input) => input.sql); // rewrites already applied, manifest order, duplicates kept

// Classify on the trimmed SQL, which is what the wrapper sees after astify's default trim.
const handled: string[] = [];
const fallback: string[] = [];
for (const sql of calls) {
  if (tryFast(sql.trim(), PARSE_OPTIONS) === UNSUPPORTED) fallback.push(sql);
  else handled.push(sql);
}

const lengths = handled.map((s) => s.length).sort((x, y) => x - y);
const median: number = lengths.length % 2 ? lengths[(lengths.length - 1) / 2] : (lengths[lengths.length / 2 - 1] + lengths[lengths.length / 2]) / 2;
const short = handled.filter((s) => s.length <= median);
const complex = handled.filter((s) => s.length > median);

const baseParser = new BaseParser();
const candParser = new CandParser();
type Variant = (sql: string) => unknown[];
type VariantName = 'baseline' | 'candidate' | 'fastDirect';

// Same normalization as the driver's parseQuery: a fresh options object per call.
const variants: Record<VariantName, Variant> = {
  baseline: (sql: string) => {
    const r = baseParser.astify(sql, { ...OPTIONS });
    return Array.isArray(r) ? r : [r];
  },
  candidate: (sql: string) => {
    const r = candParser.astify(sql, { ...OPTIONS });
    return Array.isArray(r) ? r : [r];
  },
  fastDirect: (sql: string) => {
    const r = tryFast(sql.trim(), PARSE_OPTIONS);
    return Array.isArray(r) ? r : [r];
  },
};

// One sweep over sqls. Keeps the work observable and counts thrown errors.
function sweep(sqls: string[], fn: Variant): { elements: number, errors: number } {
  let elements = 0;
  let errors = 0;
  for (let i = 0; i < sqls.length; i += 1) {
    try {
      elements += fn(sqls[i]).length;
    } catch {
      errors += 1;
    }
  }
  return { elements, errors };
}

const now = (): number => Number(process.hrtime.bigint()) / 1e6;

if (profileOnly) {
  const end = now() + 4000;
  let n = 0;
  while (now() < end) {
    sweep(handled, variants.candidate);
    n += 1;
  }
  console.log(JSON.stringify({ profilePasses: n, handled: handled.length }));
  process.exit(0);
}

// A batch repeats whole sweeps until it has run for at least MIN_BATCH_MS. Returns ms per sweep.
function batchMsPerPass(sqls: string[], fn: Variant): number {
  let passes = 0;
  const t = now();
  let elapsed = 0;
  do {
    sweep(sqls, fn);
    passes += 1;
    elapsed = now() - t;
  } while (elapsed < MIN_BATCH_MS);
  return elapsed / passes;
}

type Stat = { median: number, min: number, max: number, samples: number[] };
function statOf(samples: number[]): Stat {
  const sorted = [...samples].sort((x, y) => x - y);
  return { median: sorted[Math.floor(sorted.length / 2)], min: sorted[0], max: sorted[sorted.length - 1], samples };
}

// Paired timing. Each repeat walks every (set, variant) pair in turn inside this one process,
// so drift between variants and between repeats is shared across the pairs being compared.
const SETS = { handled, fallback, short, complex } as const;
type SetName = keyof typeof SETS;
const SET_VARIANTS: Partial<Record<SetName, VariantName[]>> = {
  handled: ['baseline', 'candidate', 'fastDirect'],
  fallback: ['baseline', 'candidate'],
  short: ['baseline', 'candidate', 'fastDirect'],
  complex: ['baseline', 'candidate', 'fastDirect'],
};
const pairs: [SetName, VariantName][] = [];
for (const set of Object.keys(SET_VARIANTS) as SetName[]) {
  for (const name of SET_VARIANTS[set] ?? []) pairs.push([set, name]);
}

const samples: Record<string, number[]> = {};
const key = (set: SetName, name: VariantName): string => `${set}.${name}`;
for (const [set, name] of pairs) samples[key(set, name)] = [];

for (let w = 0; w < WARMUP_PASSES; w += 1) {
  for (const [set, name] of pairs) sweep(SETS[set], variants[name]);
}
for (let rep = 0; rep < REPEATS; rep += 1) {
  for (const [set, name] of pairs) {
    samples[key(set, name)].push(batchMsPerPass(SETS[set], variants[name]));
  }
}

const stats: Record<string, Stat> = {};
for (const k of Object.keys(samples)) stats[k] = statOf(samples[k]);

// Ratios are computed per repeat (same repeat index on both sides), then summarized.
function pairedRatio(numKey: string, denKey: string): Stat {
  return statOf(samples[numKey].map((v, i) => v / samples[denKey][i]));
}
function pairedDiff(candKey: string, baseKey: string): Stat {
  return statOf(samples[candKey].map((v, i) => v - samples[baseKey][i]));
}
function pairedPct(candKey: string, baseKey: string): Stat {
  return statOf(samples[candKey].map((v, i) => (100 * (v - samples[baseKey][i])) / samples[baseKey][i]));
}

const handledBaseMed = stats['handled.baseline'].median;
const fallbackBaseMed = stats['fallback.baseline'].median;

const summary = {
  corpusCalls: calls.length,
  handledCalls: handled.length,
  fallbackCalls: fallback.length,
  shortCalls: short.length,
  complexCalls: complex.length,
  lengthMedian: median,
  repeats: REPEATS,
  handledSpeedup: pairedRatio('handled.baseline', 'handled.candidate'),
  fastDirectSpeedup: pairedRatio('handled.baseline', 'handled.fastDirect'),
  shortSpeedup: pairedRatio('short.baseline', 'short.candidate'),
  complexSpeedup: pairedRatio('complex.baseline', 'complex.candidate'),
  fallbackOverheadMs: pairedDiff('fallback.candidate', 'fallback.baseline'),
  fallbackOverheadPct: pairedPct('fallback.candidate', 'fallback.baseline'),
  handledBaselineShare: handledBaseMed / (handledBaseMed + fallbackBaseMed),
  stats,
};
console.log(JSON.stringify(summary, null, 2));
