// Baseline oracle encoding, sweep writer, and comparator (BENCH.md section 2).
//
// The oracle stores the raw `astify` result or exception for every manifest ID
// in JSON Lines form. Each line is one outcome and the encoding preserves the
// distinctions deep equality must see: array vs object, missing key vs key with
// undefined value, sparse array holes, -0, NaN, Infinity, BigInt and key order.
//
// Encoding (plain JSON values, with tagged objects for everything else):
//   string, boolean, null        as is
//   finite number (not -0)       as is
//   other number                 {"$t":"num","v":"NaN"|"Infinity"|"-Infinity"|"-0"}
//   bigint                       {"$t":"bigint","v":"<decimal>"}
//   undefined                    {"$t":"undef"}
//   array                        JSON array; a hole is {"$t":"hole"}
//   plain object                 {"$t":"obj","e":[[key, value], ...]} in own key order
// Symbols, functions, accessors, non-plain prototypes, non-enumerable own
// properties, cycles and other exotic values throw. The sweep then stops, so the
// oracle never records a value it cannot represent.
//
// Outcome line: {"id":<ID>,"ok":true,"result":<enc>} or
//               {"id":<ID>,"ok":false,"error":<enc of {name,message,location}>}
// Exceptions are records of name, message and location. The location holds the
// full `start` and `end` objects from the parser (offset, line, column).

import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { familyOf } from './corpus.mjs';

export const ORACLE_SCHEMA = 'node-sql-parser-oracle/v1';
export const PARSE_DATABASE = 'MySQL';

const LINES_PER_WRITE = 2000;
const MAX_PATHS_PER_ID = 20;
const TOP_PATHS = 10;
const FIRST_IDS = 10;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// One call through a reused parser, with a fresh options literal (BENCH.md 1.1).
export function parseRaw(parser, sql) {
  return parser.astify(sql, { database: PARSE_DATABASE });
}

// Turns a thrown value into the recorded error record. Keeps `location` as an own
// key even when the parser did not set it, so missing and undefined stay distinct.
export function errorRecord(err) {
  if (err !== null && typeof err === 'object') {
    return { name: err.name, message: err.message, location: err.location };
  }
  return { name: undefined, message: String(err), location: undefined };
}

// Runs one input and returns the outcome in its decoded (plain value) form.
export function captureOutcome(parser, sql) {
  try {
    return { ok: true, value: parseRaw(parser, sql) };
  } catch (err) {
    return { ok: false, error: errorRecord(err) };
  }
}

const isArrayIndex = (key, length) => String(Number(key)) === key && Number(key) < length;

export function encodeValue(value) {
  return encodeInner(value, new Set());
}

function encodeInner(value, active) {
  if (value === undefined) return { $t: 'undef' };
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (Number.isFinite(value) && !Object.is(value, -0)) return value;
      return { $t: 'num', v: Object.is(value, -0) ? '-0' : String(value) };
    case 'bigint':
      return { $t: 'bigint', v: value.toString() };
    case 'object':
      break;
    default:
      throw new TypeError(`cannot encode value of type ${typeof value}`);
  }
  if (value === null) return null;
  if (active.has(value)) throw new TypeError('cannot encode a cyclic value');
  active.add(value);
  try {
    if (Array.isArray(value)) return encodeArray(value, active);
    return encodeObject(value, active);
  } finally {
    active.delete(value);
  }
}

// Arrays without extra own properties are plain JSON arrays. Arrays with extra
// enumerable string properties (the parser sets e.g. `keyword` on some expression
// arrays) use {"$t":"arr","e":[items],"p":[[key,value],...]}.
function encodeArray(array, active) {
  const extras = [];
  for (const key of Reflect.ownKeys(array)) {
    if (key === 'length' || (typeof key === 'string' && isArrayIndex(key, array.length))) continue;
    if (typeof key === 'symbol') throw new TypeError('array has a symbol own property');
    const desc = Object.getOwnPropertyDescriptor(array, key);
    if (!desc.enumerable) throw new TypeError(`array has a non-enumerable own property: ${key}`);
    if (!('value' in desc)) throw new TypeError(`array has an accessor property: ${key}`);
    extras.push([key, encodeInner(desc.value, active)]);
  }
  const items = [];
  for (let i = 0; i < array.length; i += 1) {
    items.push(i in array ? encodeInner(array[i], active) : { $t: 'hole' });
  }
  return extras.length === 0 ? items : { $t: 'arr', e: items, p: extras };
}

function encodeObject(object, active) {
  const proto = Object.getPrototypeOf(object);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`non-plain object with prototype ${proto?.constructor?.name ?? 'unknown'}`);
  }
  const own = Reflect.ownKeys(object);
  if (own.some((key) => typeof key === 'symbol')) throw new TypeError('object has a symbol key');
  const enumerable = Object.keys(object);
  if (enumerable.length !== own.length) throw new TypeError('object has a non-enumerable own property');
  const entries = enumerable.map((key) => {
    const desc = Object.getOwnPropertyDescriptor(object, key);
    if (!('value' in desc)) throw new TypeError(`object has an accessor property: ${key}`);
    return [key, encodeInner(desc.value, active)];
  });
  return { $t: 'obj', e: entries };
}

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function decodeItems(items) {
  const array = new Array(items.length);
  items.forEach((item, i) => {
    if (item && item.$t === 'hole') return;
    array[i] = decodeValue(item);
  });
  return array;
}

export function decodeValue(encoded) {
  if (encoded === null || typeof encoded !== 'object') return encoded;
  if (Array.isArray(encoded)) return decodeItems(encoded);
  switch (encoded.$t) {
    case 'undef':
      return undefined;
    case 'arr': {
      const array = decodeItems(encoded.e);
      for (const [key, item] of encoded.p) defineOwn(array, key, decodeValue(item));
      return array;
    }
    case 'num':
      return Number(encoded.v);
    case 'bigint':
      return BigInt(encoded.v);
    case 'obj': {
      const object = {};
      for (const [key, item] of encoded.e) defineOwn(object, key, decodeValue(item));
      return object;
    }
    default:
      throw new TypeError(`unknown encoded tag: ${JSON.stringify(encoded.$t)}`);
  }
}

// Deep strict comparison of two decoded values. Returns difference entries with
// the field path. Missing key vs undefined value is a difference. Key order is
// not compared here; the encoded line text compares it.
export function diffValues(a, b, path = '$', out = []) {
  if (Object.is(a, b)) return out;
  const kindA = kindOf(a);
  const kindB = kindOf(b);
  if (kindA === 'array' && kindB === 'array') {
    diffArrays(a, b, path, out);
  } else if (kindA === 'object' && kindB === 'object') {
    diffObjects(a, b, path, out);
  } else {
    out.push({ path, baseline: describe(a), candidate: describe(b) });
  }
  return out;
}

function kindOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value === 'object' ? 'object' : typeof value;
}

function diffArrays(a, b, path, out) {
  if (a.length !== b.length) {
    out.push({ path: `${path}.length`, baseline: a.length, candidate: b.length });
  }
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const inA = i in a;
    const inB = i in b;
    const at = `${path}[${i}]`;
    if (inA && inB) {
      diffValues(a[i], b[i], at, out);
    } else if (inA !== inB) {
      out.push({ path: at, baseline: inA ? 'present' : 'hole', candidate: inB ? 'present' : 'hole' });
    }
  }
}

function diffObjects(a, b, path, out) {
  const keysA = Object.keys(a);
  const keysB = new Set(Object.keys(b));
  const setA = new Set(keysA);
  for (const key of keysA) {
    const at = childPath(path, key);
    if (!keysB.has(key)) {
      out.push({ path: at, baseline: 'present', candidate: 'missing' });
    } else {
      diffValues(a[key], b[key], at, out);
    }
  }
  for (const key of keysB) {
    if (!setA.has(key)) out.push({ path: childPath(path, key), baseline: 'missing', candidate: 'present' });
  }
}

function childPath(path, key) {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'boolean') return String(value);
  return Array.isArray(value) ? `array(${value.length})` : typeof value;
}

// Writes the oracle file for `inputs` through one reused parser. `parser` comes
// from the caller, so the build under test is selected outside this function.
// The first line is a header with the manifest and build identity. Each
// following line is one outcome, in manifest order. Returns the counts.
export function sweepToFile({ parser, inputs, outPath, header }) {
  const fd = openSync(outPath, 'w');
  const counts = { calls: 0, ok: 0, error: 0, statements: 0, families: {} };
  let pending = [JSON.stringify({ schema: ORACLE_SCHEMA, ...header })];
  try {
    for (const { id, sql } of inputs) {
      const outcome = captureOutcome(parser, sql);
      const family = familyOf(id.slice(0, id.lastIndexOf('#')));
      const row = counts.families[family] ?? (counts.families[family] = { calls: 0, ok: 0, error: 0, statements: 0 });
      counts.calls += 1;
      row.calls += 1;
      let line;
      try {
        line = outcome.ok
          ? { id, ok: true, result: encodeValue(outcome.value) }
          : { id, ok: false, error: encodeValue(outcome.error) };
      } catch (err) {
        throw new Error(`cannot record outcome for ${id}: ${err.message}`);
      }
      if (outcome.ok) {
        const statements = Array.isArray(outcome.value) ? outcome.value.length : 1;
        counts.ok += 1;
        counts.statements += statements;
        row.ok += 1;
        row.statements += statements;
      } else {
        counts.error += 1;
        row.error += 1;
      }
      pending.push(JSON.stringify(line));
      if (pending.length >= LINES_PER_WRITE) {
        writeSync(fd, `${pending.join('\n')}\n`);
        pending = [];
      }
    }
    if (pending.length > 0) writeSync(fd, `${pending.join('\n')}\n`);
  } finally {
    closeSync(fd);
  }
  return counts;
}

// Reads an oracle file and returns its header and its outcome lines as text. Lines
// are decoded only when the comparator needs them.
export function readOracleFile(filePath) {
  const bytes = readFileSync(filePath);
  const lines = bytes.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const header = JSON.parse(lines[0]);
  if (header.schema !== ORACLE_SCHEMA) throw new Error(`${filePath}: unexpected schema ${header.schema}`);
  return { header, lines: lines.slice(1), sha256: sha256(bytes) };
}

const outcomeKind = (line) => (line.ok ? 'success' : 'error');

// Compares two oracle files. Both sides share the frozen manifest, so the ID
// sequence must match exactly. Lines with identical text are equal. Lines that differ
// are decoded and compared with diffValues. Key order differences count as
// `orderOnly` and do not count as differing IDs.
export function compareOracles(baseline, candidate, { onDifference } = {}) {
  const result = {
    ids: baseline.lines.length,
    candidateIds: candidate.lines.length,
    sequenceMatch: baseline.lines.length === candidate.lines.length,
    identicalIds: 0,
    orderOnlyIds: 0,
    differingIds: 0,
    differingPaths: 0,
    outcomeKindChanges: 0,
    firstDifferingIds: [],
    topPaths: [],
    sequenceMismatchAt: null,
  };
  if (!result.sequenceMatch) return result;

  const pathCounts = new Map();
  for (let i = 0; i < baseline.lines.length; i += 1) {
    const lineA = baseline.lines[i];
    const lineB = candidate.lines[i];
    if (lineA === lineB) {
      result.identicalIds += 1;
      continue;
    }
    const a = JSON.parse(lineA);
    const b = JSON.parse(lineB);
    if (a.id !== b.id) {
      result.sequenceMatch = false;
      result.sequenceMismatchAt = { index: i, baseline: a.id, candidate: b.id };
      return result;
    }
    const decodedA = decodeOutcome(a);
    const decodedB = decodeOutcome(b);
    const diffs = diffValues(decodedA, decodedB);
    if (diffs.length === 0) {
      result.orderOnlyIds += 1;
      continue;
    }
    result.differingIds += 1;
    result.differingPaths += diffs.length;
    if (onDifference) onDifference({ id: a.id, baseline: a, candidate: b, paths: diffs });
    if (a.ok !== b.ok) result.outcomeKindChanges += 1;
    for (const diff of diffs) {
      const key = diff.path.replace(/\[\d+\]/g, '[*]');
      pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
    }
    if (result.firstDifferingIds.length < FIRST_IDS) {
      result.firstDifferingIds.push({
        id: a.id,
        baseline: outcomeKind(a),
        candidate: outcomeKind(b),
        paths: diffs.slice(0, MAX_PATHS_PER_ID),
        pathCount: diffs.length,
      });
    }
  }
  result.topPaths = [...pathCounts.entries()]
    .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
    .slice(0, TOP_PATHS)
    .map(([pattern, count]) => ({ pattern, count }));
  return result;
}

export function decodeOutcome(line) {
  return line.ok
    ? { id: line.id, ok: true, result: decodeValue(line.result) }
    : { id: line.id, ok: false, error: decodeValue(line.error) };
}

// Counts per outcome kind over one oracle file's lines.
export function outcomeCounts(lines) {
  const counts = { calls: lines.length, ok: 0, error: 0 };
  for (const text of lines) {
    if (JSON.parse(text).ok) counts.ok += 1;
    else counts.error += 1;
  }
  return counts;
}

// Round-trip and comparator self-check on values the parser can emit.
export function selfTest() {
  const cases = {
    undefinedField: { a: undefined, b: 1 },
    missingField: { b: 1 },
    holes: [1, , 3],
    arrayLike: { 0: 'x', length: 1 },
    negZero: [-0, 0, NaN, Infinity, -Infinity],
    bigint: [10n ** 20n],
    protoKey: JSON.parse('{"__proto__":{"x":1},"$t":"obj","e":[]}'),
    arrayExtra: Object.assign([1, , 3], { keyword: null, n: undefined }),
    arrayExtraNested: Object.assign([{ a: 1 }], { keyword: [Object.assign([], { k: 'x' })] }),
    nested: { list: [{ type: 'expr_list', value: [] }], nil: null, empty: '' },
    lone: '\uD800x',
    keyOrder: { z: 1, a: 2 },
  };
  const failures = [];
  for (const [name, value] of Object.entries(cases)) {
    const back = decodeValue(JSON.parse(JSON.stringify(encodeValue(value))));
    const diffs = diffValues(value, back);
    if (diffs.length > 0) failures.push({ name, diffs });
  }
  const selfDiff = diffValues(cases.missingField, cases.undefinedField);
  if (selfDiff.length === 0) failures.push({ name: 'missing-vs-undefined not detected' });
  return { cases: Object.keys(cases).length, failures };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv[2] !== 'selftest') {
    process.stderr.write('usage: node bench/oracle.mjs selftest\n');
    process.exitCode = 1;
  } else {
    const result = selfTest();
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.failures.length === 0 ? 0 : 1;
  }
}
