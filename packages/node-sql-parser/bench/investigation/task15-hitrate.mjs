// BENCH.md section 3, task 15: memo hit rate for probe p3 (untimed).
//
// Loads the counter copy of probe p3 (bench-results/investigation/15/probes/p3-counter/mysql.mjs), which
// counts calls to peg$parse__ and the calls the memo answers, and runs one pass over the frozen manifest.
//   node bench/investigation/task15-hitrate.mjs
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertManifestIdentity, readFrozenIdentity } from '../manifest.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const counterPath = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '15', 'probes', 'p3-counter', 'mysql.mjs');
const frozen = readFrozenIdentity();
const manifest = assertManifestIdentity(frozen.identitySha256);
const { Parser } = await import(pathToFileURL(counterPath).href);
const parser = new Parser();
let ok = 0;
let rejected = 0;
for (const input of manifest.inputs) {
  try {
    parser.astify(input.sql, { database: 'MySQL' });
    ok += 1;
  } catch {
    rejected += 1;
  }
}
const calls = globalThis.__nspMemoCall ?? 0;
const hits = globalThis.__nspMemoHit ?? 0;
const record = {
  schema: 'node-sql-parser-task15-hitrate/v1',
  scored: false,
  build: path.relative(PACKAGE_DIR, counterPath),
  manifestIdentitySha256: frozen.identitySha256,
  outcomes: { ok, rejected },
  wsCalls: calls,
  memoHits: hits,
  memoHitShare: calls === 0 ? null : hits / calls,
  note: 'One pass, counter copy only. The counter copy is not timed.',
};
const outDir = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '15', 'p3-ws-memo');
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, 'hitrate.json'), `${JSON.stringify(record, null, 2)}\n`);
console.log(JSON.stringify(record, null, 2));
