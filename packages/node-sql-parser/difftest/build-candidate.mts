// Bundles the candidate fast path from src/mysql-fast.ts with esbuild into a fresh
// temp directory, so the difftest and timing scripts never run a stale bundle.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Package root, derived from this file (difftest/ sits directly under it).
export const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_BUILD = path.join(PKG_DIR, 'bench', 'baseline', 'mysql.mjs');
export const CANDIDATE_BUILD = path.join(PKG_DIR, 'build', 'mysql.mjs');
const require = createRequire(path.join(PKG_DIR, 'package.json'));
const esbuild = require('esbuild') as typeof import('esbuild');

export async function buildFastBundle(): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mysql-fast-'));
  const outfile = path.join(dir, 'mysql-fast.mjs');
  await esbuild.build({
    entryPoints: [path.join(PKG_DIR, 'src/mysql-fast.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    outfile,
    logLevel: 'warning',
  });
  return outfile;
}
