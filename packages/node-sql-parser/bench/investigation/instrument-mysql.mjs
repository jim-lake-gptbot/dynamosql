// Counting instrumentation for diagnostic runs (BENCH.md section 3, tasks 6 and 8).
//
// Reads build/mysql.mjs, writes an instrumented COPY with counters at fixed points of
// the generated Peggy parser. The source build is never written. Each pattern must
// match an exact expected number of times, otherwise the script fails, so the copy
// cannot silently drift from the build. The copy must not be used for timing.
//
// Counter keys (globalThis.__benchCounts):
//   module:grammarIife          grammar IIFE runs (once per import)
//   parse:call                  peg$parse entered (once per astify)
//   parse:initializer           grammar initializer reached (once per peg$parse call)
//   rule:<peg$parseName>        rule function entered
//   action                      peg$fN action or predicate function entered (total)
//   expect:literal              peg$literalExpectation called
//   expect:class                peg$classExpectation called
//   expect:any                  peg$anyExpectation called
//
// Usage: node bench/investigation/instrument-mysql.mjs --out <file.mjs>

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..', '..'));
const BUILD_PATH = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const EXPECTED_SHA = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';

const argOut = process.argv.indexOf('--out');
if (argOut === -1 || !process.argv[argOut + 1]) throw new Error('usage: --out <file.mjs> [--mode counts|trace]');
const outPath = path.resolve(process.argv[argOut + 1]);
const argMode = process.argv.indexOf('--mode');
const MODE = argMode === -1 ? 'counts' : process.argv[argMode + 1];
if (MODE !== 'counts' && MODE !== 'trace') throw new Error(`unknown mode ${MODE}`);

const source = readFileSync(BUILD_PATH, 'utf8');
const buildSha = createHash('sha256').update(source).digest('hex');
if (buildSha !== EXPECTED_SHA) throw new Error(`build hash ${buildSha} != ${EXPECTED_SHA}`);
if (/__C\(|__benchCounts|__tr(Start|End|Note)|__benchTrace/.test(source)) throw new Error('build already contains instrumentation names');

const COUNTS_HELPER = [
  'globalThis.__benchCounts ??= Object.create(null);',
  'function __C(key) { const c = globalThis.__benchCounts; c[key] = (c[key] | 0) + 1; }',
];
// Trace mode: every peg$parse rule call is recorded with its start, end, success, parent
// and reach (the furthest position its subtree scanned: successful ends, and the position of
// every terminal failure reported through peg$fail outside lookahead).
const TRACE_HELPER = [
  'globalThis.__benchTrace ??= { events: [], stack: [], reach: 0 };',
  'function __trStart(pos, name) {',
  '  const t = globalThis.__benchTrace;',
  '  const id = t.events.length;',
  '  t.events.push({ name, start: pos, end: pos, ok: false, depth: t.stack.length, parent: t.stack.length ? t.stack[t.stack.length - 1] : -1, reach: pos, savedReach: t.reach });',
  '  t.stack.push(id);',
  '  t.reach = pos;',
  '  return id;',
  '}',
  'function __trEnd(id, endPos, ok) {',
  '  const t = globalThis.__benchTrace;',
  '  const ev = t.events[id];',
  '  t.stack.pop();',
  '  ev.ok = ok;',
  '  ev.end = ok ? endPos : ev.start;',
  '  ev.reach = Math.max(t.reach, ev.end);',
  '  t.reach = Math.max(ev.savedReach, ev.reach);',
  '}',
  'function __trNote(pos) { const t = globalThis.__benchTrace; if (pos > t.reach) t.reach = pos; }',
];
const HELPER_LINES = MODE === 'counts' ? COUNTS_HELPER : TRACE_HELPER;
const HELPER = [
  `// INSTRUMENTED COPY (mode ${MODE}) for diagnostics only. Not the production build. Do not time.`,
  `// Source: build/mysql.mjs, SHA-256 ${buildSha}`,
  ...HELPER_LINES,
  '',
].join('\n');

// Each transform: [label, regex or string, replacement function or string, expected matches].
const transforms = [
  ['grammar IIFE entry', '(function() {\nclass peg$SyntaxError', '(function() {\n__C("module:grammarIife");\nclass peg$SyntaxError', 1],
  ['peg$parse entry', 'function peg$parse(input, options) {\n', 'function peg$parse(input, options) {\n__C("parse:call");\n', 1],
  ['initializer start', '\n  const reservedMap = {\n', '\n__C("parse:initializer");\n  const reservedMap = {\n', 1],
  [
    'rule functions',
    /^  function (peg\$parse\w*)\(\) \{$/gm,
    (m, name) => `  function ${name}() {\n    __C("rule:${name}");`,
    754,
  ],
  [
    'action functions',
    /function (peg\$f\d+)\(([^)]*)\) \{/g,
    (m, name, args) => `function ${name}(${args}) { __C("action");`,
    942,
  ],
  [
    'literal expectation',
    'function peg$literalExpectation(text, ignoreCase) {\n',
    'function peg$literalExpectation(text, ignoreCase) {\n__C("expect:literal");\n',
    1,
  ],
  [
    'any expectation',
    'function peg$anyExpectation() {\n',
    'function peg$anyExpectation() {\n__C("expect:any");\n',
    1,
  ],
  [
    'class expectation',
    'function peg$classExpectation(parts, inverted, ignoreCase, unicode) {\n',
    'function peg$classExpectation(parts, inverted, ignoreCase, unicode) {\n__C("expect:class");\n',
    1,
  ],
];

const TRACE_TRANSFORMS = [
  [
    'rule wrapper (754 rules: impl body renamed, wrapper records start, end, success)',
    /^  function (peg\$parse\w*)\(\) \{$/gm,
    (m, name) => `  function ${name}() { const __tid = __trStart(peg$currPos, ${JSON.stringify(name.replace('peg$parse', ''))}); const __r = ${name}$impl(); __trEnd(__tid, peg$currPos, __r !== peg$FAILED); return __r; }\n  function ${name}$impl() {`,
    754,
  ],
  [
    'failure reach (peg$fail, before its early return)',
    'function peg$fail(expected) {\n',
    'function peg$fail(expected) {\n__trNote(peg$currPos);\n',
    1,
  ],
];

let text = source;
const applied = [];
for (const [label, pattern, replacement, expected] of (MODE === 'counts' ? transforms : TRACE_TRANSFORMS)) {
  let count = 0;
  if (typeof pattern === 'string') {
    const parts = text.split(pattern);
    count = parts.length - 1;
    if (count === expected) text = parts.join(replacement);
  } else {
    text = text.replace(pattern, (...args) => {
      count += 1;
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
  }
  if (count !== expected) throw new Error(`transform "${label}" matched ${count} times, expected ${expected}`);
  applied.push({ label, matches: count });
}

// Header goes first so the helper exists before the grammar IIFE runs.
const instrumented = HELPER + text;
mkdirSync(path.dirname(outPath), { recursive: true });
writeFileSync(outPath, instrumented);
const copySha = createHash('sha256').update(instrumented).digest('hex');

const meta = {
  schema: 'node-sql-parser-investigation/instrumented-copy/v1',
  mode: MODE,
  source: { path: 'build/mysql.mjs', sha256: buildSha },
  copy: { path: path.relative(PACKAGE_DIR, outPath), sha256: copySha },
  transforms: applied,
  counterKeys: MODE === 'trace' ? ['globalThis.__benchTrace.events (rule events)'] : [
    'module:grammarIife', 'parse:call', 'parse:initializer', 'rule:<peg$parseName>', 'action',
    'expect:literal', 'expect:class', 'expect:any',
  ],
};
writeFileSync(outPath.replace(/\.mjs$/, '.meta.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(JSON.stringify(meta, null, 2));
