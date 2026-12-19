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
// Each parser is called exactly once per input. The diff and the approval record (--observations)
// both derive from that one captured outcome, so they cannot disagree.
//
//   node bench/investigation/task15-semantics.mjs --build <probe.mjs> --out <json> [--observations <json>]

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertManifestIdentity, readFrozenIdentity } from '../manifest.mjs';
import { diffValues, encodeValue } from '../oracle.mjs';
import { projectedOutcomeDiffers, sha256 } from '../checked-corrections.mts';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const BASELINE = path.join(PACKAGE_DIR, 'bench', 'baseline', 'mysql.mjs');
const OPTIONS = { database: 'MySQL' };

export function variantsOf(sql) {
  const out = [{ variant: 'full', sql }];
  for (const [name, frac] of [['cut25', 0.25], ['cut50', 0.5], ['cut75', 0.75]]) {
    const cut = sql.slice(0, Math.floor(sql.length * frac));
    if (cut.length > 0) out.push({ variant: name, sql: cut });
  }
  const mid = Math.floor(sql.length / 2);
  out.push({ variant: 'junk50', sql: `${sql.slice(0, mid)} @@ ${sql.slice(mid)}` });
  return out;
}

// One astify call. A success keeps the parsed value. A failure keeps the five error fields.
export function captureOutcome(parser, sql) {
  try {
    return { ok: true, value: parser.astify(sql, { ...OPTIONS }) };
  } catch (err) {
    const isObj = err !== null && typeof err === 'object';
    return {
      ok: false,
      value: {
        name: isObj ? err.name : undefined,
        message: isObj ? err.message : String(err),
        location: isObj ? err.location : undefined,
        found: isObj ? err.found : undefined,
        expected: isObj ? err.expected : undefined,
      },
    };
  }
}

// The shape compared for the diff.
function diffShape(captured) {
  if (captured.ok) return { ok: true, result: encodeValue(captured.value) };
  const f = captured.value;
  return {
    ok: false,
    name: f.name,
    message: f.message,
    location: encodeValue(f.location),
    found: encodeValue(f.found),
    expected: encodeValue(f.expected),
  };
}

// The shape stored in the approval record. It matches outcomeOfParse in checked-corrections.mts.
function observationShape(captured) {
  return { ok: captured.ok, value: encodeValue(captured.value) };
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

// cases: [{ variant, source, sql }]. `source` is the distinct corpus string, `sql` is the input given to both parsers.
export function runSemantics({ baseParser, candParser, cases, withObservations = false }) {
  const counts = {
    variants: 0,
    identical: 0,
    rawDiffering: 0,
    explainedByProjection: 0,
    projectionOnly: 0,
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

  for (const { variant, source, sql } of cases) {
    counts.variants += 1;
    const baseCap = captureOutcome(baseParser, sql);
    const candCap = captureOutcome(candParser, sql);
    const a = diffShape(baseCap);
    const b = diffShape(candCap);
    if (a.ok) counts.baselineOk += 1;
    else counts.baselineError += 1;
    const rawSame = JSON.stringify(a) === JSON.stringify(b);
    if (rawSame) counts.identical += 1;
    else counts.rawDiffering += 1;
    // Checked comparison. Two successes are compared with the reference's nested wrapper lists removed,
    // on every case, including raw-equal and key-order-only ones. Other outcomes compare raw.
    const baseShape = observationShape(baseCap);
    const candShape = observationShape(candCap);
    const checkedDiffers = baseCap.ok && candCap.ok ? projectedOutcomeDiffers(baseShape, candShape) : !rawSame;
    if (!rawSame && !checkedDiffers) counts.explainedByProjection += 1;
    if (rawSame && checkedDiffers) counts.projectionOnly += 1;
    if (withObservations && checkedDiffers) {
      observations.push({
        scope: 'variant',
        sourceSha256: sha256(source),
        variant,
        sqlSha256: sha256(sql),
        options: { ...OPTIONS },
        baseline: baseShape,
        candidate: candShape,
      });
    }
    if (rawSame) continue;
    const fields = [];
    if (a.ok !== b.ok) {
      counts.outcomeKind += 1;
      fields.push('outcome');
    } else if (a.ok) {
      counts.resultDiffer += 1;
      fields.push('result');
      for (const d of diffValues(a.result, b.result)) {
        const key = `result ${d.path.replace(/\[\d+\]/g, '[*]')}`;
        pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
      }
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
      examples.push({ sql: sql.slice(0, 200), variant, fields, baseline: a.ok ? 'ok' : a.message?.slice(0, 160), candidate: b.ok ? 'ok' : b.message?.slice(0, 160) });
    }
  }

  return {
    counts,
    examples,
    topResultPaths: [...pathCounts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10).map(([p, c]) => ({ path: p, count: c })),
    observations,
  };
}

async function main() {
  const argAfter = (name) => {
    const at = process.argv.indexOf(name);
    if (at === -1 || at + 1 >= process.argv.length) return null;
    return process.argv[at + 1];
  };
  const buildArg = argAfter('--build');
  const outArg = argAfter('--out');
  const observationsArg = argAfter('--observations');
  if (!buildArg || !outArg) throw new Error('usage: --build <probe.mjs> --out <json> [--observations <json>]');

  // The committed baseline must match the SHA-256 recorded in bench/baseline/identity.json.
  const baselineIdentity = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'bench', 'baseline', 'identity.json'), 'utf8'));
  const baselineSha256 = createHash('sha256').update(readFileSync(BASELINE)).digest('hex');
  if (baselineSha256 !== baselineIdentity.baseline.sha256) {
    throw new Error(`baseline ${BASELINE} has sha256 ${baselineSha256}; identity.json records ${baselineIdentity.baseline.sha256}`);
  }
  const candidatePath = realpathSync(path.resolve(buildArg));

  const frozen = readFrozenIdentity();
  const manifest = assertManifestIdentity(frozen.identitySha256);
  const distinct = [...new Set(manifest.inputs.map((input) => input.sql))];
  const cases = distinct.flatMap((source) => variantsOf(source).map(({ variant, sql }) => ({ variant, source, sql })));

  const baseMod = await import(pathToFileURL(BASELINE).href);
  const candMod = await import(pathToFileURL(candidatePath).href);
  const result = runSemantics({
    baseParser: new baseMod.Parser(),
    candParser: new candMod.Parser(),
    cases,
    withObservations: observationsArg !== null,
  });

  const report = {
    schema: 'node-sql-parser-task15-semantics/v1',
    scored: false,
    baseline: BASELINE,
    candidate: candidatePath,
    distinctSql: distinct.length,
    counts: result.counts,
    topResultPaths: result.topResultPaths,
    examples: result.examples,
  };
  mkdirSync(path.dirname(path.resolve(outArg)), { recursive: true });
  writeFileSync(path.resolve(outArg), `${JSON.stringify(report, null, 2)}\n`);
  if (observationsArg) {
    writeFileSync(path.resolve(observationsArg), `${JSON.stringify({ schema: 'node-sql-parser-task15-observations/v1', observations: result.observations }, null, 2)}\n`);
  }
  console.log(JSON.stringify({ written: outArg, counts: result.counts }, null, 2));
}

const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) await main();
