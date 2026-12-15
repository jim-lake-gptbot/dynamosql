// Task 11 (part): inventory of the externally observable AST fields in the baseline oracle.
//
// Reads bench-results/oracle-baseline.jsonl (no parsing). Decodes each recorded astify result with the oracle
// decoder and counts object keys by depth and parent node type. Records which metadata keys survive inside
// nested nodes, since astify returns only astInfo.ast and the top-level tableList/columnList are not returned.
//
// Usage (from the package directory): node bench/investigation/task11-observables.mjs

import path from 'node:path';
import { decodeValue, readOracleFile } from '../oracle.mjs';
import { INVESTIGATION_DIR, BASELINE_PATH, BASELINE_META_PATH, writeJson } from './lib/common.mjs';
import { readFileSync } from 'node:fs';
import { assertProductionBuild } from './lib/instrumented-grammar.mjs';

const buildSha = assertProductionBuild();
const meta = JSON.parse(readFileSync(BASELINE_META_PATH, 'utf8'));
const { lines, sha256 } = readOracleFile(BASELINE_PATH);
if (sha256 !== meta.sha256) throw new Error('baseline digest mismatch');

const META_KEYS = ['tableList', 'columnList'];
const keyCounts = new Map(); // key -> { total, statements, nested, topLevel, undefinedValues, arrayValues }
const parentKeyCounts = new Map(); // `${parentType}.${key}` -> count (nested only)
const metaByDepth = new Map(); // `${depth}:${key}` -> count
const rootShape = { arrayRoots: 0, objectRoots: 0, nullRoots: 0, elementCount: 0 };
const rootKeys = new Map(); // key on root (or element) objects -> count
const metaValues = { tableListItems: new Map(), columnListItemsSample: new Map(), tableListArrays: 0, columnListArrays: 0, emptyTableList: 0, emptyColumnList: 0 };
let successCount = 0;
let nodesVisited = 0;
let nodesWithMetaNested = 0;
let nodesWithBothMetaNested = 0;
let nestedMetaStatements = 0;
const nestedMetaFamilies = new Map();
const familyOfId = (id) => {
  const file = id.slice(0, id.lastIndexOf('#'));
  return file.includes('/') ? file.split('/')[0] : '(root)';
};

function bump(map, key, n = 1) {
  map.set(key, (map.get(key) ?? 0) + n);
}

function walk(value, depth, parentType, statementState) {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item, depth, parentType, statementState);
    return;
  }
  nodesVisited += 1;
  const keys = Object.keys(value);
  const hasTable = keys.includes('tableList');
  const hasColumn = keys.includes('columnList');
  if (depth > 0 && (hasTable || hasColumn)) {
    nodesWithMetaNested += 1;
    if (hasTable && hasColumn) nodesWithBothMetaNested += 1;
    statementState.nestedMeta = true;
    bump(metaByDepth, `${depth}:${hasTable ? 'tableList' : ''}${hasColumn ? ' columnList' : ''}`.trim());
  }
  for (const key of keys) {
    const v = value[key];
    if (!keyCounts.has(key)) keyCounts.set(key, { total: 0, nested: 0, topLevel: 0, undefinedValues: 0, arrayValues: 0 });
    const k = keyCounts.get(key);
    k.total += 1;
    if (depth > 0) k.nested += 1;
    else k.topLevel += 1;
    if (v === undefined) k.undefinedValues += 1;
    if (Array.isArray(v)) k.arrayValues += 1;
    if (depth > 0) bump(parentKeyCounts, `${parentType}.${key}`);
    if (META_KEYS.includes(key) && depth > 0 && Array.isArray(v)) {
      if (key === 'tableList') {
        metaValues.tableListArrays += 1;
        if (v.length === 0) metaValues.emptyTableList += 1;
        for (const item of v) {
          const head = String(item).split('::')[0];
          bump(metaValues.tableListItems, head);
        }
      } else {
        metaValues.columnListArrays += 1;
        if (v.length === 0) metaValues.emptyColumnList += 1;
        for (const item of v.slice(0, 3)) bump(metaValues.columnListItemsSample, String(item).split('::')[0]);
      }
    }
    walk(v, depth + 1, value.type ?? parentType, statementState);
  }
}

for (const line of lines) {
  const rec = JSON.parse(line);
  if (!rec.ok) continue;
  successCount += 1;
  const value = decodeValue(rec.result);
  const state = { nestedMeta: false };
  if (value === null || value === undefined) rootShape.nullRoots += 1;
  else if (Array.isArray(value)) {
    rootShape.arrayRoots += 1;
    rootShape.elementCount += value.length;
    for (const el of value) if (el && typeof el === 'object') for (const k of Object.keys(el)) bump(rootKeys, k);
  } else {
    rootShape.objectRoots += 1;
    for (const k of Object.keys(value)) bump(rootKeys, k);
  }
  walk(value, 0, '(root)', state);
  if (state.nestedMeta) {
    nestedMetaStatements += 1;
    bump(nestedMetaFamilies, familyOfId(rec.id));
  }
}

const keyTable = [...keyCounts.entries()]
  .map(([key, k]) => ({ key, ...k }))
  .sort((a, b) => b.total - a.total || (a.key < b.key ? -1 : 1));
const out = {
  task: 11,
  part: 'observable-fields',
  build: { path: 'build/mysql.mjs', sha256: buildSha, note: 'not executed; baseline oracle read only' },
  baseline: { file: 'bench-results/oracle-baseline.jsonl', sha256, successfulResults: successCount },
  rootShape,
  nodesVisitedNested: nodesVisited,
  nodesWithTableOrColumnListNested: nodesWithMetaNested,
  nodesWithBothListsNested: nodesWithBothMetaNested,
  statementsWithNestedMetadata: nestedMetaStatements,
  statementsWithNestedMetadataByFamily: Object.fromEntries([...nestedMetaFamilies.entries()].sort()),
  nestedMetaByDepth: Object.fromEntries([...metaByDepth.entries()].sort()),
  metaListContent: {
    tableListNestedArrays: metaValues.tableListArrays,
    emptyTableListNested: metaValues.emptyTableList,
    tableListEntryKinds: Object.fromEntries(metaValues.tableListItems),
    columnListNestedArrays: metaValues.columnListArrays,
    emptyColumnListNested: metaValues.emptyColumnList,
    columnListEntryKindsSample: Object.fromEntries(metaValues.columnListItemsSample),
  },
  rootKeysOfAst: Object.fromEntries([...rootKeys.entries()].sort((a, b) => b[1] - a[1])),
  keysByCount: keyTable,
  topParentKeys: [...parentKeyCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, n]) => ({ parentType_key: k, count: n })),
  notes: [
    'Counts are over decoded baseline results, which hold astify output only (astInfo.ast).',
    'nested = depth > 0 below the root value. Arrays are not counted as nodes.',
    'undefinedValues counts keys present with value undefined (encoded as {$t:"undef"}).',
  ],
};
writeJson(path.join(INVESTIGATION_DIR, '11', 'observable-fields.json'), out);
console.log(JSON.stringify({
  successfulResults: successCount,
  nodesWithTableOrColumnListNested: nodesWithMetaNested,
  statementsWithNestedMetadata: nestedMetaStatements,
  tableListNestedArrays: metaValues.tableListArrays,
  columnListNestedArrays: metaValues.columnListArrays,
}));
