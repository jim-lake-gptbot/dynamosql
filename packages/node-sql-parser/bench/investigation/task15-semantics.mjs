// BENCH.md section 3, task 15: untimed semantic check of a probe build against the baseline build.
//
// The oracle (bench/mysql.mjs --compare) records result, name, message and location. It does not
// record the raw `expected` list of a Peggy SyntaxError, `found`, or anything else on the error
// object. Probes that change expectation tracking can change those fields without changing the
// oracle. This check runs both builds, in one process, on every distinct corpus string and on four
// variants of each: the full string, cuts at 25%, 50% and 75%, and a junk token inserted at 50%.
// It compares success results (encoded as the oracle encodes them), and for errors the name,
// message, location, found, and the full expected list. It also reports whether an `expected`
// difference is only duplicate entries (the same list after removing repeats, first occurrence kept).
//
//   node bench/investigation/task15-semantics.mjs --build <probe.mjs> --out <json>

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertManifestIdentity, readFrozenIdentity } from '../manifest.mjs';
import { diffValues, encodeValue } from '../oracle.mjs';
import { outcomeOfParse, sha256 } from '../checked-corrections.mts';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const BASELINE = path.join(PACKAGE_DIR, 'bench', 'baseline', 'mysql.mjs');
// The committed baseline must match the SHA-256 recorded in bench/baseline/identity.json.
const baselineIdentity = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'bench', 'baseline', 'identity.json'), 'utf8'));
const baselineSha256 = createHash('sha256').update(readFileSync(BASELINE)).digest('hex');
if (baselineSha256 !== baselineIdentity.baseline.sha256) {
  throw new Error(`baseline ${BASELINE} has sha256 ${baselineSha256}; identity.json records ${baselineIdentity.baseline.sha256}`);
}
const argAfter = (name) => {
  const at = process.argv.indexOf(name);
  if (at === -1 || at + 1 >= process.argv.length) return null;
  return process.argv[at + 1];
};
const buildArg = argAfter('--build');
const outArg = argAfter('--out');
const observationsArg = argAfter('--observations');
if (!buildArg || !outArg) throw new Error('usage: --build <probe.mjs> --out <json>');
const candidatePath = realpathSync(path.resolve(buildArg));

const frozen = readFrozenIdentity();
const manifest = assertManifestIdentity(frozen.identitySha256);
const distinct = [...new Set(manifest.inputs.map((input) => input.sql))];

function variantsOf(sql) {
  const out = [{ variant: 'full', sql }];
  for (const [name, frac] of [['cut25', 0.25], ['cut50', 0.5], ['cut75', 0.75]]) {
    const cut = sql.slice(0, Math.floor(sql.length * frac));
    if (cut.length > 0) out.push({ variant: name, sql: cut });
  }
  const mid = Math.floor(sql.length / 2);
  out.push({ variant: 'junk50', sql: `${sql.slice(0, mid)} @@ ${sql.slice(mid)}` });
  return out;
}

function outcomeOf(parser, sql) {
  try {
    return { ok: true, result: encodeValue(parser.astify(sql, { database: 'MySQL' })) };
  } catch (err) {
    const isObj = err !== null && typeof err === 'object';
    return {
      ok: false,
      name: isObj ? err.name : undefined,
      message: isObj ? err.message : String(err),
      location: encodeValue(isObj ? err.location : undefined),
      found: encodeValue(isObj ? err.found : undefined),
      expected: encodeValue(isObj ? err.expected : undefined),
    };
  }
}

const dedupeEntries = (list) => {
  if (!Array.isArray(list)) return list;
  const seen = new Set();
  return list.filter((entry) => {
    const key = JSON.stringify(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const baseMod = await import(pathToFileURL(BASELINE).href);
const candMod = await import(pathToFileURL(candidatePath).href);
const baseParser = new baseMod.Parser();
const candParser = new candMod.Parser();

const counts = {
  variants: 0,
  identical: 0,
  outcomeKind: 0,
  resultDiffer: 0,
  errorFieldDiffer: { name: 0, message: 0, location: 0, found: 0, expected: 0 },
  expectedDiffersOnlyByDuplicates: 0,
  expectedDiffersBeyondDuplicates: 0,
  baselineOk: 0,
  baselineError: 0,
};
const examples = [];
const pathCounts = new Map();
const observations = [];

for (const sql of distinct) {
  for (const { variant, sql: input } of variantsOf(sql)) {
    counts.variants += 1;
    const a = outcomeOf(baseParser, input);
    const b = outcomeOf(candParser, input);
    if (a.ok) counts.baselineOk += 1;
    else counts.baselineError += 1;
    if (JSON.stringify(a) === JSON.stringify(b)) {
      counts.identical += 1;
      continue;
    }
    if (observationsArg) {
      observations.push({ scope: 'variant', sourceSha256: sha256(sql), variant, sqlSha256: sha256(input), options: { database: 'MySQL' }, baseline: outcomeOfParse(baseParser, input), candidate: outcomeOfParse(candParser, input) });
    }
    const fields = [];
    if (a.ok !== b.ok) {
      counts.outcomeKind += 1;
      fields.push('outcome');
    } else if (a.ok) {
      counts.resultDiffer += 1;
      fields.push('result');
      for (const d of diffValues(a.result, b.result)) pathCounts.set(`result ${d.path.replace(/\[\d+\]/g, '[*]')}`, (pathCounts.get(`result ${d.path.replace(/\[\d+\]/g, '[*]')}`) ?? 0) + 1);
    } else {
      for (const field of ['name', 'message', 'location', 'found']) {
        if (JSON.stringify(a[field]) !== JSON.stringify(b[field])) {
          counts.errorFieldDiffer[field] += 1;
          fields.push(field);
        }
      }
      if (JSON.stringify(a.expected) !== JSON.stringify(b.expected)) {
        counts.errorFieldDiffer.expected += 1;
        fields.push('expected');
        const onlyDup = JSON.stringify(dedupeEntries(a.expected)) === JSON.stringify(dedupeEntries(b.expected));
        if (onlyDup) counts.expectedDiffersOnlyByDuplicates += 1;
        else counts.expectedDiffersBeyondDuplicates += 1;
      }
    }
    if (examples.length < 20) {
      examples.push({ sql: input.slice(0, 200), variant, fields, baseline: a.ok ? 'ok' : a.message?.slice(0, 160), candidate: b.ok ? 'ok' : b.message?.slice(0, 160) });
    }
  }
}

const report = {
  schema: 'node-sql-parser-task15-semantics/v1',
  scored: false,
  baseline: BASELINE,
  candidate: candidatePath,
  distinctSql: distinct.length,
  counts,
  topResultPaths: [...pathCounts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10).map(([p, c]) => ({ path: p, count: c })),
  examples,
};
mkdirSync(path.dirname(path.resolve(outArg)), { recursive: true });
writeFileSync(path.resolve(outArg), `${JSON.stringify(report, null, 2)}\n`);
if (observationsArg) {
  writeFileSync(path.resolve(observationsArg), `${JSON.stringify({ schema: 'node-sql-parser-task15-observations/v1', observations }, null, 2)}\n`);
}
console.log(JSON.stringify({ written: outArg, counts }, null, 2));
