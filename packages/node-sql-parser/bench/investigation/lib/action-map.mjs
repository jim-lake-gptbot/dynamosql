// Maps generated action functions (peg$fN) back to grammar rules (task 11).
//
// Peggy emits each semantic action as `function peg$fN(params) { <code> }`, where <code> is the text of the
// grammar action. The peggy AST holds the same text for every action node. Matching is by body text with all
// whitespace removed. Several grammar actions with identical text share one generated function, so one
// peg$fN can map to several rules. Bodies are read with a brace matcher that skips string and template literals.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const peggy = require(path.join(PACKAGE_DIR, 'node_modules', 'peggy'));

const squash = (text) => text.replace(/\s+/g, '');

// Collects every action and predicate node from the peggy AST, with its rule name and rendered-grammar line.
export function grammarActions(grammarText) {
  const ast = peggy.parser.parse(grammarText);
  const out = [];
  const visit = (node, rule) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, rule);
      return;
    }
    const currentRule = node.type === 'rule' ? node.name : rule;
    if ((node.type === 'action' || node.type === 'semantic_and' || node.type === 'semantic_not') && typeof node.code === 'string') {
      out.push({ rule: currentRule, kind: node.type, code: node.code, line: node.codeLocation?.start?.line ?? null });
    }
    for (const key of Object.keys(node)) {
      if (key !== 'location' && key !== 'codeLocation') visit(node[key], currentRule);
    }
  };
  visit(ast, null);
  return out;
}

// Returns the index of the matching '}' for the '{' at `open`. Skips comments, quoted strings and template literals.
function matchingBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === '"' || c === "'" || c === '`') {
      for (i += 1; i < text.length && text[i] !== c; i += 1) {
        if (text[i] === '\\') i += 1;
      }
    } else if (c === '{') {
      depth += 1;
    } else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Returns Map peg$fN -> { body (normalized), names[] } from the generated module text.
export function generatedActionBodies(generatedText) {
  const headers = /function (peg\$f\d+)\(([^)]*)\) \{/g;
  const bodies = new Map();
  let m;
  while ((m = headers.exec(generatedText)) !== null) {
    const name = m[1];
    const open = m.index + m[0].length - 1;
    const close = matchingBrace(generatedText, open);
    if (close < 0) throw new Error(`unbalanced braces in ${name}`);
    let body = generatedText.slice(open + 1, close);
    // Remove the counter injected by the alloc variant, so only the grammar text is compared.
    body = body.replace(`globalThis.__nspInv.action(${JSON.stringify(name)});`, '');
    bodies.set(name, squash(body));
  }
  return bodies;
}

// Maps each generated action to the grammar actions with the same text.
export function mapGeneratedActions(generatedText, grammarText) {
  const grammar = grammarActions(grammarText);
  const byText = new Map();
  for (const a of grammar) {
    const key = squash(a.code);
    if (!byText.has(key)) byText.set(key, []);
    byText.get(key).push(a);
  }
  const bodies = generatedActionBodies(generatedText);
  const mapping = {};
  let unmatched = 0;
  for (const [name, body] of bodies) {
    const hits = byText.get(body);
    if (!hits) {
      unmatched += 1;
      mapping[name] = { rules: [], kinds: [], firstLine: null, matched: false };
      continue;
    }
    const rules = [...new Set(hits.map((h) => h.rule))];
    mapping[name] = {
      rules,
      kinds: [...new Set(hits.map((h) => h.kind))],
      firstLine: Math.min(...hits.map((h) => h.line ?? Infinity)),
      matched: true,
    };
  }
  return { mapping, stats: { generatedActions: bodies.size, grammarActions: grammar.length, unmatchedGenerated: unmatched } };
}

export function mapFromFiles(generatedPath, grammarText) {
  return mapGeneratedActions(readFileSync(generatedPath, 'utf8'), grammarText);
}
