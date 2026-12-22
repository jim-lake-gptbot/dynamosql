// Quick MySQL check runner. Runs the focused checks in ONE process, in order, and stops at the
// first failure. Each check is still a standalone file: rerun one with `node --import tsx difftest/<file>`.
// Checks that call process.exit are caught through a temporary override, so the runner keeps going
// and can print the failing check's output. The reference step runs as a child process because
// bench/reference.mjs is a CLI with its own exit codes.
// Usage (from the package dir): node --import tsx difftest/quick.mts
// Environment: NODE_SQL_PARSER_BUILD is passed through. Only corrections.mts reads it.
// Exit 0 when every check passes, 1 on the first failure.

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(PKG)

type Check =
  | { name: string; file: string }
  | { name: string; cmd: string[]; rerun: string }

const CHECKS: Check[] = [
  { name: 'reference', cmd: ['node', 'bench/reference.mjs', 'verify', '--quick'], rerun: 'node bench/reference.mjs verify --quick' },
  { name: 'corrections', file: 'corrections.mts' },
  { name: 'compare-selftest', file: 'compare-selftest.mts' },
  { name: 'astify-meta', file: 'astify-meta.mts' },
  { name: 'peggy-recover', file: 'peggy-recover.mts' },
  { name: 'nested-lists', file: 'nested-lists.mts' },
  { name: 'fast-hits', file: 'fast-hits.mts' },
  { name: 'guard-cases', file: 'quick-guard-cases.mts' },
]

const rerunOf = (check: Check): string =>
  'file' in check ? `node --import tsx difftest/${check.file}` : check.rerun

class CheckExit extends Error {
  readonly code: number
  constructor(code: number) {
    super(`process.exit(${code})`)
    this.code = code
  }
}

const log = console.log
const errorLog = console.error
const warn = console.warn

let captured: string[] = []
const capture = (...args: unknown[]): void => {
  captured.push(args.map(String).join(' '))
}

const runInProcess = async (file: string): Promise<{ ok: boolean; detail: string }> => {
  captured = []
  const savedExit = process.exit
  const savedExitCode = process.exitCode
  process.exitCode = undefined
  console.log = capture
  console.error = capture
  console.warn = capture
  process.exit = ((code?: number) => {
    throw new CheckExit(code ?? 0)
  }) as typeof process.exit
  let ok = true
  let detail = ''
  try {
    await import(pathToFileURL(path.join(PKG, 'difftest', file)).href)
    if (process.exitCode) {
      ok = false
      detail = `exit code ${process.exitCode}`
    }
  } catch (error) {
    ok = false
    if (error instanceof CheckExit) {
      detail = error.code === 0 ? '' : `process.exit(${error.code})`
      ok = error.code === 0
    } else {
      detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    }
  } finally {
    process.exit = savedExit
    process.exitCode = savedExitCode
    console.log = log
    console.error = errorLog
    console.warn = warn
  }
  return { ok, detail }
}

const runChild = (cmd: string[]): { ok: boolean; output: string } => {
  const [bin, ...args] = cmd
  const result = spawnSync(bin, args, { cwd: PKG, encoding: 'utf8', timeout: 120000 })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  return { ok: result.status === 0, output }
}

const tail = (text: string, lines = 40): string => text.trimEnd().split('\n').slice(-lines).join('\n')

let total = 0
let failed = false
const started = Date.now()
for (const check of CHECKS) {
  const t0 = Date.now()
  let ok: boolean
  let output: string
  if ('file' in check) {
    const result = await runInProcess(check.file)
    ok = result.ok
    output = [captured.join('\n'), result.detail].filter(Boolean).join('\n')
  } else {
    const result = runChild(check.cmd)
    ok = result.ok
    output = result.output
  }
  const ms = Date.now() - t0
  total += ms
  log(`${check.name.padEnd(18)} ${String(ms).padStart(6)} ms  ${ok ? 'ok' : 'FAILED'}`)
  if (!ok) {
    failed = true
    errorLog(`quick: check ${check.name} failed`)
    errorLog(tail(output))
    errorLog(`rerun: ${rerunOf(check)}`)
    break
  }
}
const wall = Date.now() - started
log(`quick total ${wall} ms (checks ${total} ms)`)
if (failed) process.exitCode = 1
