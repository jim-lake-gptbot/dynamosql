// Correctness gates for the MySQL parser (untimed). Run with `npm run bench:gates`.
//
// Runs, in order, from the package root:
//   1. bench/mysql.mjs --compare        candidate oracle vs committed baseline oracle
//   2. bench/investigation/task15-semantics.mjs  candidate build vs committed baseline build
//      on every distinct corpus string and its variants; requires counts.identical ==
//      counts.variants == EXPECTED_VARIANTS.
//   3. bench/mysql.mjs --edge-cases               candidate build
//   4. bench/mysql.mjs --edge-cases --baseline    committed baseline build
//      Requires expectMismatches 0, reusedVsFreshDiffering 0 and sharedState.passed in both,
//      and identical cases[].outcome by id between candidate and baseline.
//
// Every step's output is written under bench-results/run-<timestamp>/. Exits 1 on any failure.
// Options: --candidate-build <mjs> is passed through to the candidate steps (default build/mysql.mjs).

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkCorrections, loadApprovals, projectedOutcomeDiffers } from './checked-corrections.mts';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_VARIANTS = 115990;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const RUN_DIR = path.join(PACKAGE_DIR, 'bench-results', `run-${stamp}`);

// --checked: the compare step and semantic sweep accept pinned corrections from
// bench/approved-corrections.json. Strict mode (no flag) is unchanged.
const CHECKED = process.argv.includes('--checked');
const candArgIndex = process.argv.indexOf('--candidate-build');
const candidateArgs = candArgIndex === -1 ? [] : ['--candidate-build', process.argv[candArgIndex + 1]];
if (candArgIndex !== -1 && !process.argv[candArgIndex + 1]) {
  console.error('--candidate-build requires a value');
  process.exit(1);
}

const failures = [];
const steps = {};

function run(name, args) {
  const child = spawnSync(process.execPath, args, { cwd: PACKAGE_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const logPath = path.join(RUN_DIR, `${name}.log`);
  writeFileSync(logPath, `$ node ${args.join(' ')}\nexit ${child.status}\n\n--- stdout ---\n${child.stdout}\n--- stderr ---\n${child.stderr}`);
  steps[name] = { exit: child.status, log: path.relative(PACKAGE_DIR, logPath) };
  if (child.status !== 0) failures.push(`${name}: exit ${child.status}`);
  return child.stdout;
}

function parseJson(name, text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    failures.push(`${name}: stdout is not JSON (${err.message})`);
    return null;
  }
}

mkdirSync(RUN_DIR, { recursive: true });

// 1. Compare.
const compareOut = run('compare', ['bench/mysql.mjs', '--compare', ...(CHECKED ? ['--checked'] : []), ...candidateArgs, '--candidate-out', path.join(RUN_DIR, 'oracle-candidate.jsonl')]);
const compare = parseJson('compare', compareOut);
if (compare) {
  if (CHECKED) {
    if (compare.checked?.passed !== true) failures.push('compare: checked report passed is not true');
    steps.compare.checked = compare.checked;
  } else if (compare.passed !== true) {
    failures.push('compare: report passed is not true');
  }
  steps.compare.outcomes = { baseline: compare.baseline.outcomes, candidate: compare.candidate.outcomes, differingIds: compare.comparison.differingIds };
}

// 2. Semantics.
const semOut = path.join(RUN_DIR, 'semantics.json');
const semObsOut = path.join(RUN_DIR, 'semantics-observations.json');
const semArgs = ['bench/investigation/task15-semantics.mjs', '--build', candidateArgs[1] ?? path.join(PACKAGE_DIR, 'build', 'mysql.mjs'), '--out', semOut, ...(CHECKED ? ['--observations', semObsOut] : [])];
run('semantics', semArgs);
try {
  const sem = JSON.parse(readFileSync(semOut, 'utf8'));
  const { identical, variants } = sem.counts;
  steps.semantics = { ...steps.semantics, identical, variants };
  if (CHECKED) {
    const obs = JSON.parse(readFileSync(semObsOut, 'utf8')).observations;
    // Projection removes the wrapper list keys from the reference side. Observations that differ
    // only by those keys are counted, not pinned. Raw observation count stays the accounting base.
    const remaining = obs.filter((o) => projectedOutcomeDiffers(o.baseline, o.candidate));
    const check = checkCorrections('variant', remaining, loadApprovals().filter((pin) => pin.scope === 'variant'));
    const accounted = identical + obs.length === variants && variants === EXPECTED_VARIANTS;
    steps.semantics.checked = { raw: obs.length, explainedByProjection: obs.length - remaining.length, approved: check.approved, unexplained: check.unexplained, unexplainedKeys: check.unexplainedKeys, staleKeys: check.staleKeys, duplicateKeys: check.duplicateKeys, orderMismatch: check.orderMismatch, accounted };
    if (!check.passed || !accounted) failures.push(`semantics checked: unexplained ${check.unexplained}, stale ${check.staleKeys.length}, accounted ${accounted}`);
  } else if (identical !== EXPECTED_VARIANTS || variants !== EXPECTED_VARIANTS) {
    failures.push(`semantics: identical ${identical}, variants ${variants}; expected ${EXPECTED_VARIANTS} each`);
  }
} catch (err) {
  failures.push(`semantics: report unreadable (${err.message})`);
}

// 3 and 4. Edge cases, candidate then baseline. Each writes its own JSON into RUN_DIR.
const edgeCandOut = path.join(RUN_DIR, 'edge-cases-candidate.json');
const edgeBaseOut = path.join(RUN_DIR, 'edge-cases-baseline.json');
run('edge-candidate', ['bench/mysql.mjs', '--edge-cases', ...candidateArgs, '--out', edgeCandOut]);
run('edge-baseline', ['bench/mysql.mjs', '--edge-cases', '--baseline', '--out', edgeBaseOut]);

const edgeRows = {};
for (const [name, file] of [['edge-candidate', edgeCandOut], ['edge-baseline', edgeBaseOut]]) {
  let report;
  try {
    report = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    failures.push(`${name}: report unreadable (${err.message})`);
    continue;
  }
  edgeRows[name] = report;
  const problems = [];
  if (report.counts.expectMismatches !== 0) problems.push(`expectMismatches ${report.counts.expectMismatches}`);
  if (report.counts.reusedVsFreshDiffering !== 0) problems.push(`reusedVsFreshDiffering ${report.counts.reusedVsFreshDiffering}`);
  if (report.sharedState?.passed !== true) problems.push('sharedState.passed is not true');
  if (problems.length > 0) failures.push(`${name}: ${problems.join('; ')}`);
  steps[name] = { ...steps[name], counts: report.counts, sharedStatePassed: report.sharedState?.passed ?? null };
}

if (edgeRows['edge-candidate'] && edgeRows['edge-baseline']) {
  const byId = (report) => new Map(report.cases.map((c) => [c.id, JSON.stringify(c.outcome)]));
  const cand = byId(edgeRows['edge-candidate']);
  const base = byId(edgeRows['edge-baseline']);
  const ids = new Set([...cand.keys(), ...base.keys()]);
  const differing = [...ids].filter((id) => cand.get(id) !== base.get(id) || cand.get(id) === undefined);
  steps.edgeOutcomes = { cases: ids.size, differing };
  if (differing.length > 0) failures.push(`edge cases: outcome differs by id: ${differing.join(', ')}`);
}

const summary = {
  schema: CHECKED ? 'node-sql-parser-gates-checked/v1' : 'node-sql-parser-gates/v1',
  mode: CHECKED ? 'checked' : 'strict',
  passed: failures.length === 0,
  failures,
  steps,
  runDir: path.relative(PACKAGE_DIR, RUN_DIR),
};
writeFileSync(path.join(RUN_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
process.exitCode = summary.passed ? 0 : 1;
