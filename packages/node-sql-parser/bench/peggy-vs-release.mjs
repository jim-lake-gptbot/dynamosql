#!/usr/bin/env node
// Compares the release build (build/mysql.mjs) with the Peggy-only build
// (bench-results/peggy-build/mysql.mjs) on raw outcomes.
//
// Populations:
//   workload   bench/manifest.mjs corpus inputs (one call per ID)
//   variants   task15 variants of each distinct workload SQL (full, cut25/50/75, junk50)
//   fixtures   test/types/mysql/*.sql statements (bench/fixture-manifest.mjs)
//   edge       bench/fixtures/edge-cases.json
// astify runs on all four. parse() also runs on workload and fixtures.
//
// Each (build, population, method) runs in its own child process with a fresh module load.
// A child writes one JSON line per input: the encoded astify/parse result, or the encoded error
// record (name, message, location). Lines are compared as text, so key order, holes, -0, NaN,
// BigInt and missing-vs-undefined keys all count. A line that differs is decoded with diffValues
// from bench/oracle.mjs to name the first differing path, which groups the differences by cause.
//
// Usage: node bench/peggy-vs-release.mjs [--release <build.mjs>] [--peggy <build.mjs>] [--only <list>]
// --only selects populations from fixtures, edge, workload, variants, and parse. A population name
// selects its astify run. parse selects the parse() runs on workload and fixtures. The default (no
// --only) runs everything. npm run verify:mysql uses --only fixtures,edge,parse because the workload
// and variants astify sweeps are already covered by gates (compare and semantics).
// Exit code: 0 when every input matches, 1 when any input differs, 2 on a usage or setup error.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertManifestIdentity, readFrozenIdentity } from './manifest.mjs';
import { buildFixtureManifest } from './fixture-manifest.mjs';
import { loadEdgeFixtures } from './edge-cases.mjs';
import { decodeOutcome, diffValues, encodeValue, errorRecord } from './oracle.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const BENCH_DIR = path.dirname(SCRIPT);
const PACKAGE_DIR = path.resolve(BENCH_DIR, '..');
const DEFAULT_RELEASE = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const DEFAULT_PEGGY = path.join(PACKAGE_DIR, 'bench-results', 'peggy-build', 'mysql.mjs');
const DATABASE = 'MySQL';
const LINES_PER_WRITE = 2000;
const EXAMPLES = 5;
const SQL_CHARS = 200;

const SPECS = [
  { name: 'workload', method: 'astify' },
  { name: 'variants', method: 'astify' },
  { name: 'fixtures', method: 'astify' },
  { name: 'edge', method: 'astify' },
  { name: 'workload', method: 'parse' },
  { name: 'fixtures', method: 'parse' },
];
const specKey = (spec) => `${spec.name}:${spec.method}`;
const specLabel = (spec) => (spec.method === 'parse' ? `${spec.name} (parse)` : `${spec.name} (astify)`);

// Same cuts as bench/investigation/task15-semantics.mjs variantsOf.
function variantsOf(sql) {
  const out = [['full', sql]];
  for (const [name, frac] of [['cut25', 0.25], ['cut50', 0.5], ['cut75', 0.75]]) {
    const cut = sql.slice(0, Math.floor(sql.length * frac));
    if (cut.length > 0) out.push([name, cut]);
  }
  const mid = Math.floor(sql.length / 2);
  out.push(['junk50', `${sql.slice(0, mid)} @@ ${sql.slice(mid)}`]);
  return out;
}

// Returns [{ id, sql }] for one population, in a fixed order.
async function populationInputs(name) {
  if (name === 'workload') return assertManifestIdentity(readFrozenIdentity().identitySha256).inputs;
  if (name === 'variants') {
    const firstId = new Map();
    for (const { id, sql } of assertManifestIdentity(readFrozenIdentity().identitySha256).inputs) {
      if (!firstId.has(sql)) firstId.set(sql, id);
    }
    return [...firstId].flatMap(([sql, id]) => variantsOf(sql).map(([variant, cut]) => ({ id: `${id}|${variant}`, sql: cut })));
  }
  if (name === 'fixtures') return (await buildFixtureManifest()).inputs;
  if (name === 'edge') return loadEdgeFixtures().map((f) => ({ id: f.id, sql: f.sql }));
  throw new Error(`unknown population ${name}`);
}

// One outcome as a plain object: the encoded result or error. An encoding failure is recorded as
// its own line so the comparison still reports it.
function outcomeLine(id, run) {
  let outcome;
  try {
    outcome = { ok: true, value: run() };
  } catch (err) {
    outcome = { ok: false, error: errorRecord(err) };
  }
  try {
    return outcome.ok
      ? { id, ok: true, result: encodeValue(outcome.value) }
      : { id, ok: false, error: encodeValue(outcome.error) };
  } catch (err) {
    return { id, encodeError: err.message };
  }
}

async function runChild(buildPath, key, outPath) {
  const [name, method] = key.split(':');
  const { Parser } = await import(pathToFileURL(buildPath).href);
  const parser = new Parser();
  const inputs = await populationInputs(name);
  const fd = openSync(outPath, 'w');
  let pending = [];
  try {
    for (const { id, sql } of inputs) {
      pending.push(JSON.stringify(outcomeLine(id, () => parser[method](sql, { database: DATABASE }))));
      if (pending.length >= LINES_PER_WRITE) {
        writeSync(fd, `${pending.join('\n')}\n`);
        pending = [];
      }
    }
    if (pending.length > 0) writeSync(fd, `${pending.join('\n')}\n`);
  } finally {
    closeSync(fd);
  }
}

function spawnChild(buildPath, spec, outPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, '--child', buildPath, specKey(spec), outPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child ${specLabel(spec)} on ${buildPath} exited ${code}: ${stderr.trim().slice(-2000)}`));
    });
  });
}

const normalizePath = (p) => p.replace(/\[\d+\]/g, '[*]');

// Names the cause of one differing pair of lines.
function classify(textA, textB) {
  const a = JSON.parse(textA);
  const b = JSON.parse(textB);
  if (a.id !== b.id) return { cause: 'id sequence mismatch', id: a.id };
  if (a.encodeError !== undefined || b.encodeError !== undefined) {
    return { cause: `encoding failed (release: ${a.encodeError ?? 'ok'}; peggy: ${b.encodeError ?? 'ok'})`, id: a.id };
  }
  if (a.ok !== b.ok) {
    return { cause: `outcome change (release ${a.ok ? 'ok' : 'error'} -> peggy ${b.ok ? 'ok' : 'error'})`, id: a.id };
  }
  const diffs = diffValues(decodeOutcome(a), decodeOutcome(b));
  if (diffs.length === 0) return { cause: 'key order or serialized form only', id: a.id };
  const side = a.ok ? 'result' : 'error';
  return { cause: `${side} differs at ${normalizePath(diffs[0].path)}`, id: a.id };
}

async function comparePopulation(spec, releaseFile, peggyFile, sqlById) {
  const readers = [releaseFile, peggyFile].map((f) =>
    readline.createInterface({ input: createReadStream(f), crlfDelay: Infinity })[Symbol.asyncIterator]()
  );
  const result = { cases: 0, differing: 0, causes: new Map(), examples: [] };
  for (;;) {
    const [a, b] = await Promise.all(readers.map((it) => it.next()));
    if (a.done || b.done) {
      if (a.done !== b.done) throw new Error(`${specLabel(spec)}: release and peggy line counts differ`);
      break;
    }
    result.cases += 1;
    if (a.value === b.value) continue;
    result.differing += 1;
    const { cause, id } = classify(a.value, b.value);
    const sql = sqlById.get(id) ?? '';
    const group = result.causes.get(cause) ?? { count: 0, shortest: null };
    group.count += 1;
    if (group.shortest === null || sql.length < group.shortest.sql.length) group.shortest = { id, sql };
    result.causes.set(cause, group);
    if (result.examples.length < EXAMPLES) result.examples.push({ id, sql });
  }
  return result;
}

const POPULATIONS = ['workload', 'variants', 'fixtures', 'edge'];

// Keeps the specs named by --only (null keeps all of them). See the header for the token meanings.
function selectSpecs(only) {
  if (only === null) return SPECS;
  return SPECS.filter((spec) => (spec.method === 'parse' ? only.includes('parse') : only.includes(spec.name)));
}

function parseArgs(argv) {
  const opts = { release: DEFAULT_RELEASE, peggy: DEFAULT_PEGGY, only: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--release' || argv[i] === '--peggy') {
      if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a path`);
      opts[argv[i].slice(2)] = path.resolve(argv[(i += 1)]);
    } else if (argv[i] === '--only') {
      if (i + 1 >= argv.length) throw new Error('--only needs a list');
      const tokens = argv[(i += 1)].split(',');
      for (const token of tokens) {
        if (token !== 'parse' && !POPULATIONS.includes(token)) throw new Error(`unknown --only population: ${token}`);
      }
      opts.only = tokens;
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return opts;
}

const truncate = (text) => (text.length > SQL_CHARS ? `${text.slice(0, SQL_CHARS)}...` : text);
const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const fmt = (n) => n.toLocaleString('en-US');

async function main() {
  const started = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  const specs = selectSpecs(opts.only);
  const builds = { release: realpathSync(opts.release), peggy: realpathSync(opts.peggy) };
  console.log(`release: ${builds.release} sha256 ${sha256File(builds.release)}`);
  console.log(`peggy:   ${builds.peggy} sha256 ${sha256File(builds.peggy)}`);

  const inputsByName = new Map();
  for (const spec of specs) {
    if (!inputsByName.has(spec.name)) inputsByName.set(spec.name, await populationInputs(spec.name));
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'peggy-vs-release-'));
  try {
    const files = new Map();
    const jobs = [];
    for (const spec of specs) {
      for (const side of ['release', 'peggy']) {
        const outPath = path.join(dir, `${specKey(spec).replace(':', '-')}.${side}.ndjson`);
        files.set(`${specKey(spec)}|${side}`, outPath);
        jobs.push(spawnChild(builds[side], spec, outPath));
      }
    }
    await Promise.all(jobs);

    const rows = [];
    for (const spec of specs) {
      const sqlById = new Map(inputsByName.get(spec.name).map(({ id, sql }) => [id, sql]));
      const result = await comparePopulation(
        spec,
        files.get(`${specKey(spec)}|release`),
        files.get(`${specKey(spec)}|peggy`),
        sqlById
      );
      rows.push({ spec, result });
    }

    console.log('');
    console.log(`${'population'.padEnd(22)}${'cases'.padStart(10)}${'differing'.padStart(12)}`);
    for (const { spec, result } of rows) {
      console.log(`${specLabel(spec).padEnd(22)}${fmt(result.cases).padStart(10)}${fmt(result.differing).padStart(12)}`);
    }

    for (const { spec, result } of rows) {
      if (result.differing === 0) continue;
      console.log(`\n${specLabel(spec)}: ${fmt(result.differing)} differing`);
      console.log('  causes (count, shortest example):');
      for (const [cause, group] of [...result.causes].sort((x, y) => y[1].count - x[1].count)) {
        console.log(`    ${fmt(group.count)}  ${cause}`);
        console.log(`          ${group.shortest.id}: ${truncate(group.shortest.sql)}`);
      }
      console.log('  first differing IDs:');
      for (const { id, sql } of result.examples) console.log(`    ${id}: ${truncate(sql)}`);
    }

    const total = rows.reduce((sum, r) => sum + r.result.differing, 0);
    console.log(`\nruntime ${((Date.now() - started) / 1000).toFixed(1)} s`);
    console.log(total === 0 ? 'OK: no differences' : `FAIL: ${fmt(total)} differing outcomes`);
    process.exitCode = total === 0 ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--child') {
  await runChild(process.argv[3], process.argv[4], process.argv[5]);
} else {
  try {
    await main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  }
}
