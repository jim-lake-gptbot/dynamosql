// BENCH.md section 3, task 6 (static part): inventory of module-level and per-parse
// work in build/mysql.mjs, from its AST. Read-only: the build file is not modified or
// executed here. Uses the acorn copy in node_modules (devDependency).
//
// Usage (from the package directory):
//   node bench/investigation/task6-static.mjs [--out <dir>]
// Default out: bench-results/investigation/6

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const acorn = require('acorn');

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = realpathSync(path.resolve(BENCH_DIR, '..', '..'));
const BUILD_PATH = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const EXPECTED_SHA = '10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729';
const argOut = process.argv.indexOf('--out');
const OUT_DIR = argOut === -1 ? path.join(PACKAGE_DIR, 'bench-results', 'investigation', '6') : path.resolve(process.argv[argOut + 1]);

const source = readFileSync(BUILD_PATH, 'utf8');
const sha = createHash('sha256').update(source).digest('hex');
if (sha !== EXPECTED_SHA) throw new Error(`build hash ${sha} != ${EXPECTED_SHA}`);

const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

const lineOf = (node) => node.loc.start.line;
const endLineOf = (node) => node.loc.end.line;

// Find the grammar IIFE: var grammar = (function () { ... })();
const grammarDecl = ast.body.find((s) => s.type === 'VariableDeclaration' && s.declarations[0].id.name === 'grammar');
if (!grammarDecl) throw new Error('grammar declaration not found');
const iife = grammarDecl.declarations[0].init.callee; // FunctionExpression
const iifeBody = iife.body.body;
const peg = iifeBody.find((s) => s.type === 'FunctionDeclaration' && s.id.name === 'peg$parse');
if (!peg) throw new Error('peg$parse not found');
const body = peg.body.body;

// Count descendant function nodes inside a node (not counting the node itself).
function countFunctionsWithin(node) {
  let n = 0;
  const visit = (x) => {
    if (!x || typeof x.type !== 'string') return;
    if (x !== node && (x.type === 'FunctionDeclaration' || x.type === 'FunctionExpression' || x.type === 'ArrowFunctionExpression')) n += 1;
    for (const key of Object.keys(x)) {
      if (key === 'loc') continue;
      const v = x[key];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === 'object' && typeof v.type === 'string') visit(v);
    }
  };
  visit(node);
  return n;
}

// Object literal property count (own properties, spreads excluded).
function propCount(obj) {
  return obj.properties.filter((p) => p.type === 'Property').length;
}

// Describe the initializer of a per-call const or let declaration.
function describeInit(init) {
  if (!init) return { kind: 'no-init' };
  switch (init.type) {
    case 'Literal':
      return { kind: typeof init.value === 'string' ? 'string-constant' : `literal-${typeof init.value}` };
    case 'ObjectExpression':
      return { kind: 'object-literal', properties: propCount(init) };
    case 'ArrayExpression':
      return { kind: 'array-literal', elements: init.elements.length };
    case 'NewExpression':
      return { kind: `new-${init.callee.name}` };
    case 'CallExpression':
      return { kind: 'call', callee: init.callee.type === 'Identifier' ? init.callee.name : init.callee.type };
    default:
      return { kind: init.type };
  }
}

// Classify each direct statement of peg$parse's body.
const perCallClosures = { rules: 0, actions: 0, helpers: 0, rulesNested: 0, actionsNested: 0, helpersNested: 0 };
const perCallConsts = { stringConstant: 0, expectationCall: 0, regex: 0, objectLiteral: 0, arrayLiteral: 0, other: 0 };
const expectationCallees = {};
const initializerDecls = [];
let peg$firstInitializer = null;
const statementKinds = {};
let initializerStart = null;

body.forEach((stmt, index) => {
  statementKinds[stmt.type] = (statementKinds[stmt.type] ?? 0) + 1;
  if (stmt.type === 'FunctionDeclaration') {
    const name = stmt.id.name;
    const nested = countFunctionsWithin(stmt);
    if (/^peg\$parse/.test(name)) {
      perCallClosures.rules += 1;
      perCallClosures.rulesNested += nested;
    } else if (/^peg\$f\d+$/.test(name)) {
      perCallClosures.actions += 1;
      perCallClosures.actionsNested += nested;
    } else {
      perCallClosures.helpers += 1;
      perCallClosures.helpersNested += nested;
    }
  } else if (stmt.type === 'VariableDeclaration') {
    for (const d of stmt.declarations) {
      const info = describeInit(d.init);
      if (/^peg\$c\d+$/.test(d.id.name)) perCallConsts.stringConstant += 1;
      else if (/^peg\$e\d+$/.test(d.id.name)) {
        perCallConsts.expectationCall += 1;
        const callee = d.init.callee.name;
        expectationCallees[callee] = (expectationCallees[callee] ?? 0) + 1;
      } else if (/^peg\$r\d+$/.test(d.id.name)) perCallConsts.regex += 1;
      else if (info.kind === 'object-literal') perCallConsts.objectLiteral += 1;
      else if (info.kind === 'array-literal') perCallConsts.arrayLiteral += 1;
      else perCallConsts.other += 1;
      if (!/^peg\$/.test(d.id.name)) initializerDecls.push({ name: d.id.name, line: lineOf(stmt), ...info });
    }
    if (initializerStart === null && stmt.declarations.some((d) => d.id.name === 'reservedMap')) initializerStart = index;
  }
});

// Per-call statements that are not declarations, in order, for the dispatch tail.
const tailStatements = body.slice(body.findIndex((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.left.name === 'peg$result')).map((s) => ({ type: s.type, line: lineOf(s) }));

// Initializer region: from the reservedMap declaration to the first peg$result assignment.
const initStmts = body.slice(initializerStart, body.findIndex((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.left.name === 'peg$result'));

// Count declaration-level object/Set/array creations in the initializer region.
const initializerAllocations = { objectLiterals: [], setConstructions: 0, arrayLiterals: 0, closures: 0 };
for (const stmt of initStmts) {
  if (stmt.type === 'VariableDeclaration') {
    for (const d of stmt.declarations) {
      if (d.init?.type === 'ObjectExpression') initializerAllocations.objectLiterals.push({ name: d.id.name, properties: propCount(d.init), line: lineOf(stmt), endLine: endLineOf(stmt) });
      else if (d.init?.type === 'NewExpression') initializerAllocations.setConstructions += 1;
      else if (d.init?.type === 'ArrayExpression') initializerAllocations.arrayLiterals += 1;
    }
  }
  if (stmt.type === 'FunctionDeclaration') initializerAllocations.closures += 1;
}

// Module-level (top of build/mysql.mjs) statements that run at import.
const moduleLevel = ast.body.map((s) => {
  const names = [];
  if (s.type === 'VariableDeclaration') for (const d of s.declarations) names.push(d.id.name);
  if (s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') names.push(s.id.name);
  let objectProps = null;
  if (s.type === 'VariableDeclaration' && s.declarations[0].init?.type === 'ObjectExpression') objectProps = propCount(s.declarations[0].init);
  return { type: s.type, names, line: lineOf(s), endLine: endLineOf(s), objectProps };
});
const moduleInitCounts = {
  topLevelStatements: moduleLevel.length,
  functionDeclarations: moduleLevel.filter((s) => s.type === 'FunctionDeclaration').length,
  classDeclarations: moduleLevel.filter((s) => s.type === 'ClassDeclaration').length,
  variableDeclarations: moduleLevel.filter((s) => s.type === 'VariableDeclaration').length,
  expressionStatements: moduleLevel.filter((s) => s.type === 'ExpressionStatement').length,
};

// The grammar IIFE runs once at import. Check what it executes directly.
const iifeStatementKinds = {};
for (const s of iifeBody) iifeStatementKinds[s.type] = (iifeStatementKinds[s.type] ?? 0) + 1;

const result = {
  schema: 'node-sql-parser-investigation/task6-static/v1',
  build: { path: 'build/mysql.mjs', sha256: sha, lines: source.split('\n').length },
  moduleInit: {
    note: 'Top-level statements of build/mysql.mjs run once per import. The grammar IIFE (var grammar, line ' + lineOf(grammarDecl) + ') only defines classes and peg$parse; no peg$c/peg$e/keyword table is built there.',
    counts: moduleInitCounts,
    grammarIifeStatementKinds: iifeStatementKinds,
    topLevel: moduleLevel,
  },
  perParseFunction: {
    peg$parseLine: lineOf(peg),
    peg$parseEndLine: endLineOf(peg),
    directStatementKinds: statementKinds,
    closuresCreatedPerCall: {
      ...perCallClosures,
      totalDirect: perCallClosures.rules + perCallClosures.actions + perCallClosures.helpers,
      totalNestedInsideDirect: perCallClosures.rulesNested + perCallClosures.actionsNested + perCallClosures.helpersNested,
      fixedPerParse: perCallClosures.rules + perCallClosures.actions + perCallClosures.helpers,
      note: 'Function declarations directly under peg$parse are instantiated on every peg$parse call (fixed). Nested counts are arrow functions created when an enclosing action runs (variable, per action call).',
    },
    constantsCreatedPerCall: {
      ...perCallConsts,
      expectationCallees,
      note: 'peg$cN are string literals (no allocation). peg$eN call peg$literalExpectation/peg$classExpectation, each allocating an expectation object per call.',
    },
    initializer: {
      startLine: initStmts.length ? lineOf(initStmts[0]) : null,
      endLine: initStmts.length ? endLineOf(initStmts[initStmts.length - 1]) : null,
      declarations: initializerDecls,
      allocations: initializerAllocations,
      note: 'Grammar initializer block ({ ... } at the top of mysql.pegjs, lines 1-453). Peggy places it inside peg$parse, so it runs on every call.',
    },
    dispatchTail: tailStatements,
  },
};

mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, 'static-inventory.json');
writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n');

const c = result.perParseFunction.closuresCreatedPerCall;
const k = result.perParseFunction.constantsCreatedPerCall;
const init = result.perParseFunction.initializer;
const md = [];
md.push('# Task 6 static inventory (bench/investigation/task6-static.mjs)', '');
md.push(`Build: \`build/mysql.mjs\`, SHA-256 \`${sha}\`. Parser: acorn ${acorn.version} from node_modules.`, '');
md.push('## Per-call work in peg$parse', '');
md.push(`peg$parse spans build lines ${result.perParseFunction.peg$parseLine}-${result.perParseFunction.peg$parseEndLine}.`, '');
md.push('| item | count per peg$parse call | build lines | note |', '| --- | ---: | --- | --- |');
md.push(`| closures: peg$parse* rule functions | ${c.rules} | ${result.perParseFunction.peg$parseLine}-${result.perParseFunction.peg$parseEndLine} | created on every call |`);
md.push(`| closures: peg$fN action/predicate functions | ${c.actions} | same | created on every call |`);
md.push(`| closures: helper functions (location, expected, error, etc.) | ${c.helpers} | same | created on every call |`);
md.push(`| arrow functions nested in action bodies | ${c.totalNestedInsideDirect} | inside peg$f bodies | variable: created per action call, not per parse |`);
md.push(`| string constants peg$cN | ${k.stringConstant} | same | string literals, no allocation |`);
md.push(`| expectation objects peg$eN (peg$literalExpectation / peg$classExpectation) | ${k.expectationCall} | same | one object allocated per call |`);
md.push(`| regex constants peg$rN | ${k.regex} | same | |`);
md.push(`| initializer object literals | ${init.allocations.objectLiterals.length} | ${init.startLine}-${init.endLine} | ${init.allocations.objectLiterals.map((o) => `${o.name}: ${o.properties} props`).join('; ')} |`);
md.push(`| initializer Set constructions | ${init.allocations.setConstructions} | ${init.startLine}-${init.endLine} | tableList, columnList |`);
md.push('', '## Initializer declarations', '', '| name | line | init kind | properties |', '| --- | ---: | --- | ---: |');
for (const d of init.declarations) md.push(`| ${d.name} | ${d.line} | ${d.kind} | ${d.properties ?? ''} |`);
md.push('', '## Module-level work (once per import)', '', `Top-level statements: ${moduleInitCounts.topLevelStatements} (${moduleInitCounts.functionDeclarations} functions, ${moduleInitCounts.variableDeclarations} variable declarations, ${moduleInitCounts.classDeclarations} classes, ${moduleInitCounts.expressionStatements} expression statements).`, '');
md.push('Grammar IIFE top-level statement kinds: ' + Object.entries(iifeStatementKinds).map(([kind, n]) => `${kind}=${n}`).join(', ') + '.', '');
md.push('## Dispatch tail after the rule functions', '', '| statement | line |', '| --- | ---: |');
for (const s of tailStatements) md.push(`| ${s.type} | ${s.line} |`);
writeFileSync(path.join(OUT_DIR, 'static-inventory.md'), md.join('\n') + '\n');

console.log(JSON.stringify({
  build: sha,
  closuresPerCall: c.totalDirect + c.totalNestedInsideDirect,
  directClosures: c.totalDirect,
  stringConstants: k.stringConstant,
  expectationObjects: k.expectationCall,
  initializerObjectLiterals: init.allocations.objectLiterals.map((o) => [o.name, o.properties]),
  initializerSets: init.allocations.setConstructions,
  moduleTopLevel: moduleInitCounts.topLevelStatements,
}, null, 2));
console.log(`wrote ${jsonPath}`);
