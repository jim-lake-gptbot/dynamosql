// Correction-aware checking for the MySQL parser gates.
//
// Every outcome that differs between the frozen Peggy baseline and the candidate is an
// observation. An observation is approved only when bench/approved-corrections.json has one
// entry with the same key whose pinned original outcome equals the baseline outcome and whose
// pinned corrected outcome equals the candidate outcome. Everything else is unexplained.
// A pinned entry with no matching observation is stale. Two entries with the same key are
// duplicated. Each of these fails the checked gate.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compareOracles, decodeValue, encodeValue } from './oracle.mjs';
import { projectReference } from '../difftest/nested-projection.mts';

export const APPROVALS_SCHEMA = 'node-sql-parser-approved-corrections/v1';
export const APPROVALS_PATH = new URL('./approved-corrections.json', import.meta.url).pathname;
export const CHECKED_OPTIONS = Object.freeze({ database: 'MySQL' });
export const VARIANT_NAMES: readonly string[] = ['full', 'cut25', 'cut50', 'cut75', 'junk50'];

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// One side of a comparison. `value` is the encoded success result, or the encoded error fields.
export interface Outcome {
  ok: boolean;
  value: Json;
}

export type Scope = 'corpus' | 'variant';

export interface Approval {
  scope: Scope;
  // corpus scope: corpus ID such as `expression/operator_logical_alias.sql#15`.
  id?: string;
  // variant scope: SHA-256 of the full corpus SQL string and the variant name.
  sourceSha256?: string;
  variant?: string;
  // SHA-256 of the exact parser input for this entry.
  sqlSha256: string;
  options: { database: string };
  reason: string;
  original: Outcome;
  corrected: Outcome & { verification: string };
}

export interface Observed {
  scope: Scope;
  id?: string;
  sourceSha256?: string;
  variant?: string;
  sqlSha256: string;
  options: { database: string };
  baseline: Outcome;
  candidate: Outcome;
}

export interface CheckResult {
  scope: Scope;
  raw: number;
  approved: number;
  unexplained: number;
  // Observed differences with no matching pin, or whose outcome differs from the pin.
  unexplainedKeys: string[];
  // Subset of unexplainedKeys whose key has a pin but whose outcome or input differs.
  changedKeys: string[];
  // Pins with no observed difference under their key.
  staleKeys: string[];
  // Keys that appear more than once in the pins or in the observations.
  duplicateKeys: string[];
  // True when the matched pins are not in the order the observations occur.
  orderMismatch: boolean;
  passed: boolean;
}

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export function keyOf(entry: { scope: Scope; id?: string; sourceSha256?: string; variant?: string }): string {
  if (entry.scope === 'corpus') return `corpus:${entry.id}`;
  return `variant:${entry.sourceSha256}:${entry.variant}`;
}

// Stable text for an outcome. Key order is part of the encoding, as in the oracle.
export function canonicalOutcome(outcome: Outcome): string {
  return JSON.stringify({ ok: outcome.ok, value: outcome.value });
}

function optionsEqual(a: { database: string }): boolean {
  return JSON.stringify(a) === JSON.stringify(CHECKED_OPTIONS);
}

function matches(observed: Observed, pin: Approval): boolean {
  return (
    optionsEqual(observed.options) &&
    observed.sqlSha256 === pin.sqlSha256 &&
    canonicalOutcome(observed.baseline) === canonicalOutcome(pin.original) &&
    canonicalOutcome(observed.candidate) === canonicalOutcome(pin.corrected)
  );
}

function duplicatesOf(keys: string[]): string[] {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].filter(([, n]) => n > 1).map(([key]) => key).sort();
}

// `observed` and `pins` must already be limited to one scope.
export function checkCorrections(scope: Scope, observed: Observed[], pins: Approval[]): CheckResult {
  for (const item of observed) {
    if (item.scope !== scope) throw new Error(`observation ${keyOf(item)} is not in scope ${scope}`);
  }
  for (const pin of pins) {
    if (pin.scope !== scope) throw new Error(`pin ${keyOf(pin)} is not in scope ${scope}`);
  }
  const pinByKey = new Map<string, Approval>();
  for (const pin of pins) {
    const key = keyOf(pin);
    if (!pinByKey.has(key)) pinByKey.set(key, pin);
  }
  const duplicateKeys = [...duplicatesOf(pins.map(keyOf)), ...duplicatesOf(observed.map(keyOf))];
  const seen = new Set<string>();
  const unexplainedKeys: string[] = [];
  const changedKeys: string[] = [];
  let approved = 0;
  for (const item of observed) {
    const key = keyOf(item);
    seen.add(key);
    const pin = pinByKey.get(key);
    if (!pin) {
      unexplainedKeys.push(key);
    } else if (matches(item, pin)) {
      approved += 1;
    } else {
      unexplainedKeys.push(key);
      changedKeys.push(key);
    }
  }
  const staleKeys = [...pinByKey.keys()].filter((key) => !seen.has(key)).sort();
  const observedOrder = observed.map(keyOf).filter((key) => pinByKey.has(key));
  const pinOrder = pins.map(keyOf).filter((key) => seen.has(key));
  const orderMismatch = JSON.stringify(observedOrder) !== JSON.stringify(pinOrder);
  const result: CheckResult = {
    scope,
    raw: observed.length,
    approved,
    unexplained: unexplainedKeys.length,
    unexplainedKeys,
    changedKeys,
    staleKeys,
    duplicateKeys,
    orderMismatch,
    passed: unexplainedKeys.length === 0 && staleKeys.length === 0 && duplicateKeys.length === 0 && !orderMismatch,
  };
  return result;
}

const isHex64 = (text: unknown): boolean => typeof text === 'string' && /^[0-9a-f]{64}$/.test(text);

function assertOutcome(where: string, outcome: unknown): void {
  if (typeof outcome !== 'object' || outcome === null) throw new Error(`${where}: outcome must be an object`);
  const { ok, value } = outcome as { ok?: unknown; value?: unknown };
  if (typeof ok !== 'boolean') throw new Error(`${where}: ok must be a boolean`);
  if (value === undefined) throw new Error(`${where}: value is required`);
}

// Reads and validates the committed pins. Any malformed entry throws.
export function loadApprovals(filePath: string = APPROVALS_PATH): Approval[] {
  const file = JSON.parse(readFileSync(filePath, 'utf8')) as { schema?: unknown; approvals?: unknown };
  if (file.schema !== APPROVALS_SCHEMA) throw new Error(`${filePath}: unexpected schema ${String(file.schema)}`);
  if (!Array.isArray(file.approvals)) throw new Error(`${filePath}: approvals must be an array`);
  const approvals = file.approvals as Approval[];
  approvals.forEach((pin, i) => {
    const where = `${filePath} approvals[${i}]`;
    if (pin.scope === 'corpus') {
      if (typeof pin.id !== 'string' || pin.id.length === 0) throw new Error(`${where}: corpus pin needs id`);
    } else if (pin.scope === 'variant') {
      if (!isHex64(pin.sourceSha256)) throw new Error(`${where}: variant pin needs sourceSha256`);
      if (!VARIANT_NAMES.includes(pin.variant ?? '')) throw new Error(`${where}: unknown variant ${String(pin.variant)}`);
    } else {
      throw new Error(`${where}: unknown scope ${String(pin.scope)}`);
    }
    if (!isHex64(pin.sqlSha256)) throw new Error(`${where}: sqlSha256 must be 64 hex characters`);
    if (!optionsEqual(pin.options)) throw new Error(`${where}: options must equal ${JSON.stringify(CHECKED_OPTIONS)}`);
    if (typeof pin.reason !== 'string' || pin.reason.length === 0) throw new Error(`${where}: reason is required`);
    assertOutcome(`${where}.original`, pin.original);
    assertOutcome(`${where}.corrected`, pin.corrected);
    if (typeof pin.corrected.verification !== 'string' || pin.corrected.verification.length === 0) {
      throw new Error(`${where}: corrected.verification is required`);
    }
  });
  const keys = approvals.map(keyOf);
  const dup = duplicatesOf(keys);
  if (dup.length > 0) throw new Error(`${filePath}: duplicate pins ${dup.join(', ')}`);
  return approvals;
}

// Builds an Outcome from a parser result or from an error. Error fields are kept as recorded.
export function outcomeFromRecord(record: { ok: boolean; result?: Json; error?: Json }): Outcome {
  return record.ok ? { ok: true, value: record.result ?? null } : { ok: false, value: record.error ?? null };
}

export interface LineRecord {
  id: string;
  ok: boolean;
  result?: Json;
  error?: Json;
}

// Pin-form outcome of one oracle line. The line already holds the encoded result or error.
export function lineOutcome(line: LineRecord): Outcome {
  return line.ok ? { ok: true, value: line.result ?? null } : { ok: false, value: line.error ?? null };
}

// Pin-form outcome of one parser call. An error keeps name, message, location, found and expected.
export function outcomeOfParse(parser: { astify(sql: string, options: object): unknown }, sql: string): Outcome {
  try {
    return { ok: true, value: encodeValue(parser.astify(sql, { ...CHECKED_OPTIONS })) as Json };
  } catch (err) {
    const e = (err !== null && typeof err === 'object' ? err : {}) as Record<string, unknown>;
    const fields = { name: e.name, message: e.message, location: e.location, found: e.found, expected: e.expected };
    return { ok: false, value: encodeValue(fields) as Json };
  }
}

export function loadScopedApprovals(scope: Scope): Approval[] {
  return loadApprovals().filter((pin) => pin.scope === scope);
}

// The reference outcome with nested wrapper lists removed, in encoded form. Only a success is
// projected: it is decoded, projected as astify and encoded again. An error is returned unchanged.
export function projectedReferenceOutcome(baseline: Outcome): Outcome {
  if (!baseline.ok) return baseline;
  return { ok: true, value: encodeValue(projectReference('astify', decodeValue(baseline.value))) as Json };
}

// True when the projected reference and the candidate differ in any encoded detail: the ok flag,
// own keys, key order, undefined, holes or values. The candidate is never projected or changed.
export function projectedOutcomeDiffers(baseline: Outcome, candidate: Outcome): boolean {
  return canonicalOutcome(projectedReferenceOutcome(baseline)) !== canonicalOutcome(candidate);
}

export interface ProjectionCounts {
  // Corpus calls whose raw outcomes differ, before projection.
  rawDifferingIds: number;
  // Raw differences that disappear once the reference is projected. Only the list keys differed.
  explainedByProjection: number;
  explainedIds: string[];
}

// Corpus-level check of two oracle files. Uses the same comparator as the strict gate.
// The caller supplies the corpus pins, so strict callers pass none and never read the file.
// Pins match raw outcomes. Differences that vanish under projection are counted separately
// and are not sent to the pin check.
export function checkCorpusOracles(
  baseline: { lines: string[] },
  candidate: { lines: string[] },
  sqlFor: (id: string) => string,
  pins: Approval[],
) {
  const rawIds = new Set<string>();
  const comparison = compareOracles(baseline, candidate, {
    onDifference: ({ id }: { id: string }) => {
      rawIds.add(id);
    },
  });
  const observed: Observed[] = [];
  const explainedIds: string[] = [];
  // Every successful candidate line is checked against the projected reference, including lines
  // whose raw text is identical or differs only in key order. A raw difference that projection
  // explains is counted in explainedIds and is not sent to the pins.
  if (comparison.sequenceMatch) {
    baseline.lines.forEach((lineA, i) => {
      const a = JSON.parse(lineA) as LineRecord;
      const b = JSON.parse(candidate.lines[i]) as LineRecord;
      const rawBaseline = lineOutcome(a);
      const rawCandidate = lineOutcome(b);
      if (projectedOutcomeDiffers(rawBaseline, rawCandidate)) {
        observed.push({
          scope: 'corpus',
          id: a.id,
          sqlSha256: sha256(sqlFor(a.id)),
          options: { ...CHECKED_OPTIONS },
          baseline: rawBaseline,
          candidate: rawCandidate,
        });
      } else if (rawIds.has(a.id)) {
        explainedIds.push(a.id);
      }
    });
  }
  const check = checkCorrections('corpus', observed, pins);
  const accounted = comparison.identicalIds + comparison.orderOnlyIds + comparison.differingIds === comparison.ids;
  const projection: ProjectionCounts = {
    rawDifferingIds: comparison.differingIds,
    explainedByProjection: explainedIds.length,
    explainedIds,
  };
  return { comparison, check, projection, accounted, passed: comparison.sequenceMatch && accounted && check.passed };
}
