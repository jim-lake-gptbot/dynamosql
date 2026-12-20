// Bundles the candidate fast path from src/mysql-fast.ts with esbuild into a fresh
// temp directory, so the difftest and timing scripts never run a stale bundle.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Package root, derived from this file (difftest/ sits directly under it).
export const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Correctness reference (installed Peggy bundle). The name is kept so the ~90 importers
// do not change. bench/baseline/ is historical timing only and is not used here.
export const BASELINE_BUILD = path.join(PKG_DIR, 'bench', 'reference', 'mysql.mjs');
// Release build under test. DIFFTEST_CANDIDATE overrides it, so verify and focused reruns can
// check a different bundle (the runner in bench/difftests.mjs sets it from --candidate).
export const CANDIDATE_BUILD = process.env.DIFFTEST_CANDIDATE
  ? path.resolve(process.env.DIFFTEST_CANDIDATE)
  : path.join(PKG_DIR, 'build', 'mysql.mjs');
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
