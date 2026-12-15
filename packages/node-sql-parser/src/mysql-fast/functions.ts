import { NO_MATCH } from './ast'
import type { Expr, ExprResult } from './ast'
import type { ParseContext } from './context'
import { isWord, isOp } from './tokens'
import { SIMPLE_FUNCTIONS, CAST_TARGETS, INTERVAL_UNITS, DATE_INTERVAL_FUNCTIONS } from './constants'
import type { Token, WordToken } from './scanner'

// Function-call forms: the generic function list, aggregates, CAST, CASE and INTERVAL.
// Each takes the per-call context. Expressions inside the call go through p.parseExpr(),
// so this module does not import expressions.ts.

// Generic function call. Only names in SIMPLE_FUNCTIONS are accepted, and the
// DATE_ADD family takes its INTERVAL second argument through parseDateIntervalFunction.
// valuesCall admits VALUES(col) in an ODKU or SET value, where VALUES is not reserved. Its
// arguments parse like any other function call.
export function parseFunction(p: ParseContext, nameToken: WordToken, valuesCall = false): ExprResult {
  if (DATE_INTERVAL_FUNCTIONS.has(nameToken.upper)) return parseDateIntervalFunction(p, nameToken)
  if (!valuesCall && !SIMPLE_FUNCTIONS.has(nameToken.upper)) return p.fail('function', nameToken)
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

// date_interval_func_call: DATE_ADD, DATE_SUB, ADDDATE or SUBDATE with two arguments, where
// the second is a bare INTERVAL expression. Any other second argument declines, and so does
// OVER. The name keeps the spelling it has in the input, as Peggy does.
function parseDateIntervalFunction(p: ParseContext, nameToken: WordToken): ExprResult {
  p.index += 2
  const first = p.parseExpr()
  if (first === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ',')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (!isWord(p.current(), 'INTERVAL')) return p.fail('date-interval-argument', p.current())
  const interval = parseIntervalExpr(p)
  if (interval === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (isWord(p.current(), 'OVER')) return p.fail('window', p.current())
  return {
    type : 'function',
    name : { name: [{ type: 'default', value: nameToken.text }] },
    args : { type: 'expr_list', value: [first, interval] },
    over : null,
  } as unknown as Expr
}

// interval_expr: INTERVAL expr unit. The unit must be one of INTERVAL_UNITS, in any casing.
// Peggy's unit aliases (W, WK, WEEKS, DAYS) and quoted units decline. The stored unit is
// lowercase, as Peggy stores it. An INTERVAL inside the value expr declines.
export function parseIntervalExpr(p: ParseContext): ExprResult {
  p.index += 1
  const valueStart = p.index
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  for (let i = valueStart; i < p.index; i += 1) {
    if (isWord(p.tokenAt(i), 'INTERVAL')) return p.fail('interval-nested', p.tokenAt(i))
  }
  const unit = p.current()
  if (unit?.kind !== 'word' || !INTERVAL_UNITS.has(unit.upper)) return p.fail('interval-unit', unit ?? null)
  p.index += 1
  return { type: 'interval', expr: value, unit: unit.upper.toLowerCase() } as unknown as Expr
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

// cast_expr for CHAR, SIGNED, UNSIGNED, DECIMAL, DATE, DATETIME, DOUBLE, TIME and JSON. DECIMAL(p[,s]),
// CHAR(n), TIME(n) and DATETIME(n) take plain integer lengths, and DATETIME(n) stops at 6. SIGNED INTEGER and UNSIGNED INTEGER give the bare type name
// in the grammar's node. DOUBLE PRECISION gives the DOUBLE node. Any other target, a charset,
// binary or ASCII suffix, or an array suffix declines.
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
  // DOUBLE PRECISION is the same node as DOUBLE in Peggy's output.
  if (dataType === 'DOUBLE' && isWord(p.current(), 'PRECISION')) p.index += 1
  // Length and scale. Only DECIMAL(p[,s]) and CHAR(n) are handled, with plain unsigned integers.
  let length: number | null = null
  let scale: number | null = null
  if (isOp(p.current(), '(')) {
    if (dataType !== 'DECIMAL' && dataType !== 'CHAR' && dataType !== 'TIME' && dataType !== 'DATETIME') {
      return p.fail('cast-target', p.current())
    }
    const parsedLength = plainLength(p.peekAt(1))
    if (parsedLength === null) return p.fail('cast-target', p.current())
    // DATETIME(n) takes a fractional precision from 0 to 6. MySQL rejects 7 and above.
    if (dataType === 'DATETIME' && parsedLength.value > 6) return p.fail('cast-target', p.peekAt(1))
    length = parsedLength.value
    p.index += 2
    if ((dataType === 'CHAR' || dataType === 'TIME' || dataType === 'DATETIME') && !isOp(p.current(), ')')) {
      return p.fail('cast-target', p.current())
    }
    if (dataType === 'DECIMAL' && isOp(p.current(), ',')) {
      const parsedScale = plainLength(p.peekAt(1))
      if (parsedScale === null) return p.fail('cast-target', p.current())
      scale = parsedScale.value
      p.index += 2
    }
    if (!isOp(p.current(), ')')) return p.fail('cast-target', p.current())
    p.index += 1
  }
  if (isWord(p.current(), 'CHARACTER') || isWord(p.current(), 'CHARSET') || isWord(p.current(), 'ARRAY')
    || isWord(p.current(), 'BINARY') || isWord(p.current(), 'ASCII') || isWord(p.current(), 'UNICODE')) {
    return p.fail('cast-target', p.current())
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  if (dataType === 'DOUBLE') return castNode(expr, [{ dataType, suffix: [] }])
  if (dataType === 'DECIMAL') {
    // DECIMAL's grammar node always has a suffix key, empty when there is no suffix.
    if (length === null) return castNode(expr, [{ dataType, suffix: [] }])
    return castNode(expr, [{ dataType, length, scale, parentheses: true, suffix: [] }])
  }
  // TIME's grammar node always has a suffix key, null in both forms.
  if (dataType === 'TIME') {
    if (length === null) return castNode(expr, [{ dataType, suffix: null }])
    return castNode(expr, [{ dataType, length, parentheses: true, suffix: null }])
  }
  if (dataType === 'DATETIME' && length !== null) {
    return castNode(expr, [{ dataType, length, parentheses: true, suffix: [] }])
  }
  if (dataType === 'CHAR' && length !== null) {
    return castNode(expr, [{ dataType, length, parentheses: true, suffix: null }])
  }
  return castNode(expr, [{ dataType }])
}

// Unsigned integer token of digits only, with no sign, dot or exponent. Leading zeros are
// allowed, as Peggy reads them. The value must stay within the safe integer range.
function plainLength(token: Token | undefined): { value: number } | null {
  if (token?.kind !== 'number') return null
  const { intDigits, dot, exp, fracDigits } = token.parts
  if (dot || exp || fracDigits || intDigits === '' || !/^[0-9]+$/.test(intDigits)) return null
  const value = Number(intDigits)
  if (!Number.isSafeInteger(value)) return null
  return { value }
}

function castNode(expr: Expr, target: Array<Record<string, unknown>>): Expr {
  return { type: 'cast', keyword: 'cast', expr, symbol: 'as', target } as unknown as Expr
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
