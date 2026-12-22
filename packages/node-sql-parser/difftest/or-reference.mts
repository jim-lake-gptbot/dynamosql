// Reference adapter for the T30 `||` correction.
//
// MySQL 8.4 in the default sql_mode (no PIPES_AS_CONCAT) treats `||` as OR, at the OR level
// (checked on 8.4.11: `1 + 2 || 0` is 1, `1 || 0 AND 0` is 1, `1 XOR 1 || 1` is 1,
// `1 && 0 || 1` is 1). The frozen Peggy and the T29 control put `||` at the multiplicative level,
// so their result for an input with `||` is not the expected one any more.
//
// The expected result for such an input is derived independently of the candidate: the reference
// parser is run on the same SQL with each `||` operator spelled `OR` (same length, so error
// locations and messages stay comparable), and every binary_expr whose operator came from that
// replacement is renamed back to `||`. The replaced operators are found by position: the
// reference runs once with `OR` and once with `or`. Since KW_OR returns 'OR' for both, the
// positions are instead tracked by running the reference with each `||` replaced by `OR` and
// counting: the input must not contain an OR keyword of its own (outside strings, quoted names
// and comments). Inputs that do are reported as `unsupported` so the caller can pin them by hand.
//
// Only the AST changes. tableList and columnList are the reference's for the OR spelling, which
// list the same names in the same order, since OR and `||` take the same operands.

export interface RefParser {
  parse(sql: string, opts?: unknown): any
  astify(sql: string, opts?: unknown): any
  [key: string]: any
}

// Offsets of each `||` operator outside strings, quoted names and comments, and whether the
// input has an OR keyword of its own there. null when the input cannot be scanned simply.
export function scanPipes(sql: string): { pipes: number[], ownOr: boolean, ors: number[] } | null {
  const pipes: number[] = []
  const ors: number[] = []
  let ownOr = false
  let i = 0
  const n = sql.length
  const isIdent = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(c)
  while (i < n) {
    const c = sql[i]
    if (c === "'" || c === '"' || c === '`') {
      i += 1
      while (i < n && sql[i] !== c) {
        if (sql[i] === '\\' && c !== '`') i += 1
        i += 1
      }
      if (i >= n) return null
      i += 1
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      if (end === -1) return null
      i = end + 2
      continue
    }
    if ((c === '-' && sql[i + 1] === '-') || c === '#') {
      const end = sql.indexOf('\n', i)
      if (end === -1) return { pipes, ownOr, ors }
      i = end + 1
      continue
    }
    if (c === '|' && sql[i + 1] === '|') {
      pipes.push(i)
      i += 2
      continue
    }
    if (isIdent(c)) {
      let j = i
      while (j < n && isIdent(sql[j])) j += 1
      if (sql.slice(i, j).toUpperCase() === 'OR' && sql[i - 1] !== '.' && sql[i - 1] !== '@') {
        ownOr = true
        ors.push(i)
      }
      i = j
      continue
    }
    i += 1
  }
  return { pipes, ownOr, ors }
}

// The OR spelling of `sql`, or null when a `||` sits between two identifier characters (where
// `OR` would merge into a word) or the input is not scannable.
export function orSpelling(sql: string): string | null {
  const scan = scanPipes(sql)
  if (scan === null || scan.pipes.length === 0) return null
  const isIdent = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(c)
  let out = ''
  let last = 0
  for (const at of scan.pipes) {
    if (isIdent(sql[at - 1]) || isIdent(sql[at + 2])) return null
    out += sql.slice(last, at) + 'OR'
    last = at + 2
  }
  return out + sql.slice(last)
}

// Renames binary_expr operator 'OR' to '||' in a copy of the tree. The tree is walked in source
// order (for a binary_expr: left operand, operator, right operand; other nodes in key order, which
// Peggy builds in clause order), so the k-th OR node met is the k-th OR or `||` token of the input.
// `flags[k]` is true when that token was `||`. The walk must use every flag exactly once, or the
// input is unsupported (an OR word that is not an operator, or a clause out of source order).
function renameOr(root: unknown, flags: readonly boolean[]): unknown {
  let k = 0
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (node === null || typeof node !== 'object') return node
    const record = node as Record<string, unknown>
    const out: Record<string, unknown> = {}
    if (record.type === 'binary_expr' && record.operator === 'OR' && 'left' in record) {
      const left = walk(record.left)
      if (k >= flags.length) throw new UnsupportedOrInput('more OR nodes than OR tokens')
      const operator = flags[k] ? '||' : 'OR'
      k += 1
      const right = walk(record.right)
      for (const key of Object.keys(record)) {
        out[key] = key === 'operator' ? operator : key === 'left' ? left : key === 'right' ? right : walk(record[key])
      }
      return out
    }
    for (const key of Object.keys(record)) out[key] = walk(record[key])
    return out
  }
  const result = walk(root)
  if (k !== flags.length) throw new UnsupportedOrInput(`OR tokens ${flags.length}, OR nodes ${k}`)
  return result
}

// Error fields of the OR spelling describe the `||` input as well: same location, same found
// text and the same expected list after an operator. Only the message embeds the found text,
// which is the same, so the error is returned as is.
export function needsCorrection(sql: string): boolean {
  const scan = scanPipes(sql)
  return scan !== null && scan.pipes.length > 0
}

export class UnsupportedOrInput extends Error {}

// A reference parser whose results for `||` inputs follow the OR-level grouping. Inputs with
// `||` that cannot be respelled throw UnsupportedOrInput, so the caller pins them explicitly.
export function orCorrected<T extends RefParser>(ref: T): T {
  const wrap = (method: 'parse' | 'astify') => (sql: string, opts?: unknown) => {
    if (typeof sql !== 'string' || !needsCorrection(sql)) return ref[method](sql, opts)
    const spelled = orSpelling(sql)
    if (spelled === null) throw new UnsupportedOrInput(`unsupported || input: ${JSON.stringify(sql)}`)
    let result
    try {
      result = ref[method](spelled, opts)
    } catch (error) {
      // The OR spelling's error is the expected one: after `||` the parser now expects what it
      // expects after OR. It has the same location and found text, except when the error is at a
      // respelled `||` itself, where it would name `OR`; then the original input's error is used.
      // When the reference accepts the original but rejects the OR spelling, the grouping cannot be
      // derived, so the input is unsupported.
      let original: unknown = null
      try {
        ref[method](sql, opts)
      } catch (e) {
        original = e
      }
      if (original === null) throw new UnsupportedOrInput(`OR spelling rejected, || spelling accepted: ${JSON.stringify(sql)}`)
      const at = (error as { location?: { start?: { offset?: number } } })?.location?.start?.offset
      const pipes = scanPipes(sql)?.pipes ?? []
      if (typeof at === 'number' && pipes.some((p) => at >= p && at < p + 2)) throw original
      throw error
    }
    const scan = scanPipes(sql)!
    const flags = [...scan.pipes.map((at) => [at, true] as const), ...scan.ors.map((at) => [at, false] as const)]
      .sort((a, b) => a[0] - b[0]).map(([, pipe]) => pipe)
    if (method === 'astify') return renameOr(result, flags)
    return result && typeof result === 'object' ? { ...result, ast: renameOr(result.ast, flags) } : result
  }
  return new Proxy(ref, {
    get(target, prop, receiver) {
      if (prop === 'parse') return wrap('parse')
      if (prop === 'astify') return wrap('astify')
      return Reflect.get(target, prop, receiver)
    },
  })
}

// Shows an expression tree as nested operators, for the checks below.
function shape(e: any): string {
  if (e === null || typeof e !== 'object') return String(e)
  if (e.type === 'binary_expr') return `(${shape(e.left)} ${e.operator} ${shape(e.right)})`
  if (e.type === 'unary_expr') return `${e.operator}${shape(e.expr)}`
  if (e.type === 'column_ref') return String(e.column)
  return JSON.stringify(e.value)
}

// Pinned groupings, written by hand from the MySQL 8.4.11 results above. Each suite that uses
// orCorrected calls this first: it fails when the adapter gives a different tree, and its last
// entry is a deliberately wrong expectation that must be reported (the failing control).
export function assertOrAdapter(ref: RefParser, opts: unknown): void {
  const pinned: Array<[string, string]> = [
    ['SELECT 1 + 2 || 0', '((1 + 2) || 0)'],
    ['SELECT 0 = 1 || 1', '((0 = 1) || 1)'],
    ['SELECT 1 || 0 AND 0', '(1 || (0 AND 0))'],
    ['SELECT 1 XOR 1 || 1', '((1 XOR 1) || 1)'],
    ['SELECT 1 && 0 || 1', '((1 && 0) || 1)'],
    ['SELECT a LIKE b || 0', '((a LIKE b) || 0)'],
    ['SELECT 2 * 0 || 0', '((2 * 0) || 0)'],
  ]
  const corrected = orCorrected(ref)
  for (const [sql, want] of pinned) {
    const got = shape(corrected.astify(sql, opts).columns[0].expr)
    if (got !== want) throw new Error(`or-reference: ${sql} gave ${got}, expected ${want}`)
  }
  const wrong = shape(corrected.astify('SELECT 1 + 2 || 0', opts).columns[0].expr)
  if (wrong === '(1 + (2 || 0))') throw new Error('or-reference failing control: the old grouping was not rejected')
}

// Own-OR inputs: only the respelled `||` nodes are renamed.
export function assertOrAdapterOwnOr(ref: RefParser, opts: unknown): void {
  const corrected = orCorrected(ref)
  const pinned: Array<[string, string]> = [
    ['SELECT a || b OR c', '((a || b) OR c)'],
    ['SELECT a OR b || c', '((a OR b) || c)'],
    ['SELECT 1 OR 2 || 3 OR 4', '(((1 OR 2) || 3) OR 4)'],
  ]
  for (const [sql, want] of pinned) {
    const got = shape(corrected.astify(sql, opts).columns[0].expr)
    if (got !== want) throw new Error(`or-reference (own OR): ${sql} gave ${got}, expected ${want}`)
  }
}
