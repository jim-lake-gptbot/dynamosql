// Bundles the candidate fast path from src/mysql-fast.ts with esbuild into a fresh
// temp directory, so the difftest and timing scripts never run a stale bundle.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { candidatePath, referencePath } from '../bench/select.mjs';

// Package root, derived from this file (difftest/ sits directly under it).
export const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Correctness reference (installed Peggy bundle), taken from bench/select.mjs. The name is kept so
// the importers do not change. It is not bench/baseline/, which is historical timing only.
export const BASELINE_BUILD = referencePath();
// Release build under test. Chosen by bench/select.mjs (DIFFTEST_CANDIDATE, then VERIFY_CANDIDATE_BUILD).
export const CANDIDATE_BUILD = candidatePath();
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
