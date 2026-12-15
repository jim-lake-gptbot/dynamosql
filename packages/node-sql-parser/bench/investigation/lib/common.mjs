// Shared helpers for the investigation scripts (BENCH.md section 3, tasks 7, 9, 11, 13).
// Reads the frozen manifest and baseline oracle, checks their identities, and selects representative IDs.
// Reads only. Writes nothing under bench-results/ except through the caller's own output path.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCorpusManifest, readFrozenIdentity } from '../../manifest.mjs';
import { encodeValue, errorRecord, readOracleFile } from '../../oracle.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'));
export const RESULTS_DIR = path.join(PACKAGE_DIR, 'bench-results');
export const INVESTIGATION_DIR = path.join(RESULTS_DIR, 'investigation');
export const BASELINE_PATH = path.join(RESULTS_DIR, 'oracle-baseline.jsonl');
export const BASELINE_META_PATH = path.join(RESULTS_DIR, 'oracle-baseline.meta.json');
export const SHA = (buf) => createHash('sha256').update(buf).digest('hex');

// Loads the manifest, checks it against the frozen identity, and returns inputs in manifest order.
export function loadInputs() {
  const frozen = readFrozenIdentity();
  const manifest = buildCorpusManifest();
  if (manifest.identitySha256 !== frozen.identitySha256) {
    throw new Error(`manifest drift: frozen ${frozen.identitySha256}, current ${manifest.identitySha256}`);
  }
  return {
    identitySha256: manifest.identitySha256,
    records: manifest.records,
    inputs: manifest.inputs,
  };
}

// Loads the baseline oracle. Checks its SHA-256 against the meta file, then returns one parsed outcome per ID.
export function loadBaseline(inputs) {
  const meta = JSON.parse(readFileSync(BASELINE_META_PATH, 'utf8'));
  const { lines, sha256 } = readOracleFile(BASELINE_PATH);
  if (sha256 !== meta.sha256) throw new Error(`baseline oracle digest ${sha256} != meta ${meta.sha256}`);
  if (lines.length !== inputs.length) throw new Error(`baseline has ${lines.length} lines, manifest ${inputs.length}`);
  const byId = new Map();
  inputs.forEach((input, i) => {
    const rec = JSON.parse(lines[i]);
    if (rec.id !== input.id) throw new Error(`baseline order mismatch at ${i}: ${rec.id} vs ${input.id}`);
    byId.set(input.id, rec);
  });
  return { sha256, meta, byId };
}

// Outcome in the oracle encoding. `thunk` returns the raw astify value or throws.
// Returns { ok, encoded, error } where `encoded` is JSON text in the same form the baseline stores.
export function outcomeFromThunk(thunk) {
  try {
    const value = thunk();
    return { ok: true, encoded: JSON.stringify(encodeValue(value)), value };
  } catch (err) {
    const rec = errorRecord(err);
    return { ok: false, encoded: JSON.stringify(encodeValue(rec)), error: rec };
  }
}

// Compares a live outcome with the baseline record for the same ID.
export function matchesBaseline(outcome, baselineRec) {
  if (outcome.ok !== baselineRec.ok) return false;
  const expected = baselineRec.ok ? baselineRec.result : baselineRec.error;
  return outcome.encoded === JSON.stringify(expected);
}

const KEYWORDS = [
  'select', 'from', 'where', 'insert', 'update', 'delete', 'join', 'group', 'order', 'create', 'table',
  'and', 'or', 'not', 'null', 'as', 'on', 'in', 'like', 'between', 'case', 'when', 'limit', 'values',
  'into', 'set', 'union', 'having', 'exists', 'is', 'by', 'left', 'inner', 'distinct', 'with',
];
const KEYWORD_RE = new RegExp(`\\b(${KEYWORDS.join('|')})\\b`, 'gi');

// Heuristic feature flags on the raw SQL text. Comment and quote detection is textual, so it can
// misfire on a quote or comment marker inside a string literal. The flags select samples only.
export function featureFlags(sql) {
  let mixedCase = false;
  for (const m of sql.matchAll(KEYWORD_RE)) {
    const w = m[0];
    if (w !== w.toUpperCase() && w !== w.toLowerCase()) {
      mixedCase = true;
      break;
    }
  }
  return {
    mixedCaseKeyword: mixedCase,
    quotedIdentifier: /`|"/.test(sql),
    comment: /--|\/\*|#/.test(sql),
    lowercaseKeyword: /\b(select|from|where)\b/.test(sql),
  };
}

// Picks entries at the given fractions of a list sorted by byte length (ties broken by ID).
function quantilePicks(list, fractions) {
  const sorted = [...list].sort((a, b) => a.utf8Bytes - b.utf8Bytes || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const picked = [];
  for (const f of fractions) {
    const idx = Math.min(sorted.length - 1, Math.floor(f * sorted.length));
    if (sorted[idx] && !picked.includes(sorted[idx])) picked.push(sorted[idx]);
  }
  return picked;
}

// Representative ID set used by tasks 7, 9, 11 and 13. Deterministic from the frozen manifest and baseline.
//   family:   per family (top-level directory), the median and the longest input by UTF-8 bytes.
//   errors:   all baseline rejections.
//   feature:  for each text feature, quantile picks (25%, 50%, 75%, max) by byte length.
//   frequent: the three most repeated SQL strings (occurrence-weighted).
//   longest:  the five longest inputs in the corpus by UTF-8 bytes.
export function selectRepresentative({ inputs, records, baseline }) {
  const byFamily = new Map();
  const recById = new Map(records.map((r) => [r.id, r]));
  const rows = inputs.map((input) => {
    const file = input.id.slice(0, input.id.lastIndexOf('#'));
    const family = file.includes('/') ? file.split('/')[0] : '(root)';
    const rec = recById.get(input.id);
    const row = {
      id: input.id,
      file,
      family,
      utf8Bytes: rec.utf8Bytes,
      sqlSha256: rec.sha256,
      ok: baseline.byId.get(input.id).ok,
      features: featureFlags(input.sql),
    };
    if (!byFamily.has(family)) byFamily.set(family, []);
    byFamily.get(family).push(row);
    return row;
  });

  const reasons = new Map();
  const add = (id, reason) => {
    if (!reasons.has(id)) reasons.set(id, new Set());
    reasons.get(id).add(reason);
  };

  for (const [family, list] of [...byFamily.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const median = quantilePicks(list, [0.5])[0];
    const longest = quantilePicks(list, [1.0])[0];
    if (median) add(median.id, `family:${family}:median`);
    if (longest) add(longest.id, `family:${family}:longest`);
  }
  for (const row of rows) if (!row.ok) add(row.id, 'error:baseline-rejection');

  const featureNames = ['mixedCaseKeyword', 'quotedIdentifier', 'comment'];
  for (const name of featureNames) {
    const list = rows.filter((r) => r.features[name]);
    for (const row of quantilePicks(list, [0.25, 0.5, 0.75, 1.0])) add(row.id, `feature:${name}`);
  }

  const counts = new Map();
  for (const input of inputs) counts.set(input.sql, (counts.get(input.sql) ?? 0) + 1);
  const topSql = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3);
  for (const [sql, n] of topSql) {
    const first = inputs.find((input) => input.sql === sql);
    add(first.id, `frequent:${n}x`);
  }

  const longest = [...rows].sort((a, b) => b.utf8Bytes - a.utf8Bytes || (a.id < b.id ? -1 : 1)).slice(0, 5);
  for (const row of longest) add(row.id, 'longest:overall');

  const selected = rows.filter((r) => reasons.has(r.id)).map((r) => ({ ...r, reasons: [...reasons.get(r.id)].sort() }));
  return { rows: selected, totalSelected: selected.length, totalBytes: selected.reduce((s, r) => s + r.utf8Bytes, 0) };
}

// Writes JSON with a trailing newline. Creates parent directories.
export function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
