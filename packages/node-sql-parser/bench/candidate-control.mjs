#!/usr/bin/env node
// Control for candidate propagation. A candidate that throws on import must fail every release
// check. For each release-kind suite listed by bench/difftests.mjs --list, this runs the suite
// through the runner with --candidate pointing at a throwing module and expects a non-zero exit
// with a rerun line. It also runs difftest/corpus-guards.mts with VERIFY_CANDIDATE_BUILD set to
// the same module. Any suite that passes with the broken candidate means it bypasses the candidate.
// Usage (from the package directory): node bench/candidate-control.mjs
// Exit 1 when any release check passes with the throwing candidate.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(PKG, 'bench', 'difftests.mjs');
const TIMEOUT = 120000;

const dir = mkdtempSync(path.join(os.tmpdir(), 'candidate-control-'));
const throwing = path.join(dir, 'throwing-candidate.mjs');
writeFileSync(throwing, 'throw new Error("candidate-control: throwing candidate was loaded");\n');

const listed = spawnSync(process.execPath, [RUNNER, '--list'], { cwd: PKG, encoding: 'utf8', timeout: TIMEOUT });
if (listed.status !== 0) {
  console.error(`candidate-control: runner --list failed with exit ${listed.status}\n${listed.stderr}`);
  process.exit(1);
}
const releaseNames = [];
for (const line of listed.stdout.split('\n')) {
  const match = /^\[(\w)\] (\w+)\s+(\S+)$/.exec(line.trim());
  if (match && match[2] === 'release') releaseNames.push(match[3]);
}
if (releaseNames.length === 0) {
  console.error('candidate-control: no release-kind suites found in --list output');
  process.exit(1);
}

const started = Date.now();
const passedWithBrokenCandidate = [];
for (const name of releaseNames) {
  const t0 = Date.now();
  const child = spawnSync(process.execPath, [RUNNER, '--only', name, '--candidate', throwing], {
    cwd: PKG,
    encoding: 'utf8',
    timeout: TIMEOUT,
  });
  const out = `${child.stdout}${child.stderr}`;
  const failed = child.status !== 0 && /rerun: /.test(out);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`${failed ? 'ok  ' : 'MISS'} ${name} exit ${child.status} ${secs}s`);
  if (!failed) passedWithBrokenCandidate.push(name);
}

{
  const t0 = Date.now();
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'difftest/corpus-guards.mts'], {
    cwd: PKG,
    encoding: 'utf8',
    timeout: TIMEOUT,
    env: { ...process.env, VERIFY_CANDIDATE_BUILD: throwing },
  });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const failed = child.status !== 0;
  console.log(`${failed ? 'ok  ' : 'MISS'} corpus-guards (VERIFY_CANDIDATE_BUILD) exit ${child.status} ${secs}s`);
  if (!failed) passedWithBrokenCandidate.push('corpus-guards');
}

const total = ((Date.now() - started) / 1000).toFixed(1);
if (passedWithBrokenCandidate.length > 0) {
  console.error(`candidate-control: ${passedWithBrokenCandidate.length} check(s) passed with a throwing candidate: ${passedWithBrokenCandidate.join(', ')}`);
  process.exit(1);
}
console.log(`candidate-control: ${releaseNames.length} release suites and corpus-guards all failed with a throwing candidate in ${total}s`);
