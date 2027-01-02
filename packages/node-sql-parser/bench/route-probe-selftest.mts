// Regression test for the instrumentBundle SELECT-shape selection in bench/route-report.mts and
// bench/fixture-routes.mts. The rule: exactly one match in total across both SELECT entry anchors
// (SHARED[0] `const body = ...` and SHARED_DIRECT[0] `const ast = ...`); neither, both, or a
// duplicated entry anchor must throw, and the kept applyPatches checks must still catch a matching
// entry anchor whose success block is absent.
//
// Usage: node --import tsx bench/route-probe-selftest.mts
// Exits 0 when every case passes, prints one line per case (per probe module, so every case is
// checked twice). Real-bundle cases skip when the frozen bundles are absent.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { instrumentBundle as instrumentRouteReport } from './route-report.mts'
import { instrumentBundle as instrumentFixtureRoutes } from './fixture-routes.mts'

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(BENCH_DIR, '..')

// Anchor and patch literals mirrored from the two probe files (the probes keep independent copies).
const BODY_ENTRY = '        const body = parseSelectAstOnly(stripped.text);'
const BODY_SUCCESS = '        if (body !== RESTART) {\n          const ast = selectAst(body);'
const DIRECT_ENTRY = '        const ast = parseSelectAstOnly(stripped.text);'
const DIRECT_SUCCESS = '        if (ast !== RESTART) {'
const CANDIDATE_ANCHOR = '      const fast = finishPrepared(prepared, void 0, false);\n      if (fast !== UNSUPPORTED) return fast.ast;'

// Patch-presence markers copied from the probes' replacement strings.
const BODY_RESTART_PATCH = 'if (body === RESTART) __routeTrace.restart = true;'
const DIRECT_RESTART_PATCH = 'if (ast === RESTART) __routeTrace.restart = true;'
const AST_ONLY_PATCH = '__routeTrace.final = "ast-only";'
const CANDIDATE_WRITE_PATCH = '__routeTrace.final = fast !== UNSUPPORTED ? "full" : "peggy";'

// The two real SELECT shapes and the candidate write shape, spliced into a minimal wrapper. Real
// bundles carry exactly one selected write-side anchor; CANDIDATE_ANCHOR is used, which is what the
// frozen control bundles present (candidateCount === 1 selects the CANDIDATE patch set).
const BODY_SHAPE = [
  '      function astOnlyBody(stripped) {',
  BODY_ENTRY,
  BODY_SUCCESS,
  '          return ast;',
  '        }',
  '        return RESTART;',
  '      }',
].join('\n')
const DIRECT_SHAPE = [
  '      function astOnlyDirect(stripped) {',
  DIRECT_ENTRY,
  DIRECT_SUCCESS,
  '          return ast;',
  '        }',
  '        return RESTART;',
  '      }',
].join('\n')
const CANDIDATE_SHAPE = [
  '      function finishWrite(prepared) {',
  CANDIDATE_ANCHOR,
  '      }',
].join('\n')
// Same shape minus the success block, so SHARED_DIRECT[0] matches but SHARED_DIRECT[1] cannot.
const DIRECT_SHAPE_NO_SUCCESS_BLOCK = [
  '      function astOnlyDirect(stripped) {',
  DIRECT_ENTRY,
  '          return ast;',
  '      }',
].join('\n')

const synthetic = (selectShape: string): string => [
  'const RESTART = Symbol("restart");',
  'function wrapped(mod) {',
  selectShape,
  CANDIDATE_SHAPE,
  '}',
  '',
].join('\n')

interface Probe { name: string, instrumentBundle: (build: string, text: string) => string }
const PROBES: Probe[] = [
  { name: 'route-report.mts', instrumentBundle: instrumentRouteReport },
  { name: 'fixture-routes.mts', instrumentBundle: instrumentFixtureRoutes },
]

let failures = 0
function record(probe: Probe, caseName: string, body: () => void): void {
  try {
    body()
    console.log(`PASS ${probe.name} ${caseName}`)
  } catch (err) {
    failures += 1
    console.log(`FAIL ${probe.name} ${caseName}: ${(err as Error).message}`)
  }
}

function expect(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg)
}

function expectThrows(body: () => void, pattern: RegExp): void {
  let message: string | null = null
  try {
    body()
  } catch (err) {
    message = (err as Error).message
  }
  expect(message !== null, `expected a throw matching ${pattern}, got success`)
  expect(pattern.test(message!), `throw message "${message}" does not match ${pattern}`)
}

function expectTraceWrap(out: string): void {
  expect(out.startsWith('var __routeTrace = { final: null, writes: 0, restart: false };'), 'missing TRACE_INIT prefix')
  expect(out.includes('export { __routeTrace };'), 'missing TRACE_EXPORT suffix')
}

// Case 1a: body-shape-only text is accepted with the SHARED trace patch.
const bodyOutOf = (probe: Probe): string => probe.instrumentBundle('synthetic.mjs', synthetic(BODY_SHAPE))
// Case 1b: direct-shape-only text is accepted with the SHARED_DIRECT trace patch.
const directOutOf = (probe: Probe): string => probe.instrumentBundle('synthetic.mjs', synthetic(DIRECT_SHAPE))

interface Case { name: string, run: (probe: Probe) => void }
const CASES: Case[] = [
  {
    name: '1a body-shape-only accepted, body trace patch present',
    run: (probe) => {
      const out = bodyOutOf(probe)
      expectTraceWrap(out)
      expect(out.includes(BODY_RESTART_PATCH), 'body restart patch missing')
      expect(out.includes(AST_ONLY_PATCH), 'ast-only patch missing')
      expect(out.includes(CANDIDATE_WRITE_PATCH), 'candidate write patch missing')
      expect(!out.includes(DIRECT_RESTART_PATCH), 'direct restart patch present in body-shape output')
    },
  },
  {
    name: '1b direct-shape-only accepted, direct trace patch present',
    run: (probe) => {
      const out = directOutOf(probe)
      expectTraceWrap(out)
      expect(out.includes(DIRECT_RESTART_PATCH), 'direct restart patch missing')
      expect(out.includes(AST_ONLY_PATCH), 'ast-only patch missing')
      expect(out.includes(CANDIDATE_WRITE_PATCH), 'candidate write patch missing')
      expect(!out.includes(BODY_RESTART_PATCH), 'body restart patch present in direct-shape output')
    },
  },
  {
    name: '2 neither shape throws (body 0, direct 0)',
    run: (probe) => expectThrows(() => probe.instrumentBundle('synthetic.mjs', synthetic('')), /SELECT entry anchors matched body 0, direct 0/),
  },
  {
    name: '3 both shapes throw (body 1, direct 1)',
    run: (probe) => expectThrows(() => probe.instrumentBundle('synthetic.mjs', synthetic(`${BODY_SHAPE}\n${DIRECT_SHAPE}`)), /SELECT entry anchors matched body 1, direct 1/),
  },
  {
    name: '4a duplicated direct anchor throws (body 0, direct 2)',
    run: (probe) => expectThrows(() => probe.instrumentBundle('synthetic.mjs', synthetic(`${DIRECT_SHAPE}\n${DIRECT_SHAPE}`)), /SELECT entry anchors matched body 0, direct 2/),
  },
  {
    name: '4b duplicated body anchor throws (body 2, direct 0)',
    run: (probe) => expectThrows(() => probe.instrumentBundle('synthetic.mjs', synthetic(`${BODY_SHAPE}\n${BODY_SHAPE}`)), /SELECT entry anchors matched body 2, direct 0/),
  },
  {
    name: '5 direct entry anchor without its success block throws via applyPatches',
    run: (probe) => expectThrows(() => probe.instrumentBundle('synthetic.mjs', synthetic(DIRECT_SHAPE_NO_SUCCESS_BLOCK)), /instrumentation patch matched 0 times/),
  },
]

const REAL_BUNDLES: { file: string, shape: 'direct' | 'body' }[] = [
  { file: path.join(PKG_DIR, 'bench-results', 'control-e5e0cee.O0t6KE', 'mysql.mjs'), shape: 'direct' },
  { file: path.join(PKG_DIR, 'bench-results', 'ast2', 'control-46c591a', 'mysql.mjs'), shape: 'body' },
]

for (const probe of PROBES) {
  for (const c of CASES) record(probe, c.name, () => c.run(probe))
  for (const { file, shape } of REAL_BUNDLES) {
    record(probe, `real ${shape}-shape bundle ${path.relative(PKG_DIR, file)}`, () => {
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        console.log(`SKIP ${probe.name} real ${shape}-shape bundle: ${file} not present`)
        return
      }
      const out = probe.instrumentBundle(file, text)
      expectTraceWrap(out)
      expect(out.includes(shape === 'direct' ? DIRECT_RESTART_PATCH : BODY_RESTART_PATCH), `${shape} restart patch missing`)
      expect(out.includes(AST_ONLY_PATCH), 'ast-only patch missing')
      expect(out.includes(CANDIDATE_WRITE_PATCH), 'candidate write patch missing')
      expect(!out.includes(shape === 'direct' ? BODY_RESTART_PATCH : DIRECT_RESTART_PATCH), 'wrong SELECT patch set selected')
    })
  }
}

if (failures > 0) {
  console.log(`${failures} case(s) failed`)
  process.exitCode = 1
} else {
  console.log('all cases passed')
}
