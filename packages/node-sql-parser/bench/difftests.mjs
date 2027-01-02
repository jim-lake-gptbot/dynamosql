#!/usr/bin/env node
// Runs the retained difftest scripts, one node process each, and attributes every failure to its script.
//
// Groups. "a" and "b" hold the scripts from the former difftest:a and difftest:b chains, in the same
// order. "refresh" holds difftest/reference-refresh.mts (about 2 minutes). Full verification runs it
// as its own stage. Quick use leaves it out.
//
// Kinds, by what the script checks the candidate against:
//   release  the candidate build (build/mysql.mjs, or --candidate). The candidate applies.
//   source   a fresh esbuild bundle of src/mysql-fast.ts. The candidate does not apply.
//   self     no candidate. The script checks its own inputs.
//
// Usage (from the package directory):
//   node bench/difftests.mjs --group a [--group b] [--group refresh] [--candidate <build.mjs>]
//   node bench/difftests.mjs --only <name>[,<name>...] [--candidate <build.mjs>]
//   node bench/difftests.mjs --list
// --candidate sets DIFFTEST_CANDIDATE, which difftest/build-candidate.mts reads, and replaces the
// build/mysql.mjs argument of window-refs. Exit 1 when any selected script fails. Each failure prints
// its exit code and a rerun command. --inject-fail adds one script that exits 3, for the propagation
// self-test in difftest/verify-propagation.mts.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CANDIDATE = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const TIMES_PATH = path.join(PACKAGE_DIR, 'bench-results', 'difftest-times.txt');
const LOG_DIR = path.join(PACKAGE_DIR, 'bench-results', 'difftest-logs');
// Two CPUs on the reference machine. Each script is single-process, so two run side by side.
const JOBS = 2;
const RELEASE_ARG = 'build/mysql.mjs';
const GROUPS = ['a', 'b', 'refresh'];
const KIND_TEXT = {
  release: 'compares the candidate build',
  source: 'checks the src/ fast path, candidate not used',
  self: 'no candidate, checks its own inputs',
};
const INJECTED = {
  group: 'self-test',
  name: 'injected-fail',
  kind: 'self',
  args: ['-e', 'console.error("injected failure for the propagation self-test"); process.exit(3)'],
};

// Scripts in run order. Args follow the node executable. `node bench/difftests.mjs --list` prints them.
const ENTRIES = [
  { group: "a", name: "slice1", kind: "source", args: ["--import", "tsx", "difftest/slice1.mts"] },
  { group: "a", name: "b1", kind: "source", args: ["--import", "tsx", "difftest/b1.mts"] },
  { group: "a", name: "b2", kind: "release", args: ["--import", "tsx", "difftest/b2.mts"] },
  { group: "a", name: "b3", kind: "release", args: ["--import", "tsx", "difftest/b3.mts"] },
  { group: "a", name: "b4", kind: "release", args: ["--import", "tsx", "difftest/b4.mts"] },
  { group: "a", name: "b5", kind: "release", args: ["--import", "tsx", "difftest/b5.mts"] },
  { group: "a", name: "b6", kind: "release", args: ["--import", "tsx", "difftest/b6.mts"] },
  { group: "a", name: "b7", kind: "release", args: ["--import", "tsx", "difftest/b7.mts"] },
  { group: "a", name: "b8", kind: "release", args: ["--import", "tsx", "difftest/b8.mts"] },
  { group: "a", name: "b9", kind: "release", args: ["--import", "tsx", "difftest/b9.mts"] },
  { group: "a", name: "b10", kind: "release", args: ["--import", "tsx", "difftest/b10.mts"] },
  { group: "a", name: "b11", kind: "release", args: ["--import", "tsx", "difftest/b11.mts"] },
  { group: "a", name: "b12", kind: "release", args: ["--import", "tsx", "difftest/b12.mts"] },
  { group: "a", name: "b13", kind: "release", args: ["--import", "tsx", "difftest/b13.mts"] },
  { group: "a", name: "b14", kind: "release", args: ["--import", "tsx", "difftest/b14.mts"] },
  { group: "a", name: "b15", kind: "release", args: ["--import", "tsx", "difftest/b15.mts"] },
  { group: "a", name: "b16", kind: "release", args: ["--import", "tsx", "difftest/b16.mts"] },
  { group: "a", name: "b17", kind: "release", args: ["--import", "tsx", "difftest/b17.mts"] },
  { group: "a", name: "b18", kind: "release", args: ["--import", "tsx", "difftest/b18.mts"] },
  { group: "a", name: "b19", kind: "release", args: ["--import", "tsx", "difftest/b19.mts"] },
  { group: "a", name: "b20", kind: "release", args: ["--import", "tsx", "difftest/b20.mts"] },
  { group: "a", name: "b21", kind: "release", args: ["--import", "tsx", "difftest/b21.mts"] },
  { group: "a", name: "b22", kind: "release", args: ["--import", "tsx", "difftest/b22.mts"] },
  { group: "a", name: "b23", kind: "release", args: ["--import", "tsx", "difftest/b23.mts"] },
  { group: "a", name: "b24", kind: "release", args: ["--import", "tsx", "difftest/b24.mts"] },
  { group: "a", name: "b25", kind: "release", args: ["--import", "tsx", "difftest/b25.mts"] },
  { group: "a", name: "b26", kind: "release", args: ["--import", "tsx", "difftest/b26.mts"] },
  { group: "a", name: "b27", kind: "release", args: ["--import", "tsx", "difftest/b27.mts"] },
  { group: "a", name: "b28", kind: "release", args: ["--import", "tsx", "difftest/b28.mts"] },
  { group: "a", name: "b29", kind: "release", args: ["--import", "tsx", "difftest/b29.mts"] },
  { group: "a", name: "b30", kind: "release", args: ["--import", "tsx", "difftest/b30.mts"] },
  { group: "a", name: "b31", kind: "release", args: ["--import", "tsx", "difftest/b31.mts"] },
  { group: "a", name: "b32", kind: "release", args: ["--import", "tsx", "difftest/b32.mts"] },
  { group: "a", name: "b33", kind: "release", args: ["--import", "tsx", "difftest/b33.mts"] },
  { group: "a", name: "b34", kind: "release", args: ["--import", "tsx", "difftest/b34.mts"] },
  { group: "a", name: "b35", kind: "release", args: ["--import", "tsx", "difftest/b35.mts"] },
  { group: "a", name: "b36", kind: "release", args: ["--import", "tsx", "difftest/b36.mts"] },
  { group: "a", name: "b37", kind: "release", args: ["--import", "tsx", "difftest/b37.mts"] },
  { group: "a", name: "b38", kind: "release", args: ["--import", "tsx", "difftest/b38.mts"] },
  { group: "a", name: "b39", kind: "release", args: ["--import", "tsx", "difftest/b39.mts"] },
  { group: "a", name: "b40", kind: "release", args: ["--import", "tsx", "difftest/b40.mts"] },
  { group: "b", name: "mismatch-output-selftest", kind: "self", args: ["--import", "tsx", "difftest/mismatch-output-selftest.mts"] },
  { group: "b", name: "regression-cases", kind: "source", args: ["--import", "tsx", "difftest/regression-cases.mts"] },
  { group: "b", name: "combinations", kind: "source", args: ["--import", "tsx", "difftest/combinations.mts"] },
  { group: "b", name: "join-group-alias", kind: "release", args: ["--import", "tsx", "difftest/join-group-alias.mts"] },
  { group: "b", name: "substring-collate", kind: "release", args: ["--import", "tsx", "difftest/substring-collate.mts"] },
  { group: "b", name: "substring-complexity", kind: "source", args: ["--import", "tsx", "difftest/substring-complexity.mts"] },
  { group: "b", name: "b41", kind: "release", args: ["--import", "tsx", "difftest/b41.mts"] },
  { group: "b", name: "b42", kind: "release", args: ["--import", "tsx", "difftest/b42.mts"] },
  { group: "b", name: "b43", kind: "release", args: ["--import", "tsx", "difftest/b43.mts"] },
  { group: "b", name: "b44", kind: "release", args: ["--import", "tsx", "difftest/b44.mts"] },
  { group: "b", name: "b45", kind: "release", args: ["--import", "tsx", "difftest/b45.mts"] },
  { group: "b", name: "b46", kind: "release", args: ["--import", "tsx", "difftest/b46.mts"] },
  { group: "b", name: "b47", kind: "release", args: ["--import", "tsx", "difftest/b47.mts"] },
  { group: "b", name: "b48", kind: "release", args: ["--import", "tsx", "difftest/b48.mts"] },
  { group: "b", name: "b49", kind: "release", args: ["--import", "tsx", "difftest/b49.mts"] },
  { group: "b", name: "b50", kind: "release", args: ["--import", "tsx", "difftest/b50.mts"] },
  { group: "b", name: "b51", kind: "release", args: ["--import", "tsx", "difftest/b51.mts"] },
  { group: "b", name: "b52", kind: "release", args: ["--import", "tsx", "difftest/b52.mts"] },
  { group: "b", name: "b53", kind: "release", args: ["--import", "tsx", "difftest/b53.mts"] },
  { group: "b", name: "b54", kind: "release", args: ["--import", "tsx", "difftest/b54.mts"] },
  { group: "b", name: "b55", kind: "release", args: ["--import", "tsx", "difftest/b55.mts"] },
  { group: "b", name: "b56", kind: "release", args: ["--import", "tsx", "difftest/b56.mts"] },
  { group: "b", name: "b57", kind: "release", args: ["--import", "tsx", "difftest/b57.mts"] },
  { group: "b", name: "b59", kind: "release", args: ["--import", "tsx", "difftest/b59.mts"] },
  { group: "b", name: "b60", kind: "release", args: ["--import", "tsx", "difftest/b60.mts"] },
  { group: "b", name: "b61", kind: "release", args: ["--import", "tsx", "difftest/b61.mts"] },
  { group: "b", name: "b62", kind: "release", args: ["--import", "tsx", "difftest/b62.mts"] },
  { group: "b", name: "b63", kind: "release", args: ["--import", "tsx", "difftest/b63.mts"] },
  { group: "b", name: "b64", kind: "release", args: ["--import", "tsx", "difftest/b64.mts"] },
  { group: "b", name: "b65", kind: "release", args: ["--import", "tsx", "difftest/b65.mts"] },
  { group: "b", name: "b66", kind: "release", args: ["--import", "tsx", "difftest/b66.mts"] },
  { group: "b", name: "b67", kind: "release", args: ["--import", "tsx", "difftest/b67.mts"] },
  { group: "b", name: "b68", kind: "release", args: ["--import", "tsx", "difftest/b68.mts"] },
  { group: "b", name: "b70", kind: "release", args: ["--import", "tsx", "difftest/b70.mts"] },
  { group: "b", name: "b71", kind: "release", args: ["--import", "tsx", "difftest/b71.mts"] },
  { group: "b", name: "b72", kind: "release", args: ["--import", "tsx", "difftest/b72.mts"] },
  { group: "b", name: "b73", kind: "release", args: ["--import", "tsx", "difftest/b73.mts"] },
  { group: "b", name: "b74", kind: "release", args: ["--import", "tsx", "difftest/b74.mts"] },
  { group: "b", name: "b75", kind: "release", args: ["--import", "tsx", "difftest/b75.mts"] },
  { group: "b", name: "b76", kind: "release", args: ["--import", "tsx", "difftest/b76.mts"] },
  { group: "b", name: "b77", kind: "release", args: ["--import", "tsx", "difftest/b77.mts"] },
  { group: "b", name: "b78", kind: "release", args: ["--import", "tsx", "difftest/b78.mts"] },
  { group: "b", name: "b79", kind: "release", args: ["--import", "tsx", "difftest/b79.mts"] },
  { group: "b", name: "b80", kind: "release", args: ["--import", "tsx", "difftest/b80.mts"] },
  { group: "b", name: "b81", kind: "release", args: ["--import", "tsx", "difftest/b81.mts"] },
  { group: "b", name: "b82", kind: "release", args: ["--import", "tsx", "difftest/b82.mts"] },
  { group: "b", name: "b83", kind: "release", args: ["--import", "tsx", "difftest/b83.mts"] },
  { group: "b", name: "t29-release-diff", kind: "release", args: ["--import", "tsx", "difftest/t29-release-diff.mts"] },
  { group: "b", name: "b84", kind: "release", args: ["--import", "tsx", "difftest/b84.mts"] },
  { group: "b", name: "replay-t15", kind: "release", args: ["--import", "tsx", "difftest/replay-t15.mjs"] },
  { group: "b", name: "replay-t22", kind: "release", args: ["difftest/replay-t22.mjs"] },
  { group: "b", name: "task15-semantics-single-call", kind: "self", args: ["--import", "tsx", "difftest/task15-semantics-single-call.mts"] },
  { group: "b", name: "control-loader-check", kind: "self", args: ["--import", "tsx", "difftest/control-loader-check.mts"] },
  { group: "b", name: "exp3-parity", kind: "release", args: ["--import", "tsx", "difftest/exp3-parity.mts"] },
  { group: "b", name: "astify-meta", kind: "release", args: ["--import", "tsx", "difftest/astify-meta.mts"] },
  { group: "b", name: "peggy-recover", kind: "release", args: ["--import", "tsx", "difftest/peggy-recover.mts"] },
  { group: "b", name: "nested-lists", kind: "release", args: ["--import", "tsx", "difftest/nested-lists.mts"] },
  { group: "b", name: "fast-hits", kind: "release", args: ["--import", "tsx", "difftest/fast-hits.mts"] },
  { group: "b", name: "union-derived", kind: "release", args: ["--import", "tsx", "difftest/union-derived.mts"] },
  { group: "b", name: "json-table", kind: "release", args: ["--import", "tsx", "difftest/json-table.mts"] },
  { group: "b", name: "json-table-more", kind: "release", args: ["--import", "tsx", "difftest/json-table-more.mts"] },
  { group: "b", name: "alter-scanner", kind: "release", args: ["--import", "tsx", "difftest/alter-scanner.mts"] },
  { group: "b", name: "api-parity", kind: "release", args: ["--import", "tsx", "difftest/api-parity.mts"] },
  { group: "b", name: "grouped-derived", kind: "release", args: ["--import", "tsx", "difftest/grouped-derived.mts"] },
  { group: "b", name: "update-join", kind: "release", args: ["--import", "tsx", "difftest/update-join.mts"] },
  { group: "b", name: "collate", kind: "release", args: ["--import", "tsx", "difftest/collate.mts"] },
  { group: "b", name: "union-subquery", kind: "release", args: ["--import", "tsx", "difftest/union-subquery.mts"] },
  { group: "b", name: "union-mixed", kind: "release", args: ["--import", "tsx", "difftest/union-mixed.mts"] },
  { group: "b", name: "dml-subquery", kind: "release", args: ["--import", "tsx", "difftest/dml-subquery.mts"] },
  { group: "b", name: "windows-functions", kind: "release", args: ["--import", "tsx", "difftest/windows-functions.mts"] },
  { group: "b", name: "fast-only", kind: "release", args: ["--import", "tsx", "difftest/fast-only.mts"] },
  { group: "b", name: "ctas-insert-more", kind: "release", args: ["--import", "tsx", "difftest/ctas-insert-more.mts"] },
  { group: "b", name: "signed-like", kind: "release", args: ["--import", "tsx", "difftest/signed-like.mts"] },
  { group: "b", name: "derived-more", kind: "release", args: ["--import", "tsx", "difftest/derived-more.mts"] },
  { group: "b", name: "window-refs", kind: "release", args: ["--import", "tsx", "difftest/window-refs.mts", "--control", "build/mysql.mjs", "--candidate", "build/mysql.mjs"] },
  { group: "b", name: "set-and-types", kind: "release", args: ["--import", "tsx", "difftest/set-and-types.mts"] },
  { group: "b", name: "s4-scan-boundary", kind: "release", args: ["--import", "tsx", "difftest/s4-scan-boundary.mts"] },
  { group: "refresh", name: "reference-refresh", kind: "self", args: ["--import", "tsx", "difftest/reference-refresh.mts"] },
];

const rel = (file) => path.relative(PACKAGE_DIR, file);
const usage =
  'usage: node bench/difftests.mjs (--group a|b|refresh | --only name[,name...] | --list) [--candidate <build.mjs>] [--inject-fail]';
const shellQuote = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);

function parseArgs(argv) {
  const opts = { groups: [], only: null, candidate: DEFAULT_CANDIDATE, injectFail: false, list: false, jobs: JOBS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value\n${usage}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--group') opts.groups.push(...next().split(','));
    else if (arg === '--only') opts.only = next().split(',');
    else if (arg === '--candidate') opts.candidate = path.resolve(next());
    else if (arg === '--jobs') opts.jobs = Number(next());
    else if (arg === '--inject-fail') opts.injectFail = true;
    else if (arg === '--list') opts.list = true;
    else throw new Error(`unknown argument ${arg}\n${usage}`);
  }
  if (!Number.isInteger(opts.jobs) || opts.jobs < 1) throw new Error(`--jobs needs a positive integer\n${usage}`);
  const bad = opts.groups.filter((g) => !GROUPS.includes(g));
  if (bad.length > 0) throw new Error(`unknown group ${bad.join(', ')}\n${usage}`);
  if (!opts.list && opts.groups.length === 0 && opts.only === null) throw new Error(usage);
  return opts;
}

function selectEntries(opts) {
  let list = opts.injectFail ? [...ENTRIES, INJECTED] : ENTRIES;
  if (opts.groups.length > 0) list = list.filter((entry) => opts.groups.includes(entry.group));
  if (opts.only !== null) {
    const missing = opts.only.filter((name) => !list.some((entry) => entry.name === name));
    if (missing.length > 0) throw new Error(`no selected script named ${missing.join(', ')}`);
    list = list.filter((entry) => opts.only.includes(entry.name));
  }
  if (list.length === 0) throw new Error('no scripts selected');
  return list;
}

function resolveArgs(entry, candidate) {
  return entry.args.map((arg) => (arg === RELEASE_ARG ? candidate : arg));
}

// Runs one script with its output captured to bench-results/difftest-logs/<name>.log. The captured
// text is printed as one block when the script ends, so parallel scripts never interleave.
function runEntry(entry, candidate) {
  const args = resolveArgs(entry, candidate);
  const env = { ...process.env };
  if (candidate === DEFAULT_CANDIDATE) delete env.DIFFTEST_CANDIDATE;
  else env.DIFFTEST_CANDIDATE = candidate;
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: PACKAGE_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = (chunk) => {
      output += chunk;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const done = (code) => {
      const seconds = (Date.now() - started) / 1000;
      const logPath = path.join(LOG_DIR, `${entry.name}.log`);
      mkdirSync(LOG_DIR, { recursive: true });
      writeFileSync(logPath, output);
      console.log(`\n== [${entry.group}] ${entry.name} (${entry.kind}), exit ${code}, ${seconds.toFixed(1)} s, log ${rel(logPath)}`);
      process.stdout.write(output);
      resolve({ entry, args, code, seconds });
    };
    child.on('error', (err) => {
      output += `${err.message}\n`;
      done(1);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}

// Runs entries with at most `jobs` child processes at once. Results keep the selection order.
async function runPool(entries, candidate, jobs) {
  const results = new Array(entries.length);
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      const index = next;
      next += 1;
      results[index] = await runEntry(entries[index], candidate);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, entries.length) }, worker));
  return results;
}

function rerunCommand(result, candidate) {
  const words = ['node', ...result.args].map(shellQuote).join(' ');
  return candidate === DEFAULT_CANDIDATE ? words : `DIFFTEST_CANDIDATE=${shellQuote(candidate)} ${words}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selected = selectEntries(opts);
  if (opts.list) {
    for (const entry of selected) console.log(`[${entry.group}] ${entry.kind.padEnd(7)} ${entry.name}`);
    return;
  }
  const { candidate } = opts;
  // Only release-kind scripts read the candidate. A group of self or source scripts runs without a build.
  if (selected.some((entry) => entry.kind === 'release') && !existsSync(candidate)) {
    throw new Error(`candidate build not found: ${candidate} (needed by release scripts; run npm run build:mysql first)`);
  }
  console.log(`difftest runner: ${selected.length} scripts, candidate ${rel(candidate)}`);
  const started = Date.now();
  const results = await runPool(selected, candidate, opts.jobs);
  const wall = (Date.now() - started) / 1000;
  const failed = results.filter((r) => r.code !== 0);

  console.log(
    `\ndifftest summary: ${results.length} scripts, ${results.length - failed.length} pass, ` +
      `${failed.length} fail, ${wall.toFixed(1)} s`
  );
  for (const kind of Object.keys(KIND_TEXT)) {
    const names = results.filter((r) => r.entry.kind === kind).map((r) => r.entry.name);
    if (names.length === 0) continue;
    console.log(`${kind} checks (${names.length}), ${KIND_TEXT[kind]}:`);
    console.log(`  ${names.join(' ')}`);
  }
  const byTime = [...results].sort((x, y) => y.seconds - x.seconds);
  const table = [
    `difftest timings, ${results.length} scripts, wall ${wall.toFixed(1)} s, ${new Date().toISOString()}`,
    `${'seconds'.padStart(9)}  ${'exit'.padStart(4)}  ${'group'.padEnd(8)}script`,
    ...byTime.map((r) => `${r.seconds.toFixed(1).padStart(9)}  ${String(r.code).padStart(4)}  ${r.entry.group.padEnd(8)}${r.entry.name}`),
    `sum of script times ${results.reduce((s, r) => s + r.seconds, 0).toFixed(1)} s`,
  ];
  writeFileSync(TIMES_PATH, `${table.join('\n')}\n`);
  console.log(`timing table ${rel(TIMES_PATH)}`);
  for (const r of failed) {
    console.log(`FAIL [${r.entry.group}] ${r.entry.name}: exit ${r.code}`);
    console.log(`  rerun: ${rerunCommand(r, candidate)}`);
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 2;
}
