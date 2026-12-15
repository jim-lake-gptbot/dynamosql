// Shared helpers for the timing diagnostics (BENCH.md section 3, tasks 2, 3, 4 and 10).
//
// Diagnostic only. Nothing here feeds the frozen score in bench/mysql.mjs. The timed loops
// copy runPasses in bench/mysql.mjs: serial calls, the same caller normalization, try/catch
// counting, and one process.hrtime.bigint() interval around the loop. Counters are checked
// against the baseline oracle after every pass, so a diagnostic cannot time a different outcome.
//
// The production build is loaded through the package self-reference and must hash to the
// baseline SHA-256. Nothing in this file rebuilds or edits build/mysql.mjs.

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SHA } from './common.mjs';
import { familyOf } from '../../corpus.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'));

export const BUILD_SHA256 = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';
export const SELF_SPECIFIER = 'node-sql-parser/build/mysql';
// Same protocol values as bench/mysql.mjs PROTOCOL, with the sample minimum used for batching.
export const PROTOCOL = { warmupPasses: 3, samples: 3, minSampleMs: 500 };
// Byte bands from BENCH.md task 1 (bench-results/investigation/1/workload.md).
export const BANDS = [
  [1, 32, '1-32'],
  [33, 64, '33-64'],
  [65, 128, '65-128'],
  [129, 256, '129-256'],
  [257, 512, '257-512'],
  [513, 1024, '513-1024'],
  [1025, 4096, '1025-4096'],
];

export function bandOf(bytes) {
  const band = BANDS.find(([lo, hi]) => bytes >= lo && bytes <= hi);
  if (!band) throw new Error(`no size band for ${bytes} bytes`);
  return band[2];
}

export async function loadProductionParser() {
  const resolved = realpathSync(fileURLToPath(import.meta.resolve(SELF_SPECIFIER)));
  if (!resolved.startsWith(PACKAGE_DIR + path.sep)) {
    throw new Error(`build resolved outside checkout: ${resolved}`);
  }
  const sha256 = SHA(readFileSync(resolved));
  if (sha256 !== BUILD_SHA256) throw new Error(`build sha256 ${sha256} != baseline ${BUILD_SHA256}`);
  const mod = await import(pathToFileURL(resolved).href);
  return { parser: new mod.Parser(), Parser: mod.Parser, build: { path: resolved, sha256 } };
}

// Same normalization as _astify in apps/dynamosql/src/query.ts (see bench/mysql.mjs workerMode).
export function makeParseQuery(parser) {
  return function parseQuery(sql) {
    const result = parser.astify(sql, { database: 'MySQL' });
    return Array.isArray(result) ? result : [result];
  };
}

// Number of list elements the caller sees for one baseline record.
export function statementsOf(record) {
  if (!record.ok) return 0;
  const r = record.result;
  if (Array.isArray(r)) return r.length;
  if (r !== null && typeof r === 'object' && r.$t === 'arr') return r.e.length;
  return 1;
}

// Expected per-pass totals for a list of IDs, taken from the baseline oracle (not from the manifest).
export function expectedFor(ids, baseline) {
  const t = { calls: 0, ok: 0, error: 0, statements: 0 };
  for (const id of ids) {
    const rec = baseline.byId.get(id);
    if (!rec) throw new Error(`no baseline record for ${id}`);
    t.calls += 1;
    if (rec.ok) {
      t.ok += 1;
      t.statements += statementsOf(rec);
    } else {
      t.error += 1;
    }
  }
  return t;
}

// One timed interval over `passes` whole passes of `sqls`. Mirrors runPasses in bench/mysql.mjs.
export function runSqlPasses(sqls, parseQuery, passes) {
  const perPass = new Array(passes);
  const start = process.hrtime.bigint();
  for (let p = 0; p < passes; p += 1) {
    let ok = 0;
    let rejected = 0;
    let elements = 0;
    for (let i = 0; i < sqls.length; i += 1) {
      try {
        elements += parseQuery(sqls[i]).length;
        ok += 1;
      } catch {
        rejected += 1;
      }
    }
    perPass[p] = { ok, rejected, elements };
  }
  return { ns: Number(process.hrtime.bigint() - start), perPass };
}

// Same interval shape for a precomputed outcome table (task 4 floor). `runOne(i)` returns the
// outcome for index i, or throws for a rejection. `count` is the number of inputs.
export function runIndexPasses(count, runOne, passes) {
  const perPass = new Array(passes);
  const start = process.hrtime.bigint();
  for (let p = 0; p < passes; p += 1) {
    let ok = 0;
    let rejected = 0;
    let elements = 0;
    for (let i = 0; i < count; i += 1) {
      try {
        elements += runOne(i);
        ok += 1;
      } catch {
        rejected += 1;
      }
    }
    perPass[p] = { ok, rejected, elements };
  }
  return { ns: Number(process.hrtime.bigint() - start), perPass };
}

export function checkPasses(label, perPass, expected) {
  perPass.forEach((pass, index) => {
    if (
      pass.ok + pass.rejected !== expected.calls ||
      pass.ok !== expected.ok ||
      pass.rejected !== expected.error ||
      pass.elements !== expected.statements
    ) {
      throw new Error(
        `${label} pass ${index + 1}: totals ${JSON.stringify(pass)} differ from baseline ${JSON.stringify(expected)}`
      );
    }
  });
}

export const median = (values) => {
  if (values.length === 0) throw new Error('median of empty list');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Shortest pilot interval that gives at least `minSampleMs` per sample.
export function passesForSample(pilotMs, minSampleMs = PROTOCOL.minSampleMs) {
  return Math.max(1, Math.ceil(minSampleMs / pilotMs));
}

// Warm-up passes, then timed samples, each `passesPerSample` whole passes. `runFn(passes)`
// returns { ns, perPass }. Totals are checked on every pass, warm-up included.
export function timeProtocol({ runFn, expected, label, passesPerSample, warmup = PROTOCOL.warmupPasses, samples = PROTOCOL.samples }) {
  const warmupMsPerPass = [];
  for (let i = 0; i < warmup; i += 1) {
    const run = runFn(passesPerSample);
    checkPasses(`${label} warm-up ${i + 1}`, run.perPass, expected);
    warmupMsPerPass.push(run.ns / 1e6 / passesPerSample);
  }
  const sampleMsPerPass = [];
  for (let i = 0; i < samples; i += 1) {
    const run = runFn(passesPerSample);
    checkPasses(`${label} sample ${i + 1}`, run.perPass, expected);
    sampleMsPerPass.push(run.ns / 1e6 / passesPerSample);
  }
  const med = median(sampleMsPerPass);
  return {
    passesPerSample,
    warmupMsPerPass,
    sampleMsPerPass,
    medianMsPerPass: med,
    spreadPctOfMedian: ((Math.max(...sampleMsPerPass) - Math.min(...sampleMsPerPass)) / med) * 100,
  };
}

// One pass, checked, for calibrating the batch size.
export function pilotMs(runFn, expected, label) {
  const run = runFn(1);
  checkPasses(`${label} pilot`, run.perPass, expected);
  return run.ns / 1e6;
}

// Cost of one hrtime.bigint pair (two calls and a subtraction), ns per pair.
export function timerPairNs(pairs = 2_000_000) {
  let sink = 0;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < pairs; i += 1) {
    const a = process.hrtime.bigint();
    const b = process.hrtime.bigint();
    sink += Number(b - a);
  }
  const t1 = process.hrtime.bigint();
  if (sink < 0) throw new Error('unreachable');
  return Number(t1 - t0) / pairs;
}

export function familyOfId(id) {
  return familyOf(id.slice(0, id.lastIndexOf('#')));
}

// Rows in manifest order with everything the diagnostics need. Built once per process.
export function buildRows(manifest, baseline) {
  const bytesById = new Map(manifest.records.map((r) => [r.id, r.utf8Bytes]));
  return manifest.inputs.map((input) => {
    const bytes = bytesById.get(input.id);
    return {
      id: input.id,
      sql: input.sql,
      family: familyOfId(input.id),
      bytes,
      band: bandOf(bytes),
      ok: baseline.byId.get(input.id).ok,
    };
  });
}

export function rotate(list, k) {
  if (list.length === 0) return list;
  const n = ((k % list.length) + list.length) % list.length;
  return [...list.slice(n), ...list.slice(0, n)];
}

// mulberry32 PRNG. Returns floats in [0, 1).
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fisher-Yates from the last index down, using the PRNG above.
export function shuffleInPlace(list, rnd) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}
