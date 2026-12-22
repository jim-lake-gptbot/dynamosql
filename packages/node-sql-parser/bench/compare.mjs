// Raw comparison of recorded astify outcomes against the committed reference in bench/reference/.
//
// readReference() loads bench/reference/{identity.json, oracle.jsonl.gz, mysql.mjs}. It throws when a
// bundle, gzip, plain or body hash, a count, or the workload identity does not match identity.json.
// compareOutcomeLines() compares two lists of oracle outcome lines (header removed). A line is equal
// only when its text is equal, so ID order, key order, rejection text and nested keys all count.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { readFrozenIdentity } from './manifest.mjs';
import { ORACLE_SCHEMA } from './oracle.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REFERENCE_DIR = path.join(BENCH_DIR, 'reference');
const FIRST_IDS = 5;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Number of statements in one success result, as the oracle encodes it.
function statementsOf(result) {
  if (Array.isArray(result)) return result.length;
  if (result !== null && typeof result === 'object' && result.$t === 'arr') return result.e.length;
  return 1;
}

// Loads and verifies the committed reference. Throws on any mismatch.
export function readReference(dir = REFERENCE_DIR) {
  const identity = JSON.parse(readFileSync(path.join(dir, 'identity.json'), 'utf8'));
  const bundleSha256 = sha256(readFileSync(path.join(dir, 'mysql.mjs')));
  if (bundleSha256 !== identity.bundle.sha256) {
    throw new Error(`reference bundle sha256 ${bundleSha256} != identity.json ${identity.bundle.sha256}`);
  }

  const gz = readFileSync(path.join(dir, 'oracle.jsonl.gz'));
  if (sha256(gz) !== identity.oracle.gzipSha256) {
    throw new Error(`reference oracle gzip sha256 ${sha256(gz)} != identity.json ${identity.oracle.gzipSha256}`);
  }
  const plain = gunzipSync(gz);
  if (sha256(plain) !== identity.oracle.sha256) {
    throw new Error(`reference oracle decompresses to sha256 ${sha256(plain)}, identity.json says ${identity.oracle.sha256}`);
  }
  const newline = plain.indexOf(0x0a);
  if (newline < 0) throw new Error('reference oracle has no header line');
  const body = plain.subarray(newline + 1);
  if (sha256(body) !== identity.oracle.bodySha256) {
    throw new Error('reference oracle outcome body does not match identity.json bodySha256');
  }
  const header = JSON.parse(plain.subarray(0, newline).toString('utf8'));
  if (header.schema !== ORACLE_SCHEMA) throw new Error(`reference oracle schema ${header.schema}, expected ${ORACLE_SCHEMA}`);

  const frozen = readFrozenIdentity();
  if (identity.manifest.identitySha256 !== frozen.identitySha256) {
    throw new Error(`reference workload identity ${identity.manifest.identitySha256} != frozen ${frozen.identitySha256}`);
  }
  if (header.manifestIdentitySha256 !== frozen.identitySha256) {
    throw new Error('reference oracle header names a different workload identity');
  }

  const lines = body.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length !== identity.counts.cases) {
    throw new Error(`reference has ${lines.length} outcome lines, identity.json says ${identity.counts.cases}`);
  }
  const totals = { calls: lines.length, ok: 0, error: 0, statements: 0 };
  for (const text of lines) {
    const line = JSON.parse(text);
    if (line.ok) {
      totals.ok += 1;
      totals.statements += statementsOf(line.result);
    } else {
      totals.error += 1;
    }
  }
  if (totals.ok !== identity.counts.success || totals.error !== identity.counts.rejections) {
    throw new Error(
      `reference outcomes are ok ${totals.ok}, error ${totals.error}; identity.json says ` +
        `${identity.counts.success} and ${identity.counts.rejections}`
    );
  }
  if (totals.statements !== identity.counts.statements) {
    throw new Error(`reference has ${totals.statements} statements, identity.json says ${identity.counts.statements}`);
  }
  return { identity, header, lines, bundleSha256, totals };
}

// Expected per-pass totals for a timed run against the reference.
export function referenceExpectations(reference) {
  return { ...reference.totals };
}

const outcomeKind = (line) => (line.ok ? 'success' : 'error');

// Strict comparison of two outcome line lists. Passes only when the ID sequence is identical and every
// line is byte-identical. Returns counts and the first differing IDs.
export function compareOutcomeLines(reference, candidate) {
  const result = {
    ids: reference.length,
    candidateIds: candidate.length,
    sequenceMatch: reference.length === candidate.length,
    identicalIds: 0,
    differingIds: 0,
    sequenceMismatchAt: null,
    firstDifferingIds: [],
    passed: false,
  };
  if (result.sequenceMatch) {
    for (let i = 0; i < reference.length; i += 1) {
      if (reference[i] === candidate[i]) {
        result.identicalIds += 1;
        continue;
      }
      const a = JSON.parse(reference[i]);
      const b = JSON.parse(candidate[i]);
      if (a.id !== b.id) {
        result.sequenceMatch = false;
        result.sequenceMismatchAt = { index: i, reference: a.id, candidate: b.id };
        break;
      }
      result.differingIds += 1;
      if (result.firstDifferingIds.length < FIRST_IDS) {
        result.firstDifferingIds.push({ id: a.id, reference: outcomeKind(a), candidate: outcomeKind(b) });
      }
    }
  }
  result.passed = result.sequenceMatch && result.differingIds === 0;
  return result;
}

// JSON paths of every nested select node (any select object below the root) that carries an own
// tableList or columnList key. The top-level statement is the root and is exempt.
const NESTED_LIST_KEYS = ['tableList', 'columnList'];
export function nestedListOffenders(root) {
  const found = [];
  const walk = (value, path, isRoot) => {
    if (value === null || typeof value !== 'object') return;
    if (!Array.isArray(value) && !isRoot && value.type === 'select') {
      if (NESTED_LIST_KEYS.some((key) => Object.prototype.hasOwnProperty.call(value, key))) found.push(path);
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`, false));
    } else {
      for (const key of Object.keys(value)) {
        walk(value[key], /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`, false);
      }
    }
  };
  walk(root, '$', true);
  return found;
}
