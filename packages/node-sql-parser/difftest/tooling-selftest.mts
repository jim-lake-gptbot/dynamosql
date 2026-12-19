// Self-test for the route-report checks in difftest/peggy-blockers.mts.
//
// Usage: node --import tsx difftest/tooling-selftest.mts --build <mjs> --routes <route-report.json>
//
// Copies the route report and its subsets.json into a temporary directory, applies one mutation per case,
// and requires peggy-blockers.mts to exit nonzero before it times anything. Each mutation must fail on the
// check it targets. A control run with unmodified inputs must not be used here; the real run is separate.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const BLOCKERS = path.join(SELF_DIR, 'peggy-blockers.mts');

const argValue = (name: string): string => {
  const at = process.argv.indexOf(name);
  const v = at === -1 ? undefined : process.argv[at + 1];
  if (!v || v.startsWith('--')) throw new Error(`missing required argument ${name} <path>`);
  return path.resolve(v);
};

const buildPath = argValue('--build');
const routesPath = argValue('--routes');
const subsetsPath = path.join(path.dirname(routesPath), 'subsets.json');
if (!existsSync(subsetsPath)) throw new Error(`subsets.json not found next to --routes: ${subsetsPath}`);

interface Report {
  buildSha256: string;
  controlSha256: string;
  calls: number;
  occurrences: { id: string }[];
}
const original = JSON.parse(readFileSync(routesPath, 'utf8')) as Report;

interface Case {
  name: string;
  expectMessage: RegExp;
  mutate: (report: Report) => Report;
  swapSubsets?: boolean;
}

const cases: Case[] = [
  {
    name: 'stale build hash',
    expectMessage: /stale route report/,
    mutate: (r) => ({ ...r, buildSha256: '0'.repeat(64), controlSha256: '0'.repeat(64) }),
  },
  {
    name: 'dropped occurrence',
    expectMessage: /occurrences|expected 25610|lists 25609/,
    mutate: (r) => ({ ...r, occurrences: r.occurrences.slice(0, 1).concat(r.occurrences.slice(2)) }),
  },
  {
    name: 'swapped adjacent IDs',
    expectMessage: /manifest order differs/,
    mutate: (r) => {
      const occ = r.occurrences.slice();
      [occ[100], occ[101]] = [occ[101], occ[100]];
      return { ...r, occurrences: occ };
    },
  },
];

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'peggy-blockers-selftest-'));
let failures = 0;
try {
  for (const [i, c] of cases.entries()) {
    const dir = path.join(tmpRoot, `case-${i}`);
    mkdirSync(dir, { recursive: true });
    const routes = path.join(dir, 'route-report.json');
    writeFileSync(routes, `${JSON.stringify(c.mutate(original))}\n`);
    copyFileSync(subsetsPath, path.join(dir, 'subsets.json'));
    const out = path.join(dir, 'out');
    const run = spawnSync(process.execPath, [
      '--import', 'tsx', BLOCKERS, '--build', buildPath, '--routes', routes, '--out', out,
    ], { encoding: 'utf8', timeout: 240000 });
    const text = `${run.stdout}${run.stderr}`;
    const failedAsExpected = run.status !== 0 && c.expectMessage.test(text);
    if (failedAsExpected) {
      console.log(`ok    ${c.name}: exit ${run.status}`);
    } else {
      failures += 1;
      console.log(`FAIL  ${c.name}: exit ${run.status}, expected ${c.expectMessage}`);
      console.log(text.split('\n').slice(-6).join('\n'));
    }
  }
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`${failures} case(s) did not fail as required`);
  process.exit(1);
}
console.log(`all ${cases.length} mutated route reports were rejected`);
