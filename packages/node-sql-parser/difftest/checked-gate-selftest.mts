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
  checkCorrections,
  loadApprovals,
  type Approval,
  type Json,
  type Observed,
} from '../bench/checked-corrections.mts';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_CORPUS_CALLS = 25610;
const EXPECTED_CORPUS_ERRORS = 7;

const pins = loadApprovals(APPROVALS_PATH);
const corpusPins = pins.filter((pin) => pin.scope === 'corpus');
const variantPins = pins.filter((pin) => pin.scope === 'variant');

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

test('the frozen baseline oracle has 25,610 calls with 7 errors', () => {
  const lines = gunzipSync(readFileSync(path.join(PACKAGE_DIR, 'bench', 'baseline', 'oracle-baseline.jsonl.gz')))
    .toString('utf8')
    .split('\n')
    .filter((line, i) => i > 0 && line.length > 0);
  assert.equal(lines.length, EXPECTED_CORPUS_CALLS);
  assert.equal(lines.filter((line) => JSON.parse(line).ok === false).length, EXPECTED_CORPUS_ERRORS);
});

console.log(`checked-gate-selftest: ${checks} checks passed`);
