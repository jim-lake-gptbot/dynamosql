// Build statement-family ID subsets over the frozen manifest, for difftest/subset-timing.mts --ids.
//
// Usage: node bench/dml-subsets.mjs --corpus <dir> --route-subsets <json> --out <json>
//
// Family classification reuses bench/dml-routes.mjs logic verbatim: the standalone (Peggy) grammar
// gives each statement its type so WITH, nested queries and TABLE are counted under the statement
// they produce, with the TABLE special case (standalone TABLE parses as SELECT *) and the batch
// rule. The DML set is {select, insert, replace, update, delete, values, call, load_data} plus
// table; every other call (DDL, SHOW, USE, SET, txn, unclassifiable rejects) forms the complement.
// Untimed; the peggy-build classification is the same one the DML route gate uses.
//
// Outputs (subset keys, all ID lists in manifest order):
//   all, dml, ddl (DML complement), peggy144 (route `declines` list), restarts (route `restarts`).
// dml + ddl partition all exactly. peggy144 and restarts are orthogonal slices that overlap the
// partition (restarts are all SELECT, hence inside dml).

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildCorpusManifest, readFrozenIdentity } from './manifest.mjs';
import { Parser as Peggy } from '../bench-results/peggy-build/mysql.mjs';

const families = new Set(['insert', 'replace', 'update', 'delete', 'select', 'values', 'call', 'load_data']);
const options = { database: 'MySQL' };

function argValue(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) throw new Error(`${name} is required`);
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
  return v;
}

// Same as bench/dml-routes.mjs astType: Peggy represents standalone TABLE as SELECT *.
function astType(stmt, sql) {
  return stmt.type === 'select' && /^\s*TABLE\b/i.test(sql) ? 'table' : stmt.type;
}

const corpusDir = path.resolve(argValue('--corpus'));
const routePath = path.resolve(argValue('--route-subsets'));
const outPath = path.resolve(argValue('--out'));

const frozen = readFrozenIdentity();
const manifest = buildCorpusManifest(corpusDir);
if (manifest.identitySha256 !== frozen.identitySha256) {
  throw new Error(`manifest drift: ${corpusDir} regenerates ${manifest.identitySha256}, frozen ${frozen.identitySha256}`);
}
const route = JSON.parse(readFileSync(routePath, 'utf8'));
if (route.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('route subsets are for another manifest');

const peggy = new Peggy();
const dml = [];
const ddl = [];
const byFamily = {};
const rejected = [];
for (const input of manifest.inputs) {
  let family;
  try {
    const ast = peggy.astify(input.sql, options);
    const statements = Array.isArray(ast) ? ast : [ast];
    family = statements.length === 1 ? astType(statements[0], input.sql) : 'batch';
  } catch {
    // Not parseable by the standalone grammar: not a DML family, so it joins the complement.
    family = '(rejected)';
    rejected.push(input.id);
  }
  byFamily[family] = (byFamily[family] ?? 0) + 1;
  if (families.has(family) || family === 'table') dml.push(input.id);
  else ddl.push(input.id);
}
if (dml.length + ddl.length !== manifest.inputs.length) throw new Error('partition broken');

const out = {
  schema: 'node-sql-parser-step3-family-subsets/v1',
  manifestIdentitySha256: manifest.identitySha256,
  corpusDir,
  classifier: 'bench/dml-routes.mjs logic: peggy-build astify type, TABLE special case, batch rule',
  byFamily,
  rejectedIds: rejected,
  all: manifest.inputs.map((input) => input.id),
  dml,
  ddl,
  peggy144: route.declines,
  restarts: route.restarts,
};
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
console.log(`wrote ${outPath}: all ${out.all.length}, dml ${dml.length}, ddl ${ddl.length}, peggy144 ${out.peggy144.length}, restarts ${out.restarts.length}`);
console.log(`families: ${JSON.stringify(byFamily)}`);
