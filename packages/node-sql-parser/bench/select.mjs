// Single source for which parser bundles the correctness checks use.
//
// Release under test (the candidate): build/mysql.mjs, unless one of these overrides it.
//   1. DIFFTEST_CANDIDATE, set by bench/difftests.mjs from its --candidate argument.
//   2. VERIFY_CANDIDATE_BUILD, set by a caller that names the release under test.
// Reference (the correctness oracle): bench/reference/mysql.mjs, the installed Peggy bundle.
// bench/baseline/ is the frozen speed control. Correctness code must not load it.
//
// API:
//   candidatePath()         absolute path of the release under test
//   referencePath()         absolute path of the reference bundle
//   loadRelease()          Promise<Parser class> from candidatePath()
//   loadReference()        Promise<Parser class> from referencePath()
//   loadParserFrom(file)   Promise<Parser class> from any bundle path (for instrumented copies)

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_RELEASE = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
export const REFERENCE_BUILD = path.join(PACKAGE_DIR, 'bench', 'reference', 'mysql.mjs');

export function candidatePath() {
  const override = process.env.DIFFTEST_CANDIDATE || process.env.VERIFY_CANDIDATE_BUILD;
  return override ? path.resolve(override) : DEFAULT_RELEASE;
}

export function referencePath() {
  return REFERENCE_BUILD;
}

export async function loadParserFrom(file) {
  if (!existsSync(file)) throw new Error(`parser bundle not found: ${file}`);
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.Parser !== 'function') throw new Error(`${file} does not export a Parser class`);
  return mod.Parser;
}

export function loadRelease() {
  return loadParserFrom(candidatePath());
}

export function loadReference() {
  return loadParserFrom(referencePath());
}
