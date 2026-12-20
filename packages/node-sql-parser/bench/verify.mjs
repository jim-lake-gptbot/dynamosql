#!/usr/bin/env node
// Full MySQL verification, run as `npm run verify:mysql` from the package directory.
//
// Builds the release (build/mysql.mjs) and Peggy-only (bench-results/peggy-build/mysql.mjs) bundles once.
// Then runs the check stages and prints one line per stage. Full logs go to
// bench-results/verify-<timestamp>/<stage>.log.
//
// Scheduling. Pool size is max(1, nproc-1) child processes. The timing-sensitive stages (mocha and
// timing-smoke) run alone: nothing else starts while one is waiting or running.
//
// Population coverage. Each population is swept once against the reference:
//   workload   gates compare: release vs the committed reference oracle (25,610 calls)
//   variants   gates semantics: release vs the reference build (115,990 variants)
//   fixtures   peggy-vs-release astify: release vs Peggy-only (3,603 statements)
//   fixtures   peggy-vs-release parse: release vs Peggy-only, parse() on the fixtures
//   workload   peggy-vs-release parse: release vs Peggy-only, parse() on the workload
//   edge       peggy-vs-release astify: release vs Peggy-only (10 cases)
// The Peggy-only bundle is the reference. `reference verify --grammar --peggy-bundle` checks that its
// hash equals the reference hash, and sweeps only when the hashes differ.
//
// Usage: node bench/verify.mjs [--release <build.mjs>]
// --release replaces the candidate in every stage that takes one (a mutant for failure tests).
// Exit code 1 when any stage fails. Every stage runs even after a failure.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFrozenIdentity } from './manifest.mjs';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RELEASE = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const PEGGY = path.join(PACKAGE_DIR, 'bench-results', 'peggy-build', 'mysql.mjs');
const CPUS = os.availableParallelism();
const POOL = Math.max(1, CPUS - 1);
const TAIL_LINES = 20;
const BUILD_STAGES = ['build-release', 'build-peggy'];

const rel = (file) => path.relative(PACKAGE_DIR, file);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const fmt = (n) => n.toLocaleString('en-US');

function parseArgs(argv) {
  // VERIFY_CANDIDATE_BUILD is read only here. It names the release under test for a failure proof.
  // The printed candidate path and sha256 show which build was checked.
  if (argv.length === 0 && process.env.VERIFY_CANDIDATE_BUILD) {
    return { release: path.resolve(process.env.VERIFY_CANDIDATE_BUILD) };
  }
  if (argv.length === 0) return { release: DEFAULT_RELEASE };
  if (argv.length === 2 && argv[0] === '--release') return { release: path.resolve(argv[1]) };
  throw new Error('usage: node bench/verify.mjs [--release <build.mjs>]');
}

// A stage runs `cmd args` after every stage named in `after` has finished.
function stageList(release, runDir, frozenId) {
  const R = release;
  const stage = (name, cmd, args, extra = {}) => ({ name, cmd, args, after: BUILD_STAGES, ...extra });
  const npm = (name, script, extra = {}) => stage(name, 'npm', ['run', script], extra);
  const difftest = (name, file, ...rest) => stage(name, 'node', ['--import', 'tsx', `difftest/${file}`, ...rest]);
  const withTypes = { after: [...BUILD_STAGES, 'types'] };
  return [
    stage('build-release', 'npm', ['run', 'build:mysql'], { after: [] }),
    stage('build-peggy', 'npm', ['run', 'build:mysql:peggy'], { after: [] }),
    npm('lint', 'lint'),
    npm('typecheck', 'typecheck:src'),
    npm('mocha', 'test:only', { exclusive: true }),
    npm('types', 'test:types:mysql'),
    stage('reference', 'node', ['bench/reference.mjs', 'verify', '--grammar', '--peggy-bundle', PEGGY]),
    stage('gates', 'node', ['bench/gates.mjs', '--candidate-build', R]),
    stage('peggy-vs-release', 'node', ['bench/peggy-vs-release.mjs', '--only', 'fixtures,edge,parse', '--release', R, '--peggy', PEGGY]),
    difftest('corrections-release', 'corrections.mts', R),
    difftest('corrections-peggy', 'corrections.mts', PEGGY),
    difftest('compare-selftest', 'compare-selftest.mts'),
    stage('difftest-a', 'node', ['bench/difftests.mjs', '--group', 'a', '--candidate', R]),
    stage('difftest-b', 'node', ['bench/difftests.mjs', '--group', 'b', '--candidate', R]),
    stage('difftest-refresh', 'node', ['bench/difftests.mjs', '--group', 'refresh', '--candidate', R], { after: [] }),
    stage('reference-quick-selftest', 'node', ['--import', 'tsx', 'difftest/reference-quick-selftest.mts'], { after: [] }),
    stage('verify-propagation','node', ['--import', 'tsx', 'difftest/verify-propagation.mts'], { after: [] }),
    stage('corpus-check', 'node', ['bench/corpus-check.mjs'], { after: [] }),
    stage('route-report', 'node', ['--import', 'tsx', 'bench/route-report.mts', '--build', R, '--out', path.join(runDir, 'route')]),
    stage('fixture-routes', 'node', ['--import', 'tsx', 'bench/fixture-routes.mts', '--build', R, '--out', path.join(runDir, 'fixture-route')], withTypes),
    stage('corpus-guards', 'node', ['--import', 'tsx', 'difftest/corpus-guards.mts'], withTypes),
    stage(
      'timing-smoke',
      'node',
      ['bench/mysql.mjs', '--worker', '--manifest-identity', frozenId, '--build', R, '--timed', '--warmup-passes', '2', '--samples', '3', '--passes-per-sample', '2'],
      {
        exclusive: true,
        check(stdout) {
          let json;
          try {
            json = JSON.parse(stdout);
          } catch (err) {
            return `stdout is not JSON (${err.message})`;
          }
          if (json.timed?.warmup?.length !== 2 || json.timed?.samples?.length !== 3) {
            return 'timed warmup and sample counts are not 2 and 3';
          }
          return null;
        },
      }
    ),
  ];
}

function runChild(cmd, args) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd: PACKAGE_DIR });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      stderr += `${err.message}\n`;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr, seconds: (Date.now() - started) / 1000 }));
  });
}

const displayArg = (a) => (path.isAbsolute(a) ? rel(a) : a);

async function runStage(stage, runDir) {
  const child = await runChild(stage.cmd, stage.args);
  const display = [stage.cmd, ...stage.args].map(displayArg).join(' ');
  const logPath = path.join(runDir, `${stage.name}.log`);
  writeFileSync(logPath, `$ ${display}\nexit ${child.code}\n\n--- stdout ---\n${child.stdout}\n--- stderr ---\n${child.stderr}`);
  let problem = child.code === 0 ? null : `exit ${child.code}`;
  if (problem === null && stage.check) problem = stage.check(child.stdout);
  return { name: stage.name, passed: problem === null, problem, seconds: child.seconds, log: rel(logPath), rerun: display };
}

function printResult(result, runDir) {
  const line = `${result.name.padEnd(20)}${result.seconds.toFixed(1).padStart(7)} s  ${result.passed ? 'PASS' : 'FAIL'}`;
  if (result.passed) {
    console.log(line);
    return;
  }
  console.log(`${line}: ${result.problem}`);
  if (result.log === '') return;
  const tail = readFileSync(path.join(runDir, `${result.name}.log`), 'utf8').trimEnd().split('\n').slice(-TAIL_LINES);
  console.log(`  --- last ${TAIL_LINES} lines of ${result.log} ---`);
  for (const text of tail) console.log(`  ${text}`);
  console.log(`  rerun: ${result.rerun}`);
}

// Starts each stage once its dependencies are done, with at most POOL children running.
// An exclusive stage starts only when nothing else runs. While one is ready but waiting, no other
// stage starts, so it cannot be starved. A stage whose dependency failed is reported without running.
async function runAll(stages, runDir) {
  const results = new Map();
  const pending = [...stages];
  const running = new Set();
  let exclusiveActive = false;
  const ready = (stage) => stage.after.every((name) => results.has(name));
  const start = (stage) => {
    const failedDep = stage.after.find((name) => !results.get(name).passed);
    const job = (failedDep === undefined ? runStage(stage, runDir) : Promise.resolve(skipped(stage, failedDep))).then(
      (result) => {
        results.set(stage.name, result);
        running.delete(job);
        if (stage.exclusive) exclusiveActive = false;
        printResult(result, runDir);
      }
    );
    running.add(job);
  };
  while (pending.length > 0 || running.size > 0) {
    if (!exclusiveActive) {
      const exIdx = pending.findIndex((stage) => stage.exclusive && ready(stage));
      if (exIdx >= 0) {
        if (running.size === 0) {
          const [stage] = pending.splice(exIdx, 1);
          exclusiveActive = true;
          start(stage);
        }
      } else {
        for (let i = 0; i < pending.length && running.size < POOL; ) {
          if (!ready(pending[i])) {
            i += 1;
            continue;
          }
          start(pending.splice(i, 1)[0]);
        }
      }
    }
    if (running.size > 0) await Promise.race(running);
  }
  return results;
}

function skipped(stage, failedDep) {
  return { name: stage.name, passed: false, problem: `skipped, ${failedDep} failed`, seconds: 0, log: '', rerun: '' };
}

function readOr(file, re) {
  try {
    const match = re.exec(readFileSync(file, 'utf8'));
    return match ? match[1] : 'n/a';
  } catch {
    return 'n/a';
  }
}

function variantCount(gatesLog) {
  const runDir = readOr(gatesLog, /summary (\S+)\/summary\.json/);
  if (runDir === 'n/a') return 'n/a';
  try {
    const semantics = JSON.parse(readFileSync(path.join(PACKAGE_DIR, runDir, 'semantics.json'), 'utf8'));
    return fmt(semantics.counts.variants);
  } catch {
    return 'n/a';
  }
}

async function main() {
  const started = Date.now();
  const { release } = parseArgs(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.join(PACKAGE_DIR, 'bench-results', `verify-${stamp}`);
  mkdirSync(runDir, { recursive: true });
  const frozenId = readFrozenIdentity().identitySha256;
  console.log(`verify:mysql  logs ${rel(runDir)}`);
  console.log(`candidate     ${rel(release)}`);
  console.log(`cpus ${CPUS}, pool ${POOL}, timing-sensitive stages run alone`);

  const results = await runAll(stageList(release, runDir, frozenId), runDir);
  const wall = (Date.now() - started) / 1000;
  const passed = [...results.values()].every((r) => r.passed);
  const failed = [...results.values()].filter((r) => !r.passed).map((r) => r.name);

  const refLog = path.join(runDir, 'reference.log');
  const gatesLog = path.join(runDir, 'gates.log');
  const peggyLog = path.join(runDir, 'peggy-vs-release.log');
  console.log('');
  console.log(`${'stage'.padEnd(20)}${'seconds'.padStart(9)}  result`);
  for (const stage of stageList(release, runDir, frozenId)) {
    const r = results.get(stage.name);
    console.log(`${stage.name.padEnd(20)}${r.seconds.toFixed(1).padStart(9)}  ${r.passed ? 'PASS' : 'FAIL'}`);
  }
  console.log('');
  console.log(`release build sha256         ${sha256(release)}`);
  console.log(`peggy-only bundle sha256     ${sha256(PEGGY)}`);
  console.log(`reference bundle sha256      ${readOr(refLog, /bundle sha256\s+(\w+)/)}`);
  console.log(`reference manifest identity  ${readOr(refLog, /manifest identity\s+(\w+)/)}`);
  console.log(
    `counts                       workload ${readOr(refLog, /cases ([\d,]+),/)}, variants ${variantCount(gatesLog)}, ` +
      `fixtures ${readOr(peggyLog, /^fixtures \(astify\)\s+([\d,]+)/m)}, edge ${readOr(peggyLog, /^edge \(astify\)\s+([\d,]+)/m)}`
  );
  console.log(`verification wall time       ${wall.toFixed(1)} s`);
  console.log(passed ? 'ALL PASS' : `FAILED: ${failed.join(', ')}`);
  process.exitCode = passed ? 0 : 1;
}

await main();
