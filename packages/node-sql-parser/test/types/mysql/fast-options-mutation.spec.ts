import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'

// The fast-path option eligibility check must be re-evaluated on every call. A release caller
// that mutates its options object between parses (flipping `includeLocations`, adding or
// removing a key) must get the same route and AST as a caller that passes a fresh object each
// time. These tests arm MYSQL_FAST_ONLY_TRAP to observe routing directly: with the trap on, a
// call that correctly declines to Peggy throws FastOnlyTrap, and a call that stays native does
// not. The same mutated object is shared across Parser instances because the eligibility state
// (if any) lives in the build module, not the instance.

const TRAP = 'MYSQL_FAST_ONLY_TRAP'
const SQL = 'SELECT a FROM t'
const APIS = ['astify', 'parse'] as const

interface ParseOptions {
  includeLocations?: boolean
  foo?: number
}

interface TestOptions {
  database: string
  parseOptions: ParseOptions
}

interface Loc {
  start: { offset: number, line: number, column: number }
  end: { offset: number, line: number, column: number }
}

type Stmt = Record<string, unknown>

function options(includeLocations: boolean, foo?: number): TestOptions {
  const parseOptions: ParseOptions = { includeLocations }
  if (foo !== undefined) parseOptions.foo = foo
  return { database: 'MySQL', parseOptions }
}

// The statement node from either public API, so each test covers both entries of the wrapper.
function stmtOf(parser: Parser, api: typeof APIS[number], sql: string, opt: TestOptions): Stmt {
  if (api === 'astify') return parser.astify(sql, opt) as Stmt
  return (parser.parse(sql, opt) as { ast: Stmt }).ast
}

// The loc of the first selected column's expression, undefined without location mode.
function columnLoc(stmt: Stmt): Loc | undefined {
  const columns = stmt.columns as { expr: Record<string, unknown> }[]
  return columns[0].expr.loc as Loc | undefined
}

function withTrap<T>(fn: () => T): T {
  const previous = process.env[TRAP]
  process.env[TRAP] = '1'
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env[TRAP]
    else process.env[TRAP] = previous
  }
}

// Runs fn with the trap on. Returns 'fast' when it completes, 'peggy' when it throws FastOnlyTrap.
function routeOf(fn: () => unknown): 'fast' | 'peggy' {
  return withTrap(() => {
    try {
      fn()
      return 'fast'
    } catch (e) {
      if (e instanceof Error && e.name === 'FastOnlyTrap') return 'peggy'
      throw e
    }
  })
}

test('the trap declines a fresh includeLocations:true call on both APIs', () => {
  for (const api of APIS) {
    const parser = new Parser()
    withTrap(() => {
      assert.throws(() => stmtOf(parser, api, SQL, options(true)), { name: 'FastOnlyTrap' }, api)
    })
  }
})

test('mutating includeLocations false→true on the same object matches a fresh true call', () => {
  for (const api of APIS) {
    const parser = new Parser()
    const opt = options(false)
    const base = stmtOf(parser, api, SQL, opt)
    assert.strictEqual(columnLoc(base), undefined, `${api}: sanity, default options produce no loc`)
    // Same object mutated; the eligibility verdict must be recomputed, not replayed.
    opt.parseOptions.includeLocations = true
    const mutated = stmtOf(parser, api, SQL, opt)
    const fresh = stmtOf(parser, api, SQL, options(true))
    const freshLoc = columnLoc(fresh)
    assert.ok(freshLoc !== undefined, `${api}: fresh true options produce a column loc`)
    assert.strictEqual(freshLoc.start.offset, 7, `${api}: fresh column loc start`)
    assert.strictEqual(freshLoc.end.offset, 8, `${api}: fresh column loc end`)
    assert.deepStrictEqual(mutated, fresh, `${api}: mutated-options AST must match fresh true AST`)
    const mutatedLoc = columnLoc(mutated)
    assert.ok(mutatedLoc !== undefined, `${api}: mutated-options AST has a column loc`)
    assert.deepStrictEqual(mutatedLoc, freshLoc, `${api}: column expression loc offsets match`)
  }
})

test('flipping includeLocations back to false re-routes native and reproduces the no-loc AST', () => {
  for (const api of APIS) {
    const parser = new Parser()
    const opt = options(false)
    const base = stmtOf(parser, api, SQL, opt)
    opt.parseOptions.includeLocations = true
    const loced = stmtOf(parser, api, SQL, opt)
    assert.ok(columnLoc(loced) !== undefined, `${api}: flipped to true carries a column loc`)
    opt.parseOptions.includeLocations = false
    // The same object, back to default: the native route must answer it, trap armed or not.
    assert.strictEqual(routeOf(() => stmtOf(parser, api, SQL, opt)), 'fast', `${api}: flip back to false stays native`)
    const back = stmtOf(parser, api, SQL, opt)
    assert.deepStrictEqual(back, base, `${api}: flip back reproduces the no-loc AST`)
    assert.deepStrictEqual(back, stmtOf(parser, api, SQL, options(false)), `${api}: flip back matches a fresh default call`)
  }
})

test('adding then removing a non-default key re-routes correctly', () => {
  for (const api of APIS) {
    const parser = new Parser()
    const opt = options(false)
    const base = stmtOf(parser, api, SQL, opt)
    opt.parseOptions.foo = 1
    // A key the wrapper does not recognize makes the options non-default: Peggy must be entered.
    assert.strictEqual(routeOf(() => stmtOf(parser, api, SQL, opt)), 'peggy', `${api}: extra key declines to Peggy`)
    const withFoo = stmtOf(parser, api, SQL, opt)
    assert.deepStrictEqual(withFoo, stmtOf(parser, api, SQL, options(false, 1)), `${api}: with-key AST matches fresh call`)
    delete opt.parseOptions.foo
    assert.strictEqual(routeOf(() => stmtOf(parser, api, SQL, opt)), 'fast', `${api}: removed key returns to native`)
    const back = stmtOf(parser, api, SQL, opt)
    assert.deepStrictEqual(back, base, `${api}: after delete the AST matches the default AST`)
  }
})

test('a mutated options object shared across two Parser instances routes correctly on each', () => {
  for (const api of APIS) {
    const p1 = new Parser()
    const p2 = new Parser()
    const opt = options(false)
    const b1 = stmtOf(p1, api, SQL, opt)
    assert.strictEqual(columnLoc(b1), undefined, `${api}: instance 1 sanity, no loc`)
    opt.parseOptions.includeLocations = true
    // Instance 2 sees instance 1's options object, mutated. Eligibility is module-wide state,
    // so instance 2 must not replay instance 1's verdict.
    const fromP2 = stmtOf(p2, api, SQL, opt)
    const fresh = stmtOf(p2, api, SQL, options(true))
    assert.ok(columnLoc(fromP2) !== undefined, `${api}: instance 2 sees the mutated true options`)
    assert.deepStrictEqual(fromP2, fresh, `${api}: instance 2 AST matches fresh true AST`)
    opt.parseOptions.includeLocations = false
    assert.strictEqual(routeOf(() => stmtOf(p1, api, SQL, opt)), 'fast', `${api}: instance 1 flips back to native`)
    const back = stmtOf(p1, api, SQL, opt)
    assert.deepStrictEqual(back, b1, `${api}: flip back on instance 1 reproduces the no-loc AST`)
  }
})

test('fresh-true first, then same-object false, then true again stays consistent', () => {
  for (const api of APIS) {
    const parser = new Parser()
    const opt = options(true)
    const first = stmtOf(parser, api, SQL, opt)
    assert.ok(columnLoc(first) !== undefined, `${api}: fresh true carries a column loc`)
    opt.parseOptions.includeLocations = false
    // The stale-verdict direction: an object first seen as non-default must become native again.
    assert.strictEqual(routeOf(() => stmtOf(parser, api, SQL, opt)), 'fast', `${api}: same object false goes native`)
    const second = stmtOf(parser, api, SQL, opt)
    assert.strictEqual(columnLoc(second), undefined, `${api}: same object false has no loc`)
    assert.deepStrictEqual(second, stmtOf(parser, api, SQL, options(false)), `${api}: false matches fresh default call`)
    opt.parseOptions.includeLocations = true
    const third = stmtOf(parser, api, SQL, opt)
    assert.deepStrictEqual(third, stmtOf(parser, api, SQL, options(true)), `${api}: true again matches fresh true call`)
    assert.deepStrictEqual(third, first, `${api}: true again equals the first true AST`)
  }
})
