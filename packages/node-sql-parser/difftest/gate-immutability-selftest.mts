// Self-test for the checked gate's immutability rules. It mutates approvals and candidate
// outcomes in memory only and never writes a tracked file.
//
//   node --import tsx difftest/gate-immutability-selftest.mts
//
// The existing checked-gate-selftest.mts covers the duplicate, stale, reordered-variant and
// changed-error-offset cases. This file repeats the approval conditions against the committed
// approvals and adds the candidate-outcome mutants that the existing file does not have.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVALS_PATH,
  checkCorrections,
  loadApprovals,
  type Approval,
  type Json,
  type Observed,
} from '../bench/checked-corrections.mts';
import { assertManifestIdentity, readFrozenIdentity } from '../bench/manifest.mjs';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T29_FIXTURE = path.join(PACKAGE_DIR, 'difftest', 'fixtures', 't29-control.mjs');
const BASELINE_BUNDLE = path.join(PACKAGE_DIR, 'bench', 'baseline', 'mysql.mjs');

// Encoded objects are { $t: 'obj', e: [[key, value], ...] }. Helpers below read and edit those pairs.
type Pair = [string, Json];
const entriesOf = (node: Json): Pair[] => {
  assert.ok(node !== null && typeof node === 'object' && !Array.isArray(node) && 'e' in node, 'expected encoded object');
  return (node as unknown as { e: Pair[] }).e;
};
function pairOf(node: Json, key: string): Pair {
  const found = entriesOf(node).find((pair) => pair[0] === key);
  assert.ok(found, `expected key ${key} in encoded object`);
  return found;
}

const pins = loadApprovals(APPROVALS_PATH);
// CTAS entries carry an R1 or R2 reason. Every other entry is a precedence approval. The tests below use
// the precedence group only, as before.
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
for (const pin of pins) {
  assert.ok(
    isCtasReason(pin.reason) || isTrimReason(pin.reason) || KNOWN_PRECEDENCE_REASON.test(pin.reason),
    `unknown approval reason: ${pin.reason}`,
  );
}
assert.equal(pins.length, 457, 'expected 457 approvals in total');
assert.equal(trimPins.length, 35, 'expected 35 TRIM approvals (34 variant, 1 corpus)');
assert.equal(trimPins.filter((pin) => pin.reason.startsWith('T1 (')).length, 2, 'expected 2 TRIM T1 approvals');
assert.equal(trimPins.filter((pin) => pin.reason.startsWith('T2 (')).length, 32, 'expected 32 TRIM T2 approvals');
assert.equal(trimPins.filter((pin) => pin.original.ok).length, 3, 'expected 3 TRIM approvals with an accepted baseline');
assert.deepEqual(trimPins.filter((pin) => pin.scope === 'corpus').map((pin) => pin.id), ['expression/function_edge_cases_error.sql#8'], 'expected one TRIM corpus approval');
assert.equal(precedencePins.length, 9, 'expected nine precedence approvals');
assert.equal(corpusPins.length, 1, 'expected one corpus precedence approval');
assert.equal(variantPins.length, 8, 'expected eight variant precedence approvals');
assert.equal(variantPins.filter((pin) => pin.original.ok).length, 3, 'expected three result precedence approvals');
assert.equal(variantPins.filter((pin) => !pin.original.ok).length, 5, 'expected five error precedence approvals');
assert.equal(ctasPins.length, 413, 'expected 413 CTAS approvals');
assert.equal(ctasPins.filter((pin) => pin.original.ok && !pin.corrected.ok).length, 175, 'expected 175 ok to err CTAS approvals');
assert.equal(ctasPins.filter((pin) => !pin.original.ok && !pin.corrected.ok).length, 238, 'expected 238 err to err CTAS approvals');

function observationFor(pin: Approval, candidate: Approval['corrected'] = pin.corrected): Observed {
  const common = { scope: pin.scope, sqlSha256: pin.sqlSha256, options: pin.options };
  if (pin.scope === 'corpus') {
    return { ...common, id: pin.id, baseline: pin.original, candidate };
  }
  return { ...common, sourceSha256: pin.sourceSha256, variant: pin.variant, baseline: pin.original, candidate };
}

const corpusPin = corpusPins[0];
const realCorpusObservation = observationFor(corpusPin);
const realVariantObservations = variantPins.map((pin) => observationFor(pin));

let checks = 0;
function test(name: string, fn: () => void): void {
  fn();
  checks += 1;
  console.log(`ok ${name}`);
}

// Returns a deep copy of the corpus pin's corrected value, with the candidate outcome wrapped as
// an observation. `mutate` changes the copy before the observation is built.
function corpusMutant(mutate: (root: Json) => void): Observed {
  const value = structuredClone(corpusPin.corrected.value) as Json;
  mutate(value);
  return observationFor(corpusPin, { ...corpusPin.corrected, value });
}

// Path to the corrected column expression: columns[0].expr.
function corrections(root: Json): { expr: Json; left: Pair; right: Pair } {
  const columns = pairOf(root, 'columns')[1] as unknown as Json[];
  const expr = pairOf(columns[0], 'expr')[1];
  return { expr, left: pairOf(expr, 'left'), right: pairOf(expr, 'right') };
}

test('real approvals: corpus and variant observations are all approved', () => {
  const corpus = checkCorrections('corpus', [realCorpusObservation], corpusPins);
  assert.equal(corpus.passed, true);
  assert.equal(corpus.approved, 1);
  const variant = checkCorrections('variant', realVariantObservations, variantPins);
  assert.equal(variant.passed, true);
  assert.equal(variant.approved, variantPins.length);
});

test('approval gate: missing approval fails', () => {
  const result = checkCorrections('corpus', [realCorpusObservation], []);
  assert.equal(result.passed, false);
  assert.equal(result.unexplained, 1);
});

test('approval gate: duplicate approval fails', () => {
  const result = checkCorrections('corpus', [realCorpusObservation], [corpusPin, corpusPin]);
  assert.equal(result.passed, false);
  assert.ok(result.duplicateKeys.length > 0);
});

test('approval gate: stale approval fails when its observation is gone', () => {
  const result = checkCorrections('corpus', [], corpusPins);
  assert.equal(result.passed, false);
  assert.equal(result.staleKeys.length, 1);
});

test('approval gate: reordered approvals fail', () => {
  const result = checkCorrections('variant', realVariantObservations, [...variantPins].reverse());
  assert.equal(result.passed, false);
  assert.equal(result.orderMismatch, true);
});

test('approval gate: changed approval fails when the pinned corrected value differs', () => {
  const value = structuredClone(corpusPin.corrected.value) as Json;
  pairOf(value, 'type')[1] = 'changed';
  const changedPin: Approval = { ...corpusPin, corrected: { ...corpusPin.corrected, value } };
  const result = checkCorrections('corpus', [realCorpusObservation], [changedPin]);
  assert.equal(result.passed, false);
  assert.deepEqual(result.changedKeys, [`corpus:${corpusPin.id}`]);
});

test('mutant wrong-first/right-second order: swapped operands are rejected', () => {
  const obs = corpusMutant((root) => {
    const { left, right } = corrections(root);
    [left[1], right[1]] = [right[1], left[1]];
  });
  assert.equal(checkCorrections('corpus', [obs], corpusPins).passed, false);
});

test('mutant leaked nested lists: an extra subquery list on the statement is rejected', () => {
  const obs = corpusMutant((root) => {
    entriesOf(root).push(['subqueryTables', []]);
  });
  assert.equal(checkCorrections('corpus', [obs], corpusPins).passed, false);
});

test('mutant changed inner column: the inner right number changes from 0 to 2', () => {
  const obs = corpusMutant((root) => {
    const inner = corrections(root).left[1];
    const innerRight = pairOf(inner, 'right')[1];
    pairOf(innerRight, 'value')[1] = 2;
  });
  assert.equal(checkCorrections('corpus', [obs], corpusPins).passed, false);
});

test('mutant lost parentheses: the nested && node is replaced by its left operand', () => {
  const obs = corpusMutant((root) => {
    const { left } = corrections(root);
    left[1] = pairOf(left[1], 'left')[1];
  });
  assert.equal(checkCorrections('corpus', [obs], corpusPins).passed, false);
});

test('mutant changed outer list: the column alias changes', () => {
  const obs = corpusMutant((root) => {
    const columns = pairOf(root, 'columns')[1] as unknown as Json[];
    pairOf(columns[0], 'as')[1] = 'changed_alias';
  });
  assert.equal(checkCorrections('corpus', [obs], corpusPins).passed, false);
});

test('mutant wrong error: a successful corrected parse is reported as an error', () => {
  const obs = observationFor(corpusPin, {
    ...corpusPin.corrected,
    ok: false,
    value: { $t: 'obj', e: [['message', 'wrong']] },
  });
  assert.equal(checkCorrections('corpus', [obs], corpusPins).passed, false);
});

test('mutant unrelated object: changing one variant candidate flags only that entry', () => {
  const observed = realVariantObservations.map((obs) => ({ ...obs }));
  const target = 1;
  const value: Json = { $t: 'obj', e: [['unrelated', true]] };
  observed[target] = observationFor(variantPins[target], { ...variantPins[target].corrected, value });
  const result = checkCorrections('variant', observed, variantPins);
  assert.equal(result.passed, false);
  assert.equal(result.changedKeys.length, 1);
  assert.equal(result.unexplained, 1);
  assert.equal(result.approved, variantPins.length - 1);
});

// Frozen files and manifest identity. Hashes come from HEAD through git show, which only reads.
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
function headSha256(relPath: string): string {
  const blob = execFileSync('git', ['show', `HEAD:./${relPath}`], { cwd: PACKAGE_DIR, maxBuffer: 64 * 1024 * 1024 });
  return sha256(blob);
}

test('manifest identity matches the frozen identity', () => {
  assertManifestIdentity(readFrozenIdentity().identitySha256);
});

test('frozen baseline bundle and T29 fixture match HEAD', () => {
  assert.equal(sha256(readFileSync(BASELINE_BUNDLE)), headSha256('bench/baseline/mysql.mjs'));
  assert.equal(sha256(readFileSync(T29_FIXTURE)), headSha256('difftest/fixtures/t29-control.mjs'));
});

console.log(`gate-immutability-selftest checks passed: ${checks}`);
