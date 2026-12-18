// Reference-only projection for the nested query wrapper shape change.
//
// The legacy (frozen) MySQL output puts `tableList` and `columnList` on every nested query
// wrapper. The candidate does not. The projection removes those two keys from the reference
// side so the comparators can still check everything else exactly. It is never applied to the
// candidate, and it is never applied to errors.
//
// A recognized nested wrapper is a non-root object with an own `ast` property whose value is an
// object with `type === 'select'`. Only the own `tableList` and `columnList` keys of such a
// wrapper are removed. Everything else is copied: array holes, array and object own properties,
// undefined values, prototypes and key order. The input is not mutated.
//
// Start points: for a `parse` result, the root object keeps its own keys and its `ast` is the
// first outer statement. For `astify`, the returned value is the first outer statement. Outer
// statements (and arrays of them) are never treated as wrappers, so the top-level lists stay.

export type ProjectionApi = 'parse' | 'astify'

type Mode = 'root' | 'outer' | 'nested'

const NESTED_LIST_KEYS: ReadonlySet<PropertyKey> = new Set(['tableList', 'columnList'])

function isObjectLike(value: unknown): value is object {
  return value !== null && typeof value === 'object'
}

// True when the object is a recognized nested query wrapper.
export function isNestedWrapper(value: unknown): boolean {
  if (!isObjectLike(value) || Array.isArray(value)) return false
  if (!Object.prototype.hasOwnProperty.call(value, 'ast')) return false
  const ast = (value as { ast?: unknown }).ast
  return isObjectLike(ast) && !Array.isArray(ast) && (ast as { type?: unknown }).type === 'select'
}

function copyProperty(src: object, dst: object, key: PropertyKey, child: (v: unknown) => unknown): void {
  const desc = Object.getOwnPropertyDescriptor(src, key)
  if (desc === undefined) return
  if ('value' in desc) {
    Object.defineProperty(dst, key, { ...desc, value: child(desc.value) })
  } else {
    Object.defineProperty(dst, key, desc)
  }
}

type Memo = Map<object, Map<Mode, object>>

function project(value: unknown, mode: Mode, memo: Memo): unknown {
  if (!isObjectLike(value)) return value
  let byMode = memo.get(value)
  if (byMode === undefined) {
    byMode = new Map<Mode, object>()
    memo.set(value, byMode)
  }
  const done = byMode.get(mode)
  if (done !== undefined) return done

  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length)
    Object.setPrototypeOf(out, Object.getPrototypeOf(value))
    byMode.set(mode, out)
    const childMode: Mode = mode === 'outer' ? 'outer' : 'nested'
    for (const key of Reflect.ownKeys(value)) {
      if (key === 'length') continue
      copyProperty(value, out, key, (v) => project(v, childMode, memo))
    }
    return out
  }

  const removeLists = mode === 'nested' && isNestedWrapper(value)
  const out = Object.create(Object.getPrototypeOf(value)) as object
  byMode.set(mode, out)
  for (const key of Reflect.ownKeys(value)) {
    if (removeLists && NESTED_LIST_KEYS.has(key)) continue
    // A root object's `ast` is an outer statement. Every other child of an object is nested.
    const childMode: Mode = mode === 'root' && key === 'ast' ? 'outer' : 'nested'
    copyProperty(value, out, key, (v) => project(v, childMode, memo))
  }
  return out
}

// Returns a projected copy of one successful reference result. `parse` results start at their
// `ast`, and `astify` results start at the value itself. Any unexpected failure returns the
// input unchanged, so a comparison against it fails instead of hiding a difference.
export function projectReference(api: ProjectionApi, value: unknown): unknown {
  try {
    const memo: Memo = new Map()
    return api === 'parse' ? project(value, 'root', memo) : project(value, 'outer', memo)
  } catch {
    return value
  }
}

// Projects one captured outcome from the reference side. A success projects its value. An error
// is returned as it was, so a changed error still fails the comparison.
export function projectOutcome<T extends object>(
  api: ProjectionApi,
  outcome: { ok: true, value: unknown } | { ok: false, error: T },
): { ok: true, value: unknown } | { ok: false, error: T } {
  return outcome.ok ? { ok: true, value: projectReference(api, outcome.value) } : outcome
}

// Wraps a reference Parser so every parse() and astify() result is projected. Thrown errors pass
// through unchanged. Every other member (tableList, columnList, whiteListCheck, sqlify, ...) is
// forwarded unchanged to the reference parser. Use it on the reference side only.
export function referenceParser<P extends {
  parse(sql: string, opts?: unknown): unknown
  astify(sql: string, opts?: unknown): unknown
}>(parser: P): P {
  return new Proxy(parser, {
    get(target, key, receiver) {
      if (key === 'parse') {
        return (sql: string, opts?: unknown) => projectReference('parse', target.parse(sql, opts))
      }
      if (key === 'astify') {
        return (sql: string, opts?: unknown) => projectReference('astify', target.astify(sql, opts))
      }
      const value = Reflect.get(target, key, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
