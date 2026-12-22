// Caller edge-case mode (BENCH.md section 2, second bullet). Secondary to the
// primary score: these inputs are never timed and never part of the manifest.
//
// Runs the fixtures in bench/fixtures/edge-cases.json through one reused parser,
// in file order. The first three fixtures are success, failure, success. Each
// outcome is also compared with a result from a brand-new Parser. Then the shared-state check:
// one returned AST is mutated (its `type` key is deleted), the same SQL is parsed
// again on the reused parser, and that result must deep-equal a fresh-parser
// result computed before the mutation.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureOutcome, decodeValue, diffValues, encodeValue, parseRaw } from './oracle.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
export const EDGE_FIXTURES_PATH = path.join(BENCH_DIR, 'fixtures', 'edge-cases.json');
export const SHARED_STATE_SQL = 'SELECT id, name FROM users WHERE id = 1 AND name IS NOT NULL';
export const MUTATED_KEY = 'type';

export function loadEdgeFixtures(fixturesPath = EDGE_FIXTURES_PATH) {
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  if (!Array.isArray(fixtures) || fixtures.length === 0) throw new Error(`no edge fixtures in ${fixturesPath}`);
  const ids = new Set();
  for (const fixture of fixtures) {
    if (typeof fixture.sql !== 'string' || typeof fixture.id !== 'string') {
      throw new Error(`malformed edge fixture: ${JSON.stringify(fixture)}`);
    }
    if (ids.has(fixture.id)) throw new Error(`duplicate edge fixture id: ${fixture.id}`);
    ids.add(fixture.id);
  }
  return fixtures;
}

// Converts a captured outcome to the encoded form and its decoded form, so the
// check compares what the oracle file would record.
function settle(outcome) {
  const encoded = JSON.parse(
    JSON.stringify(
      outcome.ok ? { ok: true, result: encodeValue(outcome.value) } : { ok: false, error: encodeValue(outcome.error) }
    )
  );
  const decoded = outcome.ok
    ? { ok: true, value: decodeValue(encoded.result) }
    : { ok: false, error: decodeValue(encoded.error) };
  return { encoded, decoded };
}

// Runs the edge fixtures and the shared-state check. `Parser` is the class from the build under test.
export function runEdgeCases(Parser, fixtures = loadEdgeFixtures()) {
  const reused = new Parser();
  const cases = fixtures.map((fixture, index) => {
    const reusedOutcome = settle(captureOutcome(reused, fixture.sql));
    const freshOutcome = settle(captureOutcome(new Parser(), fixture.sql));
    const diffs = diffValues(reusedOutcome.decoded, freshOutcome.decoded);
    const kind = reusedOutcome.encoded.ok ? 'ok' : 'error';
    return {
      index,
      id: fixture.id,
      category: fixture.category ?? null,
      sql: fixture.sql,
      expect: fixture.expect ?? null,
      observed: kind,
      expectMatch: fixture.expect === undefined ? null : fixture.expect === kind,
      outcome: reusedOutcome.encoded,
      reusedVsFresh: diffs.length === 0 ? 'equal' : 'differs',
      reusedVsFreshDiffs: diffs,
    };
  });

  const sharedState = runSharedStateCheck(Parser, reused);
  const counts = {
    cases: cases.length,
    ok: cases.filter((c) => c.observed === 'ok').length,
    error: cases.filter((c) => c.observed === 'error').length,
    reusedVsFreshDiffering: cases.filter((c) => c.reusedVsFresh === 'differs').length,
    expectMismatches: cases.filter((c) => c.expectMatch === false).length,
  };
  return { cases, counts, sharedState };
}

function runSharedStateCheck(Parser, reused) {
  // The fresh reference is computed before the mutation, on a new parser.
  const fresh = settle(captureOutcome(new Parser(), SHARED_STATE_SQL));
  if (!fresh.encoded.ok) throw new Error('shared-state SQL must parse on a fresh parser');

  const first = parseRaw(reused, SHARED_STATE_SQL);
  const hadKey = Object.hasOwn(first, MUTATED_KEY);
  delete first[MUTATED_KEY];

  // Raw second result, so identity and own keys refer to the object the parser returned.
  const second = captureOutcome(reused, SHARED_STATE_SQL);
  if (!second.ok) {
    return { sql: SHARED_STATE_SQL, mutatedKey: MUTATED_KEY, secondCallError: second.error, passed: false };
  }
  const secondValue = second.value;
  const diffs = diffValues(decodeValue(JSON.parse(JSON.stringify(encodeValue(secondValue)))), fresh.decoded.value);
  const checks = {
    mutatedKeyPresentBeforeMutation: hadKey,
    secondResultIsNewObject: secondValue !== first,
    secondResultHasMutatedKey: Object.hasOwn(secondValue, MUTATED_KEY),
    secondVsFreshEqual: diffs.length === 0,
  };
  return {
    sql: SHARED_STATE_SQL,
    mutatedKey: MUTATED_KEY,
    ...checks,
    secondVsFreshDiffs: diffs,
    passed: Object.values(checks).every(Boolean),
  };
}
