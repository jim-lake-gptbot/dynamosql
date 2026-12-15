import { NO_MATCH } from './ast'
import type { Expr, ExprResult } from './ast'
import type { ParseContext } from './context'
import { isWord, isOp } from './tokens'
import { SIMPLE_FUNCTIONS, CAST_TARGETS } from './constants'
import type { WordToken } from './scanner'

// Function-call forms: the generic function list, aggregates, CAST and CASE.
// Each takes the per-call context. Expressions inside the call go through p.parseExpr(),
// so this module does not import expressions.ts.

// Generic function call. Only names in SIMPLE_FUNCTIONS are accepted.
export function parseFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  if (!SIMPLE_FUNCTIONS.has(nameToken.upper)) return p.fail('function', nameToken)
  p.index += 2
  const args: Expr[] = []
  if (!isOp(p.current(), ')')) {
    const first = p.parseExpr()
    if (first === NO_MATCH) return NO_MATCH
    args.push(first)
    while (isOp(p.current(), ',')) {
      p.index += 1
      const arg = p.parseExpr()
      if (arg === NO_MATCH) return NO_MATCH
      args.push(arg)
    }
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (isWord(p.current(), 'OVER')) return p.fail('window', p.current())
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: nameToken.text }] },
    args : { type: 'expr_list', value: args },
    over : null,
  }
}

// aggr_fun_count / aggr_fun_smma for COUNT, SUM, AVG, MIN and MAX. COUNT(*) gives a star node.
// Otherwise the argument is one expression, optionally after DISTINCT. A comma list, an empty
// argument, GROUP_CONCAT's extras, and OVER decline.
export function parseAggregate(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const name = nameToken.upper
  if (name === 'COUNT' && isOp(p.current(), '*')) {
    p.index += 1
    if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
    p.index += 1
    if (isWord(p.current(), 'OVER')) return p.fail('window', p.current())
    return {
      type: 'aggr_func',
      name,
      args: { expr: { type: 'star', value: '*' } as unknown as Expr },
      over: null,
    } as unknown as Expr
  }
  let distinct: 'DISTINCT' | null = null
  if (isWord(p.current(), 'DISTINCT')) {
    distinct = 'DISTINCT'
    p.index += 1
  }
  const expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (isWord(p.current(), 'OVER')) return p.fail('window', p.current())
  // COUNT keeps the orderby and separator keys that its grammar rule always sets. SUM, AVG,
  // MIN and MAX do not have them.
  const args = name === 'COUNT'
    ? { distinct, expr, orderby: null, separator: null }
    : (distinct ? { distinct, expr } : { expr })
  return { type: 'aggr_func', name, args, over: null } as unknown as Expr
}

// cast_expr for a narrow set of targets: CHAR, SIGNED, UNSIGNED, DECIMAL, DATE and DATETIME with
// no length, scale or charset suffix. SIGNED INTEGER and UNSIGNED INTEGER give the bare type name
// in the grammar's node. Any other target, a parenthesized length, an array suffix or a charset
// suffix declines.
export function parseCast(p: ParseContext): ExprResult {
  p.index += 2
  const expr = p.parseExpr()
  if (expr === NO_MATCH) return NO_MATCH
  if (!isWord(p.current(), 'AS')) return p.fail('unexpected-token', p.current())
  p.index += 1
  const typeToken = p.current()
  if (typeToken?.kind !== 'word' || !CAST_TARGETS.has(typeToken.upper)) {
    return p.fail('cast-target', typeToken ?? null)
  }
  p.index += 1
  let dataType = typeToken.upper
  if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && isWord(p.current(), 'INTEGER')) {
    p.index += 1
  }
  if (isOp(p.current(), '(') || isWord(p.current(), 'CHARACTER') || isWord(p.current(), 'CHARSET')
    || isWord(p.current(), 'ARRAY')) {
    return p.fail('cast-target', p.current())
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  return {
    type: 'cast',
    keyword: 'cast',
    expr,
    symbol: 'as',
    // DECIMAL's grammar node always has a suffix key, empty when there is no suffix.
    target: [dataType === 'DECIMAL' ? { dataType, suffix: [] } : { dataType }],
  } as unknown as Expr
}

// case_expr. The simple form has an operand before the first WHEN, and the searched form starts
// with WHEN. Each WHEN condition is one expression. A comma list in the condition declines,
// because the grammar's or_and_where_expr builds a different node for it. END CASE declines.
export function parseCase(p: ParseContext): ExprResult {
  p.index += 1
  let operand: Expr | null = null
  if (!isWord(p.current(), 'WHEN')) {
    const parsed = p.parseExpr()
    if (parsed === NO_MATCH) return NO_MATCH
    operand = parsed
  }
  const args: Array<Record<string, unknown>> = []
  while (isWord(p.current(), 'WHEN')) {
    p.index += 1
    const cond = p.parseExpr()
    if (cond === NO_MATCH) return NO_MATCH
    if (isOp(p.current(), ',')) return p.fail('case-condition-list', p.current())
    if (!isWord(p.current(), 'THEN')) return p.fail('unexpected-token', p.current())
    p.index += 1
    const result = p.parseExpr()
    if (result === NO_MATCH) return NO_MATCH
    args.push({ type: 'when', cond, result })
  }
  if (args.length === 0) return p.fail('unexpected-token', p.current())
  if (isWord(p.current(), 'ELSE')) {
    p.index += 1
    const result = p.parseExpr()
    if (result === NO_MATCH) return NO_MATCH
    args.push({ type: 'else', result })
  }
  if (!isWord(p.current(), 'END')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (isWord(p.current(), 'CASE')) return p.fail('case-end-case', p.current())
  return { type: 'case', expr: operand, args } as unknown as Expr
}
