// Diagnostic timing worker for BENCH.md section 3 tasks 2, 3, 4 and 10.
//
// Diagnostic only. The frozen score is `npm run bench:mysql` (bench/mysql.mjs), which this file
// does not change. Each process runs one mode and prints one JSON document to stdout. The driver
// (bench/investigation/diag-driver.mjs) starts the processes one at a time and saves their output.
//
// Modes (--mode):
//   groups     task 2: batched passes per fixture family and per byte band, plus a full-corpus
//              reference timed with the frozen protocol, all in one process.
//              Options: --rotate <k> (rotates group order), --reverse, --group <name> (one group only).
//   ids        task 2: every distinct SQL string timed per call over --rounds rounds (round-robin),
//              plus batched repeats of the IDs in --sample-file (representative-ids.json).
//              Per-call timing adds the hrtime cost to every call; the timer cost is reported.
//   order      task 3: one order per process. --order canonical | distinct | shuffle, --seed <n>.
//              Frozen protocol timing, then one attribution pass with per-call timers per family.
//   floor      task 4: precomputed outcomes, no parser call. --variant pure (outcome already a list)
//              or normalized (outcome a single object, wrapped as the caller does).
//   norm-real  task 4: real parses, raw consumption vs caller normalization, alternating in one process.
//              --start raw | normalized sets the first variant.
//   sweep      task 10: timing of synthetic and corpus points listed in --points (see task10-sweeps.mjs).
//              --rotate <k> rotates the point order.
//
// The process checks the manifest identity and the baseline oracle, and checks every timed pass
// against the baseline totals. A mismatch exits non-zero.

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHA, INVESTIGATION_DIR, loadBaseline, loadInputs } from './lib/common.mjs';
import {
  BANDS,
  PROTOCOL,
  buildRows,
  checkPasses,
  expectedFor,
  loadProductionParser,
  makeParseQuery,
  median,
  mulberry32,
  passesForSample,
  pilotMs,
  rotate,
  runIndexPasses,
  runSqlPasses,
  shuffleInPlace,
  statementsOf,
  timeProtocol,
  timerPairNs,
} from './lib/diag-common.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const REP_IDS_PATH = path.join(INVESTIGATION_DIR, '7', 'representative-ids.json');
const SWEEP_DIR = path.join(INVESTIGATION_DIR, '10');
const SAMPLE_BATCH_MS = 200;
const MAX_BATCH_CALLS = 1_000_000;
const SCHEMA = 'node-sql-parser-diag/v1';

const argv = process.argv.slice(2);
const argAfter = (name, fallback = null) => {
  const at = argv.indexOf(name);
  if (at === -1) return fallback;
  if (at + 1 >= argv.length || argv[at + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return argv[at + 1];
};
const hasFlag = (name) => argv.includes(name);
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

function families(rows) {
  const names = [...new Set(rows.map((r) => r.family))];
  return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sumBytes(rows) {
  return rows.reduce((s, r) => s + r.bytes, 0);
}

function modeGroups(ctx) {
  const rot = Number(argAfter('--rotate', '0'));
  const reverse = hasFlag('--reverse');
  const only = argAfter('--group');
  const orderIt = (list) => (reverse ? rotate(list, rot).reverse() : rotate(list, rot));
  const fams = orderIt(families(ctx.rows).map((name) => ({ kind: 'family', name })));
  const bands = orderIt(BANDS.map(([, , name]) => ({ kind: 'band', name })));
  const plan = [...fams, ...bands].filter((g) => !only || g.name === only);
  if (only && plan.length === 0) throw new Error(`no group named ${only}`);

  const fullSqls = ctx.rows.map((r) => r.sql);
  const fullExpected = expectedFor(ctx.rows.map((r) => r.id), ctx.baseline);
  const globalWarm = [];
  for (let i = 0; i < PROTOCOL.warmupPasses; i += 1) {
    const run = runSqlPasses(fullSqls, ctx.parseQuery, 1);
    checkPasses(`global warm-up ${i + 1}`, run.perPass, fullExpected);
    globalWarm.push(run.ns / 1e6);
  }

  const groups = plan.map((g) => {
    const rows = g.kind === 'family' ? ctx.rows.filter((r) => r.family === g.name) : ctx.rows.filter((r) => r.band === g.name);
    const sqls = rows.map((r) => r.sql);
    const expected = expectedFor(rows.map((r) => r.id), ctx.baseline);
    const runFn = (passes) => runSqlPasses(sqls, ctx.parseQuery, passes);
    const pilot = pilotMs(runFn, expected, g.name);
    const passesPerSample = passesForSample(pilot);
    const t = timeProtocol({ runFn, expected, label: g.name, passesPerSample });
    return {
      kind: g.kind,
      name: g.name,
      calls: expected.calls,
      ok: expected.ok,
      rejected: expected.error,
      statements: expected.statements,
      utf8Bytes: sumBytes(rows),
      pilotMs: pilot,
      ...t,
      usPerCall: (t.medianMsPerPass * 1000) / expected.calls,
    };
  });

  let reference = null;
  if (!only) {
    const runFn = (passes) => runSqlPasses(fullSqls, ctx.parseQuery, passes);
    reference = {
      calls: fullExpected.calls,
      utf8Bytes: sumBytes(ctx.rows),
      ...timeProtocol({ runFn, expected: fullExpected, label: 'full', passesPerSample: 1 }),
    };
  }
  return { rotate: rot, reverse, globalWarmupMs: globalWarm, groups, fullReference: reference };
}

function modeIds(ctx) {
  const rounds = Number(argAfter('--rounds', '5'));
  if (!(rounds >= 1)) throw new Error('--rounds must be >= 1');
  const sampleFile = argAfter('--sample-file', REP_IDS_PATH);

  // Distinct SQL strings in first-occurrence order.
  const index = new Map();
  const dRow = [];
  const dOcc = [];
  for (const r of ctx.rows) {
    const k = index.get(r.sql);
    if (k === undefined) {
      index.set(r.sql, dRow.length);
      dRow.push(r);
      dOcc.push(1);
    } else {
      dOcc[k] += 1;
    }
  }
  const n = dRow.length;
  const fullSqls = ctx.rows.map((r) => r.sql);
  const fullExpected = expectedFor(ctx.rows.map((r) => r.id), ctx.baseline);
  const globalWarm = [];
  for (let i = 0; i < PROTOCOL.warmupPasses; i += 1) {
    const run = runSqlPasses(fullSqls, ctx.parseQuery, 1);
    checkPasses(`ids warm-up ${i + 1}`, run.perPass, fullExpected);
    globalWarm.push(run.ns / 1e6);
  }

  const timerNs = timerPairNs();
  const acc = new Float64Array(n);
  const roundMs = [];
  const { parseQuery } = ctx;
  for (let r = 0; r < rounds; r += 1) {
    let roundNs = 0;
    for (let i = 0; i < n; i += 1) {
      const sql = dRow[i].sql;
      const t0 = process.hrtime.bigint();
      let good;
      try {
        parseQuery(sql);
        good = true;
      } catch {
        good = false;
      }
      const dt = Number(process.hrtime.bigint() - t0);
      acc[i] += dt;
      roundNs += dt;
      if (good !== dRow[i].ok) throw new Error(`round ${r + 1}: ${dRow[i].id} outcome ${good} != baseline ${dRow[i].ok}`);
    }
    roundMs.push(roundNs / 1e6);
  }

  const perId = dRow.map((row, i) => ({
    id: row.id,
    family: row.family,
    utf8Bytes: row.bytes,
    occurrences: dOcc[i],
    ok: row.ok,
    meanNsPerCall: acc[i] / rounds,
  }));

  // Batched repeats of selected IDs (frequent short strings, longest inputs, family medians).
  const rep = readJson(sampleFile);
  if (!Array.isArray(rep.ids)) throw new Error(`${sampleFile}: no ids array`);
  const picked = rep.ids.filter((x) => Array.isArray(x.reasons) && x.reasons.some((why) => /^frequent:|^longest:overall$|:median$/.test(why)));
  if (picked.length === 0) throw new Error(`${sampleFile}: no sample IDs matched`);
  const byId = new Map(ctx.rows.map((r) => [r.id, r]));
  const samples = picked.map((x) => {
    const row = byId.get(x.id);
    if (!row) throw new Error(`sample ID ${x.id} not in manifest`);
    const k = index.get(row.sql);
    const meanNs = acc[k] / rounds;
    const calls = Math.min(MAX_BATCH_CALLS, Math.max(1, Math.ceil((SAMPLE_BATCH_MS * 1e6) / meanNs)));
    const batch = new Array(calls).fill(row.sql);
    const expected = {
      calls,
      ok: row.ok ? calls : 0,
      error: row.ok ? 0 : calls,
      statements: row.ok ? calls * statementsOf(ctx.baseline.byId.get(row.id)) : 0,
    };
    const t = timeProtocol({ runFn: (passes) => runSqlPasses(batch, parseQuery, passes), expected, label: x.id, passesPerSample: 1 });
    return {
      id: row.id,
      family: row.family,
      utf8Bytes: row.bytes,
      reasons: x.reasons,
      batchCalls: calls,
      sweepMeanNsPerCall: meanNs,
      batchNsPerCall: (median(t.sampleMsPerPass) * 1e6) / calls,
      batchSampleNsPerCall: t.sampleMsPerPass.map((ms) => (ms * 1e6) / calls),
      batchWarmupNsPerCall: t.warmupMsPerPass.map((ms) => (ms * 1e6) / calls),
    };
  });

  return {
    rounds,
    distinctSql: n,
    occurrences: ctx.rows.length,
    timerPairNs: timerNs,
    globalWarmupMs: globalWarm,
    roundMs,
    perId,
    samples,
  };
}

function orderList(kind, rows, seed) {
  if (kind === 'canonical') return rows.map((_, i) => i);
  if (kind === 'distinct') {
    const seen = new Set();
    const out = [];
    rows.forEach((r, i) => {
      if (!seen.has(r.sql)) {
        seen.add(r.sql);
        out.push(i);
      }
    });
    return out;
  }
  if (kind === 'shuffle') return shuffleInPlace(rows.map((_, i) => i), mulberry32(seed));
  throw new Error(`unknown --order ${kind}`);
}

function modeOrder(ctx) {
  const kind = argAfter('--order');
  const seed = Number(argAfter('--seed', '8'));
  if (!kind) throw new Error('--order is required');
  const list = orderList(kind, ctx.rows, seed);
  const sqls = list.map((i) => ctx.rows[i].sql);
  const ids = list.map((i) => ctx.rows[i].id);
  const expected = expectedFor(ids, ctx.baseline);
  const distinct = new Set(sqls).size;
  const runFn = (passes) => runSqlPasses(sqls, ctx.parseQuery, passes);
  const t = timeProtocol({ runFn, expected, label: kind, passesPerSample: 1 });

  // Attribution pass: per-call timers, summed by family. Runs after the timed samples.
  const famNs = new Map();
  const famCalls = new Map();
  for (const i of list) {
    const row = ctx.rows[i];
    const t0 = process.hrtime.bigint();
    try {
      ctx.parseQuery(row.sql);
    } catch {
      // rejection is expected for the 7 baseline errors; counted in the totals check below
    }
    const dt = Number(process.hrtime.bigint() - t0);
    famNs.set(row.family, (famNs.get(row.family) ?? 0) + dt);
    famCalls.set(row.family, (famCalls.get(row.family) ?? 0) + 1);
  }
  const attribution = {};
  for (const [fam, ns] of famNs) attribution[fam] = { ms: ns / 1e6, calls: famCalls.get(fam) };

  return {
    order: kind,
    seed: kind === 'shuffle' ? seed : null,
    prng: kind === 'shuffle' ? 'mulberry32, Fisher-Yates from the last index' : null,
    calls: ids.length,
    distinctSql: distinct,
    duplicateCalls: ids.length - distinct,
    orderSha256: SHA(Buffer.from(JSON.stringify(ids), 'utf8')),
    expected,
    timerPairNs: timerPairNs(500_000),
    ...t,
    usPerCallMedian: (t.medianMsPerPass * 1000) / ids.length,
    callsPerSecondMedian: ids.length / (t.medianMsPerPass / 1000),
    attribution,
  };
}

function modeFloor(ctx) {
  const variant = argAfter('--variant');
  if (variant !== 'pure' && variant !== 'normalized') throw new Error('--variant pure|normalized');
  const rows = ctx.rows;
  // Precomputed outcomes in manifest order. Built before any timing. No parser call happens below.
  const ERR = new SyntaxError('precomputed rejection (task 4 floor)');
  const OK_OBJ = { type: 'select' };
  const OK_LIST = [OK_OBJ];
  const outcomes = rows.map((r) => (r.ok ? (variant === 'pure' ? OK_LIST : OK_OBJ) : ERR));
  const runOne =
    variant === 'pure'
      ? (i) => {
          const v = outcomes[i];
          if (v === ERR) throw ERR;
          return v.length;
        }
      : (i) => {
          const v = outcomes[i];
          if (v === ERR) throw ERR;
          return (Array.isArray(v) ? v : [v]).length;
        };
  const expected = expectedFor(rows.map((r) => r.id), ctx.baseline);
  const runFn = (passes) => runIndexPasses(rows.length, runOne, passes);
  const pilot = pilotMs(runFn, expected, `floor-${variant}`);
  const passesPerSample = passesForSample(pilot);
  const t = timeProtocol({ runFn, expected, label: `floor-${variant}`, passesPerSample });
  return {
    variant,
    calls: expected.calls,
    pilotMs: pilot,
    ...t,
    nsPerCallMedian: (t.medianMsPerPass * 1e6) / expected.calls,
  };
}

function modeNormReal(ctx) {
  const start = argAfter('--start', 'raw');
  if (start !== 'raw' && start !== 'normalized') throw new Error('--start raw|normalized');
  const { parser, parseQuery } = ctx;
  const sqls = ctx.rows.map((r) => r.sql);
  const expected = expectedFor(ctx.rows.map((r) => r.id), ctx.baseline);
  // Raw consumption: the list is read without the caller's wrapping step.
  const rawRun = (passes) => {
    const perPass = new Array(passes);
    const t0 = process.hrtime.bigint();
    for (let p = 0; p < passes; p += 1) {
      let ok = 0;
      let rejected = 0;
      let elements = 0;
      for (let i = 0; i < sqls.length; i += 1) {
        try {
          const r = parser.astify(sqls[i], { database: 'MySQL' });
          elements += Array.isArray(r) ? r.length : 1;
          ok += 1;
        } catch {
          rejected += 1;
        }
      }
      perPass[p] = { ok, rejected, elements };
    }
    return { ns: Number(process.hrtime.bigint() - t0), perPass };
  };
  const normRun = (passes) => runSqlPasses(sqls, parseQuery, passes);
  const variants = { raw: rawRun, normalized: normRun };
  const other = start === 'raw' ? 'normalized' : 'raw';

  const warm = { raw: [], normalized: [] };
  for (let i = 0; i < PROTOCOL.warmupPasses; i += 1) {
    for (const name of [start, other]) {
      const run = variants[name](1);
      checkPasses(`${name} warm-up ${i + 1}`, run.perPass, expected);
      warm[name].push(run.ns / 1e6);
    }
  }
  const samples = { raw: [], normalized: [], order: [] };
  for (let i = 0; i < PROTOCOL.samples * 2; i += 1) {
    const name = i % 2 === 0 ? start : other;
    const run = variants[name](1);
    checkPasses(`${name} sample ${i + 1}`, run.perPass, expected);
    samples[name].push(run.ns / 1e6);
    samples.order.push(name);
  }
  return {
    start,
    calls: expected.calls,
    warmupMsPerPass: warm,
    sampleMsPerPass: { raw: samples.raw, normalized: samples.normalized },
    sampleOrder: samples.order,
    medianMsPerPass: { raw: median(samples.raw), normalized: median(samples.normalized) },
  };
}

function modeSweep(ctx) {
  const rot = Number(argAfter('--rotate', '0'));
  const pointsDoc = readJson(path.join(SWEEP_DIR, 'sweep-points.json'));
  const verifyDoc = readJson(path.join(SWEEP_DIR, 'verify.json'));
  const verifyById = new Map(verifyDoc.points.map((p) => [p.id, p]));
  const points = rotate(pointsDoc.points, rot);
  const { parseQuery } = ctx;

  const fullSqls = ctx.rows.map((r) => r.sql);
  const fullExpected = expectedFor(ctx.rows.map((r) => r.id), ctx.baseline);
  const globalWarm = [];
  for (let i = 0; i < PROTOCOL.warmupPasses; i += 1) {
    const run = runSqlPasses(fullSqls, parseQuery, 1);
    checkPasses(`sweep global warm-up ${i + 1}`, run.perPass, fullExpected);
    globalWarm.push(run.ns / 1e6);
  }

  const out = points.map((point) => {
    const v = verifyById.get(point.id);
    if (!v) throw new Error(`no verification record for ${point.id}`);
    let good;
    const t0 = process.hrtime.bigint();
    try {
      parseQuery(point.sql);
      good = true;
    } catch {
      good = false;
    }
    const pilotNs = Number(process.hrtime.bigint() - t0);
    if (good !== v.ok) throw new Error(`${point.id}: outcome ${good} != verified ${v.ok}`);
    const calls = Math.min(MAX_BATCH_CALLS, Math.max(1, Math.ceil((SAMPLE_BATCH_MS * 1e6) / Math.max(pilotNs, 1))));
    const batch = new Array(calls).fill(point.sql);
    const expected = {
      calls,
      ok: v.ok ? calls : 0,
      error: v.ok ? 0 : calls,
      statements: v.ok ? calls * v.statements : 0,
    };
    const t = timeProtocol({ runFn: (passes) => runSqlPasses(batch, parseQuery, passes), expected, label: point.id, passesPerSample: 1 });
    return {
      id: point.id,
      kind: point.kind,
      sweep: point.sweep,
      size: point.size,
      sqlBytes: Buffer.byteLength(point.sql, 'utf8'),
      batchCalls: calls,
      pilotNs,
      usPerCallMedian: (median(t.sampleMsPerPass) * 1000) / calls,
      usPerCallSamples: t.sampleMsPerPass.map((ms) => (ms * 1000) / calls),
      usPerCallWarmup: t.warmupMsPerPass.map((ms) => (ms * 1000) / calls),
    };
  });
  return { rotate: rot, globalWarmupMs: globalWarm, points: out };
}

async function main() {
  if (!['groups', 'ids', 'order', 'floor', 'norm-real', 'sweep'].includes(MODE_NAME)) {
    throw new Error(`--mode must be one of groups|ids|order|floor|norm-real|sweep, got ${MODE_NAME}`);
  }
  const loaded = loadInputs();
  const baseline = loadBaseline(loaded.inputs);
  const { parser, build } = await loadProductionParser();
  const rows = buildRows(loaded, baseline);
  const ctx = { rows, baseline, parser, parseQuery: makeParseQuery(parser) };
  const started = new Date().toISOString();
  const body = {
    groups: modeGroups,
    ids: modeIds,
    order: modeOrder,
    floor: modeFloor,
    'norm-real': modeNormReal,
    sweep: modeSweep,
  }[MODE_NAME](ctx);
  const doc = {
    schema: SCHEMA,
    mode: MODE_NAME,
    argv: argv,
    startedAt: started,
    finishedAt: new Date().toISOString(),
    node: process.version,
    v8: process.versions.v8,
    execArgv: process.execArgv,
    manifestIdentitySha256: loaded.identitySha256,
    baselineSha256: baseline.sha256,
    build,
    load: { procLoadavg: readFileSync('/proc/loadavg', 'utf8').trim() },
    ...body,
  };
  process.stdout.write(`${JSON.stringify(doc)}\n`);
}

const MODE_NAME = argAfter('--mode');
main().catch((err) => {
  process.stderr.write(`${err?.stack ?? err}\n`);
  process.exitCode = 1;
});
