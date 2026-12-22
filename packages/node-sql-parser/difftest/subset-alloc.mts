// Sampled allocation bytes for one subset of manifest IDs, one fresh process per call.
//
// Usage: node_modules/.bin/tsx difftest/subset-alloc.mts --build <mjs> --ids <json> --subset <name>
//
// Method: after the same 3 warm-up passes the timing driver uses, one pass runs under the V8
// sampling heap profiler (inspector HeapProfiler.startSampling, interval 512 bytes, with
// objects collected by minor and major GC included). The reported bytes are the sum of the
// sampled object sizes in the profile. That is an estimate of total bytes allocated during the
// pass, not an exact count. Sampling runs outside every timed interval.
// The same outcome digests as the timing driver are computed after the pass, for a checksum.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { pathToFileURL } from 'node:url';
import { Session } from 'node:inspector/promises';

const PKG_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const WARMUP_PASSES = 3;
const SAMPLE_INTERVAL = 512;
const OPTIONS = { database: 'MySQL' };

const argValue = (name: string): string => {
  const at = process.argv.indexOf(name);
  if (at === -1 || at + 1 >= process.argv.length) throw new Error(`missing ${name}`);
  return process.argv[at + 1];
};

const digestOf = (value: unknown): string => createHash('sha256').update(inspect(value, {
  depth: null, maxArrayLength: null, maxStringLength: null, breakLength: Infinity, compact: false,
})).digest('hex').slice(0, 16);

async function main(): Promise<void> {
  const build = path.resolve(argValue('--build'));
  const idsPath = path.resolve(argValue('--ids'));
  const subset = argValue('--subset');

  const manifestMod = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as {
    readFrozenIdentity: () => { identitySha256: string },
    assertManifestIdentity: (sha: string) => { identitySha256: string, inputs: { id: string, sql: string }[] },
  };
  const manifest = manifestMod.assertManifestIdentity(manifestMod.readFrozenIdentity().identitySha256);
  const doc = JSON.parse(readFileSync(idsPath, 'utf8')) as { manifestIdentitySha256: string } & Record<string, unknown>;
  if (doc.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('ids file is for another manifest');
  const ids = doc[subset];
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new Error(`no ID list ${subset}`);
  const sqlById = new Map(manifest.inputs.map((input) => [input.id, input.sql]));
  const sqls = (ids as string[]).map((id) => {
    const sql = sqlById.get(id);
    if (sql === undefined) throw new Error(`id not in manifest: ${id}`);
    return sql;
  });

  const mod = (await import(pathToFileURL(build).href)) as { Parser: new () => { astify(sql: string, opts: object): unknown } };
  const parser = new mod.Parser();
  const parseQuery = (sql: string): unknown[] => {
    const result = parser.astify(sql, { ...OPTIONS });
    return Array.isArray(result) ? result : [result];
  };
  let failures = 0;
  const pass = (): void => {
    for (const sql of sqls) {
      try {
        parseQuery(sql);
      } catch {
        failures += 1;
      }
    }
  };
  for (let w = 0; w < WARMUP_PASSES; w += 1) pass();

  const session = new Session();
  session.connect();
  await session.post('HeapProfiler.enable');
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: SAMPLE_INTERVAL,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  const failuresBefore = failures;
  pass();
  const { profile } = (await session.post('HeapProfiler.stopSampling')) as {
    profile: { head: { children: unknown[] }, samples?: { size: number }[] },
  };
  session.disconnect();

  // Sampling heap profile: total sampled bytes are the sum of the sample sizes.
  const sampledBytes = (profile.samples ?? []).reduce((sum, s) => sum + s.size, 0);
  const outcomeLines = (ids as string[]).map((id, i) => {
    let outcome: string;
    try {
      outcome = digestOf(parseQuery(sqls[i]));
    } catch {
      outcome = 'error';
    }
    return `${id}\t${outcome}`;
  }).sort();
  const outcomeSha256 = createHash('sha256').update(outcomeLines.join('\n')).digest('hex');

  console.log(JSON.stringify({
    subset,
    build,
    calls: sqls.length,
    passFailures: failures - failuresBefore,
    sampledBytesPerPass: sampledBytes,
    bytesPerCall: sampledBytes / sqls.length,
    samplingIntervalBytes: SAMPLE_INTERVAL,
    outcomeSha256,
  }));
}

await main();
