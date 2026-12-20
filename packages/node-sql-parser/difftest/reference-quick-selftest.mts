// Self-test for the reference verify modes in bench/reference.mjs. Runs on a temp copy of the four
// installed files (bench/reference/mysql.mjs, oracle.jsonl.gz, identity.json and the fixture manifest).
// The tracked files are never written.
//   Quick mode (`verify --quick`, run as a child process with NSP_REFERENCE_INSTALL_DIR and
//   NSP_FIXTURE_MANIFEST_PATH pointing at the copy): stale or changed bytes must fail.
//   Full validateSet (in process, on the copy): mutated oracle contents must fail. Some mutations
//   change the oracle without updating identity.json, so the body hash catches them first. Others
//   are re-signed (identity.json rewritten to match), so only the ID, order and nested-list checks
//   can catch them.
// Usage (from the package dir): node --import tsx difftest/reference-quick-selftest.mts
// Exit 1 on any failure.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { currentManifest, validateSet, CheckError } from '../bench/reference.mjs'
import { decodeValue, encodeValue } from '../bench/oracle.mjs'

const PKG = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))
const SRC = path.join(PKG, 'bench', 'reference')
const SRC_FIXTURE = path.join(PKG, 'bench', 'fixture-manifest.json')
const RUN_ROOT = mkdtempSync(path.join(tmpdir(), 'nsp-reference-quick-'))

type Json = Record<string, unknown>
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf8')) as Json

let failures = 0
let passes = 0

// Fresh copy of the installed set per case, so mutations never carry over.
let caseNo = 0
function freshCopy(): { dir: string; fixture: string } {
  caseNo += 1
  const base = path.join(RUN_ROOT, `case-${caseNo}`)
  const dir = path.join(base, 'reference')
  mkdirSync(dir, { recursive: true })
  for (const f of ['mysql.mjs', 'oracle.jsonl.gz', 'identity.json']) copyFileSync(path.join(SRC, f), path.join(dir, f))
  const fixture = path.join(base, 'fixture-manifest.json')
  copyFileSync(SRC_FIXTURE, fixture)
  return { dir, fixture }
}

function quickRun(dir: string, fixture: string): { status: number | null; out: string } {
  const result = spawnSync(process.execPath, ['bench/reference.mjs', 'verify', '--quick'], {
    cwd: PKG,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, NSP_REFERENCE_INSTALL_DIR: dir, NSP_FIXTURE_MANIFEST_PATH: fixture },
  })
  return { status: result.status, out: `${result.stdout}${result.stderr}` }
}

async function fullRun(dir: string, fixture: string): Promise<void> {
  await validateSet({ dir, fixturePath: fixture, manifest: currentManifest() })
}

// Rewrites oracle.jsonl.gz from header and lines and updates identity.json to match.
// With `counts` true, identity.counts is recomputed from the lines too.
function resign(dir: string, header: Json, lines: string[], counts: boolean): void {
  const plain = Buffer.from(`${JSON.stringify(header)}\n${lines.join('\n')}\n`, 'utf8')
  const gz = gzipSync(plain, { level: 9 })
  const body = plain.subarray(plain.indexOf(0x0a) + 1)
  writeFileSync(path.join(dir, 'oracle.jsonl.gz'), gz)
  const identityPath = path.join(dir, 'identity.json')
  const identity = readJson(identityPath) as {
    oracle: Record<string, unknown>
    counts: Record<string, number>
  }
  identity.oracle.gzipSha256 = sha256(gz)
  identity.oracle.gzipBytes = gz.length
  identity.oracle.sha256 = sha256(plain)
  identity.oracle.bodySha256 = sha256(body)
  identity.oracle.bytes = plain.length
  identity.oracle.lines = lines.length
  if (counts) {
    let ok = 0
    for (const line of lines) if ((JSON.parse(line) as { ok: boolean }).ok) ok += 1
    identity.counts.cases = lines.length
    identity.counts.success = ok
    identity.counts.rejections = lines.length - ok
    identity.counts.statements = ok
  }
  writeFileSync(identityPath, `${JSON.stringify(identity, null, 2)}\n`)
}

function loadOracle(dir: string): { header: Json; lines: string[] } {
  const plain = gunzipSync(readFileSync(path.join(dir, 'oracle.jsonl.gz'))).toString('utf8')
  const nl = plain.indexOf('\n')
  const lines = plain.slice(nl + 1).split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return { header: JSON.parse(plain.slice(0, nl)) as Json, lines }
}

async function step(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passes += 1
    console.log(`ok    ${name}`)
  } catch (err) {
    failures += 1
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? err.message : String(err)}`)
  }
}

// Asserts that `fn` rejects with a CheckError whose message matches `pattern`.
async function expectCheckFailure(fn: () => Promise<void> | void, pattern: RegExp): Promise<void> {
  let caught: unknown = null
  try {
    await fn()
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof CheckError, `expected a CheckError, got ${String(caught)}`)
  assert.match((caught as Error).message, pattern)
}

// True when a select node appears below the root of a decoded result, at any depth.
function hasNestedSelect(value: unknown, isRoot: boolean): boolean {
  if (value === null || typeof value !== 'object') return false
  if (!Array.isArray(value) && !isRoot && (value as Json).type === 'select') return true
  const children = Array.isArray(value) ? value : Object.values(value as Json)
  return children.some((child) => hasNestedSelect(child, false))
}

// Returns a copy of the decoded result with the first nested select given a tableList key.
function injectNestedList(encodedResult: unknown): unknown {
  const root = decodeValue(encodedResult as never) as Record<string, unknown>
  let injected = false
  const walk = (value: unknown, isRoot: boolean): void => {
    if (injected || value === null || typeof value !== 'object') return
    if (!Array.isArray(value) && !isRoot && (value as Json).type === 'select') {
      ;(value as Json).tableList = ['select::null::t']
      injected = true
      return
    }
    if (Array.isArray(value)) value.forEach((v) => walk(v, false))
    else for (const k of Object.keys(value)) walk((value as Json)[k], false)
  }
  walk(root, true)
  assert.ok(injected, 'no nested select node in the chosen line')
  return encodeValue(root)
}

const quickCases = [
  {
    name: 'quick: installed set passes',
    mutate: (_dir: string): void => {},
    expect: null as RegExp | null,
  },
  {
    name: 'quick: one flipped oracle byte fails (gzip sha256)',
    mutate: (dir: string): void => {
      const file = path.join(dir, 'oracle.jsonl.gz')
      const bytes = readFileSync(file)
      bytes[bytes.length - 1] ^= 0x01
      writeFileSync(file, bytes)
    },
    expect: /has gzip sha256/,
  },
  {
    name: 'quick: changed bundle byte fails (bundle sha256)',
    mutate: (dir: string): void => {
      const file = path.join(dir, 'mysql.mjs')
      writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from('\n// stale\n')]))
    },
    expect: /has sha256 .* The bundle or the identity is stale/,
  },
  {
    name: 'quick: fixture manifest bound to another bundle fails',
    mutate: (_dir: string, fixture: string): void => {
      const body = readJson(fixture) as { reference: { sha256: string } }
      body.reference.sha256 = '0'.repeat(64)
      writeFileSync(fixture, `${JSON.stringify(body, null, 2)}\n`)
    },
    expect: /binds reference/,
  },
  {
    name: 'quick: identity fixture identity changed fails',
    mutate: (dir: string): void => {
      const file = path.join(dir, 'identity.json')
      const body = readJson(file) as { fixtures: { identitySha256: string } }
      body.fixtures.identitySha256 = '0'.repeat(64)
      writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`)
    },
    expect: /names fixture identity/,
  },
]

const fullCases: { name: string; mutate: (dir: string) => void; expect: RegExp }[] = [
  {
    name: 'full: missing line (outcome line count) fails',
    mutate: (dir) => {
      const { header, lines } = loadOracle(dir)
      lines.splice(5, 1)
      resign(dir, header, lines, true)
    },
    expect: /outcome lines/,
  },
  {
    name: 'full: renamed ID (missing ID) fails',
    mutate: (dir) => {
      const { header, lines } = loadOracle(dir)
      const first = JSON.parse(lines[5]) as Json
      first.id = 'bogus/never.sql#0'
      lines[5] = JSON.stringify(first)
      resign(dir, header, lines, true)
    },
    expect: /IDs were reordered, dropped or added/,
  },
  {
    name: 'full: reordered IDs fail',
    mutate: (dir) => {
      const { header, lines } = loadOracle(dir)
      const tmp = lines[10]
      lines[10] = lines[11]
      lines[11] = tmp
      resign(dir, header, lines, true)
    },
    expect: /IDs were reordered, dropped or added/,
  },
  {
    name: 'full: changed AST without identity update fails (body sha256)',
    mutate: (dir) => {
      const { header, lines } = loadOracle(dir)
      const line = JSON.parse(lines[0]) as { ok: boolean; result: unknown }
      const root = decodeValue(line.result as never) as Json
      root.__changed = 1
      line.result = encodeValue(root)
      lines[0] = JSON.stringify(line)
      // Rewrite the gzip and the plain hashes in identity.json but keep the old body hash, so the
      // gzip check passes and the outcome body check is the one that fails.
      const plain = Buffer.from(`${JSON.stringify(header)}\n${lines.join("\n")}\n`, "utf8")
      const gz = gzipSync(plain, { level: 9 })
      writeFileSync(path.join(dir, "oracle.jsonl.gz"), gz)
      const identityPath = path.join(dir, "identity.json")
      const identity = readJson(identityPath) as { oracle: Json }
      identity.oracle.gzipSha256 = sha256(gz)
      identity.oracle.sha256 = sha256(plain)
      identity.oracle.gzipBytes = gz.length
      identity.oracle.bytes = plain.length
      writeFileSync(identityPath, `${JSON.stringify(identity, null, 2)}\n`)
    },
    expect: /outcome body sha256 .* does not match/,
  },
  {
    name: 'full: changed rejection with stale identity counts fails',
    mutate: (dir) => {
      const { header, lines } = loadOracle(dir)
      const idx = lines.findIndex((l) => (JSON.parse(l) as { ok: boolean }).ok)
      const line = JSON.parse(lines[idx]) as { id: string }
      lines[idx] = JSON.stringify({ id: line.id, ok: false, error: encodeValue({ name: 'SyntaxError', message: 'x' }) })
      resign(dir, header, lines, false)
    },
    expect: /outcome counts are success/,
  },
  {
    name: 'full: restored nested tableList fails',
    mutate: (dir) => {
      const { header, lines } = loadOracle(dir)
      // First line with a select node below the root, at any depth (for example from[].expr.ast).
      const idx = lines.findIndex((l) => {
        const o = JSON.parse(l) as { ok: boolean; result: unknown }
        return o.ok && hasNestedSelect(decodeValue(o.result as never), true)
      })
      assert.ok(idx >= 0, 'no line with a nested select in from')
      const line = JSON.parse(lines[idx]) as { id: string; ok: boolean; result: unknown }
      line.result = injectNestedList(line.result)
      lines[idx] = JSON.stringify(line)
      resign(dir, header, lines, true)
    },
    expect: /nested select node\(s\) carrying tableList or columnList/,
  },
]

async function main(): Promise<void> {
  // Baseline: the unmodified copy passes both modes.
  {
    const { dir, fixture } = freshCopy()
    await step('baseline: unmodified copy passes quick verify', () => {
      const r = quickRun(dir, fixture)
      assert.equal(r.status, 0, r.out)
    })
    await step('baseline: unmodified copy passes full validateSet', () => fullRun(dir, fixture))
  }

  for (const c of quickCases) {
    await step(c.name, () => {
      const { dir, fixture } = freshCopy()
      c.mutate(dir, fixture)
      const r = quickRun(dir, fixture)
      if (c.expect === null) {
        assert.equal(r.status, 0, r.out)
      } else {
        assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.out}`)
        assert.match(r.out, c.expect)
      }
    })
  }

  for (const c of fullCases) {
    await step(c.name, async () => {
      const { dir, fixture } = freshCopy()
      c.mutate(dir)
      await expectCheckFailure(() => fullRun(dir, fixture), c.expect)
    })
  }

  rmSync(RUN_ROOT, { recursive: true, force: true })
  console.log(`\n${passes} passed, ${failures} failed`)
  if (failures > 0) process.exitCode = 1
}

await main()
