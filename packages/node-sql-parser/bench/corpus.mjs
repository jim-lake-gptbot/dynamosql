// DynamoSQL test corpus loader (BENCH.md section 1, items 3 and 4).
//
// Standalone: no imports from the database test infrastructure. The text
// operations mirror readSqlStatements in apps/dynamosql/test/test_sql_helper.ts
// and the inline reader in apps/dynamosql/test/setup/setup.js.
//
// Run `node bench/corpus.mjs` for a summary.

import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
// The corpus tree every bench worker reads by default. BENCH_CORPUS_DIR forwards a verified frozen
// export (e.g. bench-results/control-3705605.Dn469v/test) to every consumer without touching call
// sites; unset keeps the working-tree corpus. Scripts with an explicit --corpus still win.
export const CORPUS_DIR = process.env.BENCH_CORPUS_DIR
  ? path.resolve(process.env.BENCH_CORPUS_DIR)
  : path.resolve(PACKAGE_DIR, '../../apps/dynamosql/test');

export const READER_ORDINARY = 'readSqlStatements';
export const READER_SETUP = 'setup.js';

// Setup files are read by test/setup/setup.js, which does not strip comments.
// Relative paths are from the corpus directory.
const SETUP_FILES = new Map([
  ['setup/setup.sql', READER_SETUP],
  ['setup/setup_mvcc.sql', READER_SETUP],
]);

// Compare by UTF-16 code unit, not locale.
export function ordinalCompare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// Recursively list every `.sql` regular file under `corpusDir`, sorted by
// relative POSIX path. Throws if the directory is missing, if a `.sql` entry
// is a symlink, or if no `.sql` file is found.
export function discoverFixtures(corpusDir = CORPUS_DIR) {
  let rootStat;
  try {
    rootStat = statSync(corpusDir);
  } catch (err) {
    throw new Error(`corpus directory not found: ${corpusDir} (${err.code ?? err.message})`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`corpus path is not a directory: ${corpusDir}`);
  }

  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.name.endsWith('.sql')) {
        if (!entry.isFile()) {
          throw new Error(`.sql entry is not a regular file: ${abs}`);
        }
        found.push(path.relative(corpusDir, abs).split(path.sep).join('/'));
      }
    }
  };
  walk(corpusDir);

  if (found.length === 0) {
    throw new Error(`no .sql files under ${corpusDir}`);
  }
  found.sort(ordinalCompare);
  return found.map((relPath) => ({
    relPath,
    family: familyOf(relPath),
    reader: readerFor(relPath),
  }));
}

// Family is the first directory under the corpus root.
export function familyOf(relPath) {
  const parts = relPath.split('/');
  return parts.length > 1 ? parts[0] : '(root)';
}

export function readerFor(relPath) {
  return SETUP_FILES.get(relPath) ?? READER_ORDINARY;
}

// Mirrors readSqlStatements in test_sql_helper.ts.
export function splitOrdinary(text) {
  return text
    .replaceAll(/--.*$/gm, '\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// Mirrors the inline reader in test/setup/setup.js.
export function splitSetup(text) {
  return text
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const READERS = {
  [READER_ORDINARY]: splitOrdinary,
  [READER_SETUP]: splitSetup,
};

// Returns the parser inputs for one fixture file, in file order with duplicates.
export function loadStatements(corpusDir, fixture) {
  const text = readFileSync(path.join(corpusDir, fixture.relPath), 'utf8');
  return READERS[fixture.reader](text);
}

export function loadCorpus(corpusDir = CORPUS_DIR) {
  const fixtures = discoverFixtures(corpusDir);
  const files = fixtures.map((fixture) => {
    const statements = loadStatements(corpusDir, fixture);
    return { ...fixture, statements };
  });

  let inputCalls = 0;
  let totalBytes = 0;
  const distinct = new Set();
  let distinctBytes = 0;
  for (const file of files) {
    for (const sql of file.statements) {
      inputCalls += 1;
      totalBytes += Buffer.byteLength(sql, 'utf8');
      if (!distinct.has(sql)) {
        distinct.add(sql);
        distinctBytes += Buffer.byteLength(sql, 'utf8');
      }
    }
  }

  return {
    corpusDir,
    files,
    totals: {
      files: files.length,
      inputCalls,
      distinctSql: distinct.size,
      totalUtf8Bytes: totalBytes,
      distinctUtf8Bytes: distinctBytes,
      zeroInputFiles: files.filter((file) => file.statements.length === 0).map((file) => file.relPath),
    },
  };
}

function summarize(corpus) {
  const families = new Map();
  for (const file of corpus.files) {
    const row = families.get(file.family) ?? {
      family: file.family,
      readers: new Set(),
      files: 0,
      inputCalls: 0,
      bytes: 0,
      zeroInputFiles: 0,
    };
    row.readers.add(file.reader);
    row.files += 1;
    row.inputCalls += file.statements.length;
    row.bytes += file.statements.reduce((sum, sql) => sum + Buffer.byteLength(sql, 'utf8'), 0);
    if (file.statements.length === 0) row.zeroInputFiles += 1;
    families.set(file.family, row);
  }
  return [...families.values()].sort((a, b) => ordinalCompare(a.family, b.family));
}

// Assumption label for each reader. Only the setup family has a confirmed,
// non-ordinary reader. Every other family is read by readSqlStatements through
// runTests or runDynamoTests, or by readdirSync in ctas_types.test.js.
const READER_NOTES = {
  [READER_ORDINARY]: 'test_sql_helper.ts readSqlStatements (confirmed by caller)',
  [READER_SETUP]: 'test/setup/setup.js inline split (confirmed by source)',
};

export function formatSummary(corpus) {
  const { totals } = corpus;
  const lines = [];
  lines.push(`corpus: ${corpus.corpusDir}`);
  lines.push(`files: ${totals.files}`);
  lines.push(`input calls (occurrences): ${totals.inputCalls}`);
  lines.push(`distinct SQL strings: ${totals.distinctSql}`);
  lines.push(`total UTF-8 bytes (per occurrence): ${totals.totalUtf8Bytes}`);
  lines.push(`total UTF-8 bytes (distinct strings): ${totals.distinctUtf8Bytes}`);
  lines.push(`zero-input files: ${totals.zeroInputFiles.length}`);
  for (const relPath of totals.zeroInputFiles) lines.push(`  ${relPath}`);
  lines.push('');
  lines.push('per family (reader mapping):');
  lines.push('family | files | inputs | UTF-8 bytes | zero-input | reader');
  for (const row of summarize(corpus)) {
    const readers = [...row.readers].map((name) => READER_NOTES[name]).join('; ');
    lines.push(
      `${row.family} | ${row.files} | ${row.inputCalls} | ${row.bytes} | ${row.zeroInputFiles} | ${readers}`
    );
  }
  return lines.join('\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    console.log(formatSummary(loadCorpus()));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}
