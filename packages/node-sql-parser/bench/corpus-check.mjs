// Spot-check for bench/corpus.mjs against the real readers in the DynamoSQL test
// tree (BENCH.md section 1, item 4). Run with `node bench/corpus-check.mjs`.
//
// The real readSqlStatements is taken from test_sql_helper.ts: its function
// declaration is extracted with the TypeScript compiler API, transpiled and run.
// That file imports database test infrastructure, so the module is not loaded.
// The setup reader is the SQL_LIST and MVCC_SQL_LIST expressions in
// test/setup/setup.js, evaluated from their source text. setup.js opens database
// connections when it loads, so the module is not loaded either.
//
// Exit code 1 on any mismatch.

import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORPUS_DIR,
  READER_ORDINARY,
  READER_SETUP,
  discoverFixtures,
  loadStatements,
} from './corpus.mjs';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const requireFromPackage = createRequire(path.join(PACKAGE_DIR, 'package.json'));
// TypeScript 7 has no stable parse or transpile API, so esbuild strips the types instead.
const esbuild = requireFromPackage('esbuild');

const HELPER_PATH = path.join(CORPUS_DIR, 'test_sql_helper.ts');
const SETUP_JS_PATH = path.join(CORPUS_DIR, 'setup', 'setup.js');

// Strips types from the whole helper, then cuts out the readSqlStatements declaration by brace
// matching. The helper has no braces inside that function's string or regex literals.
function loadRealReadSqlStatements() {
  const source = readFileSync(HELPER_PATH, 'utf8');
  const js = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' }).code;
  const marker = 'function readSqlStatements(';
  assert.equal(js.split(marker).length - 1, 1, 'readSqlStatements declared exactly once');
  const start = js.indexOf(marker);
  let depth = 0;
  let end = -1;
  for (let i = js.indexOf('{', start); i < js.length && end < 0; i += 1) {
    if (js[i] === '{') depth += 1;
    if (js[i] === '}') {
      depth -= 1;
      if (depth === 0) end = i + 1;
    }
  }
  assert.ok(end > start, 'readSqlStatements body closes');
  // esbuild names the helper's default fs import `import_node_fs`. Bind it to the real fs module.
  return new Function('import_node_fs', `${js.slice(start, end)}\nreturn readSqlStatements;`)({ default: fs });
}

function loadRealSetupReaders() {
  const source = readFileSync(SETUP_JS_PATH, 'utf8');
  const chainFor = (constName) => {
    const pattern = new RegExp(`const ${constName} = (fs[\\s\\S]*?\\.filter\\(\\(s\\) => s\\.length > 0\\));`, 'g');
    const matches = [...source.matchAll(pattern)];
    assert.equal(matches.length, 1, `${constName} chain found exactly once in setup.js`);
    return matches[0][1];
  };
  const evaluate = (expression) =>
    new Function('fs', 'path', '__dirname', `return ${expression};`)(fs, path, path.dirname(SETUP_JS_PATH));
  return {
    'setup/setup.sql': () => evaluate(chainFor('SQL_LIST')),
    'setup/setup_mvcc.sql': () => evaluate(chainFor('MVCC_SQL_LIST')),
  };
}

const realRead = loadRealReadSqlStatements();
const realSetup = loadRealSetupReaders();

// Ordinary fixtures run the real readSqlStatements on the file. Setup files run
// the setup.js expression that reads that file (setup.sql or setup_mvcc.sql).
function realStatementsFor(fixture) {
  if (fixture.reader === READER_SETUP) {
    return realSetup[fixture.relPath]();
  }
  return realRead(path.join(CORPUS_DIR, fixture.relPath));
}

const fixtures = discoverFixtures(CORPUS_DIR);
const mismatches = [];
let compared = 0;
let occurrences = 0;
const flags = { multiline: null, comment: null, quotedSemicolon: null };

for (const fixture of fixtures) {
  const expected = realStatementsFor(fixture);
  const actual = loadStatements(CORPUS_DIR, fixture);
  compared += 1;
  occurrences += expected.length;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch {
    mismatches.push({ relPath: fixture.relPath, expectedCount: expected.length, actualCount: actual.length });
  }

  if (fixture.reader !== READER_ORDINARY) continue;
  const raw = readFileSync(path.join(CORPUS_DIR, fixture.relPath), 'utf8');
  if (!flags.multiline && expected.some((sql) => sql.includes('\n'))) flags.multiline = fixture.relPath;
  if (!flags.comment && /--/.test(raw)) flags.comment = fixture.relPath;
  if (!flags.quotedSemicolon && /'[^'\n]*;[^'\n]*'|"[^"\n]*;[^"\n]*"/.test(raw)) {
    flags.quotedSemicolon = fixture.relPath;
  }
}

// Spot-check samples for the report. Each sample shows the reader output and the
// loader output side by side.
function show(label, relPath) {
  if (!relPath) {
    console.log(`${label}: no sample found`);
    return;
  }
  const fixture = fixtures.find((f) => f.relPath === relPath);
  const reader = realStatementsFor(fixture);
  const loader = loadStatements(CORPUS_DIR, fixture);
  const clip = (sql) => (sql.length > 160 ? `${sql.slice(0, 160)}...` : sql);
  console.log(`\n== ${label}: ${relPath} (reader ${reader.length} calls, loader ${loader.length} calls)`);
  console.log('raw file (first 300 chars):');
  console.log(readFileSync(path.join(CORPUS_DIR, relPath), 'utf8').slice(0, 300).replace(/^/gm, '  | '));
  console.log('reader output:');
  console.log(JSON.stringify(reader.slice(0, 4).map(clip), null, 2));
  console.log('loader output:');
  console.log(JSON.stringify(loader.slice(0, 4).map(clip), null, 2));
  console.log(`equal: ${JSON.stringify(reader) === JSON.stringify(loader)}`);
}

show('multiline SQL', flags.multiline);
show('comments', flags.comment);
show('quoted semicolon', flags.quotedSemicolon);
show('setup', 'setup/setup.sql');
show('setup_mvcc', 'setup/setup_mvcc.sql');

console.log(`\ncompared files: ${compared}, reader occurrences: ${occurrences}`);
console.log(`mismatched files: ${mismatches.length}`);
for (const m of mismatches.slice(0, 20)) {
  console.log(`  ${m.relPath}: reader ${m.expectedCount}, loader ${m.actualCount}`);
}
if (mismatches.length > 0) {
  process.exitCode = 1;
}
