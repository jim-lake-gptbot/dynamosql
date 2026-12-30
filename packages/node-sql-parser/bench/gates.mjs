// Correctness gates for the MySQL parser (untimed). Run with `node bench/gates.mjs` or `npm run bench:gates`.
//
// Stages run in parallel from the package root:
//   compare         node bench/mysql.mjs --compare             candidate oracle vs committed reference oracle
//   semantics       bench/investigation/task15-semantics.mjs   candidate build vs committed reference build,
//                                                              strict raw equality, count == EXPECTED_VARIANTS
//   edge-candidate  node bench/mysql.mjs --edge-cases          candidate build
//
// Each stage's full output is written to bench-results/run-<timestamp>/<stage>.log. On success a stage
// prints one line (name, seconds). On failure the stage prints the last 20 lines of its log.
// Exits 1 if any stage fails.
// Options: --candidate-build <mjs> is passed to every stage (default build/mysql.mjs).

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Must match bench/investigation/task15-semantics.mjs: variants of the frozen manifest (24,941
// distinct → 124,705 cases), derived from the variant rules, not from candidate results.
const EXPECTED_VARIANTS = 124705;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const RUN_DIR = path.join(PACKAGE_DIR, 'bench-results', `run-${stamp}`);
const TAIL_LINES = 20;

const candArgIndex = process.argv.indexOf('--candidate-build');
if (candArgIndex !== -1 && !process.argv[candArgIndex + 1]) {
  console.error('--candidate-build requires a value');
  process.exit(1);
}
const candidateBuild = candArgIndex === -1
  ? path.join(PACKAGE_DIR, 'build', 'mysql.mjs')
  : path.resolve(process.argv[candArgIndex + 1]);
const candidateArgs = ['--candidate-build', candidateBuild];

// Runs one child process. Resolves with exit code, output, and timing. Never rejects.
function runChild(args) {
  return new Promise((resolve) => {
    const startedAt = new Date();
    const child = spawn(process.execPath, args, { cwd: PACKAGE_DIR });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => { stderr += `${err.message}\n`; });
    child.on('close', (code) => {
      const endedAt = new Date();
      resolve({ args, exit: code, stdout, stderr, startedAt, endedAt, seconds: (endedAt - startedAt) / 1000 });
    });
  });
}

const stageDefs = {
  compare: {
    args: ['bench/mysql.mjs', '--compare', ...candidateArgs, '--candidate-out', path.join(RUN_DIR, 'oracle-candidate.jsonl')],
    check(child) {
      let report;
      try {
        report = JSON.parse(child.stdout);
      } catch (err) {
        return `stdout is not JSON (${err.message})`;
      }
      if (report.passed !== true) return 'report passed is not true';
      return null;
    },
  },
  semantics: {
    args: ['bench/investigation/task15-semantics.mjs', '--build', candidateBuild, '--out', path.join(RUN_DIR, 'semantics.json')],
    check() {
      let report;
      try {
        report = JSON.parse(readFileSync(path.join(RUN_DIR, 'semantics.json'), 'utf8'));
      } catch (err) {
        return `report unreadable (${err.message})`;
      }
      const { identical, variants } = report.counts;
      if (identical !== EXPECTED_VARIANTS || variants !== EXPECTED_VARIANTS) {
        return `identical ${identical}, variants ${variants}; expected ${EXPECTED_VARIANTS} each`;
      }
      return null;
    },
  },
  'edge-candidate': {
    args: ['bench/mysql.mjs', '--edge-cases', ...candidateArgs, '--out', path.join(RUN_DIR, 'edge-cases-candidate.json')],
    check() {
      let report;
      try {
        report = JSON.parse(readFileSync(path.join(RUN_DIR, 'edge-cases-candidate.json'), 'utf8'));
      } catch (err) {
        return `report unreadable (${err.message})`;
      }
      const problems = [];
      if (report.counts.expectMismatches !== 0) problems.push(`expectMismatches ${report.counts.expectMismatches}`);
      if (report.counts.reusedVsFreshDiffering !== 0) problems.push(`reusedVsFreshDiffering ${report.counts.reusedVsFreshDiffering}`);
      if (report.sharedState?.passed !== true) problems.push('sharedState.passed is not true');
      return problems.length > 0 ? problems.join('; ') : null;
    },
  },
};

async function runStage(name, def) {
  const child = await runChild(def.args);
  const logPath = path.join(RUN_DIR, `${name}.log`);
  writeFileSync(logPath, `$ node ${def.args.join(' ')}\nexit ${child.exit}\n\n--- stdout ---\n${child.stdout}\n--- stderr ---\n${child.stderr}`);
  const problem = child.exit !== 0 ? `exit ${child.exit}` : def.check(child);
  const result = {
    name,
    passed: problem === null,
    problem,
    seconds: child.seconds,
    startedAt: child.startedAt.toISOString(),
    endedAt: child.endedAt.toISOString(),
    log: path.relative(PACKAGE_DIR, logPath),
  };
  if (result.passed) {
    console.log(`${name} PASS ${child.seconds.toFixed(1)}s`);
  } else {
    const tail = `${child.stdout}${child.stderr}`.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
    console.log(`${name} FAIL ${child.seconds.toFixed(1)}s: ${problem}`);
    console.log(`--- last ${TAIL_LINES} lines of ${result.log} ---`);
    console.log(tail);
  }
  return result;
}

mkdirSync(RUN_DIR, { recursive: true });
const startedAt = new Date();
const results = await Promise.all(Object.entries(stageDefs).map(([name, def]) => runStage(name, def)));
const endedAt = new Date();
const passed = results.every((r) => r.passed);
const summary = {
  schema: 'node-sql-parser-gates/v2',
  passed,
  candidate: path.relative(PACKAGE_DIR, candidateBuild),
  wallSeconds: (endedAt - startedAt) / 1000,
  stages: results,
  runDir: path.relative(PACKAGE_DIR, RUN_DIR),
};
writeFileSync(path.join(RUN_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(`${passed ? 'ALL PASS' : 'FAILED'} wall ${summary.wallSeconds.toFixed(1)}s, summary ${summary.runDir}/summary.json`);
process.exitCode = passed ? 0 : 1;
