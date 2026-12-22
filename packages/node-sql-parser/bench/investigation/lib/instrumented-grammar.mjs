// TEMPORARY instrumented copies of the MySQL grammar (BENCH.md section 3, tasks 7, 9, 11, 13).
//
// Each variant is compiled from pegjs/mysql.pegjs with the same steps as production
// (scripts/grammar.js renderGrammar, then peggy.generate with output 'source' and
// target 'es2015', as rollup-plugin-peggy does). Output goes to /tmp/nsp-investigation/<variant>/.
// Nothing is written under src/, pegjs/, build/ or the package tree, and build/mysql.mjs is never touched.
//
// Variants:
//   plain   identical generation to production, no hooks. Used to validate against the oracle.
//   trace   peggy `trace: true`. The parser calls options.tracer with rule.enter, rule.match and rule.fail.
//   alloc   plain generation with action-call and initializer-helper counters injected (task 11).
//   errors  counts plus hooks on the error builders: buildMessage, the peg$SyntaxError constructor and peg$throw (task 13).
//   counts  plain generation with counter calls injected into the generated source:
//           rule entries (name and offset), action/predicate calls, peg$ helper calls,
//           expectation pushes (peg$fail), silent-failure increments and parse calls.
//           Counter calls go through globalThis.__nspInv, which the harness installs.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'));
export const TMP_ROOT = '/tmp/nsp-investigation';
export const VARIANTS = ['plain', 'trace', 'counts', 'alloc', 'errors'];
export const BUILD_MJS = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
export const BUILD_SHA256 = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';

const { renderGrammar } = require(path.join(PACKAGE_DIR, 'scripts', 'grammar.js'));
const peggy = require(path.join(PACKAGE_DIR, 'node_modules', 'peggy'));

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// peg$ helpers whose call count the task 13 analysis needs.
export const HELPERS = [
  'peg$fail',
  'peg$buildSimpleError',
  'peg$buildStructuredError',
  'peg$computeLocation',
  'peg$computePosDetails',
  'peg$literalExpectation',
  'peg$classExpectation',
  'peg$anyExpectation',
  'peg$endExpectation',
  'peg$otherExpectation',
];

// Each injection must match exactly once per target (or the expected count), else the build fails.
function inject(source, pattern, replacement, expectCount, label) {
  let hits = 0;
  const out = source.replace(pattern, (...args) => {
    hits += 1;
    return replacement(...args);
  });
  if (expectCount !== undefined && hits !== expectCount) {
    throw new Error(`instrumentation ${label}: expected ${expectCount} match(es), found ${hits}`);
  }
  if (hits === 0) throw new Error(`instrumentation ${label}: no match`);
  return { source: out, hits };
}

export function injectCounters(source) {
  const report = {};
  let s = source;

  let r = inject(s, /(function peg\$parse(\w+)\(\) \{)/g, (m, head, name) =>
    `${head} globalThis.__nspInv.rule(${JSON.stringify(name)}, peg$currPos);`, undefined, 'rules');
  s = r.source; report.ruleFunctions = r.hits;

  r = inject(s, /(function (peg\$f\d+)\(([^)]*)\) \{)/g, (m, head, name) =>
    `${head} globalThis.__nspInv.action(${JSON.stringify(name)});`, undefined, 'actions');
  s = r.source; report.actionFunctions = r.hits;

  for (const helper of HELPERS) {
    r = inject(s, new RegExp(`(function ${escapeRe(helper)}\\([^)]*\\) \\{)`, 'g'), (m, head) =>
      `${head} globalThis.__nspInv.hit(${JSON.stringify(helper)});`, 1, helper);
    s = r.source; report[helper] = r.hits;
  }

  r = inject(s, /(function peg\$parse\(input, options\) \{)/g, (m, head) =>
    `${head} globalThis.__nspInv.hit("peg$parse");`, 1, 'parse entry');
  s = r.source; report['peg$parse'] = r.hits;

  r = inject(s, /peg\$maxFailExpected\.push\(expected\);/g, () =>
    'globalThis.__nspInv.hit("fail.push"); peg$maxFailExpected.push(expected);', undefined, 'expectation push');
  s = r.source; report['fail.push'] = r.hits;

  r = inject(s, /peg\$silentFails\+\+;/g, () =>
    'globalThis.__nspInv.hit("silent.inc"); peg$silentFails++;', undefined, 'silentFails');
  s = r.source; report['silent.inc'] = r.hits;

  return { source: s, report };
}

// Initializer helpers that build AST nodes, lists, alias maps and metadata sets (task 11).
export const INITIALIZER_HELPERS = [
  'createList',
  'createBinaryExpr',
  'createBinaryExprChain',
  'createUnaryExpr',
  'getLocationObject',
  'queryTableAlias',
  'columnListTableAlias',
  'refreshColumnList',
  'registerFromAliases',
  'collectFromTables',
  'flattenFromItems',
  'isSpatialDataType',
  'isBigInt',
  'startsWithInterval',
  'leadingIntervalChainValid',
];

export function injectAllocCounters(source) {
  const report = {};
  let s = source;
  let r = inject(s, /(function (peg\$f\d+)\(([^)]*)\) \{)/g, (m, head, name) =>
    `${head} globalThis.__nspInv.action(${JSON.stringify(name)});`, undefined, 'actions');
  s = r.source; report.actionFunctions = r.hits;
  for (const helper of INITIALIZER_HELPERS) {
    r = inject(s, new RegExp(`(function ${escapeRe(helper)}\\([^)]*\\) \\{)`, 'g'), (m, head) =>
      `${head} globalThis.__nspInv.hit(${JSON.stringify(helper)});`, 1, helper);
    s = r.source; report[helper] = r.hits;
  }
  return { source: s, report };
}

export function injectErrorHooks(source) {
  const report = {};
  let s = source;
  let r = inject(s, /(static buildMessage\(expected, found\) \{)/g, (m, head) =>
    `${head} globalThis.__nspInv.hit("buildMessage");`, 1, 'buildMessage');
  s = r.source; report.buildMessage = r.hits;
  r = inject(s, /(constructor\(message, expected, found, location\) \{)/g, (m, head) =>
    `${head} globalThis.__nspInv.hit("SyntaxError.constructor");`, 1, 'SyntaxError constructor');
  s = r.source; report['SyntaxError.constructor'] = r.hits;
  r = inject(s, /(function peg\$throw\(\) \{)/g, (m, head) =>
    `${head} globalThis.__nspInv.hit("peg$throw");`, 1, 'peg$throw');
  s = r.source; report['peg$throw'] = r.hits;
  return { source: s, report };
}

// Renders the grammar exactly as the production rollup pipeline does.
export function renderMysqlGrammar() {
  return renderGrammar(readFileSync(path.join(PACKAGE_DIR, 'pegjs', 'mysql.pegjs'), 'utf8'));
}

// Writes /tmp/nsp-investigation/<variant>/mysql-grammar.mjs and returns its identity.
export function compileVariant(variant) {
  if (!VARIANTS.includes(variant)) throw new Error(`unknown variant ${variant}`);
  const grammar = renderMysqlGrammar();
  const options = { output: 'source', target: 'es2015' };
  if (variant === 'trace') options.trace = true;
  let source = peggy.generate(grammar, options);
  let injected = null;
  if (variant === 'counts') {
    const res = injectCounters(source);
    source = res.source;
    injected = res.report;
  }
  if (variant === 'errors') {
    const counted = injectCounters(source);
    const res = injectErrorHooks(counted.source);
    source = res.source;
    injected = { ...counted.report, ...res.report };
  }
  if (variant === 'alloc') {
    const res = injectAllocCounters(source);
    source = res.source;
    injected = res.report;
  }
  const header = `// TEMPORARY ${variant} build of pegjs/mysql.pegjs for BENCH.md task analysis. Not the product build.\n`;
  const text = `${header}export default ${source};\n`;
  const dir = path.join(TMP_ROOT, variant);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'mysql-grammar.mjs');
  writeFileSync(file, text);
  return {
    variant,
    path: file,
    sha256: sha256(text),
    grammarSha256: sha256(grammar),
    peggyVersion: require(path.join(PACKAGE_DIR, 'node_modules', 'peggy', 'package.json')).version,
    options,
    injected,
  };
}

export async function loadVariant(variant) {
  const info = compileVariant(variant);
  const mod = await import(pathToFileURL(info.path).href);
  return { ...info, parse: mod.default.parse };
}

// Mirrors Parser.parse and astify in src/parser.js and src/parser.all.js for MySQL with the default options:
// sql.trim(), parseOptions {includeLocations: false}, and astify returns astInfo.ast.
export function astifyLike(parse, sql, tracer) {
  const options = tracer ? { includeLocations: false, tracer } : { includeLocations: false };
  const astInfo = parse(sql.trim(), options);
  return astInfo && astInfo.ast;
}

// Fails visibly if the production build has changed, so every task reports the same build.
export function assertProductionBuild() {
  const sha = sha256(readFileSync(BUILD_MJS));
  if (sha !== BUILD_SHA256) throw new Error(`build/mysql.mjs sha256 ${sha} != expected ${BUILD_SHA256}`);
  return sha;
}
