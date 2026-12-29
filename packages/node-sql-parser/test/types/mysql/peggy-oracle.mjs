// Peggy oracle loader for the type tests.
//
// Specs import `Parser` (and `BUNDLE_PATH` for the child-process comparisons) from this module
// instead of statically importing the gitignored `bench-results/peggy-build/mysql.mjs` bundle.
// That makes `npm ci && npm run build:mysql && npm run test:types:mysql` pass in a fresh
// checkout: when the standalone Peggy-only bundle is missing or stale, this module runs
// `npm run build:mysql:peggy` once before exposing the bundle.
//
// Freshness mirrors bench/ensure-build.mjs, but the inputs are grammar-only on purpose:
// everything under pegjs/, everything under scripts/, rollup.mysql-peggy.config.js and
// package.json. src/ is deliberately NOT an input: the bundle is the Peggy oracle, not the
// fast parser, so a src edit must not rebuild it. The outputs (bench-results/peggy-build/
// mysql.js + mysql.mjs) must both exist and be strictly newer than the newest input, so an
// equal timestamp rebuilds and a skip never hides a change.
//
// `node --test` runs every spec file in its own process, and a fresh checkout starts dozens of
// them concurrently. The `wx` lock file elects exactly one builder; the rest wait for it and
// then share the bundle.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const outDir = path.join(root, 'bench-results', 'peggy-build');
const OUTPUTS = ['mysql.js', 'mysql.mjs'].map((file) => path.join(outDir, file));
const INPUT_DIRS = ['pegjs', 'scripts'].map((dir) => path.join(root, dir));
const INPUT_FILES = ['rollup.mysql-peggy.config.js', 'package.json'].map((file) => path.join(root, file));
const LOCK = path.join(outDir, '.build-lock');

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const mtime = entry.isDirectory() ? newestMtime(full) : statSync(full).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

// Fresh iff both outputs exist and each is strictly newer than every grammar input.
function isFresh() {
  if (!OUTPUTS.every((file) => existsSync(file))) return false;
  const oldestOutput = Math.min(...OUTPUTS.map((file) => statSync(file).mtimeMs));
  let newestInput = 0;
  for (const dir of INPUT_DIRS) {
    if (existsSync(dir)) newestInput = Math.max(newestInput, newestMtime(dir));
  }
  for (const file of INPUT_FILES) newestInput = Math.max(newestInput, statSync(file).mtimeMs);
  return oldestOutput > newestInput;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The lock file holds the builder's pid. A crashed builder, or a lock older than the deadline
// (pid reused by an unrelated process), is broken by the next waiter.
function holderAlive() {
  let pid;
  try {
    pid = Number.parseInt(readFileSync(LOCK, 'utf8'), 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function ensureBundle() {
  const deadline = Date.now() + 30 * 60 * 1000;
  while (!isFresh()) {
    mkdirSync(outDir, { recursive: true });
    let fd;
    try {
      fd = openSync(LOCK, 'wx'); // atomic claim; only one process gets past this
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'ENOENT') throw err;
      // Someone else holds the lock: wait for it, or break it when the holder is gone.
      if (!holderAlive()) {
        rmSync(LOCK, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        console.error('peggy-oracle: peggy build lock is older than 30 minutes; breaking it');
        rmSync(LOCK, { force: true });
        continue;
      }
      sleepSync(500);
      continue;
    }
    // We hold the lock. Release it on every path before the loop re-checks freshness.
    let status = 0;
    try {
      writeSync(fd, String(process.pid));
      // Double-check: another process may have completed the build while we raced for the lock.
      if (!isFresh()) {
        const result = spawnSync('npm', ['run', 'build:mysql:peggy'], { cwd: root, stdio: 'inherit' });
        status = result.status ?? 1;
      }
    } finally {
      closeSync(fd);
      rmSync(LOCK, { force: true });
    }
    if (status !== 0) {
      console.error('peggy-oracle: npm run build:mysql:peggy failed');
      process.exit(status);
    }
  }
}

ensureBundle();

const require = createRequire(import.meta.url);
const bundlePath = OUTPUTS[0]; // bench-results/peggy-build/mysql.js (CJS twin of the .mjs)
const bundle = require(bundlePath);
if (!bundle || typeof bundle.Parser !== 'function') {
  console.error(`peggy-oracle: ${bundlePath} does not export Parser`);
  process.exit(1);
}

export const Parser = bundle.Parser;
export const BUNDLE_PATH = bundlePath;
