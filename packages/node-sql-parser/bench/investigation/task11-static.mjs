// Task 11 (part): static inventory of AST constructors, metadata sets, alias refreshes and list materialization.
//
// Reads pegjs sources only. Counts are over the rendered MySQL grammar (scripts/grammar.js renderGrammar) and are
// attributed to the grammar rule that owns each action. Definition locations are reported as source file:line
// from pegjs/. Nothing is parsed or timed.
//
// Usage (from the package directory): node bench/investigation/task11-static.mjs

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { grammarActions } from './lib/action-map.mjs';
import { renderMysqlGrammar, INITIALIZER_HELPERS } from './lib/instrumented-grammar.mjs';
import { INVESTIGATION_DIR, writeJson } from './lib/common.mjs';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PEGJS_DIR = path.join(PACKAGE_DIR, 'pegjs');

// Each pattern is counted per grammar action (code text), so one action with two calls counts twice.
const PATTERNS = {
  'tableList.add': /tableList\.add\(/g,
  'columnList.add': /columnList\.add\(/g,
  'Array.from(tableList) (materialize)': /Array\.from\(tableList\)/g,
  'columnListTableAlias(columnList) (materialize + alias map)': /columnListTableAlias\(columnList\)/g,
  'refreshColumnList (alias refresh)': /refreshColumnList\(/g,
  'registerFromAliases (alias map write)': /registerFromAliases\(/g,
  'tableAlias write': /tableAlias\[/g,
  'collectFromTables (walks from-list)': /collectFromTables\(/g,
  'flattenFromItems (walks from-list)': /flattenFromItems\(/g,
  'createList (list + metadata delete)': /createList\(/g,
  'createBinaryExpr': /createBinaryExpr\(/g,
  'createBinaryExprChain': /createBinaryExprChain\(/g,
  'createUnaryExpr': /createUnaryExpr\(/g,
  'getLocationObject': /getLocationObject\(/g,
  'delete .tableList / .columnList': /delete [^\n;]*\.(tableList|columnList)/g,
  'new Set': /new Set\(/g,
  'new Map': /new Map\(/g,
  'Array literal []': /\[\]/g,
  '.map(': /\.map\(/g,
  '.filter(': /\.filter\(/g,
  '.forEach(': /\.forEach\(/g,
  '.join(': /\.join\(/g,
  '.concat(': /\.concat\(/g,
  'spread ...': /\.\.\.[A-Za-z_(]/g,
  'object literal with type:': /\btype:\s/g,
  'object literal with keyword:': /\bkeyword:\s/g,
  'string template literal': /`/g,
};

// Every grammar action (rule owner) and the counts of each pattern within its code.
function countsByRule(actions) {
  const perPattern = Object.fromEntries(Object.keys(PATTERNS).map((k) => [k, 0]));
  const rules = new Map();
  for (const a of actions) {
    const row = rules.get(a.rule) ?? { rule: a.rule, actions: 0, patterns: {} };
    row.actions += 1;
    for (const [name, re] of Object.entries(PATTERNS)) {
      const hits = (a.code.match(re) ?? []).length;
      if (hits === 0) continue;
      perPattern[name] += hits;
      row.patterns[name] = (row.patterns[name] ?? 0) + hits;
    }
    rules.set(a.rule, row);
  }
  return { perPattern, rules };
}

// Files that renderMysqlGrammar inlines: mysql.pegjs plus every @import it reaches, recursively.
function inlinedFiles() {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^[ \t]*@import[ \t]+'([^']+)';?[ \t]*$/gm)) visit(path.join(PEGJS_DIR, m[1]));
  };
  visit(path.join(PEGJS_DIR, 'mysql.pegjs'));
  return [...seen];
}

// Finds `function NAME(` definitions in the inlined grammar files and returns file:line for each.
function locateDefinitions(names) {
  const files = inlinedFiles();
  const found = {};
  for (const name of names) found[name] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const name of names) {
        if (new RegExp(`\\bfunction ${name}\\(`).test(line) || new RegExp(`^\\s*const ${name} = `).test(line)) {
          found[name].push(`${path.relative(PACKAGE_DIR, file)}:${i + 1}`);
        }
      }
    });
  }
  return found;
}

// Sets and maps declared in the initializer fragments (per-parse state).
function locateDeclarations() {
  const names = ['tableList', 'columnList', 'tableAlias', 'varList', 'reservedMap', 'cmpPrefixMap', 'SPATIAL_DATA_TYPES'];
  const out = {};
  for (const name of names) out[name] = [];
  const files = inlinedFiles().map((f) => path.relative(PACKAGE_DIR, f));
  for (const rel of files) {
    const lines = readFileSync(path.join(PACKAGE_DIR, rel), 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const name of names) {
        if (new RegExp(`^\\s*(const|let|var) ${name}\\b`).test(line)) out[name].push(`${rel}:${i + 1}`);
      }
    });
  }
  return out;
}

const rendered = renderMysqlGrammar();
const actions = grammarActions(rendered);
const { perPattern, rules } = countsByRule(actions);
const ruleRows = [...rules.values()].sort((a, b) => b.actions - a.actions);

const topRulesFor = (pattern) => [...rules.values()]
  .filter((r) => r.patterns[pattern])
  .sort((a, b) => b.patterns[pattern] - a.patterns[pattern])
  .slice(0, 12)
  .map((r) => ({ rule: r.rule, count: r.patterns[pattern] }));

const helperDefs = locateDefinitions(INITIALIZER_HELPERS);
const declarations = locateDeclarations();

const out = {
  task: 11,
  part: 'static-inventory',
  source: 'pegjs/mysql.pegjs with @import fragments inlined (renderGrammar)',
  inlinedFiles: inlinedFiles().map((f) => path.relative(PACKAGE_DIR, f)),
  renderedGrammarLines: rendered.split('\n').length,
  grammarActions: actions.length,
  grammarRules: new Set(actions.map((a) => a.rule)).size,
  patternTotals: perPattern,
  topRulesByPattern: Object.fromEntries(Object.keys(PATTERNS).map((p) => [p, topRulesFor(p)])),
  initializerHelperDefinitions: helperDefs,
  perParseDeclarations: declarations,
  perParseState: 'tableList, columnList and tableAlias are declared inside the initializer block, so peggy places them inside peg$parse. Each parse() call creates fresh sets and a fresh alias map.',
  notes: [
    'Pattern counts are textual. Object literals are counted by their `type:` and `keyword:` keys, which undercounts object literals without those keys.',
    'Rules with createList or delete statements remove nested tableList and columnList from list elements (pegjs/common/initializer/functions-location.pegjs).',
    'Counts are static. Dynamic call counts are in bench-results/investigation/11/allocation-summary.json.',
  ],
};
writeJson(path.join(INVESTIGATION_DIR, '11', 'static-inventory.json'), out);
writeJson(path.join(INVESTIGATION_DIR, '11', 'rule-action-counts.json'), { rules: ruleRows });
console.log(JSON.stringify({ grammarActions: out.grammarActions, grammarRules: out.grammarRules, patternTotals: perPattern }));
