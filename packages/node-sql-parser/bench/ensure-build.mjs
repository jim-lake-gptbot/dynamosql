#!/usr/bin/env node
// Rebuilds the MySQL bundles only when an input is newer than an output.
// Prints 'build: fresh' when both outputs are newer than every input, otherwise runs
// `npm run build:mysql` and prints 'build: rebuilt'. A missing output always rebuilds.
// A file counts as an input when it is under src/, pegjs/ or scripts/, or is one of the
// rollup and package.json files. An equal timestamp rebuilds, so a skip never hides a change.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUTS = ['build/mysql.mjs', 'build/mysql.js'];
const INPUT_DIRS = ['src', 'pegjs', 'scripts'];
const INPUT_FILES = ['rollup.config.js', 'rollup.mysql.config.js', 'package.json'];

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const mtime = entry.isDirectory() ? newestMtime(full) : statSync(full).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

function isFresh() {
  const outputPaths = OUTPUTS.map((file) => path.join(root, file));
  if (!outputPaths.every((file) => existsSync(file))) return false;
  const oldestOutput = Math.min(...outputPaths.map((file) => statSync(file).mtimeMs));
  const newestInput = Math.max(
    ...INPUT_DIRS.filter((dir) => existsSync(path.join(root, dir)))
      .map((dir) => newestMtime(path.join(root, dir))),
    ...INPUT_FILES.map((file) => statSync(path.join(root, file)).mtimeMs),
  );
  return oldestOutput > newestInput;
}

if (isFresh()) {
  console.log('build: fresh');
} else {
  const result = spawnSync('npm', ['run', 'build:mysql'], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error('build: failed');
    process.exit(result.status ?? 1);
  }
  console.log('build: rebuilt');
}
