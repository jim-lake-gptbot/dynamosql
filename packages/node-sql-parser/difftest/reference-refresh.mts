// Refresh test for bench/reference.mjs (BENCH_TODO.md section 1). It runs the real preview, write and verify
// paths in a copy of this package under the OS temp directory. The tracked bench/reference/ files,
// bench/fixture-manifest.json and pegjs/ are never written. The copy is removed at the end.
//
// Each grammar state is built once and shared by the cases that need it:
//   A  the tracked grammar. The copied installed set is the tracked reference.
//   B  UNION action local `last` renamed to `lastOperand`. Outcomes are identical, the bundle hash changes.
//   C  B plus the MySQL select action stores 'ALL' for DISTINCT. Outcomes change for corpus statements.
//
// Usage (from the package dir): node --import tsx difftest/reference-refresh.mts
// Exit 0 when every check passes, 1 on the first failure.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const PKG = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))
// Outside the package: cpSync refuses to copy a tree into a subdirectory of itself.
const RUN_ROOT = mkdtempSync(path.join(tmpdir(), 'nsp-reference-refresh-'))
const COPY = path.join(RUN_ROOT, 'packages', 'node-sql-parser')
const CORPUS_SRC = path.resolve(PKG, '../../apps/dynamosql/test')
const SPAWN_TIMEOUT_MS = 300000
const SKIP_TOP = new Set(['node_modules', 'bench-results', '.git', 'build', 'umd', 'coverage'])

const INSTALLED = [
  'bench/reference/mysql.mjs',
  'bench/reference/oracle.jsonl.gz',
  'bench/reference/identity.json',
  'bench/fixture-manifest.json',
]

// The bench/reference.mjs exports the tests call in-process. Typed by hand to the shapes it exports.
interface RefModule {
  CheckError: new (message?: string) => Error
  currentManifest: () => unknown
  installState: (opts: { dir: string; fixturePath: string }) => { state: string; present: string[]; missing: string[] }
  validateSet: (opts: { dir: string; fixturePath: string; manifest: unknown }) => Promise<unknown>
}

interface Run {
  status: number | null
  out: string
}

const results: { name: string; ok: boolean; ms: number }[] = []

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function snapshot(): Record<string, string> {
  return Object.fromEntries(INSTALLED.map((rel) => [rel, sha256(path.join(COPY, rel))]))
}

function reference(args: string[], env: Record<string, string> = {}): Run {
  const result = spawnSync(process.execPath, ['bench/reference.mjs', ...args], {
    cwd: COPY,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  })
  return { status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function buildBundle() {
  const result = spawnSync('npm', ['run', 'build:mysql:peggy'], {
    cwd: COPY,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  })
  assert.equal(result.status, 0, `build:mysql:peggy failed:\n${result.stdout}${result.stderr}`.slice(-3000))
}

function outcomeChanges(preview: string): number {
  const match = /Identical outcome lines [\d,]+, changed ([\d,]+)/.exec(preview)
  assert.ok(match, `preview has no outcome count line:\n${preview}`)
  return Number(match[1].replace(/,/g, ''))
}

function stagedBundleSha(preview: string): string {
  const match = /bundle sha256\s+([0-9a-f]{64})/.exec(preview)
  assert.ok(match, `preview has no staged bundle sha:\n${preview}`)
  return match[1]
}

function editGrammar(edit: (source: string) => string) {
  const file = path.join(COPY, 'pegjs', 'mysql.pegjs')
  const before = readFileSync(file, 'utf8')
  const after = edit(before)
  assert.notEqual(after, before, 'grammar edit did not change the file')
  writeFileSync(file, after)
}

// Renames the local `last` in the set_op_stmt UNION action only. The region runs from its declaration to the
// `if(orderby)` line. `head.last` and `.last` property reads are not local variables and are left alone.
function renameLastInUnion(source: string): string {
  const start = source.indexOf('const last = head.last')
  assert.ok(start >= 0, 'UNION action declaration not found')
  const end = source.indexOf('if(orderby) head.head._orderby = orderby', start)
  assert.ok(end > start, 'UNION action end not found')
  const region = source.slice(start, end).replace(/(?<![.\w$])last\b/g, 'lastOperand')
  return source.slice(0, start) + region + source.slice(end)
}

// Makes the MySQL select action store 'ALL' for DISTINCT. The corpus has about 350 SELECT DISTINCT statements,
// so their `distinct` field changes. Other rules, including the shared keyword fragments, are not touched.
function distinctToAll(source: string): string {
  const line = '          distinct: d,\n          columns: c,'
  assert.ok(source.includes(line), 'select action distinct line not found')
  return source.replace(line, "          distinct: d === 'DISTINCT' ? 'ALL' : d,\n          columns: c,")
}

async function step(name: string, fn: () => unknown) {
  const began = Date.now()
  try {
    await fn()
    results.push({ name, ok: true, ms: Date.now() - began })
    console.log(`PASS ${name} (${((Date.now() - began) / 1000).toFixed(1)}s)`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    results.push({ name, ok: false, ms: Date.now() - began })
    console.log(`FAIL ${name} (${((Date.now() - began) / 1000).toFixed(1)}s)\n${message}`)
    throw err
  }
}

function setup() {
  // The copy has no .git, so the identity takes the revision of the real checkout.
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: PKG, encoding: 'utf8' })
  assert.equal(head.status, 0, head.stderr)
  process.env.NSP_SOURCE_REVISION = head.stdout.trim()
  mkdirSync(COPY, { recursive: true })
  const skipTop = (src: string) => {
    const rel = path.relative(PKG, src)
    return rel === '' || !SKIP_TOP.has(rel.split(path.sep)[0])
  }
  cpSync(PKG, COPY, { recursive: true, filter: skipTop })
  const nodeModules = [path.join(PKG, 'node_modules'), path.resolve(PKG, '../../node_modules')].find(existsSync)
  assert.ok(nodeModules, 'node_modules not found')
  // Linked, not copied, so the rebuild resolves the same dependency tree.
  spawnSync('ln', ['-s', realpathSync(nodeModules), path.join(COPY, 'node_modules')], { encoding: 'utf8' })
  cpSync(CORPUS_SRC, path.join(RUN_ROOT, 'apps', 'dynamosql', 'test'), { recursive: true })
}

// Corrupts one copy of the installed set in a scratch directory and checks that validateSet refuses it.
// The mutation runs on a copy, so the installed files are unchanged by construction; the snapshot check
// confirms that.
async function refusesCorruptStage(
  ref: RefModule,
  manifest: unknown,
  name: string,
  mutate: (dir: string) => void,
  expect: RegExp
) {
  const dir = path.join(RUN_ROOT, 'corrupt', name)
  mkdirSync(dir, { recursive: true })
  copyFileSync(path.join(COPY, 'bench/reference/mysql.mjs'), path.join(dir, 'mysql.mjs'))
  copyFileSync(path.join(COPY, 'bench/reference/oracle.jsonl.gz'), path.join(dir, 'oracle.jsonl.gz'))
  copyFileSync(path.join(COPY, 'bench/reference/identity.json'), path.join(dir, 'identity.json'))
  copyFileSync(path.join(COPY, 'bench/fixture-manifest.json'), path.join(dir, 'fixture-manifest.json'))
  mutate(dir)
  const before = snapshot()
  let caught: unknown = null
  try {
    await ref.validateSet({ dir, fixturePath: path.join(dir, 'fixture-manifest.json'), manifest })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof ref.CheckError, `${name}: expected a CheckError refusal, got ${String(caught)}`)
  assert.match((caught as Error).message, expect, `${name}: refusal message`)
  assert.deepEqual(snapshot(), before, `${name}: installed files changed`)
  return (caught as Error).message
}

async function main() {
  await step('setup temp copy', () => setup())

  await step('A build tracked grammar and verify copied installed set', () => {
    buildBundle()
    const verify = reference(['verify'])
    assert.equal(verify.status, 0, verify.out)
  })
  const stateA = snapshot()

  await step('B build renamed local `last` (outcomes identical)', () => {
    editGrammar(renameLastInUnion)
    buildBundle()
  })

  await step('B preview: no outcome changes, staged bundle hash changed', () => {
    const preview = reference(['preview'])
    assert.equal(preview.status, 0, preview.out)
    assert.equal(outcomeChanges(preview.out), 0, `outcomes changed under a rename:\n${preview.out}`)
    assert.notEqual(stagedBundleSha(preview.out), stateA['bench/reference/mysql.mjs'], 'staged bundle hash did not change')
    assert.match(preview.out, /write would be allowed \(no outcome or fixture changes\)/)
  })

  await step('B write installs the new bundle', () => {
    const write = reference(['write'])
    assert.equal(write.status, 0, write.out)
    const installed = snapshot()
    assert.notEqual(installed['bench/reference/mysql.mjs'], stateA['bench/reference/mysql.mjs'], 'installed bundle unchanged')
  })

  await step('B repeat write is byte-identical across all four files', () => {
    const before = snapshot()
    const write = reference(['write'])
    assert.equal(write.status, 0, write.out)
    assert.deepEqual(snapshot(), before)
  })

  await step('B verify --grammar passes', () => {
    const verify = reference(['verify', '--grammar'])
    assert.equal(verify.status, 0, verify.out)
  })

  const stateB = snapshot()

  await step('C build DISTINCT change (outcomes change)', () => {
    editGrammar(distinctToAll)
    buildBundle()
  })

  await step('C preview lists changed IDs with SQL and first differing field, installed unchanged', () => {
    const preview = reference(['preview'])
    assert.equal(preview.status, 0, preview.out)
    const changed = outcomeChanges(preview.out)
    assert.ok(changed > 0, `no outcome change reported:\n${preview.out}`)
    assert.match(preview.out, /first field \$/, 'changed outcomes did not print a first differing field')
    assert.match(preview.out, /SELECT DISTINCT/i, 'changed outcomes did not print SQL')
    assert.match(preview.out, /write needs --accept-changes/)
    assert.deepEqual(snapshot(), stateB, 'preview changed the installed set')
  })

  await step('C write without --accept-changes is refused and installed set is unchanged', () => {
    const write = reference(['write'])
    assert.equal(write.status, 1, write.out)
    assert.match(write.out, /--accept-changes/)
    assert.deepEqual(snapshot(), stateB, 'refused write changed the installed set')
  })

  await step('C mid-install failure after bundle and oracle renames restores the previous set byte-for-byte', () => {
    const write = reference(['write', '--accept-changes'], { NSP_REFERENCE_TEST_FAIL_INSTALL_AFTER: 'oracle.jsonl.gz' })
    assert.equal(write.status, 1, write.out)
    assert.match(write.out, /injected failure after oracle\.jsonl\.gz/)
    assert.match(write.out, /previous set was restored/)
    assert.deepEqual(snapshot(), stateB, 'rollback did not restore the previous set byte-for-byte')
    for (const rel of INSTALLED) {
      assert.equal(existsSync(path.join(COPY, `${rel}.tmp`)), false, `${rel}.tmp left behind`)
    }
  })

  await step('C restored previous set still passes verify', () => {
    const verify = reference(['verify'])
    assert.equal(verify.status, 0, verify.out)
  })

  await step('C write with --accept-changes installs the new set', () => {
    const write = reference(['write', '--accept-changes'])
    assert.equal(write.status, 0, write.out)
    assert.notEqual(snapshot()['bench/reference/oracle.jsonl.gz'], stateB['bench/reference/oracle.jsonl.gz'])
  })

  await step('C preview after install reports no changes', () => {
    const preview = reference(['preview'])
    assert.equal(preview.status, 0, preview.out)
    assert.equal(outcomeChanges(preview.out), 0, preview.out)
    assert.match(preview.out, /fixture inputs changed: 0/)
    assert.match(preview.out, /fixture expectations changed: 0/)
    assert.match(preview.out, /write would be allowed/)
  })

  await step('C partial install (fixture manifest removed) blocks preview and write, nothing written', () => {
    const manifestPath = path.join(COPY, 'bench/fixture-manifest.json')
    const full = snapshot()
    const saved = readFileSync(manifestPath)
    const others = ['bench/reference/mysql.mjs', 'bench/reference/oracle.jsonl.gz', 'bench/reference/identity.json']
    const othersBefore = others.map((rel) => sha256(path.join(COPY, rel)))
    rmSync(manifestPath)
    try {
      const preview = reference(['preview'])
      assert.equal(preview.status, 1, preview.out)
      assert.match(preview.out, /is partial/)
      assert.match(preview.out, /missing bench\/fixture-manifest\.json/)
      const write = reference(['write', '--accept-changes'])
      assert.equal(write.status, 1, write.out)
      assert.match(write.out, /is partial/)
      assert.match(write.out, /missing bench\/fixture-manifest\.json/)
      assert.equal(existsSync(manifestPath), false, 'refused write created the fixture manifest')
      assert.deepEqual(others.map((rel) => sha256(path.join(COPY, rel))), othersBefore, 'refused write changed installed files')
    } finally {
      writeFileSync(manifestPath, saved)
    }
    assert.deepEqual(snapshot(), full, 'restoring the fixture manifest did not restore the installed set')
  })

  await step('C hybrid ESM staged in place of the Peggy ESM is refused by preview and write, installed set unchanged', () => {
    // The shipped build/mysql.mjs carries the fast path. The copy has no build/ tree, so read it from the real package.
    const peggyEsm = path.join(COPY, 'bench-results', 'peggy-build', 'mysql.mjs')
    const saved = readFileSync(peggyEsm)
    const hybrid = readFileSync(path.join(PKG, 'build', 'mysql.mjs'))
    assert.notDeepEqual(hybrid, saved, 'hybrid bundle is identical to the Peggy ESM; the substitution tests nothing')
    const before = snapshot()
    writeFileSync(peggyEsm, hybrid)
    try {
      const preview = reference(['preview'])
      assert.equal(preview.status, 1, preview.out)
      assert.match(preview.out, /is not a Peggy-only ESM bundle/)
      assert.match(preview.out, /fails the fast-parser scan/)
      const write = reference(['write', '--accept-changes'])
      assert.equal(write.status, 1, write.out)
      assert.match(write.out, /is not a Peggy-only ESM bundle/)
      assert.deepEqual(snapshot(), before, 'refused hybrid write changed the installed set')
    } finally {
      writeFileSync(peggyEsm, saved)
    }
    assert.deepEqual(readFileSync(peggyEsm), saved, 'restoring the Peggy ESM failed')
  })

  // In-process checks against the installed C set. validateSet is the gate write runs on the staged set,
  // and write restages from the bundle on every run, so corrupted staging is exercised at this level.
  const ref = (await import(pathToFileURL(path.join(COPY, 'bench', 'reference.mjs')).href)) as RefModule
  const manifest = ref.currentManifest()

  await step('install state: all 16 subsets of the four installed files classify as none, all or partial', () => {
    const names = ['mysql.mjs', 'oracle.jsonl.gz', 'identity.json', 'fixture-manifest.json']
    for (let mask = 0; mask < 16; mask += 1) {
      const dir = path.join(RUN_ROOT, 'subset', String(mask))
      mkdirSync(dir, { recursive: true })
      const present = names.filter((_, i) => (mask & (1 << i)) !== 0)
      for (const name of present) writeFileSync(path.join(dir, name), 'x')
      const state = ref.installState({ dir, fixturePath: path.join(dir, 'fixture-manifest.json') })
      const expected = present.length === 0 ? 'none' : present.length === names.length ? 'all' : 'partial'
      assert.equal(state.state, expected, `subset [${present.join(', ') || 'none'}]`)
      assert.equal(state.missing.length, names.length - present.length, `subset [${present.join(', ')}] missing list`)
    }
  })

  await step('control: unmodified installed set validates in process', async () => {
    await ref.validateSet({
      dir: path.join(COPY, 'bench/reference'),
      fixturePath: path.join(COPY, 'bench/fixture-manifest.json'),
      manifest,
    })
  })

  await step('corrupt staged oracle is refused and installed files are unchanged', async () => {
    await refusesCorruptStage(
      ref,
      manifest,
      'oracle',
      (dir) => {
        const file = path.join(dir, 'oracle.jsonl.gz')
        const bytes = readFileSync(file)
        bytes[bytes.length - 1] ^= 0x01
        writeFileSync(file, bytes)
      },
      /has gzip sha256/
    )
  })

  await step('corrupt staged fixture manifest is refused and installed files are unchanged', async () => {
    await refusesCorruptStage(
      ref,
      manifest,
      'fixture',
      (dir) => {
        const file = path.join(dir, 'fixture-manifest.json')
        const body = JSON.parse(readFileSync(file, 'utf8')) as { entries: { sha256: string }[] }
        body.entries[0].sha256 = '0'.repeat(64)
        writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`)
      },
      /fixture inputs differ/
    )
  })

  await step('corrupt staged identity is refused and installed files are unchanged', async () => {
    await refusesCorruptStage(
      ref,
      manifest,
      'identity',
      (dir) => {
        const file = path.join(dir, 'identity.json')
        const body = JSON.parse(readFileSync(file, 'utf8')) as { counts: { success: number } }
        body.counts.success += 1
        writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`)
      },
      /outcome counts are success/
    )
  })

  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`)
}

const began = Date.now()
try {
  await main()
  process.exitCode = 0
} catch {
  process.exitCode = 1
} finally {
  rmSync(RUN_ROOT, { recursive: true, force: true })
  console.log(`total wall time ${((Date.now() - began) / 1000).toFixed(1)}s`)
}
