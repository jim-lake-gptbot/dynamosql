// T29 untimed classification of the frozen manifest occurrences (BENCH_TODO.md section 1, bullet 2).
//
// Driver: npx tsx difftest/t29-classify.mts
//   1. Loads the frozen manifest (identity checked) and a fresh esbuild of src/mysql-fast.ts.
//   2. For each occurrence in manifest order (duplicates kept), runs tryFast(sql.trim(), { includeLocations: false }),
//      the same input the default parse path gives the fast wrapper.
//   3. Writes bench-results/t29/classes.json with the counts and the frozen ID lists.
//
// Classes (first matching rule wins):
//   d  decline: tryFast returns UNSUPPORTED (the Peggy grammar parses it).
//   c  other fast hit: the fast AST type is not 'select' (DDL, DML, SET, SHOW, ...).
//   a  eligible plain SELECT: fast AST type 'select' and every rule below passes.
//   b  complex SELECT: fast AST type 'select' and at least one rule below fails.
//
// Rules for a: no `_next` (UNION); no `into`; no DISTINCT; no GROUP BY, HAVING, ORDER BY, LIMIT, WINDOW or
// locking read; FROM is absent or has exactly one base table item (no `expr` derived table, no `join`, no `on`,
// no node type of its own); no other select node anywhere in the AST (subquery); and every object node that
// carries a `type` is one of SIMPLE_NODE_TYPES (column refs, literals, operators, functions, expr lists, star).
// Each rule that fails records its reason, so the reasons histogram shows which forms make up class b.
//
// Note: this classifier reads only the fast AST, so it measures what the fast path produces, not the MySQL result.

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PKG_DIR, buildFastBundle } from './build-candidate.mts';

interface ManifestModule {
  readFrozenIdentity: () => { identitySha256: string };
  assertManifestIdentity: (sha: string) => { identitySha256: string, inputs: { id: string, sql: string }[] };
}

interface Diag { reason?: string, pos?: number | null, token?: string | null }
type FastOut = { tableList: string[], columnList: string[], ast: unknown }[] | { tableList: string[], columnList: string[], ast: unknown };

const OUT_DIR = path.join(PKG_DIR, 'bench-results', 't29');
const OUT_PATH = path.join(OUT_DIR, 'classes.json');
const PARSE_OPTIONS = { includeLocations: false };

const SIMPLE_NODE_TYPES: ReadonlySet<string> = new Set([
  'column_ref', 'number', 'single_quote_string', 'double_quote_string', 'string', 'bool', 'null',
  'binary_expr', 'unary_expr', 'function', 'aggr_func', 'expr_list', 'star',
]);

interface Node { type?: unknown, [key: string]: unknown }
const isObject = (v: unknown): v is Node => v !== null && typeof v === 'object';

// Visits every object in the tree, including the root. Calls visit with each node that has a string `type`.
function walk(value: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(value)) {
    for (const child of value) walk(child, visit);
    return;
  }
  if (!isObject(value)) return;
  if (typeof value.type === 'string') visit(value);
  for (const child of Object.values(value)) walk(child, visit);
}

// Returns null for a class a select, or the first rule that fails.
function selectRejection(ast: Node): string | null {
  if ('_next' in ast && ast._next !== undefined) return 'union';
  const into = ast.into;
  if (isObject(into) && 'keyword' in into) return 'into';
  if (ast.distinct !== null && ast.distinct !== undefined) return 'distinct';
  for (const key of ['groupby', 'having', 'orderby', 'limit', 'window', 'locking_read']) {
    if (ast[key] !== null && ast[key] !== undefined) return key;
  }
  const from = ast.from;
  if (from !== null && from !== undefined) {
    if (!Array.isArray(from) || from.length > 1) return 'join';
    if (from.length === 1) {
      const item = from[0] as Node;
      if ('expr' in item) return 'derived_table';
      if ('join' in item || 'on' in item) return 'join';
      if (item.type !== undefined || typeof item.table !== 'string') return 'from_other';
    }
  }
  // Nested selects (subqueries, derived tables, UNION branches) and non-simple node types anywhere in the tree.
  let nested = false;
  let disallowed: string | null = null;
  const children = { ...ast };
  delete children.type;
  walk(children, (node) => {
    if (node.type === 'select') nested = true;
    else if (typeof node.type === 'string' && !SIMPLE_NODE_TYPES.has(node.type) && disallowed === null) disallowed = node.type;
  });
  if (nested) return 'subquery';
  if (disallowed !== null) return `node:${disallowed}`;
  return null;
}

function hasQualifier(ast: Node): boolean {
  let found = false;
  walk(ast, (node) => {
    if (node.type === 'column_ref' && typeof node.table === 'string') found = true;
  });
  return found;
}

function hasAlias(ast: Node): boolean {
  const columns = Array.isArray(ast.columns) ? ast.columns as Node[] : [];
  if (columns.some((c) => typeof c.as === 'string')) return true;
  const from = Array.isArray(ast.from) ? ast.from as Node[] : [];
  return from.some((f) => typeof f.as === 'string');
}

// The parser's columnList is already deduplicated, so repeats are counted over the column_ref nodes in the AST:
// the same (table, column) pair written more than once in the statement.
function hasRepeatedColumn(ast: Node): boolean {
  const seen = new Set<string>();
  let repeated = false;
  walk(ast, (node) => {
    if (node.type !== 'column_ref') return;
    const key = `${String(node.table ?? '')}\u0000${String(node.column)}`;
    if (seen.has(key)) repeated = true;
    seen.add(key);
  });
  return repeated;
}

async function main(): Promise<void> {
  const manifestMod = (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as ManifestModule;
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256);

  const bundle = await buildFastBundle();
  const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(bundle).href)) as {
    tryFast: (sql: string, opts?: unknown, diag?: Diag) => FastOut | symbol,
    UNSUPPORTED: symbol,
  };

  const a: string[] = [];
  const b: string[] = [];
  const c: string[] = [];
  const d: string[] = [];
  const rejectReasons: Record<string, number> = {};
  const declineReasons: Record<string, number> = {};
  let eligibleQualified = 0;
  let eligibleAliased = 0;
  let eligibleRepeated = 0;
  let eligibleQualifiedAndAliased = 0;

  for (const input of manifest.inputs) {
    const diag: Diag = {};
    const out = tryFast(input.sql.trim(), PARSE_OPTIONS, diag);
    if (out === UNSUPPORTED) {
      d.push(input.id);
      const key = diag.reason ?? 'unknown';
      declineReasons[key] = (declineReasons[key] ?? 0) + 1;
      continue;
    }
    const single = (Array.isArray(out) ? out[0] : out) as { tableList: string[], columnList: string[], ast: unknown };
    const ast = single.ast as Node;
    if (ast.type !== 'select') {
      c.push(input.id);
      continue;
    }
    const reason = selectRejection(ast);
    if (reason !== null) {
      b.push(input.id);
      rejectReasons[reason] = (rejectReasons[reason] ?? 0) + 1;
      continue;
    }
    a.push(input.id);
    const qualified = hasQualifier(ast);
    const aliased = hasAlias(ast);
    if (qualified) eligibleQualified += 1;
    if (aliased) eligibleAliased += 1;
    if (qualified && aliased) eligibleQualifiedAndAliased += 1;
    if (hasRepeatedColumn(ast)) eligibleRepeated += 1;
  }

  const sha256 = createHash('sha256');
  sha256.update(a.join('\n'));
  const counts = { calls: manifest.inputs.length, a: a.length, b: b.length, c: c.length, d: d.length, hits: a.length + b.length + c.length };
  mkdirSync(OUT_DIR, { recursive: true });
  const result = {
    schema: 'node-sql-parser-t29-classes/v1',
    manifestIdentitySha256: manifest.identitySha256,
    classifier: 'src/mysql-fast.ts bundled by esbuild; tryFast(sql.trim(), { includeLocations: false }, diag); class by fast AST type and rules in difftest/t29-classify.mts',
    counts,
    eligibleStats: {
      qualified: eligibleQualified,
      aliased: eligibleAliased,
      qualifiedAndAliased: eligibleQualifiedAndAliased,
      repeatedColumnInColumnList: eligibleRepeated,
    },
    rejectReasons,
    declineReasons,
    a,
    b,
    c,
    d,
  };
  writeFileSync(OUT_PATH, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ counts, eligibleStats: result.eligibleStats, rejectReasons, declineReasons }, null, 2));
  console.log(`classes sha256 over eligible ids: ${sha256.digest('hex')}`);
}

await main();
