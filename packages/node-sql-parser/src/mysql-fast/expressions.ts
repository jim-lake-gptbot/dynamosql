import { NO_MATCH, binaryNode, unaryNode, quotedOrPlain } from './ast'
import type { Expr, ExprResult, NoMatch, StringNode } from './ast'
import type { ParseContext } from './context'
import type { DoubleQuoteToken } from './scanner'
import { isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { numericLiteral } from './number'
import { COMPARISON_OPS, UNARY_OPS, AGGREGATE_FUNCTIONS } from './constants'
import { parseFunction, parseAggregate, parseCast, parseCase } from './functions'
import type { WordToken, Token } from './scanner'

type OperatorMatcher = (token: Token | undefined) => string | null

// Expression precedence chain, from or_expr down to primary. Each function takes the per-call
// context as its first argument and returns NO_MATCH when the input is outside the subset.

// expr: or_expr.
export function parseExpression(p: ParseContext): ExprResult {
  return parseOr(p)
}

// Left-associative chain: operand (op operand)*. matchOp returns the operator
// text for the current token, or null when the token does not extend the chain.
function chain(p: ParseContext, parseOperand: (p: ParseContext) => ExprResult, matchOp: OperatorMatcher): ExprResult {
  let left = parseOperand(p)
  if (left === NO_MATCH) return NO_MATCH
  for (;;) {
    const operator = matchOp(p.current())
    if (operator === null) return left
    p.index += 1
    const right = parseOperand(p)
    if (right === NO_MATCH) return NO_MATCH
    left = binaryNode(operator, left, right)
  }
}

// or_expr: KW_OR.
function parseOr(p: ParseContext): ExprResult {
  return chain(p, parseXor, token => (isWord(token, 'OR') ? 'OR' : null))
}

// xor_expr: OPERATOR_XOR.
function parseXor(p: ParseContext): ExprResult {
  return chain(p, parseAnd, token => (isWord(token, 'XOR') ? 'XOR' : null))
}

// and_expr: KW_AND or OPERATOR_AND (&&).
function parseAnd(p: ParseContext): ExprResult {
  return chain(p, parseNot, token => {
    if (isWord(token, 'AND')) return 'AND'
    if (isOp(token, '&&')) return '&&'
    return null
  })
}

// not_expr: KW_NOT not_expr, otherwise comparison_expr.
function parseNot(p: ParseContext): ExprResult {
  const token = p.current()
  if (!isWord(token, 'NOT')) return parseComparison(p)
  // `NOT (` is parsed as a function call named NOT, so it declines.
  if (isOp(p.peekAt(1), '(')) return p.fail('function-not', token)
  // `NOT .5e1` is a column reference (table NOT, column 5e1) in Peggy.
  const next = p.peekAt(1)
  if (next && next.kind === 'number' && next.parts.intDigits === '' && next.parts.exp) {
    return p.fail('column-reference', next)
  }
  p.index += 1
  const expr = parseNot(p)
  if (expr === NO_MATCH) return NO_MATCH
  return unaryNode('NOT', expr)
}

// comparison_expr: comparison operators and the predicates IS, [NOT] BETWEEN, [NOT] IN and
// [NOT] LIKE share one level and fold left. The grammar attaches a trailing IN to the whole
// comparison chain, which is the same result as this left fold.
function parseComparison(p: ParseContext): ExprResult {
  let left = parseBitOr(p)
  if (left === NO_MATCH) return NO_MATCH
  for (;;) {
    const token = p.current()
    if (token && token.kind === 'op' && COMPARISON_OPS.has(token.text)) {
      p.index += 1
      const right = parseBitOr(p)
      if (right === NO_MATCH) return NO_MATCH
      left = binaryNode(token.text, left, right)
    } else if (isWord(token, 'IS')) {
      p.index += 1
      const negated = isWord(p.current(), 'NOT')
      if (negated) p.index += 1
      let right: Expr | NoMatch
      if (isWord(p.current(), 'UNKNOWN')) {
        right = { type: 'origin', value: 'UNKNOWN' } as unknown as Expr
        p.index += 1
      } else {
        right = parseBitOr(p)
      }
      if (right === NO_MATCH) return NO_MATCH
      left = binaryNode(negated ? 'IS NOT' : 'IS', left, right)
    } else if (isWord(token, 'BETWEEN') || (isWord(token, 'NOT') && isWord(p.peekAt(1), 'BETWEEN'))) {
      const negated = isWord(token, 'NOT')
      p.index += negated ? 2 : 1
      const begin = parseBitOr(p)
      if (begin === NO_MATCH) return NO_MATCH
      if (!isWord(p.current(), 'AND')) return p.fail('between', p.current())
      p.index += 1
      const end = parseBitOr(p)
      if (end === NO_MATCH) return NO_MATCH
      const range = { type: 'expr_list', value: [begin, end] } as unknown as Expr
      left = binaryNode(negated ? 'NOT BETWEEN' : 'BETWEEN', left, range)
    } else if (isWord(token, 'IN') || (isWord(token, 'NOT') && isWord(p.peekAt(1), 'IN'))) {
      const negated = isWord(token, 'NOT')
      p.index += negated ? 2 : 1
      if (!isOp(p.current(), '(')) return p.fail('in-list', p.current())
      p.index += 1
      const values = parseExprList(p)
      if (values === NO_MATCH) return NO_MATCH
      if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
      p.index += 1
      left = binaryNode(negated ? 'NOT IN' : 'IN', left, values)
    } else if (isWord(token, 'LIKE') || (isWord(token, 'NOT') && isWord(p.peekAt(1), 'LIKE'))) {
      const negated = isWord(token, 'NOT')
      p.index += negated ? 2 : 1
      // Only one single-quoted pattern is in the subset. Adjacent strings, other literal
      // kinds, and column or expression operands decline, and so does ESCAPE.
      const pattern = p.current()
      if (!pattern || pattern.kind !== 'string') return p.fail('like-operand', pattern)
      const after = p.peekAt(1)
      if (after && after.kind === 'string') return p.fail('like-operand', after)
      p.index += 1
      if (isWord(p.current(), 'ESCAPE')) return p.fail('like-escape', p.current())
      const right = { type: 'single_quote_string', value: pattern.value } as unknown as Expr
      left = binaryNode(negated ? 'NOT LIKE' : 'LIKE', left, right)
    } else {
      return left
    }
  }
}

// expr_list: expr (',' expr)*, as used by IN (...).
function parseExprList(p: ParseContext): Expr | NoMatch {
  const values: Expr[] = []
  for (;;) {
    const value = p.parseExpr()
    if (value === NO_MATCH) return NO_MATCH
    values.push(value)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  return { type: 'expr_list', value: values } as unknown as Expr
}

function parseBitOr(p: ParseContext): ExprResult {
  return chain(p, parseBitAnd, token => (isOp(token, '|') ? '|' : null))
}

function parseBitAnd(p: ParseContext): ExprResult {
  return chain(p, parseShift, token => (isOp(token, '&') ? '&' : null))
}

function parseShift(p: ParseContext): ExprResult {
  return chain(p, parseAdditive, token => {
    if (isOp(token, '<<')) return '<<'
    if (isOp(token, '>>')) return '>>'
    return null
  })
}

function parseAdditive(p: ParseContext): ExprResult {
  return chain(p, parseMultiplicative, token => {
    if (isOp(token, '+')) return '+'
    if (isOp(token, '-')) return '-'
    return null
  })
}

// multiplicative_expr: `*`, `/`, `%`, DIV, MOD and `||`. The grammar puts `||`
// at this level, not at the OR level.
function parseMultiplicative(p: ParseContext): ExprResult {
  return chain(p, parseBitXor, token => {
    if (isOp(token, '*')) return '*'
    if (isOp(token, '/')) return '/'
    if (isOp(token, '%')) return '%'
    if (isOp(token, '||')) return '||'
    if (isWord(token, 'DIV')) return 'DIV'
    if (isWord(token, 'MOD')) return 'MOD'
    return null
  })
}

function parseBitXor(p: ParseContext): ExprResult {
  return chain(p, parseUnary, token => (isOp(token, '^') ? '^' : null))
}

// unary_expr_or_primary. A sign directly before digits belongs to the literal.
// A sign followed by a space or by a non-digit is a unary operator.
function parseUnary(p: ParseContext): ExprResult {
  const token = p.current()
  if (token && (isOp(token, '-') || isOp(token, '+'))) {
    const next = p.peekAt(1)
    if (next && next.kind === 'number' && next.pos === token.end && next.parts.intDigits !== '') {
      p.index += 2
      return numericLiteral(token.text, next.parts)
    }
  }
  if (token && token.kind === 'op' && UNARY_OPS.has(token.text)) {
    p.index += 1
    const operand = parseUnary(p)
    if (operand === NO_MATCH) return NO_MATCH
    return unaryNode(token.text, operand)
  }
  return parsePrimary(p)
}

function parsePrimary(p: ParseContext): ExprResult {
  const token = p.current()
  if (!token) return p.fail('unexpected-end', null)
  if (token.kind === 'number') {
    p.index += 1
    return numericLiteral('', token.parts)
  }
  if (token.kind === 'string') return parseStringRun(p)
  if (token.kind === 'dq') return parseDoubleQuoteRun(p, token)
  if (token.kind === 'qident') return parseColumnRef(p)
  if (token.kind === 'word') return parseWordPrimary(p, token)
  if (isOp(token, '(')) return parseParenthesized(p)
  return p.fail('unexpected-token', token)
}

// A double-quoted literal is a general primary. Peggy gives it type double_quote_string and keeps
// the raw text between the quotes. A COLLATE suffix or an adjacent double-quoted literal declines.
function parseDoubleQuoteRun(p: ParseContext, token: DoubleQuoteToken): ExprResult {
  const next = p.peekAt(1)
  if (next && (next.kind === 'dq' || isWord(next, 'COLLATE'))) return p.fail('double-quote', next)
  p.index += 1
  return { type: 'double_quote_string', value: token.value }
}

// Adjacent single-quoted literals concatenate.
function parseStringRun(p: ParseContext): StringNode {
  let value = ''
  let current = p.current()
  while (current && current.kind === 'string') {
    value += current.value
    p.index += 1
    current = p.current()
  }
  return { type: 'single_quote_string', value }
}

function parseWordPrimary(p: ParseContext, token: WordToken): ExprResult {
  if (token.upper === 'CAST' && isOp(p.peekAt(1), '(')) return parseCast(p)
  if (isOp(p.peekAt(1), '(')) {
    if (AGGREGATE_FUNCTIONS.has(token.upper)) return parseAggregate(p, token)
    return parseFunction(p, token)
  }
  if (token.upper === 'CASE') return parseCase(p)
  if (token.upper === 'TRUE' || token.upper === 'FALSE') {
    p.index += 1
    return { type: 'bool', value: token.upper === 'TRUE' }
  }
  if (token.upper === 'NULL') {
    p.index += 1
    return { type: 'null', value: null }
  }
  if (RESERVED_WORDS.has(token.upper)) return p.fail('reserved-word', token)
  return parseColumnRef(p)
}

// A column reference: name, t.name, or d.t.name. Each part is an unquoted word or a
// backtick identifier. Words after a dot may be keywords, as in the grammar. Only
// the forms the grammar accepts with these exact shapes are returned. A trailing
// dot or a fourth part declines.
function parseColumnRef(p: ParseContext): ExprResult {
  const first = p.current()
  const parts: Array<{ text: string, quoted: boolean }> = []
  let index = p.index
  for (;;) {
    const part = p.tokenAt(index)
    if (!part) return p.fail('unexpected-end', null)
    if (part.kind === 'word') {
      // An unquoted first part must not be a reserved word.
      if (parts.length === 0 && RESERVED_WORDS.has(part.upper)) return p.fail('reserved-word', part)
      parts.push({ text: part.text, quoted: false })
    } else if (part.kind === 'qident') {
      parts.push({ text: part.value, quoted: true })
    } else {
      return p.fail('column-reference', part)
    }
    index += 1
    const dot = p.tokenAt(index)
    if (!isOp(dot, '.')) break
    index += 1
    if (parts.length === 3) return p.fail('column-reference', dot)
  }
  if (parts.length === 1 && isOp(p.tokenAt(index), '(')) return p.fail('function', first)
  const after = p.tokenAt(index)
  if (after?.kind === 'word' && after.upper === 'COLLATE') return p.fail('collate', after)
  p.index = index
  const column = parts[parts.length - 1].text
  if (parts.length === 1) {
    p.addColumnEntry(`select::null::${column}`)
    return { type: 'column_ref', table: null, column, collate: null }
  }
  if (parts.length === 2) {
    p.addColumnEntry(`select::${parts[0].text}::${column}`)
    return { type: 'column_ref', table: quotedOrPlain(parts[0]), column, collate: null }
  }
  p.addColumnEntry(`select::${parts[0].text}::${parts[1].text}::${column}`)
  return { type: 'column_ref', db: quotedOrPlain(parts[0]), table: quotedOrPlain(parts[1]), column, collate: null }
}

// Parenthesized expression. The grammar sets parentheses on the inner node.
function parseParenthesized(p: ParseContext): ExprResult {
  p.index += 1
  const inner = p.parseExpr()
  if (inner === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  inner.parentheses = true
  return inner
}
