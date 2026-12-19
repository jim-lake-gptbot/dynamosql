// Self-test for the checked gate. Feeds the real pins and mutated outcomes into the same
// checker the gates use, and asserts that every mutation is rejected.
//
//   npx tsx difftest/checked-gate-selftest.mts

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  APPROVALS_PATH,
  checkCorpusOracles,
  checkCorrections,
  loadApprovals,
  type Approval,
  type Json,
  type Observed,
} from '../bench/checked-corrections.mts';
import { readOracleFile } from '../bench/oracle.mjs';
import { assertManifestIdentity, readFrozenIdentity } from '../bench/manifest.mjs';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_CORPUS_CALLS = 25610;
const EXPECTED_CORPUS_ERRORS = 7;

const pins = loadApprovals(APPROVALS_PATH);
// Entries written by difftest/ctas-empty-tail-approvals.mts carry an R1 or R2 reason. Every other
// entry is a precedence approval. The mutation tests below use the precedence group only.
const isCtasReason = (reason: string): boolean => reason.startsWith('R1 (') || reason.startsWith('R2 (');
// TRIM entries carry a T1 or T2 reason (difftest/trim-approvals.mts).
const isTrimReason = (reason: string): boolean =>
  reason.startsWith('T1 (') || reason.startsWith('T2 (') || reason.startsWith('Correction 2: TRIM');
const KNOWN_PRECEDENCE_REASON = /^(Frozen Peggy groups|Dangling \|\|)/;
const ctasPins = pins.filter((pin) => isCtasReason(pin.reason));
const trimPins = pins.filter((pin) => isTrimReason(pin.reason));
const precedencePins = pins.filter((pin) => !isCtasReason(pin.reason) && !isTrimReason(pin.reason));
const corpusPins = precedencePins.filter((pin) => pin.scope === 'corpus');
const variantPins = precedencePins.filter((pin) => pin.scope === 'variant');

function observationFor(pin: Approval): Observed {
  const common = { scope: pin.scope, sqlSha256: pin.sqlSha256, options: pin.options };
  if (pin.scope === 'corpus') {
    return { ...common, id: pin.id, baseline: pin.original, candidate: pin.corrected };
  }
  return {
    ...common,
    sourceSha256: pin.sourceSha256,
    variant: pin.variant,
    baseline: pin.original,
    candidate: pin.corrected,
  };
}

function cloneWithOffsetBumped(value: Json): Json {
  const text = JSON.stringify(value);
  const bumped = text.replace(/\["offset",(\d+)\]/, (_, n: string) => `["offset",${Number(n) + 1}]`);
  assert.notEqual(bumped, text, 'expected an encoded error offset to mutate');
  return JSON.parse(bumped) as Json;
}

let checks = 0;
function test(name: string, fn: () => void): void {
  fn();
  checks += 1;
  console.log(`ok ${name}`);
}

test('real pins: corpus and variant observations are all approved', () => {
  const corpus = checkCorrections('corpus', corpusPins.map(observationFor), corpusPins);
  assert.equal(corpus.raw, 1);
  assert.equal(corpus.approved, 1);
  assert.equal(corpus.unexplained, 0);
  assert.equal(corpus.passed, true);

  const variant = checkCorrections('variant', variantPins.map(observationFor), variantPins);
  assert.equal(variant.raw, 8);
  assert.equal(variant.approved, 8);
  assert.equal(variant.unexplained, 0);
  assert.equal(variant.passed, true);

  const ctas = checkCorrections('variant', ctasPins.map(observationFor), ctasPins);
  assert.equal(ctas.raw, 413);
  assert.equal(ctas.approved, 413);
  assert.equal(ctas.unexplained, 0);
  assert.equal(ctas.passed, true);
});

test('pins split by reason: 1 corpus and 8 variant precedence entries (3 result, 5 error), 413 CTAS variant entries (175 ok to err, 238 err to err), 34 TRIM variant entries (2 T1, 32 T2) and 1 TRIM corpus entry, 457 total', () => {
  for (const pin of pins) {
    assert.ok(
      isCtasReason(pin.reason) || isTrimReason(pin.reason) || KNOWN_PRECEDENCE_REASON.test(pin.reason),
      `unknown approval reason: ${pin.reason}`,
    );
  }
  assert.equal(pins.length, 457);
  assert.equal(trimPins.length, 35);
  assert.equal(trimPins.filter((pin) => pin.reason.startsWith('T1 (')).length, 2);
  assert.equal(trimPins.filter((pin) => pin.reason.startsWith('T2 (')).length, 32);
  assert.deepEqual(trimPins.filter((pin) => pin.scope === 'corpus').map((pin) => pin.id), ['expression/function_edge_cases_error.sql#8']);
  assert.equal(trimPins.filter((pin) => pin.original.ok).length, 3);
  assert.equal(precedencePins.length, 9);
  assert.equal(corpusPins.length, 1);
  assert.equal(corpusPins[0].id, 'expression/operator_logical_alias.sql#15');
  assert.equal(variantPins.length, 8);
  assert.equal(variantPins.filter((pin) => pin.original.ok).length, 3);
  assert.equal(variantPins.filter((pin) => !pin.original.ok).length, 5);
  assert.equal(ctasPins.length, 413);
  assert.equal(ctasPins.filter((pin) => pin.original.ok && !pin.corrected.ok).length, 175);
  assert.equal(ctasPins.filter((pin) => !pin.original.ok && !pin.corrected.ok).length, 238);
});

test('pins split into 1 corpus entry (grouping) and 8 variant entries (3 result, 5 error)', () => {
  assert.equal(corpusPins.length, 1);
  assert.equal(corpusPins[0].id, 'expression/operator_logical_alias.sql#15');
  assert.equal(variantPins.length, 8);
  assert.equal(variantPins.filter((pin) => pin.original.ok).length, 3);
  assert.equal(variantPins.filter((pin) => !pin.original.ok).length, 5);
});

test('rejects the old grouping: the observed candidate is the frozen-Peggy tree', () => {
  const pin = corpusPins[0];
  const observed: Observed = { ...observationFor(pin), candidate: pin.original };
  const result = checkCorrections('corpus', [observed], corpusPins);
  assert.equal(result.passed, false);
  assert.equal(result.unexplained, 1);
  assert.deepEqual(result.changedKeys, [`corpus:${pin.id}`]);
});

test('rejects a changed error offset in a pinned variant error', () => {
  const pin = variantPins.find((p) => !p.original.ok);
  assert.ok(pin, 'a pinned error variant is required');
  const observed: Observed = {
    ...observationFor(pin),
    candidate: { ok: false, value: cloneWithOffsetBumped(pin.corrected.value) },
  };
  const result = checkCorrections('variant', [observed], [pin]);
  assert.equal(result.passed, false);
  assert.equal(result.unexplained, 1);
  assert.equal(result.changedKeys.length, 1);
});

test('rejects an extra mismatch that has no pin', () => {
  const observed = variantPins.map(observationFor);
  const extra: Observed = { ...observed[0], variant: 'junk50', sourceSha256: 'f'.repeat(64) };
  const result = checkCorrections('variant', [...observed, extra], variantPins);
  assert.equal(result.passed, false);
  assert.equal(result.unexplained, 1);
  assert.equal(result.approved, 8);
});

test('rejects a stale exception whose observation is gone', () => {
  const observed = variantPins.slice(1).map(observationFor);
  const result = checkCorrections('variant', observed, variantPins);
  assert.equal(result.passed, false);
  assert.equal(result.staleKeys.length, 1);
  assert.equal(result.unexplained, 0);
});

test('rejects a duplicated pin in the checker', () => {
  const observed = corpusPins.map(observationFor);
  const result = checkCorrections('corpus', observed, [...corpusPins, ...corpusPins]);
  assert.equal(result.passed, false);
  assert.equal(result.duplicateKeys.length, 1);
});

test('rejects an observation order that differs from the pins', () => {
  const observed = variantPins.map(observationFor).reverse();
  const result = checkCorrections('variant', observed, variantPins);
  assert.equal(result.passed, false);
  assert.equal(result.orderMismatch, true);
});

test('loadApprovals rejects a duplicated entry in the committed file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'checked-selftest-'));
  try {
    const file = path.join(dir, 'approved-corrections.json');
    const data = JSON.parse(readFileSync(APPROVALS_PATH, 'utf8')) as { approvals: Approval[] };
    data.approvals.push(data.approvals[0]);
    writeFileSync(file, JSON.stringify(data));
    assert.throws(() => loadApprovals(file), /duplicate pins/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Checked mode must fail closed: a missing, unparseable or wrong-schema approvals file throws,
// so no caller can treat an unreadable file as an empty pin list.
function withTempFile(contents: string | null, fn: (file: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'checked-selftest-'));
  try {
    const file = path.join(dir, 'approved-corrections.json');
    if (contents !== null) writeFileSync(file, contents);
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('checked mode fails closed when the approvals file is missing', () => {
  withTempFile(null, (file) => {
    assert.throws(() => loadApprovals(file), /ENOENT/);
  });
});

test('checked mode fails closed on invalid JSON in the approvals file', () => {
  withTempFile('{"schema": "node-sql-parser-approved-corrections/v1", "approvals": [', (file) => {
    assert.throws(() => loadApprovals(file), SyntaxError);
  });
});

test('checked mode fails closed on a wrong schema', () => {
  withTempFile(JSON.stringify({ schema: 'node-sql-parser-approved-corrections/v0', approvals: [] }), (file) => {
    assert.throws(() => loadApprovals(file), /unexpected schema/);
  });
});

test('checked mode fails closed when approvals is not an array', () => {
  withTempFile(JSON.stringify({ schema: 'node-sql-parser-approved-corrections/v1', approvals: {} }), (file) => {
    assert.throws(() => loadApprovals(file), /approvals must be an array/);
  });
});

// Strict comparison must work with no approvals file at all. It passes an empty pin list, so
// it never reads bench/approved-corrections.json.
test('strict corpus comparison passes with no pins and no approvals file', () => {
  const line = '{"id":"a","ok":true,"result":1}';
  const result = checkCorpusOracles({ lines: [line] }, { lines: [line] }, () => 'SELECT 1', []);
  assert.equal(result.comparison.differingIds, 0);
  assert.equal(result.check.raw, 0);
  assert.equal(result.passed, true);
});

test('checked corpus comparison with an empty pin list rejects a difference', () => {
  const baseline = { lines: ['{"id":"a","ok":true,"result":1}'] };
  const candidate = { lines: ['{"id":"a","ok":true,"result":2}'] };
  const result = checkCorpusOracles(baseline, candidate, () => 'SELECT 1', []);
  assert.equal(result.passed, false);
  assert.equal(result.check.unexplained, 1);
});

test('the frozen baseline oracle has 25,610 calls with 7 errors', () => {
  const lines = gunzipSync(readFileSync(path.join(PACKAGE_DIR, 'bench', 'baseline', 'oracle-baseline.jsonl.gz')))
    .toString('utf8')
    .split('\n')
    .filter((line, i) => i > 0 && line.length > 0);
  assert.equal(lines.length, EXPECTED_CORPUS_CALLS);
  assert.equal(lines.filter((line) => JSON.parse(line).ok === false).length, EXPECTED_CORPUS_ERRORS);
});

// Restoration mutants. The candidate lines come from the last `--compare` run. Each mutant
// replaces candidate lines with the frozen baseline text, in memory only, and must fail.
const baselineLines = gunzipSync(readFileSync(path.join(PACKAGE_DIR, 'bench', 'baseline', 'oracle-baseline.jsonl.gz')))
  .toString('utf8')
  .split('\n')
  .filter((line, i) => i > 0 && line.length > 0);
const candidateLines = readOracleFile(path.join(PACKAGE_DIR, 'bench-results', 'oracle-candidate.jsonl')).lines;
const sqlById = new Map(
  assertManifestIdentity(readFrozenIdentity().identitySha256).inputs.map((input: { id: string; sql: string }) => [
    input.id,
    input.sql,
  ]),
);
const sqlFor = (id: string): string => {
  const sql = sqlById.get(id);
  if (sql === undefined) throw new Error(`unknown corpus id ${id}`);
  return sql;
};
const idOf = (line: string): string => (JSON.parse(line) as { id: string }).id;
const SINGLE_ID = 'ctas_types/ctas_derived_defaults.sql#9';
const APPROVED_ID = corpusPins[0].id;

test('the real candidate passes the checked corpus comparison with one raw difference', () => {
  assert.equal(candidateLines.length, EXPECTED_CORPUS_CALLS);
  const result = checkCorpusOracles({ lines: baselineLines }, { lines: candidateLines }, sqlFor, corpusPins);
  assert.equal(result.passed, true);
  assert.equal(result.check.raw, 1);
  assert.equal(result.projection.explainedByProjection, 1104);
});

test('restoring all projection-only candidate lines to frozen values fails the checked comparison', () => {
  const restored = candidateLines.map((line, i) => (idOf(line) === APPROVED_ID ? line : baselineLines[i]));
  const result = checkCorpusOracles({ lines: baselineLines }, { lines: restored }, sqlFor, corpusPins);
  assert.equal(result.passed, false);
  assert.equal(result.check.unexplained, 1104);
  assert.equal(result.check.approved, 1);
  assert.equal(result.check.changedKeys.length, 0);
  assert.ok(result.check.unexplainedKeys.includes(`corpus:${SINGLE_ID}`));
});

test('restoring one projection-only candidate line to its frozen value fails the checked comparison', () => {
  const index = candidateLines.findIndex((line) => idOf(line) === SINGLE_ID);
  assert.notEqual(index, -1, `${SINGLE_ID} must be in the candidate`);
  const restored = candidateLines.map((line, i) => (i === index ? baselineLines[i] : line));
  const result = checkCorpusOracles({ lines: baselineLines }, { lines: restored }, sqlFor, corpusPins);
  assert.equal(result.passed, false);
  assert.deepEqual(result.check.unexplainedKeys, [`corpus:${SINGLE_ID}`]);
  assert.equal(result.check.approved, 1);
});

console.log(`checked-gate-selftest: ${checks} checks passed`);
