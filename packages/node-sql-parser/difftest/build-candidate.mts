// Bundles the candidate fast path from src/mysql-fast.ts with esbuild into a fresh
// temp directory, so the difftest and timing scripts never run a stale bundle.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const CAND_DIR = '/home/jlake/sandbox/dynamosql-cand/packages/node-sql-parser';
const require = createRequire(path.join(CAND_DIR, 'package.json'));
const esbuild = require('esbuild') as typeof import('esbuild');

export async function buildFastBundle(): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mysql-fast-'));
  const outfile = path.join(dir, 'mysql-fast.mjs');
  await esbuild.build({
    entryPoints: [path.join(CAND_DIR, 'src/mysql-fast.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2017',
    outfile,
    logLevel: 'warning',
  });
  return outfile;
}
