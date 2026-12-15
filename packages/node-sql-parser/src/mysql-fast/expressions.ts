import { NO_MATCH, binaryNode, unaryNode, quotedOrPlain } from './ast'
import type { Expr, ExprResult, NoMatch, StringNode } from './ast'
import type { ParseContext } from './context'
import type { DoubleQuoteToken } from './scanner'
import { isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { numericLiteral } from './number'
import { COMPARISON_OPS, UNARY_OPS, AGGREGATE_FUNCTIONS } from './constants'
import { parseFunction, parseAggregate, parseCast, parseCase, parseIntervalExpr } from './functions'
import type { WordToken, Token, VariableToken, LiteralToken } from './scanner'

type OperatorMatcher = (token: Token | undefined) => string | null

// Expression precedence chain, from or_expr down to primary. Each function takes the per-call
// context as its first argument and returns NO_MATCH when the input is outside the subset.

// expr: or_expr.
//
// The nested levels below (parseOr down to parseUnary) are equivalent to parsing one unary
// operand and then running each level's operator loop from the innermost level outward. That
// unrolled form is used here, so a plain operand costs one parseUnary call instead of a call per
// level. A leading NOT is the one case where an outer level does more than loop, so it takes the
// nested path. Both forms build the same tree.
export function parseExpression(p: ParseContext): ExprResult {
  if (isWord(p.current(), 'NOT')) return parseOr(p)
  const first = parseUnary(p)
  if (first === NO_MATCH) return NO_MATCH
  if (!mayExtend(p.current())) return first
  return climbFrom(p, first)
}

// Words that continue an expression at some level: the logical operators, the comparison
// predicates, and DIV and MOD.
const OPERATOR_WORDS: ReadonlySet<string> = new Set([
  'OR', 'XOR', 'AND', 'NOT', 'IS', 'BETWEEN', 'IN', 'LIKE', 'DIV', 'MOD',
])

// False when no level's operator loop can take this token, so the operand is the whole
// expression. Every operator test in the levels below is a word in OPERATOR_WORDS or an
// operator token, so any other word, a comma, a closing parenthesis, any other token kind, or
// the end of input stops every loop.
function mayExtend(token: Token | undefined): boolean {
  if (token === undefined) return false
  if (token.kind === 'word') return OPERATOR_WORDS.has(token.upper)
  if (token.kind === 'op') return token.text !== ',' && token.text !== ')'
  return false
}

// The operator loops of every level, innermost first, continued from an operand that
// parseUnary returned. This is the order in which the nested calls finish their loops.
function climbFrom(p: ParseContext, first: Expr): ExprResult {
  let e: ExprResult = chainFrom(p, first, parseUnary, matchBitXor)
  if (e === NO_MATCH) return NO_MATCH
  e = chainFrom(p, e, parseBitXor, matchMultiplicative)
  if (e === NO_MATCH) return NO_MATCH
  e = chainFrom(p, e, parseAdditiveOperand, matchAdditive)
  if (e === NO_MATCH) return NO_MATCH
  e = chainFrom(p, e, parseAdditive, matchShift)
  if (e === NO_MATCH) return NO_MATCH
  e = chainFrom(p, e, parseShift, matchBitAnd)
  if (e === NO_MATCH) return NO_MATCH
  e = chainFrom(p, e, parseBitAnd, matchBitOr)
  if (e === NO_MATCH) return NO_MATCH
  e = comparisonFrom(p, e)
  if (e === NO_MATCH) return NO_MATCH
  e = chainFrom(p, e, parseNot, matchAnd)
  if (e === NO_MATCH) return NO_MATCH
  e = chainFrom(p, e, parseAnd, matchXor)
  if (e === NO_MATCH) return NO_MATCH
  return chainFrom(p, e, parseXor, matchOr)
}

function matchOr(token: Token | undefined): string | null {
  return isWord(token, 'OR') ? 'OR' : null
}

function matchXor(token: Token | undefined): string | null {
  return isWord(token, 'XOR') ? 'XOR' : null
}

function matchAnd(token: Token | undefined): string | null {
  if (isWord(token, 'AND')) return 'AND'
  if (isOp(token, '&&')) return '&&'
  return null
}

function matchBitOr(token: Token | undefined): string | null {
  return isOp(token, '|') ? '|' : null
}

function matchBitAnd(token: Token | undefined): string | null {
  return isOp(token, '&') ? '&' : null
}

function matchShift(token: Token | undefined): string | null {
  if (isOp(token, '<<')) return '<<'
  if (isOp(token, '>>')) return '>>'
  return null
}

function matchAdditive(token: Token | undefined): string | null {
  if (isOp(token, '+')) return '+'
  if (isOp(token, '-')) return '-'
  return null
}

function matchBitXor(token: Token | undefined): string | null {
  return isOp(token, '^') ? '^' : null
}

// Left-associative chain: operand (op operand)*. matchOp returns the operator
// text for the current token, or null when the token does not extend the chain.
function chain(p: ParseContext, parseOperand: (p: ParseContext) => ExprResult, matchOp: OperatorMatcher): ExprResult {
  const first = parseOperand(p)
  if (first === NO_MATCH) return NO_MATCH
  return chainFrom(p, first, parseOperand, matchOp)
}

// The same chain, continued from an operand that is already parsed.
function chainFrom(
  p: ParseContext,
  first: Expr,
  parseOperand: (p: ParseContext) => ExprResult,
  matchOp: OperatorMatcher,
): ExprResult {
  let left: Expr = first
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
  return chain(p, parseXor, matchOr)
}

// xor_expr: OPERATOR_XOR.
function parseXor(p: ParseContext): ExprResult {
  return chain(p, parseAnd, matchXor)
}

// and_expr: KW_AND or OPERATOR_AND (&&).
function parseAnd(p: ParseContext): ExprResult {
  return chain(p, parseNot, matchAnd)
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
  const first = parseBitOr(p)
  if (first === NO_MATCH) return NO_MATCH
  return comparisonFrom(p, first)
}

// The comparison_expr loop, continued from an operand that is already parsed.
function comparisonFrom(p: ParseContext, first: Expr): ExprResult {
  let left: Expr = first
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
  return chain(p, parseBitAnd, matchBitOr)
}

function parseBitAnd(p: ParseContext): ExprResult {
  return chain(p, parseShift, matchBitAnd)
}

function parseShift(p: ParseContext): ExprResult {
  return chain(p, parseAdditive, matchShift)
}

// additive_expr. Only the right operand may start with INTERVAL (see parseAdditiveOperand).
// A leading INTERVAL reaches parsePrimary and declines as a reserved word.
function parseAdditive(p: ParseContext): ExprResult {
  const first = parseMultiplicative(p)
  if (first === NO_MATCH) return NO_MATCH
  return chainFrom(p, first, parseAdditiveOperand, matchAdditive)
}

// Right operand of + or -. Peggy's additive_operand starts with an optional INTERVAL
// expression, which may take `^` operands, and then takes the multiplicative operators, so
// `d + INTERVAL 1 DAY * 2` groups as d + (INTERVAL 1 DAY * 2). Without INTERVAL, this is a
// plain multiplicative_expr.
function parseAdditiveOperand(p: ParseContext): ExprResult {
  if (!isWord(p.current(), 'INTERVAL')) return parseMultiplicative(p)
  const interval = parseIntervalExpr(p)
  if (interval === NO_MATCH) return NO_MATCH
  // bit_xor_interval_expr: INTERVAL expr unit (^ unary_expr_or_primary)*
  const caret = chainFrom(p, interval, parseUnary, matchBitXor)
  if (caret === NO_MATCH) return NO_MATCH
  return chainFrom(p, caret, parseBitXor, matchMultiplicative)
}

// The operator text for a multiplicative_expr token, or null.
function matchMultiplicative(token: Token | undefined): string | null {
  if (isOp(token, '*')) return '*'
  if (isOp(token, '/')) return '/'
  if (isOp(token, '%')) return '%'
  if (isOp(token, '||')) return '||'
  if (isWord(token, 'DIV')) return 'DIV'
  if (isWord(token, 'MOD')) return 'MOD'
  return null
}

// multiplicative_expr: `*`, `/`, `%`, DIV, MOD and `||`. The grammar puts `||`
// at this level, not at the OR level.
function parseMultiplicative(p: ParseContext): ExprResult {
  return chain(p, parseBitXor, matchMultiplicative)
}

function parseBitXor(p: ParseContext): ExprResult {
  return chain(p, parseUnary, matchBitXor)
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
  if (token.kind === 'lit') return parseHexOrBitLiteral(p, token)
  if (token.kind === 'qident') return parseColumnRef(p)
  if (token.kind === 'var') return parseVariable(p, token)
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

// Hex or bit literal: 0x41, X'41', 0b1010 and b'1010'. Peggy gives the node type, a null prefix and
// the digits as typed. A COLLATE suffix declines, because Peggy attaches a collate node to it.
function parseHexOrBitLiteral(p: ParseContext, token: LiteralToken): ExprResult {
  if (isWord(p.peekAt(1), 'COLLATE')) return p.fail('collate', p.peekAt(1))
  p.index += 1
  return { type: token.type, prefix: null, value: token.value } as unknown as Expr
}

// True for a variable form MySQL 8.4 rejects with a syntax error, though Peggy accepts it. A `@@`
// name with two or more members (`@@a.b.c`), a `@@` name that is an unquoted reserved word
// (`@@select`), and a bare `@@` scope word (`@@global`, `@@session`, `@@local`) all decline.
const BARE_SCOPE_WORDS: ReadonlySet<string> = new Set(['GLOBAL', 'SESSION', 'LOCAL', 'PERSIST'])

export function isRejectedSystemVariable(token: VariableToken): boolean {
  if (token.prefix !== '@@') return false
  if (token.members.length > 1) return true
  const upper = token.name.toUpperCase()
  if (token.members.length === 0 && BARE_SCOPE_WORDS.has(upper)) return true
  return RESERVED_WORDS.has(upper)
}

// A user or system variable. Peggy's var node has the name and members as typed. A COLLATE
// suffix after a variable declines, because Peggy attaches a collate node that is not in this subset.
function parseVariable(p: ParseContext, token: VariableToken): ExprResult {
  if (isWord(p.peekAt(1), 'COLLATE')) return p.fail('collate', p.peekAt(1))
  if (isRejectedSystemVariable(token)) return p.fail('system-variable-form', token)
  p.index += 1
  return { type: 'var', name: token.name, members: token.members, prefix: token.prefix }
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
  if (token.upper === 'VALUES' && p.allowValuesCall && isOp(p.peekAt(1), '(')) return parseFunction(p, token, true)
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
