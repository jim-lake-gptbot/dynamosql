// BENCH.md section 3, task 15: builds the throwaway probe copies of build/mysql.mjs.
//
// Reads build/mysql.mjs (never writes it) and writes, under bench-results/investigation/15/probes/:
//   baseline/mysql.mjs              byte copy of the production build (same SHA-256)
//   <probe>/mysql.mjs               copy with exactly one change, as a textual edit
//   <probe>/probe.diff              unified diff against baseline/mysql.mjs
//   <probe>/probe-meta.json         the change, the line ranges, and the SHA-256 of the copy
//
// Each edit asserts the text it expects before it changes anything, so a grammar change that
// moves the anchors fails the run instead of producing a wrong probe.
//
//   node bench/investigation/task15-probes.mjs            all timed probes (p1..p4)
//   node bench/investigation/task15-probes.mjs p3-counter   counter copy of p3, used untimed only

import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const SRC = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const PROBE_ROOT = path.join(PACKAGE_DIR, 'bench-results', 'investigation', '15', 'probes');
const BASELINE_SHA256 = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';
const PARSE_ANCHOR = 'function peg$parse(input, options) {';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function indexOfLine(lines, text, from = 0) {
  const at = lines.findIndex((line, i) => i >= from && line === text);
  if (at === -1) throw new Error(`anchor not found: ${JSON.stringify(text)}`);
  return at;
}

function assertOnce(lines, text) {
  const count = lines.filter((line) => line === text).length;
  if (count !== 1) throw new Error(`expected one line ${JSON.stringify(text)}, found ${count}`);
}

// Index of the first line at or after `from` that equals `text`.
function closeAfter(lines, from, text) {
  return indexOfLine(lines, text, from + 1);
}

// Probe 1: the reservedMap and indexHintReservedMap literals leave peg$parse for module scope.
// The rule code still reads the names `reservedMap` and `indexHintReservedMap`, which now alias the
// module-scope objects. Nothing is written to them. `tableList` and `columnList` (the two Sets) stay
// per parse, because they are mutated during each parse.
function probe1(input) {
  const lines = input.split('\n');
  const hoisted = [];
  for (const name of ['reservedMap', 'indexHintReservedMap']) {
    assertOnce(lines, `  const ${name} = {`);
    const start = indexOfLine(lines, `  const ${name} = {`);
    const end = closeAfter(lines, start, '  };');
    const block = lines.slice(start, end + 1);
    // Both literals are flat key lists. A block that runs past its own close would move other code.
    if (block.some((line) => /^  \S/.test(line) && line !== block[0] && line !== block[block.length - 1])) {
      throw new Error(`${name}: block contains a 2-space-indented line before its close`);
    }
    const moved = block.map((line, i) => {
      if (i === 0) return line.replace(`  const ${name} = {`, `const PROBE_HOIST_${name} = {`);
      if (i === block.length - 1) return '};';
      return line;
    });
    hoisted.push(...moved, '');
    lines.splice(start, block.length, `  const ${name} = PROBE_HOIST_${name};`);
    console.log(`probe1: ${name} lines ${start + 1}-${end + 1} (${block.length} lines) moved`);
  }
  const anchor = indexOfLine(lines, PARSE_ANCHOR);
  lines.splice(anchor, 0, '// PROBE 1: immutable initializer maps hoisted from peg$parse (aliases kept in peg$parse).', ...hoisted);
  return lines.join('\n');
}

// Probe 2: the 613 static expectation objects (peg$e0..peg$e612) and their two pure helper functions
// move to module scope. The helper bodies and the expectation values are unchanged.
function probe2(input) {
  const lines = input.split('\n');
  const eIdx = lines.map((line, i) => (/^  const peg\$e\d+ = /.test(line) ? i : -1)).filter((i) => i >= 0);
  if (eIdx.length !== 613) throw new Error(`expected 613 expectation constants, found ${eIdx.length}`);
  const block = lines.slice(eIdx[0], eIdx[eIdx.length - 1] + 1);
  if (block.length !== 613) throw new Error(`expectation constants are not contiguous (${block.length} lines)`);
  const helperLines = [];
  // The three helpers that build expectation objects. peg$anyExpectation is used by peg$e588.
  const helpers = [
    ['peg$literalExpectation', 'text, ignoreCase'],
    ['peg$classExpectation', 'parts, inverted, ignoreCase, unicode'],
    ['peg$anyExpectation', ''],
  ];
  for (const [name, params] of helpers) {
    const start = indexOfLine(lines, `  function ${name}(${params}) {`);
    const end = closeAfter(lines, start, '  }');
    helperLines.push(...lines.slice(start, end + 1).map((line) => line.replace(/^  /, '')), '');
    lines.splice(start, end - start + 1);
    console.log(`probe2: ${name} lines ${start + 1}-${end + 1} moved`);
  }
  // Remove the constants (after the helper removal, indices shift, so recompute).
  const first = lines.findIndex((line) => /^  const peg\$e0 = /.test(line));
  const last = lines.findIndex((line) => /^  const peg\$e612 = /.test(line));
  const moved = lines.slice(first, last + 1).map((line) => line.replace(/^  /, ''));
  lines.splice(first, last - first + 1);
  console.log(`probe2: peg$e0..peg$e612 lines ${first + 1}-${last + 1} (613 lines) moved`);
  const anchor = indexOfLine(lines, PARSE_ANCHOR);
  lines.splice(anchor, 0, '// PROBE 2: static expectation objects hoisted from peg$parse. Values unchanged.', ...helperLines, ...moved, '');
  return lines.join('\n');
}

// Probe 3: a one-slot memo for `__` at the same offset (cost bound, Peggy cache style). `__` is
// `(whitespace / comment)*`, has no action, and never fails. The memo lives in peg$parse, so it is
// reset for every parse. It stores only results computed while peg$silentFails is 0, so no
// expectation that a non-silent call would record is lost. The memo can still drop duplicate
// entries from the raw error `expected` array, which the oracle does not record (see the semantic check).
function probe3(input, { counter = false } = {}) {
  const lines = input.split('\n');
  const fnStart = indexOfLine(lines, '  function peg$parse__() {');
  const fnEnd = closeAfter(lines, fnStart, '  }');
  const ret = lines.findIndex((line, i) => i > fnStart && i < fnEnd && line === '    return s0;');
  if (ret === -1) throw new Error('return s0 not found in peg$parse__');
  // Insert from the bottom up so the earlier indices stay valid.
  const counterHit = counter ? ' globalThis.__nspMemoHit = (globalThis.__nspMemoHit || 0) + 1;' : '';
  const counterCall = counter ? ' globalThis.__nspMemoCall = (globalThis.__nspMemoCall || 0) + 1;' : '';
  lines.splice(ret, 0,
    '    if (peg$silentFails === 0) { peg$memoWsPos = peg$memoStart; peg$memoWsEnd = peg$currPos; peg$memoWsVal = s0; }');
  lines.splice(fnStart, 0,
    '  let peg$memoWsPos = -1;',
    '  let peg$memoWsEnd = -1;',
    '  let peg$memoWsVal = null;');
  const bodyStart = fnStart + 3;
  if (lines[bodyStart] !== '  function peg$parse__() {') throw new Error('unexpected layout around peg$parse__');
  const entry = counter ? [`    ${counterCall.trim()}`] : [];
  lines.splice(bodyStart + 1, 0,
    ...entry,
    `    if (peg$memoWsPos === peg$currPos) {${counterHit} peg$currPos = peg$memoWsEnd; return peg$memoWsVal; }`,
    '    const peg$memoStart = peg$currPos;');
  return lines.join('\n');
}

// Probe 4: cost bound for deferred metadata. columnListTableAlias returns [] before it touches the
// columnList set. Nested nodes then carry `columnList: []` where the baseline carries the materialized
// list. Outputs change, so this probe supplies a cost bound only.
function probe4(input) {
  const lines = input.split('\n');
  const start = indexOfLine(lines, '  function columnListTableAlias(columnList) {');
  lines.splice(start + 1, 0, '    return []; // PROBE 4 (cost bound): metadata not materialized');
  return lines.join('\n');
}

const PROBES = {
  'p1-hoist-maps': probe1,
  'p2-hoist-expectations': probe2,
  'p3-ws-memo': (t) => probe3(t),
  'p3-counter': (t) => probe3(t, { counter: true }),
  'p4-metadata-stub': probe4,
  'combo-p2-p3': (t) => probe3(probe2(t)),
};

const meta = {
  'p1-hoist-maps': 'Hoist the reservedMap and indexHintReservedMap object literals from peg$parse to module scope (aliases remain).',
  'p2-hoist-expectations': 'Hoist the 613 peg$eN expectation constants and the helpers peg$literalExpectation, peg$classExpectation, peg$anyExpectation to module scope.',
  'p3-ws-memo': 'One-slot memo of __ (whitespace/comment run) keyed on the start offset, stored only when peg$silentFails is 0.',
  'p3-counter': 'Untimed counter copy of p3 (counts __ calls and memo hits in globalThis). Not timed.',
  'p4-metadata-stub': 'columnListTableAlias returns [] (cost bound for deferred nested tableList/columnList metadata; changes outputs).',
  'combo-p2-p3': 'Composite (extra, not one variable): p2 expectation hoist followed by p3 __ memo. Tests additivity of the two measured gains.',
};

function writeProbe(name, text, baseDir) {
  const dir = path.join(PROBE_ROOT, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'mysql.mjs'), text);
  const diff = spawnSync('diff', ['-u', '--label', 'baseline/mysql.mjs', '--label', `${name}/mysql.mjs`, path.join(baseDir, 'mysql.mjs'), path.join(dir, 'mysql.mjs')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (diff.status === 2) throw new Error(`diff failed: ${diff.stderr}`);
  writeFileSync(path.join(dir, 'probe.diff'), diff.stdout);
  const changed = diff.stdout.split('\n').filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---')).length;
  const info = { probe: name, description: meta[name], file: path.relative(PACKAGE_DIR, path.join(dir, 'mysql.mjs')), sha256: sha256(text), diffChangedLines: changed, baselineSha256: BASELINE_SHA256 };
  writeFileSync(path.join(dir, 'probe-meta.json'), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

const only = process.argv[2];
const original = readFileSync(SRC, 'utf8');
if (sha256(original) !== BASELINE_SHA256) throw new Error('build/mysql.mjs is not the baseline build');
const baseDir = path.join(PROBE_ROOT, 'baseline');
mkdirSync(baseDir, { recursive: true });
copyFileSync(SRC, path.join(baseDir, 'mysql.mjs'));
writeFileSync(path.join(baseDir, 'probe-meta.json'), `${JSON.stringify({ probe: 'baseline', sha256: BASELINE_SHA256, file: path.relative(PACKAGE_DIR, path.join(baseDir, 'mysql.mjs')) }, null, 2)}\n`);

const names = only ? [only] : ['p1-hoist-maps', 'p2-hoist-expectations', 'p3-ws-memo', 'p4-metadata-stub'];
for (const name of names) {
  if (!PROBES[name]) throw new Error(`unknown probe ${name}`);
  const text = PROBES[name](original);
  const info = writeProbe(name, text, baseDir);
  console.log(JSON.stringify(info));
}
