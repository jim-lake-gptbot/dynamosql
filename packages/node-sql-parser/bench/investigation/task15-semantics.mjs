// BENCH.md section 3, task 15: untimed semantic check of a candidate build against the committed
// reference build (bench/reference/mysql.mjs).
//
// The oracle (bench/mysql.mjs --compare) records result, name, message and location. It does not
// record the raw `expected` list of a Peggy SyntaxError, `found`, or anything else on the error
// object. Probes that change expectation tracking can change those fields without changing the
// oracle. This check runs both builds, in one process, on every distinct corpus string and on four
// variants of each: the full string, cuts at 25%, 50% and 75%, and a junk token inserted at 50%.
// Comparison is strict raw equality. A case is identical only when the encoded outcome matches
// exactly, including key order, rejection text and the full expected list. For errors the name,
// message, location, found, and expected list are reported separately. It also reports whether an
// `expected` difference is only duplicate entries (the same list after removing repeats, first
// occurrence kept).
//
// Each parser is called exactly once per input.
//
//   node bench/investigation/task15-semantics.mjs [--build <candidate.mjs>] --out <json>
//
// --build defaults to build/mysql.mjs. The run exits 1 unless identical and variants both equal
// EXPECTED_VARIANTS.

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readReference, REFERENCE_DIR } from '../compare.mjs';
import { assertManifestIdentity, readFrozenIdentity } from '../manifest.mjs';
import { diffValues, encodeValue } from '../oracle.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const REFERENCE_MJS = path.join(REFERENCE_DIR, 'mysql.mjs');
const DEFAULT_BUILD = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
// Count of variantsOf() cases over the FROZEN manifest: 24,941 distinct strings, each contributing
// the full string, every non-empty floor(25/50/75%)-length cut, and the junk insert => 124,705.
// Derived from the variant rules plus the frozen identity 114df6c9b652…, not from any candidate run.
// (The legacy 115,990 predates the frozen export; the drifted working tree gives 124,490.)
const EXPECTED_VARIANTS = 124705;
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
export function runSemantics({ refParser, candParser, cases }) {
  const counts = {
    variants: 0,
    identical: 0,
    rawDiffering: 0,
    outcomeKind: 0,
    resultDiffer: 0,
    errorFieldDiffer: { name: 0, message: 0, location: 0, found: 0, expected: 0 },
    expectedDiffersOnlyByDuplicates: 0,
    expectedDiffersBeyondDuplicates: 0,
    referenceOk: 0,
    referenceError: 0,
  };
  const examples = [];
  const pathCounts = new Map();

  for (const { variant, sql } of cases) {
    counts.variants += 1;
    const a = diffShape(captureOutcome(refParser, sql));
    const b = diffShape(captureOutcome(candParser, sql));
    if (a.ok) counts.referenceOk += 1;
    else counts.referenceError += 1;
    if (JSON.stringify(a) === JSON.stringify(b)) {
      counts.identical += 1;
      continue;
    }
    counts.rawDiffering += 1;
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
      examples.push({ sql: sql.slice(0, 200), variant, fields, reference: a.ok ? 'ok' : a.message?.slice(0, 160), candidate: b.ok ? 'ok' : b.message?.slice(0, 160) });
    }
  }

  return {
    counts,
    examples,
    topResultPaths: [...pathCounts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10).map(([p, c]) => ({ path: p, count: c })),
  };
}

async function main() {
  const argAfter = (name) => {
    const at = process.argv.indexOf(name);
    if (at === -1 || at + 1 >= process.argv.length) return null;
    return process.argv[at + 1];
  };
  const buildArg = argAfter('--build') ?? DEFAULT_BUILD;
  const outArg = argAfter('--out');
  if (!outArg) throw new Error('usage: [--build <candidate.mjs>] --out <json>');

  // Throws on any integrity mismatch of the committed reference (bundle, oracle, workload identity).
  readReference();

  const candidatePath = realpathSync(path.resolve(buildArg));
  const frozen = readFrozenIdentity();
  const manifest = assertManifestIdentity(frozen.identitySha256);
  const distinct = [...new Set(manifest.inputs.map((input) => input.sql))];
  const cases = distinct.flatMap((source) => variantsOf(source).map(({ variant, sql }) => ({ variant, source, sql })));

  const refMod = await import(pathToFileURL(REFERENCE_MJS).href);
  const candMod = await import(pathToFileURL(candidatePath).href);
  const result = runSemantics({
    refParser: new refMod.Parser(),
    candParser: new candMod.Parser(),
    cases,
  });
  const passed = result.counts.identical === EXPECTED_VARIANTS && result.counts.variants === EXPECTED_VARIANTS;

  const report = {
    schema: 'node-sql-parser-task15-semantics/v1',
    reference: REFERENCE_MJS,
    candidate: candidatePath,
    distinctSql: distinct.length,
    expectedVariants: EXPECTED_VARIANTS,
    passed,
    counts: result.counts,
    topResultPaths: result.topResultPaths,
    examples: result.examples,
  };
  mkdirSync(path.dirname(path.resolve(outArg)), { recursive: true });
  writeFileSync(path.resolve(outArg), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ written: outArg, passed, counts: result.counts }, null, 2));
  process.exitCode = passed ? 0 : 1;
}

const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) await main();
