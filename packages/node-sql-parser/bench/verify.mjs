#!/usr/bin/env node
// MySQL verification, run from the package directory. Three levels:
//
//   quick       npm run test:mysql:quick. Freshness check (bench/ensure-build.mjs) and the quick checks
//               in difftest/quick.mts. Target about 1.5 s warm. Does not run the verify runner's stages.
//   standard    npm run verify:mysql (default). Builds the release and Peggy-only bundles once, then runs
//               lint, types, mocha, reference integrity, workload compare, edge cases, Peggy comparison,
//               guard audit, focused regressions and the cheap controls. Excludes the 124,705-variant
//               semantics sweep, difftest groups a and b, difftest refresh, route reports and timing-smoke.
//   exhaustive  npm run verify:mysql:exhaustive. The standard stages once, with the guard audit extended
//               to the Peggy-only bundle, plus everything standard leaves out and the failure controls.
//
// Builds the release (build/mysql.mjs) and Peggy-only (bench-results/peggy-build/mysql.mjs) bundles once
// per run. Each stage prints one line. Full logs go to bench-results/verify-<timestamp>/<stage>.log.
//
// Scheduling. Pool size is max(1, nproc-1) child processes. The timing-sensitive stages (mocha and
// timing-smoke) run alone: nothing else starts while one is waiting or running.
//
// Population coverage (standard and exhaustive). Each population is swept against the reference:
//   workload   workload-compare: release vs the committed reference oracle (25,610 calls)
//   variants   semantics (exhaustive only): release vs the reference build (124,705 variants)
//   fixtures   peggy-vs-release astify: release vs Peggy-only (3,603 statements)
//   fixtures   peggy-vs-release parse: release vs Peggy-only, parse() on the fixtures
//   workload   peggy-vs-release parse: release vs Peggy-only, parse() on the workload
//   edge       peggy-vs-release astify: release vs Peggy-only (10 cases)
//   edge       edge-candidate: release edge-case run
// The Peggy-only bundle is the reference. `reference verify --grammar --peggy-bundle` checks that its
// hash equals the reference hash, and sweeps only when the hashes differ.
//
// Usage: node bench/verify.mjs [--level quick|standard|exhaustive] [--release <build.mjs>] [--plan]
// --level defaults to standard. --plan prints the stage graph for the chosen level and exits.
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
const LEVELS = ['quick', 'standard', 'exhaustive'];
// Suites that the standard level runs by name. Each one is a release-kind difftest.
const REGRESSIONS = [
  'update-join',
  'collate',
  'union-subquery',
  'dml-subquery',
  'windows-functions',
  'nested-lists',
  'fast-hits',
  'set-and-types',
  'join-group-alias',
  'substring-collate',
];
const COVERAGE = {
  quick: 'quick checks in difftest/quick.mts (reference --quick, corrections, compare-selftest, astify-meta, peggy-recover, nested-lists, fast-hits, guard-cases)',
  standard:
    'lint, typecheck, mocha, types, both-builds types, reference grammar and Peggy hash, workload compare (25,610 calls), ' +
    'edge cases, peggy-vs-release fixtures/edge/parse, guard cases, guard audit (b1..b24), guard audit selftest, ' +
    'corrections, compare selftest, focused regressions, candidate control. Excludes the 124,705-variant semantics sweep, ' +
    'difftest groups a and b, difftest refresh, route and fixture reports, corpus checks and timing-smoke',
  exhaustive:
    'everything in standard, with the guard audit also run against the Peggy-only bundle (--peggy), plus the 124,705-variant semantics sweep, ' +
    'difftest groups a and b in full, difftest refresh, route and fixture reports, failure controls (reference-quick-selftest, ' +
    'verify-propagation, corpus-check, corpus-guards) and timing-smoke',
};

const rel = (file) => path.relative(PACKAGE_DIR, file);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const fmt = (n) => n.toLocaleString('en-US');

function parseArgs(argv) {
  // VERIFY_CANDIDATE_BUILD is read only here. It names the release under test for a failure proof.
  // The printed candidate path and sha256 show which build was checked.
  const usage = 'usage: node bench/verify.mjs [--level quick|standard|exhaustive] [--release <build.mjs>] [--plan]';
  let level = 'standard';
  let release = null;
  let plan = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--plan') plan = true;
    else if (arg === '--level') {
      level = argv[i + 1];
      i += 1;
    } else if (arg === '--release') {
      release = path.resolve(argv[i + 1] ?? '');
      i += 1;
    } else throw new Error(usage);
  }
  if (!LEVELS.includes(level)) throw new Error(`--level must be one of ${LEVELS.join(', ')}, got ${level}`);
  if (release === null) {
    release = process.env.VERIFY_CANDIDATE_BUILD ? path.resolve(process.env.VERIFY_CANDIDATE_BUILD) : DEFAULT_RELEASE;
  }
  return { level, release, plan };
}

// A stage runs `cmd args` after every stage named in `after` has finished. `after` is explicit on
// every stage. checkDependencies() enforces that a stage which reads the release or the Peggy bundle
// names its build stage.
function stageList(level, release, runDir, frozenId) {
  const R = release;
  const RELEASE = ['build-release'];
  const PEGGY_BUILD = ['build-peggy'];
  const stage = (name, cmd, args, extra = {}) => ({ name, cmd, args, after: [], ...extra });
  const npm = (name, script, extra = {}) => stage(name, 'npm', ['run', script], extra);
  const difftest = (name, file, bundle, extra) => stage(name, 'node', ['--import', 'tsx', `difftest/${file}`, bundle], extra);

  if (level === 'quick') {
    // test:mysql:quick runs its own freshness check, so it does not wait for build-release.
    return [npm('quick', 'test:mysql:quick')];
  }

  const standard = [
    stage('build-release', 'npm', ['run', 'build:mysql']),
    stage('build-peggy', 'npm', ['run', 'build:mysql:peggy']),
    npm('lint', 'lint'),
    npm('typecheck', 'typecheck:src'),
    npm('mocha', 'test:only', { exclusive: true }),
    npm('types', 'test:types:mysql', { after: RELEASE }),
    npm('both-builds', 'test:types:mysql:both-builds', { after: [...RELEASE, ...PEGGY_BUILD, 'types'] }),
    stage('reference', 'node', ['bench/reference.mjs', 'verify', '--grammar', '--peggy-bundle', PEGGY], { after: PEGGY_BUILD }),
    stage(
      'workload-compare',
      'node',
      ['bench/mysql.mjs', '--compare', '--candidate-build', R, '--candidate-out', path.join(runDir, 'oracle-candidate.jsonl')],
      { after: RELEASE }
    ),
    stage(
      'edge-candidate',
      'node',
      ['bench/mysql.mjs', '--edge-cases', '--candidate-build', R, '--out', path.join(runDir, 'edge-cases-candidate.json')],
      { after: RELEASE }
    ),
    stage(
      'peggy-vs-release',
      'node',
      ['bench/peggy-vs-release.mjs', '--only', 'fixtures,edge,parse', '--release', R, '--peggy', PEGGY],
      { after: [...RELEASE, ...PEGGY_BUILD] }
    ),
    stage('guard-cases', 'node', ['--import', 'tsx', 'difftest/quick-guard-cases.mts'], { after: RELEASE }),
    npm('guard-audit', 'audit:guards:mysql', { after: RELEASE }),
    stage('guard-audit-selftest', 'node', ['--import', 'tsx', 'difftest/guard-audit-selftest.mts'], { after: RELEASE }),
    difftest('corrections-release', 'corrections.mts', R, { after: RELEASE }),
    difftest('corrections-peggy', 'corrections.mts', PEGGY, { after: PEGGY_BUILD }),
    stage('compare-selftest', 'node', ['--import', 'tsx', 'difftest/compare-selftest.mts']),
    stage('regressions', 'node', ['bench/difftests.mjs', '--only', REGRESSIONS.join(','), '--candidate', R], { after: RELEASE }),
    stage('candidate-control', 'node', ['bench/candidate-control.mjs']),
  ];
  if (level === 'standard') return standard;

  // Exhaustive: the standard stages run once. Only the guard audit changes, to add the Peggy-only bundle.
  // Exhaustive runs difftest-b, which already covers every REGRESSIONS suite once with the same
  // candidate (verified: all 10 names are group-b entries), so the focused regressions stage is
  // dropped here. Identical suites never run twice; distinct builds and negative controls stay.
  const extended = standard
    .filter((s) => s.name !== 'regressions')
    .map((s) =>
      s.name === 'guard-audit'
        ? stage('guard-audit', 'npm', ['run', 'audit:guards:mysql', '--', '--peggy'], { after: [...RELEASE, ...PEGGY_BUILD] })
        : s
    );
  return [
    ...extended,
    stage('semantics', 'node', ['bench/investigation/task15-semantics.mjs', '--build', R, '--out', path.join(runDir, 'semantics.json')], {
      after: RELEASE,
    }),
    stage('difftest-a', 'node', ['bench/difftests.mjs', '--group', 'a', '--candidate', R], { after: RELEASE }),
    stage('difftest-b', 'node', ['bench/difftests.mjs', '--group', 'b', '--candidate', R], { after: RELEASE }),
    stage('difftest-refresh', 'node', ['bench/difftests.mjs', '--group', 'refresh', '--candidate', R], { after: RELEASE }),
    stage('combinations-full', 'node', ['--import', 'tsx', 'difftest/combinations.mts', '--full', '--out', path.join(runDir, 'combinations')], { after: RELEASE }),
    stage('route-report', 'node', ['--import', 'tsx', 'bench/route-report.mts', '--build', R, '--out', path.join(runDir, 'route')], {
      after: RELEASE,
    }),
    stage('fixture-routes', 'node', ['--import', 'tsx', 'bench/fixture-routes.mts', '--build', R, '--out', path.join(runDir, 'fixture-route')], {
      after: [...RELEASE, 'types'],
    }),
    stage('corpus-guards', 'node', ['--import', 'tsx', 'difftest/corpus-guards.mts'], { after: [...RELEASE, ...PEGGY_BUILD, 'types'] }),
    stage('reference-quick-selftest', 'node', ['--import', 'tsx', 'difftest/reference-quick-selftest.mts']),
    stage('verify-propagation', 'node', ['--import', 'tsx', 'difftest/verify-propagation.mts']),
    stage('corpus-check', 'node', ['bench/corpus-check.mjs']),
    stage(
      'timing-smoke',
      'node',
      ['bench/mysql.mjs', '--worker', '--manifest-identity', frozenId, '--build', R, '--timed', '--warmup-passes', '2', '--samples', '3', '--passes-per-sample', '2'],
      {
        after: RELEASE,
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
  const line = `${result.name.padEnd(24)}${result.seconds.toFixed(1).padStart(7)} s  ${result.passed ? 'PASS' : 'FAIL'}`;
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

function variantCount(runDir) {
  try {
    const semantics = JSON.parse(readFileSync(path.join(runDir, 'semantics.json'), 'utf8'));
    return fmt(semantics.counts.variants);
  } catch {
    return 'n/a';
  }
}

// Every stage that passes the release bundle must wait for build-release, and every stage that passes
// the Peggy-only bundle must wait for build-peggy. Returns one message per violation.
function checkDependencies(stages, release) {
  const problems = [];
  const names = new Set(stages.map((s) => s.name));
  for (const stage of stages) {
    for (const dep of stage.after) {
      if (!names.has(dep)) problems.push(`${stage.name}: unknown dependency ${dep}`);
    }
    const needs = [];
    if (stage.args.includes(release)) needs.push('build-release');
    if (stage.args.includes(PEGGY)) needs.push('build-peggy');
    for (const need of needs) {
      if (!stage.after.includes(need)) problems.push(`${stage.name}: reads a bundle built by ${need} but does not wait for it`);
    }
  }
  return problems;
}

// Prints the dependency graph, one stage per line with its predecessors.
function printPlan(stages) {
  for (const stage of stages) {
    const after = stage.after.length === 0 ? '(none)' : stage.after.join(', ');
    const flags = stage.exclusive ? ' [exclusive]' : '';
    console.log(`${stage.name.padEnd(24)} after: ${after}${flags}`);
  }
}

async function main() {
  const started = Date.now();
  const { level, release, plan } = parseArgs(process.argv.slice(2));
  // Child stages read the candidate from the environment (bench/select.mjs), so --release reaches them too.
  process.env.VERIFY_CANDIDATE_BUILD = release;
  const frozenId = readFrozenIdentity().identitySha256;
  const planStages = stageList(level, release, path.join(PACKAGE_DIR, 'bench-results', 'verify-plan'), frozenId);
  const problems = checkDependencies(planStages, release);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`dependency error: ${problem}`);
    process.exitCode = 1;
    return;
  }
  if (plan) {
    console.log(`level ${level}, ${planStages.length} stages`);
    printPlan(planStages);
    console.log('dependency check passed');
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.join(PACKAGE_DIR, 'bench-results', `verify-${stamp}`);
  mkdirSync(runDir, { recursive: true });
  const stages = stageList(level, release, runDir, frozenId);
  console.log(`verify:mysql  level ${level}  logs ${rel(runDir)}`);
  console.log(`candidate     ${rel(release)}`);
  console.log(`cpus ${CPUS}, pool ${POOL}, timing-sensitive stages run alone`);

  const results = await runAll(stages, runDir);
  const wall = (Date.now() - started) / 1000;
  const passed = [...results.values()].every((r) => r.passed);
  const failed = [...results.values()].filter((r) => !r.passed).map((r) => r.name);

  console.log('');
  console.log(`${'stage'.padEnd(24)}${'seconds'.padStart(9)}  result`);
  for (const stage of stages) {
    const r = results.get(stage.name);
    console.log(`${stage.name.padEnd(24)}${r.seconds.toFixed(1).padStart(9)}  ${r.passed ? 'PASS' : 'FAIL'}`);
  }
  console.log('');
  if (level === 'quick') {
    console.log(`candidate build sha256       ${sha256(release)}`);
  } else {
    const refLog = path.join(runDir, 'reference.log');
    const peggyLog = path.join(runDir, 'peggy-vs-release.log');
    console.log(`release build sha256         ${sha256(release)}`);
    console.log(`peggy-only bundle sha256     ${sha256(PEGGY)}`);
    console.log(`reference bundle sha256      ${readOr(refLog, /bundle sha256\s+(\w+)/)}`);
    console.log(`reference manifest identity  ${readOr(refLog, /manifest identity\s+(\w+)/)}`);
    console.log(
      `counts                       workload ${readOr(refLog, /cases ([\d,]+),/)}, variants ${
        level === 'exhaustive' ? variantCount(runDir) : 'not run at standard'
      }, fixtures ${readOr(peggyLog, /^fixtures \(astify\)\s+([\d,]+)/m)}, edge ${readOr(peggyLog, /^edge \(astify\)\s+([\d,]+)/m)}`
    );
  }
  console.log(`level                        ${level}, ${stages.length} stages`);
  console.log(`coverage                     ${COVERAGE[level]}`);
  console.log(`verification wall time       ${wall.toFixed(1)} s`);
  console.log(passed ? 'ALL PASS' : `FAILED: ${failed.join(', ')}`);
  process.exitCode = passed ? 0 : 1;
}

await main();
