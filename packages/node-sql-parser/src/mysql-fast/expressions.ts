import { QSEP, escData } from './ast'
import { NO_MATCH, assignNode, binaryNode, unaryNode, quotedOrPlain, varNode } from './ast'
import type { CollateNode, DoubleQuoteStringNode, Expr, ExprResult, NoMatch, OriginNode, StringNode } from './ast'
import type { ParseContext } from './context'
import type { DoubleQuoteToken, ParamToken } from './scanner'
import { isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { numericLiteral } from './number'
import { parseCollateSuffix } from './collate'
import { parseTableName } from './insert'
import { COMPARISON_OPS, UNARY_OPS, AGGREGATE_FUNCTIONS, STAT_AGGREGATE_FUNCTIONS, OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseFunction, parseDefaultFunction, parseUtcFunction, UTC_FUNCTIONS, parseCurrentTimeFunction, CURRENT_TIME_FUNCTIONS,parseAggregate, parseStatAggregate, parseCast, parseMatch, parseCase, parseIntervalExpr, parseJsonValue, parseTimestampDiff, parseTrim, parsePosition, parseExtract, parseConvert, parseGroupConcat, parseArgFunction, parseNotCall, parseDateTrunc, parseQualifiedCall } from './functions'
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
  if (isWord(p.current(), 'INTERVAL') && !isOp(p.peekAt(1), '(')) return parseOr(p)
  if (atIntervalLead(p)) return parseOr(p)
  const first = parseUnary(p)
  if (first === NO_MATCH) return NO_MATCH
  if (!mayExtend(p.current())) return first
  return climbFrom(p, first)
}

// Words that continue an expression at some level: the logical operators, the comparison
// predicates, and DIV and MOD.
const OPERATOR_WORDS: ReadonlySet<string> = new Set([
  'OR', 'XOR', 'AND', 'NOT', 'IS', 'BETWEEN', 'IN', 'LIKE', 'SOUNDS', 'DIV', 'MOD', 'MEMBER', 'REGEXP', 'RLIKE',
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

// `||` is OR in the default sql_mode, at the OR level (see or_expr in mysql.pegjs).
function matchOr(token: Token | undefined): string | null {
  if (isWord(token, 'OR')) return 'OR'
  if (isOp(token, '||')) return '||'
  return null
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
  // `NOT EXISTS (SELECT ...)` is a unary operator in Peggy, with the subquery as its operand.
  if (isWord(p.peekAt(1), 'EXISTS') && isOp(p.peekAt(2), '(') && isWord(p.peekAt(3), 'SELECT')) {
    p.index += 2
    const subquery = p.parseSubquery()
    if (subquery === NO_MATCH) return NO_MATCH
    if (!subqueryFollowOk(p.current())) return p.fail('exists-follow', p.current())
    return unaryNode('NOT EXISTS', { ...subquery, parentheses: true } as Expr)
  }
  // `NOT (` is a function call named NOT, a primary, so it goes through the comparison level.
  if (isOp(p.peekAt(1), '(')) return parseComparison(p)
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
// A parenthesized row constructor: an expr_list built by parseRowConstructor, marked parentheses.
function isRow(expr: Expr): boolean {
  return (expr as unknown as { type: string }).type === 'expr_list' && (expr as unknown as { parentheses?: boolean }).parentheses === true
}

function comparisonFrom(p: ParseContext, first: Expr): ExprResult {
  let left: Expr = first
  for (;;) {
    const token = p.current()
    if (token && token.kind === 'op' && COMPARISON_OPS.has(token.text)) {
      p.index += 1
      const quantified = isQuantifierWord(p.current()) && isOp(p.peekAt(1), '(')
      const right = quantified ? parseQuantified(p, token.text) : parseBitOr(p)
      if (right === NO_MATCH) return NO_MATCH
      // Row and non-row sides compare as a plain binary_expr whatever the widths are (wave 2i
      // dump: `(a, b) = (c)`, `(a, b) > c`, `(a, b) = (c, d, e)` all give the same node shape as
      // same-width rows; the old width guard rested on an unverified belief). A parenthesized
      // `( SELECT ... )` operand on the right of a row comparison is the row-subquery form
      // (select.sql#717), unchanged.
      left = binaryNode(token.text, left, right)
    } else if (isWord(token, 'IS')) {
      p.index += 1
      const negated = isWord(p.current(), 'NOT')
      if (negated) p.index += 1
      let right: Expr | NoMatch
      if (isWord(p.current(), 'UNKNOWN')) {
        right = { type: 'origin', value: 'UNKNOWN' }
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
      // `x IN (TABLE u)` — the same expr_list operand shape as the SELECT form (wave 2i).
      if (isWord(p.peekAt(1), 'TABLE')) {
        p.index += 1
        const operand = readTableStmtOperand(p)
        if (operand === NO_MATCH) return NO_MATCH
        if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
        p.index += 1
        left = binaryNode(negated ? 'NOT IN' : 'IN', left, { type: 'expr_list', value: [operand] } as unknown as Expr)
        continue
      }
      if (isWord(p.peekAt(1), 'SELECT')) {
        // The subquery operand carries its own closing parenthesis.
        const subquery = p.parseSubquery()
        if (subquery === NO_MATCH) return NO_MATCH
        const list = { type: 'expr_list', value: [subquery] } as unknown as Expr
        left = binaryNode(negated ? 'NOT IN' : 'IN', left, list)
        continue
      }
      p.index += 1
      const values = parseExprList(p)
      if (values === NO_MATCH) return NO_MATCH
      if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
      p.index += 1
      left = binaryNode(negated ? 'NOT IN' : 'IN', left, values)
    } else if (isWord(token, 'LIKE') || (isWord(token, 'NOT') && isWord(p.peekAt(1), 'LIKE'))) {
      const negated = isWord(token, 'NOT')
      p.index += negated ? 2 : 1
      const result = parseLikeRight(p, left, negated ? 'NOT LIKE' : 'LIKE')
      if (result === NO_MATCH) return NO_MATCH
      left = result
      continue
    } else if (isWord(token, 'SOUNDS') && isWord(p.peekAt(1), 'LIKE')) {
      // SOUNDS LIKE takes the same operand as LIKE. Peggy gives the operator text `SOUNDS LIKE`, and
      // NOT SOUNDS LIKE is rejected, so there is no negated form.
      p.index += 2
      const result = parseLikeRight(p, left, 'SOUNDS LIKE')
      if (result === NO_MATCH) return NO_MATCH
      left = result
      continue
    } else if (isWord(token, 'MEMBER') && isWord(p.peekAt(1), 'OF')) {
      // member_of_op_right: MEMBER OF ( expr ) becomes an expr_list holding one expression, with
      // parentheses set. A nested parenthesis or SELECT after the outer one declines.
      p.index += 2
      if (!isOp(p.current(), '(')) return p.fail('member-of', p.current())
      if (isWord(p.peekAt(1), 'SELECT') || isOp(p.peekAt(1), '(')) return p.fail('member-of', p.peekAt(1))
      p.index += 1
      const inner = p.parseExpr()
      if (inner === NO_MATCH) return NO_MATCH
      if (!isOp(p.current(), ')')) return p.fail('member-of', p.current())
      p.index += 1
      const list = { type: 'expr_list', value: [inner], parentheses: true } as unknown as Expr
      left = binaryNode('MEMBER OF', left, list)
    } else if (isWord(token, 'REGEXP') || isWord(token, 'RLIKE') ||
      (isWord(token, 'NOT') && (isWord(p.peekAt(1), 'REGEXP') || isWord(p.peekAt(1), 'RLIKE')))) {
      // regexp_op_right: [NOT] REGEXP|RLIKE [BINARY] operand. The keyword part of the operator is
      // upper case, but the baseline keeps the source casing of BINARY, so `regexp binary` gives
      // the operator `REGEXP binary`. The parts are joined by single spaces.
      const negated = isWord(token, 'NOT')
      if (negated) p.index += 1
      const keyword = p.current()
      if (keyword === undefined || keyword.kind !== 'word') return p.fail('regexp-operator', keyword ?? null)
      p.index += 1
      let operator = negated ? `NOT ${keyword.upper}` : keyword.upper
      // Peggy matches BINARY without an identifier boundary, so `binaryd` is BINARY then operand d.
      // The scanner reads that as one word, so a longer word starting with BINARY declines.
      const afterKeyword = p.current()
      if (afterKeyword?.kind === 'word' && afterKeyword.upper.startsWith('BINARY')) {
        if (afterKeyword.upper !== 'BINARY') return p.fail('regexp-binary-prefix', afterKeyword)
        operator += ` ${afterKeyword.text ?? 'BINARY'}`
        p.index += 1
      }
      const right = parseRegexpOperand(p)
      if (right === NO_MATCH) return NO_MATCH
      left = binaryNode(operator, left, right)
    } else {
      return left
    }
  }
}

// The number of tokens in a literal-looking LIKE pattern at the current position: a number, a hex or
// bit literal, TRUE, FALSE or NULL, a typed literal (`DATE 'x'`), or a sign before a number. Returns 0
// when the pattern does not start with one of these.
function likeLiteralLength(p: ParseContext): number {
  const token = p.current()
  if (token === undefined) return 0
  if (token.kind === 'number' || token.kind === 'lit') return 1
  if (token.kind === 'word') {
    if (token.upper === 'TRUE' || token.upper === 'FALSE' || token.upper === 'NULL') return 1
    const next = p.peekAt(1)
    if ((token.upper === 'DATE' || token.upper === 'TIME' || token.upper === 'TIMESTAMP') &&
      (next?.kind === 'string' || next?.kind === 'dq')) return 2
    return 0
  }
  if (token.kind === 'op' && (token.text === '+' || token.text === '-') && p.peekAt(1)?.kind === 'number') return 2
  return 0
}

// True when the current token is a `+` or `-` directly before a `0x` or `0b` literal, the signed
// form that Peggy splits into a numeric zero and an alias. `X'..'` and `b'..'` are not included.
function isSignedZeroXOrBit(p: ParseContext): boolean {
  const sign = p.current()
  if (sign === undefined || sign.kind !== 'op' || (sign.text !== '-' && sign.text !== '+')) return false
  const lit = p.peekAt(1)
  return lit !== undefined && lit.kind === 'lit' && (lit.text.startsWith('0x') || lit.text.startsWith('0b'))
}

// The right operand of LIKE or SOUNDS LIKE, after the operator words. A single-quoted or
// double-quoted pattern is parsed as a literal; a NULL pattern takes an ESCAPE clause. Adjacent
// strings, COLLATE after the pattern, and every other literal-with-tail decline. Any other
// pattern goes to parseLikeOperand. Returns the new binary node.
function parseLikeRight(p: ParseContext, left: Expr, operator: string): ExprResult {
  const pattern = p.current()
  if (!pattern) return p.fail('like-operand', pattern ?? null)
  // Peggy reads `0b01` as the number 0 with alias `b01`, so a `0b` bit literal declines here.
  if (pattern.kind === 'lit' && pattern.text.startsWith('0b')) return p.fail('like-operand', pattern)
  // Peggy reads a numeric, bit, typed or signed-number pattern as a literal before comparison_expr,
  // so a following operator, COLLATE or ESCAPE is rejected there. Decline those forms. NULL is a
  // literal too, but escape_op attaches to it (corpus expression/like_escape.sql#20-21): the
  // right node is `{ type: 'null', value: null }` with the `escape` key added beside `value`.
  const literalLength = likeLiteralLength(p)
  if (literalLength > 0) {
    const next = p.peekAt(literalLength)
    const ends = isWord(next, 'AND') || isWord(next, 'OR') || isOp(next, '||') || isWord(next, 'XOR') || isOp(next, '&&')
    if (isWord(pattern, 'NULL') && isWord(next, 'ESCAPE') && operator !== 'SOUNDS LIKE') {
      p.index += literalLength
      const escape = parseLikeEscape(p)
      if (escape === NO_MATCH) return NO_MATCH
      return binaryNode(operator, left, { type: 'null', value: null, escape } as unknown as Expr)
    }
    if (next !== undefined && !ends && (mayExtend(next) || isWord(next, 'COLLATE') || isWord(next, 'ESCAPE'))) {
      return p.fail('like-operand', next)
    }
  }
  // MySQL 8.4 rejects an arithmetic, bitwise, DIV, MOD or IN tail after a signed 0x or 0b literal in
  // LIKE and NOT LIKE (`+ 1`, `- 1`, `* 2`, `/ 2`, `DIV 2`, `MOD 2`, `| 3`, `& 1`, `^ 1`, `<< 1`,
  // `IN (1, 2)`). Those tails decline here so Peggy decides. `&&`, AND, OR, `||` and XOR end or
  // continue the operand as MySQL does, so they are not declined. SOUNDS LIKE is not declined.
  // Comparison tails (`= 1`, `IS NULL`) decline in parseLikeOperand as they did before.
  if (operator !== 'SOUNDS LIKE' && isSignedZeroXOrBit(p)) {
    const next = p.peekAt(2)
    const passes = isWord(next, 'AND') || isWord(next, 'OR') || isOp(next, '||') || isWord(next, 'XOR') || isOp(next, '&&')
    if (next !== undefined && !passes && mayExtend(next)) return p.fail('like-operand', next)
  }
  if (pattern.kind !== 'string' && pattern.kind !== 'dq') {
    const operand = parseLikeOperand(p, operator === 'SOUNDS LIKE')
    if (operand === NO_MATCH) return NO_MATCH
    return binaryNode(operator, left, operand)
  }
  const after = p.peekAt(1)
  if (after && (after.kind === 'string' || after.kind === 'dq')) {
    return p.fail('like-operand', after)
  }
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  let escape: LikeEscape | null = null
  if (isWord(p.current(), 'ESCAPE')) {
    // Peggy attaches ESCAPE to LIKE and NOT LIKE patterns of either quote kind; SOUNDS LIKE has no
    // escape clause, and a COLLATE-ed pattern declines here because the reader does not prove it.
    if (operator === 'SOUNDS LIKE' || suffix !== null) return p.fail('like-escape', p.current())
    const parsed = parseLikeEscape(p)
    if (parsed === NO_MATCH) return NO_MATCH
    escape = parsed
  }
  const right = (pattern.kind === 'string'
    ? withSuffix({ type: 'single_quote_string', value: pattern.value } as StringNode, suffix)
    : withSuffix({ type: 'double_quote_string', value: pattern.value } as DoubleQuoteStringNode, suffix)) as unknown as Expr
  if (escape !== null) (right as unknown as { escape: LikeEscape }).escape = escape
  return binaryNode(operator, left, right)
}

// The ESCAPE clause after a LIKE pattern. Peggy's escape_op takes one single-quoted or
// double-quoted string or NULL, and the node is { type: 'ESCAPE', value } with that literal. MySQL
// errors at execution time for a multi-character escape, but the grammar keeps the whole string.
// Any other value declines. So does a following token that the operator loops could extend. AND,
// OR, XOR, && and || end the clause, as they do in Peggy.
type LikeEscape = { type: 'ESCAPE', value: { type: 'single_quote_string' | 'double_quote_string', value: string } | { type: 'null', value: null } }

function parseLikeEscape(p: ParseContext): LikeEscape | NoMatch {
  const value = p.peekAt(1)
  let escapeValue: LikeEscape['value']
  if (value !== undefined && (value.kind === 'string' || value.kind === 'dq')) {
    escapeValue = {
      type: value.kind === 'string' ? 'single_quote_string' : 'double_quote_string',
      value: value.value,
    }
  } else if (value !== undefined && isWord(value, 'NULL')) {
    escapeValue = { type: 'null', value: null }
  } else {
    return p.fail('like-escape', value ?? null)
  }
  const next = p.peekAt(2)
  const ends = isWord(next, 'AND') || isWord(next, 'OR') || isOp(next, '||') || isWord(next, 'XOR') || isOp(next, '&&')
  if (next !== undefined && !ends && (next.kind === 'string' || next.kind === 'dq' || isWord(next, 'COLLATE') || mayExtend(next))) {
    return p.fail('like-escape', next)
  }
  p.index += 2
  return { type: 'ESCAPE', value: escapeValue }
}

// The right operand of LIKE when it is not a string literal: a column ref, function call, NULL or
// other expression. like_op_right takes a comparison_expr, so a leading `(` parses as the scalar
// expression path (parenthesized column, subquery or row constructor), and a following comparison
// nests into the operand. A non-parenthesized tail that the operator loops could extend declines
// after an unparenthesized operand, as Peggy's nesting would differ from this flat read.
function parseLikeOperand(p: ParseContext, sounds = false): Expr | NoMatch {
  // sounds_like_op_right takes `right:bit_or_expr` and has no escape clause, unlike like_op_right's
  // comparison_expr + escape_op. A parenthesized operand therefore does not fold a following
  // comparison (the outer comparison loop reads it: `a SOUNDS LIKE (b) <> 1` is `<>` over the
  // SOUNDS node), and a following ESCAPE is a Peggy error, so the input declines to Peggy.
  if (sounds) {
    const operand = parseBitOr(p)
    if (operand === NO_MATCH) return NO_MATCH
    if (isRow(operand)) return p.fail('like-operand', p.current())
    if (isWord(p.current(), 'ESCAPE')) return p.fail('sounds-escape', p.current())
    return operand
  }
  if (isOp(p.current(), '(')) {
    const parenthesized = parseComparison(p)
    if (parenthesized === NO_MATCH) return NO_MATCH
    return finishLikeOperand(p, parenthesized)
  }
  const operand = parseBitOr(p)
  if (operand === NO_MATCH) return NO_MATCH
  if (isRow(operand)) return p.fail('like-operand', p.current())
  return finishLikeOperand(p, operand)
}

// The ESCAPE chain after a LIKE operand. Peggy attaches ESCAPE to the operand node for these kinds
// only; a COLLATE-ed or suffixed operand declines. AND, OR, XOR, && and || end the operand.
function finishLikeOperand(p: ParseContext, operand: Expr): Expr | NoMatch {
  const next = p.current()
  if (isWord(next, 'ESCAPE')) {
    const typed = operand as unknown as { type?: string, ast?: unknown, collate?: unknown, suffix?: unknown }
    const escapable = LIKE_ESCAPE_OPERAND_TYPES.has(typed.type ?? '') || typed.ast !== undefined
    if (!escapable || (typed.collate ?? null) !== null || (typed.suffix ?? null) !== null) {
      return p.fail('like-escape', next)
    }
    const escape = parseLikeEscape(p)
    if (escape === NO_MATCH) return NO_MATCH
    return { ...operand, escape } as unknown as Expr
  }
  if (isWord(next, 'AND') || isWord(next, 'OR') || isOp(next, '||') || isWord(next, 'XOR') || isOp(next, '&&')) return operand
  if (mayExtend(next)) return p.fail('like-operand', next ?? null)
  return operand
}

// Operand node types that Peggy accepts an ESCAPE clause on, probed against Peggy and MySQL 8.4.
const LIKE_ESCAPE_OPERAND_TYPES: ReadonlySet<string> = new Set([
  'column_ref', 'unary_expr', 'var', 'function', 'cast', 'case', 'aggr_func', 'expr_list',
])

// The right operand of REGEXP and RLIKE. Peggy accepts a function call, a string, NULL or a column
// ref there. This subset takes a string, NULL or a column ref. It declines a function call, a
// number, a parenthesized operand, and a COLLATE after the operand, which Peggy rejects.
const REGEXP_OPERAND_TYPES: ReadonlySet<string> = new Set(['single_quote_string', 'double_quote_string', 'null', 'column_ref'])

function parseRegexpOperand(p: ParseContext): Expr | NoMatch {
  const token = p.current()
  if (token === undefined) return p.fail('regexp-operand', null)
  if (token.kind === 'word') {
    if (isOp(p.peekAt(1), '(')) return p.fail('regexp-operand', token)
  } else if (token.kind !== 'string' && token.kind !== 'dq' && token.kind !== 'qident') {
    return p.fail('regexp-operand', token)
  }
  const node = parsePrimary(p)
  if (node === NO_MATCH) return NO_MATCH
  const typed = node as unknown as { type: string, collate?: unknown, suffix?: unknown }
  if (!REGEXP_OPERAND_TYPES.has(typed.type)) return p.fail('regexp-operand', token)
  if ((typed.collate ?? null) !== null || (typed.suffix ?? null) !== null) return p.fail('regexp-operand', p.current())
  return node
}

// expr_list: expr (',' expr)*, as used by IN (...).
function parseExprList(p: ParseContext): Expr | NoMatch {
  const values: Expr[] = []
  for (;;) {
    // A scalar subquery as a list element has a key order the fast path does not reproduce.
    if (isOp(p.current(), '(') && isWord(p.peekAt(1), 'SELECT')) {
      return p.fail('scalar-subquery-in-list', p.current())
    }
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

// additive_expr. A leading INTERVAL term and the right operands of + and - are handled below.
export function parseAdditive(p: ParseContext): ExprResult {
  // A leading INTERVAL is the first operand of the additive_expr, as in `INTERVAL 1 DAY + NOW()`.
  // INTERVAL( is the function, so it takes the normal path.
  if (isWord(p.current(), 'INTERVAL') && !isOp(p.peekAt(1), '(')) {
    const leading = parseIntervalOperand(p)
    if (leading === NO_MATCH) return NO_MATCH
    return chainAfterLeadingInterval(p, leading)
  }
  // A unary operator run before a bare INTERVAL is the grammar's interval_lead, allowed only as
  // the additive_expr head operand (`-INTERVAL 1 DAY + NOW()`).
  if (atIntervalLead(p)) {
    const leading = parseIntervalLead(p)
    if (leading === NO_MATCH) return NO_MATCH
    return chainAfterLeadingInterval(p, leading)
  }
  const first = parseMultiplicative(p)
  if (first === NO_MATCH) return NO_MATCH
  return chainFrom(p, first, parseAdditiveOperand, matchAdditive)
}

// True when the current position starts an interval_lead: one or more unary operators, then the
// INTERVAL word (not the INTERVAL function). MySQL takes the run only as an additive head, so
// every other position declines it and this probe never matches there.
function atIntervalLead(p: ParseContext): boolean {
  let i = 0
  for (;;) {
    const token = p.peekAt(i)
    if (token && token.kind === 'op' && UNARY_OPS.has(token.text)) {
      i += 1
      continue
    }
    if (i === 0) return false
    return token !== undefined && isWord(token, 'INTERVAL') && !isOp(p.peekAt(i + 1), '(')
  }
}

// interval_lead: the unary-operator run, then the bare INTERVAL term. The operators nest as plain
// unary_expr nodes over the interval, innermost last, as the grammar's createUnaryExpr does.
function parseIntervalLead(p: ParseContext): ExprResult {
  const token = p.current()
  if (token && token.kind === 'op' && UNARY_OPS.has(token.text)) {
    p.index += 1
    const inner = parseIntervalLead(p)
    if (inner === NO_MATCH) return NO_MATCH
    return unaryNode(token.text, inner)
  }
  return parseIntervalExpr(p)
}

// The chain after a leading INTERVAL term. The operands are collected first, then checked against
// the shapes MySQL 8.4 accepts (probed on the server):
//   - a chain with a later INTERVAL operand needs at least one plain operand somewhere in it, so
//     `INTERVAL 1 DAY + INTERVAL 2 HOUR` and `... + INTERVAL 2 HOUR - INTERVAL 3 MINUTE` decline;
//   - an INTERVAL operand with a `*` or `^` tail is accepted only as the last operand.
function chainAfterLeadingInterval(p: ParseContext, leading: Expr): ExprResult {
  let left: Expr = leading
  const operands: Array<{ isInterval: boolean, tailed: boolean }> = []
  const ops: string[] = []
  for (;;) {
    const operator = matchAdditive(p.current())
    if (operator === null) break
    p.index += 1
    const isInterval = isWord(p.current(), 'INTERVAL')
    const right = isInterval ? parseAdditiveOperand(p) : parseMultiplicative(p)
    if (right === NO_MATCH) return NO_MATCH
    operands.push({ isInterval, tailed: isInterval && right.type === 'binary_expr' })
    ops.push(operator)
    left = binaryNode(operator, left, right)
  }
  // The operators up to and including the first plain operand must all be '+'. A '-' before that
  // operand declines, as MySQL rejects `INTERVAL 1 DAY - NOW() + INTERVAL 1 DAY` and
  // `INTERVAL 1 DAY + INTERVAL 1 DAY - NOW()`.
  const firstPlain = operands.findIndex((operand) => !operand.isInterval)
  if (firstPlain === -1) return p.fail('interval-operand', p.current())
  if (ops.slice(0, firstPlain + 1).some((operator) => operator !== '+')) return p.fail('interval-operand', p.current())
  const tailedIndex = operands.findIndex((operand) => operand.tailed)
  if (tailedIndex !== -1 && tailedIndex !== operands.length - 1) return p.fail('interval-operand', p.current())
  return left
}

// INTERVAL expr unit, then the ^ and multiplicative operators that Peggy's interval operand takes.
function parseIntervalOperand(p: ParseContext): ExprResult {
  const interval = parseIntervalExpr(p)
  if (interval === NO_MATCH) return NO_MATCH
  // bit_xor_interval_expr: INTERVAL expr unit (^ unary_expr_or_primary)*
  const caret = chainFrom(p, interval, parseUnary, matchBitXor)
  if (caret === NO_MATCH) return NO_MATCH
  return chainFrom(p, caret, parseBitXor, matchMultiplicative)
}

// Right operand of + or -. Peggy's additive_operand starts with an optional INTERVAL
// expression, which may take `^` operands, and then takes the multiplicative operators, so
// `d + INTERVAL 1 DAY * 2` groups as d + (INTERVAL 1 DAY * 2). Without INTERVAL, this is a
// plain multiplicative_expr.
function parseAdditiveOperand(p: ParseContext): ExprResult {
  if (!isWord(p.current(), 'INTERVAL')) return parseMultiplicative(p)
  // INTERVAL( is the INTERVAL function here. Its form after + is not verified, so it declines.
  if (isOp(p.peekAt(1), '(')) return p.fail('interval-function', p.current())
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
  if (isWord(token, 'DIV')) return 'DIV'
  if (isWord(token, 'MOD')) return 'MOD'
  return null
}

// multiplicative_expr: `*`, `/`, `%`, DIV and MOD. `||` is at the OR level.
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
      // Peggy's jsonb_expr ce takes a COLLATE suffix onto the signed number node, as it does
      // for the unsigned one (see parsePrimary's number branch).
      const suffix = parseCollateSuffix(p)
      if (suffix === NO_MATCH) return NO_MATCH
      const node = numericLiteral(token.text, next.parts)
      return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
    }
  }
  if (token && token.kind === 'op' && UNARY_OPS.has(token.text)) {
    p.index += 1
    const operand = parseUnary(p)
    if (operand === NO_MATCH) return NO_MATCH
    return unaryNode(token.text, operand)
  }
  // Unary BINARY (the string comparison prefix). Peggy nests the whole unary operand inside it,
  // so `BINARY a = b` is `(BINARY a) = b`. The operator is uppercased, even when the input is not.
  // The operand is parsed as any unary operand, so a missing operand or a reserved word that is
  // not a value declines there.
  if (token && token.kind === 'word' && token.upper === 'BINARY') {
    p.index += 1
    const operand = parseUnary(p)
    if (operand === NO_MATCH) return NO_MATCH
    return unaryNode('BINARY', operand)
  }
  const primary = parsePrimary(p)
  if (primary === NO_MATCH || arrowText(p.current()) === null) return primary
  return arrowChain(p, primary)
}

// The JSON path operators. Peggy's jsonb_expr takes them between primaries, below the unary
// operators and above every binary operator.
function arrowText(token: Token | undefined): string | null {
  if (isOp(token, '->')) return '->'
  if (isOp(token, '->>')) return '->>'
  return null
}

// primary (arrow primary)* as a left fold. Only a plain column reference (no COLLATE, no
// parentheses) may start the chain, and only a single-quoted string may follow an arrow. Adjacent
// strings and any other operand decline. A COLLATE directly after the path is literal_basic's own
// collate_expr: it attaches to the path string node as `suffix: { collate }` (corpus
// memory/memory_json_collation.sql#78), and the chain continues after it.
function arrowChain(p: ParseContext, first: Expr): ExprResult {
  const head = first as unknown as { type: string, collate: unknown, parentheses?: boolean }
  if (head.type !== 'column_ref' || head.collate !== null || head.parentheses) {
    return p.fail('arrow-operand', p.current())
  }
  let left: Expr = first
  for (;;) {
    const operator = arrowText(p.current())
    if (operator === null) return left
    const operand = p.peekAt(1)
    if (!operand || operand.kind !== 'string') return p.fail('arrow-operand', operand ?? p.current())
    const after = p.peekAt(2)
    if (after && (after.kind === 'string' || after.kind === 'dq')) {
      return p.fail('arrow-operand', after)
    }
    p.index += 2
    const path = { type: 'single_quote_string', value: operand.value } as StringNode
    let right: Expr = path
    if (isWord(p.current(), 'COLLATE')) {
      const suffix = parseCollateSuffix(p)
      if (suffix === NO_MATCH) return NO_MATCH
      right = withSuffix(path, suffix) as unknown as Expr
    }
    left = binaryNode(operator, left, right)
  }
}

function parsePrimary(p: ParseContext): ExprResult {
  const token = p.current()
  if (!token) return p.fail('unexpected-end', null)
  if (token.kind === 'number') {
    p.index += 1
    // Peggy puts a COLLATE suffix on the number node as a direct `collate` key.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    const node = numericLiteral('', token.parts)
    return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
  }
  if (token.kind === 'string') return parseStringRun(p)
  if (token.kind === 'dq') return parseDoubleQuoteRun(p, token)
  if (token.kind === 'lit') return parseHexOrBitLiteral(p, token)
  if (token.kind === 'qident') return parseColumnRef(p)
  if (token.kind === 'var') return parseVariable(p, token)
  if (token.kind === 'param') return parseParamMarker(p, token)
  if (token.kind === 'word') return parseWordPrimary(p, token)
  if (isOp(token, '(')) return parseParenthesized(p)
  return p.fail('unexpected-token', token)
}

// A bare `?` marker is a general primary, emitted as Peggy's origin node. An adjacent marker or a
// COLLATE suffix declines, so Peggy decides those forms.
function parseParamMarker(p: ParseContext, token: ParamToken): ExprResult {
  if (p.peekAt(1)?.kind === 'param') return p.fail('param', p.peekAt(1) ?? token)
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix !== null) return NO_MATCH
  return { type: 'origin', value: '?' }
}

// A double-quoted literal is a general primary. Peggy gives it type double_quote_string and keeps
// the raw text between the quotes. An adjacent double-quoted literal declines. A COLLATE suffix is
// read by parseCollateSuffix.
export function parseDoubleQuoteRun(p: ParseContext, token: DoubleQuoteToken): ExprResult {
  const next = p.peekAt(1)
  if (next && next.kind === 'dq') return p.fail('double-quote', next)
  p.index += 1
  const suffix = parseCollateSuffix(p, true)
  if (suffix === NO_MATCH) return NO_MATCH
  const second = suffix === null ? null : parseCollateSuffix(p)
  if (second === NO_MATCH) return NO_MATCH
  const node = withSuffix({ type: 'double_quote_string', value: token.value }, suffix)
  return (second === null ? node : { ...node, collate: second }) as unknown as Expr
}

// Attaches a COLLATE suffix to a literal. Without one the node gets no suffix key at all, as Peggy's
// literal node has none.
function withSuffix<T extends StringNode | DoubleQuoteStringNode>(node: T, suffix: CollateNode | null): T {
  if (suffix === null) return node
  return { ...node, suffix: { collate: suffix } }
}

// Hex or bit literal: 0x41, X'41', 0b1010 and b'1010'. Peggy gives the node type, a null prefix and
// the digits as typed. A COLLATE suffix declines, because Peggy attaches a collate node to it.
export function parseHexOrBitLiteral(p: ParseContext, token: LiteralToken): ExprResult {
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = { type: token.type, prefix: null, value: token.value }
  return (suffix === null ? node : { ...node, suffix: { collate: suffix } }) as unknown as Expr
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
  if (isRejectedSystemVariable(token)) return p.fail('system-variable-form', token)
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = varNode(token.prefix, token.name, token.members, token.varForm, token.quote)
  return (suffix === null ? node : { ...node, collate: suffix }) as unknown as Expr
}

// Adjacent single-quoted literals concatenate. A COLLATE suffix follows the run and lands in
// `suffix` (literal_basic's own ce); a second COLLATE, the jsonb_expr one, lands as a direct
// `collate` key beside it.
export function parseStringRun(p: ParseContext): ExprResult {
  let value = ''
  let current = p.current()
  while (current && current.kind === 'string') {
    value += current.value
    p.index += 1
    current = p.current()
  }
  const suffix = parseCollateSuffix(p, true)
  if (suffix === NO_MATCH) return NO_MATCH
  const second = suffix === null ? null : parseCollateSuffix(p)
  if (second === NO_MATCH) return NO_MATCH
  const node = withSuffix({ type: 'single_quote_string', value }, suffix)
  return (second === null ? node : { ...node, collate: second }) as unknown as Expr
}

const TYPED_LITERAL_WORDS: ReadonlySet<string> = new Set(['DATE', 'TIME', 'TIMESTAMP'])

// A typed literal: DATE, TIME or TIMESTAMP followed by one string or double-quoted literal. It takes
// exactly one literal token, so an adjacent string is left as the column alias, as Peggy does. A
// double-quoted literal followed by another double-quoted literal declines. A COLLATE suffix is
// attached as a direct `collate` key, which is where Peggy puts it on this node.
function parseTypedLiteral(p: ParseContext, token: WordToken): ExprResult {
  const literal = p.peekAt(1)
  if (!literal || (literal.kind !== 'string' && literal.kind !== 'dq')) return NO_MATCH
  const after = p.peekAt(2)
  if (literal.kind === 'dq' && after && after.kind === 'dq') return p.fail('double-quote', after)
  p.index += 2
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = { type: token.upper.toLowerCase(), value: literal.value }
  return (suffix === null ? node : { ...node, collate: suffix }) as unknown as Expr
}

// The charset introducers this path attaches a COLLATE suffix to. _BINARY is handled separately
// below (its prefix differs and it takes any collation); the value is the storage charset name,
// which the node shape does not use — Peggy keeps the collation as written.
const INTRODUCER_CHARSETS: ReadonlyMap<string, string> = new Map([
  ['_UTF8MB4', 'utf8mb4'], ['_UTF8MB3', 'utf8mb3'], ['_UTF8', 'utf8mb3'], ['_LATIN1', 'latin1'], ['_ASCII', 'ascii'],
])

// National string N'x' (type natural_string) and charset introducers such as _utf8mb4'x'. The
// literal must touch the word; adjacent single-quoted literals concatenate onto the introducer
// node, but an adjacent literal after N'x' or a double-quoted _binary declines. Peggy keeps the
// prefix as typed. N'x' with a COLLATE suffix declines, because MySQL rejects it with utf8mb3. An introducer
// with a COLLATE suffix keeps the suffix whatever the collation name: literal_basic attaches
// `collate_expr` unconditionally, and MySQL only rejects the pair at 1253 (the grammar parses it;
// corpus expression/collation_charset_mismatch_error.sql#5-6 pin this). _BINARY takes any COLLATE
// too; a second COLLATE lands on a direct `collate` key, as jsonb_expr attaches it. Other forms
// return null and fall through to the normal word handling.
function parseIntroducer(p: ParseContext, token: WordToken): ExprResult | null {
  const literal = p.peekAt(1)
  if (!literal || literal.pos !== token.end) return null
  const charset = INTRODUCER_CHARSETS.get(token.upper)
  const isNational = token.upper === 'N' && literal.kind === 'string'
  const isBinary = token.upper === '_BINARY' && (literal.kind === 'string' || literal.kind === 'dq')
  const isCharset = charset !== undefined && literal.kind === 'string'
  // Peggy reads `_utf8mb4"x"` as a column named _utf8mb4 with the alias x, so that form declines.
  if (charset !== undefined && literal.kind === 'dq') return p.fail('introducer', literal)
  if (!isNational && !isBinary && !isCharset) return null
  const after = p.peekAt(2)
  if (after && after.kind === 'dq') return p.fail('introducer', after)
  // Adjacent single-quoted literals after the introducer concatenate into the node (literal_string's
  // head+tail run, WP-C3b B10). N'x' and the double-quoted _binary form have no such run, so they
  // keep declining.
  if (after && after.kind === 'string' && (isNational || literal.kind === 'dq')) return p.fail('introducer', after)
  p.index += 2
  if (isNational) {
    if (isWord(p.current(), 'COLLATE')) return p.fail('introducer', p.current())
    return { type: 'natural_string', value: literal.value } as unknown as Expr
  }
  let value = literal.value
  for (;;) {
    const next = p.current()
    if (!next || next.kind !== 'string') break
    value += next.value
    p.index += 1
  }
  const suffix = parseCollateSuffix(p, true)
  if (suffix === NO_MATCH) return NO_MATCH
  const second = suffix === null ? null : parseCollateSuffix(p)
  if (second === NO_MATCH) return NO_MATCH
  // Peggy lowercases the prefix of a double-quoted _binary, and keeps the typed spelling for a
  // single-quoted literal. literal_basic's own ce holds the first COLLATE in `suffix`; a second
  // one, from jsonb_expr, lands on a direct `collate` key beside it.
  const isDouble = literal.kind === 'dq'
  const node: Record<string, unknown> = {
    type: isDouble ? 'double_quote_string' : 'single_quote_string',
    value,
    prefix: isDouble ? '_binary' : token.text,
  }
  if (suffix !== null) node.suffix = { collate: suffix }
  if (second !== null) node.collate = second
  return node as unknown as Expr
}

function parseWordPrimary(p: ParseContext, token: WordToken): ExprResult {
  const introducer = parseIntroducer(p, token)
  if (introducer !== null) return introducer
  if (token.upper === 'CAST' && isOp(p.peekAt(1), '(')) return parseCast(p)
  if (token.upper === 'MATCH' && isOp(p.peekAt(1), '(')) return parseMatch(p)
  if (token.upper === 'DEFAULT' && isOp(p.peekAt(1), '(')) return parseDefaultFunction(p, token)
  if (token.upper === 'DEFAULT') {
    // Bare DEFAULT in an expression is primary's `'DEFAULT'i !ident_part`: the origin node, with
    // at most jsonb_expr's own collate suffix as a direct key (unlike column_ref, the rule itself
    // carries no ce part). SET-list RHS (`col = DEFAULT`) and WHERE comparands reach it here.
    p.index += 1
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    const node: OriginNode = { type: 'origin', value: 'default' }
    return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
  }
  if (token.upper === 'CURRENT_USER' && !isOp(p.peekAt(1), '(')) return parseCurrentTimeFunction(p, token)
  if (UTC_FUNCTIONS.has(token.upper)) return parseUtcFunction(p, token)
  if (CURRENT_TIME_FUNCTIONS.has(token.upper)) return parseCurrentTimeFunction(p, token)
  if (TYPED_LITERAL_WORDS.has(token.upper) && (p.peekAt(1)?.kind === 'string' || p.peekAt(1)?.kind === 'dq')) {
    return parseTypedLiteral(p, token)
  }
  if (token.upper === 'VALUES' && p.allowValuesCall && isOp(p.peekAt(1), '(')) return parseFunction(p, token, true)
  if (token.upper === 'JSON_VALUE' && isOp(p.peekAt(1), '(')) return parseJsonValue(p, token)
  if ((token.upper === 'TIMESTAMPDIFF' || token.upper === 'TIMESTAMPADD') && isOp(p.peekAt(1), '(')) return parseTimestampDiff(p, token)
  if ((token.upper === 'INTERVAL' || token.upper === 'INSERT') && isOp(p.peekAt(1), '(')) return parseArgFunction(p, token)
  if (token.upper === 'NOT' && isOp(p.peekAt(1), '(')) return parseNotCall(p, token)
  if (token.upper === 'TRIM' && isOp(p.peekAt(1), '(')) return parseTrim(p)
  if (token.upper === 'POSITION' && isOp(p.peekAt(1), '(')) return parsePosition(p)
  if (token.upper === 'EXTRACT' && isOp(p.peekAt(1), '(')) return parseExtract(p)
  if (token.upper === 'CONVERT' && isOp(p.peekAt(1), '(')) return parseConvert(p)
  if (token.upper === 'GROUP_CONCAT' && isOp(p.peekAt(1), '(')) return parseGroupConcat(p)
  if (token.upper === 'DATE_TRUNC' && isOp(p.peekAt(1), '(')) return parseDateTrunc(p, token)
  if (token.upper === 'EXISTS' && isOp(p.peekAt(1), '(') && isWord(p.peekAt(2), 'SELECT')) return parseExists(p, token)
  if (QUANTIFIER_WORDS.has(token.upper) && isOp(p.peekAt(1), '(') && isWord(p.peekAt(2), 'TABLE')) {
    // quantified_table_func at the primary level: `SELECT ANY(TABLE t)`. Consume `ANY (` so the
    // reader starts at the TABLE keyword.
    p.index += 2
    const operand = readTableStmtOperand(p)
    if (operand === NO_MATCH) return NO_MATCH
    if (!isOp(p.current(), ')')) return p.fail('quantified-follow', p.current())
    p.index += 1
    // A COLLATE suffix lands on the quantified function node, as jsonb_expr attaches it.
    const quantCollate = parseCollateSuffix(p)
    if (quantCollate === NO_MATCH) return NO_MATCH
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: token.upper }] },
      args: { type: 'expr_list', value: [operand] },
      over: null,
      ...(quantCollate === null ? {} : { collate: quantCollate }),
    } as unknown as Expr
  }
  if (isOp(p.peekAt(1), '(')) {
    if (AGGREGATE_FUNCTIONS.has(token.upper)) return parseAggregate(p, token)
    if (STAT_AGGREGATE_FUNCTIONS.has(token.upper)) return parseStatAggregate(p, token)
    return parseFunction(p, token)
  }
  if (token.upper === 'CASE') return parseCase(p)
  if (token.upper === 'TRUE' || token.upper === 'FALSE') {
    p.index += 1
    // Peggy puts a COLLATE suffix on the bool node as a direct `collate` key.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    const node = { type: 'bool' as const, value: token.upper === 'TRUE' }
    return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
  }
  if (token.upper === 'NULL') {
    p.index += 1
    // Peggy puts a COLLATE suffix on the null node as a direct `collate` key (jsonb_expr's ce;
    // literal_null itself has no ce part). This is also the node `IS NULL` reads.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    return suffix === null
      ? { type: 'null', value: null }
      : ({ type: 'null', value: null, collate: suffix } as unknown as Expr)
  }
  if (RESERVED_WORDS.has(token.upper)) {
    // proc_func_name's parts are raw ident_names, so a reserved word is a legal schema qualifier
    // for a generic call: `schema.myfunc(id)` is a function node, not the reserved-word decline.
    if (isOp(p.peekAt(1), '.')) {
      const second = p.peekAt(2)
      if (second && (second.kind === 'word' || second.kind === 'qident') && isOp(p.peekAt(3), '(')) {
        const parts = [
          { text: token.text, quoted: false },
          second.kind === 'word' ? { text: second.text, quoted: false } : { text: second.value, quoted: true },
        ]
        p.index += 3
        return parseQualifiedCall(p, parts)
      }
    }
    return p.fail('reserved-word', token)
  }
  return parseColumnRef(p)
}

// A column reference: name, t.name, or d.t.name. Each part is an unquoted word or a
// backtick identifier. Words after a dot may be keywords, as in the grammar. Only
// the forms the grammar accepts with these exact shapes are returned. A trailing
// dot or a fourth part declines.
export function parseColumnRef(p: ParseContext): ExprResult {
  const first = p.current()
  // Single bare-word fast path: one name, no following dot, no following `(` (the general loop
  // declines that as a function). Skips the parts array and its per-part objects. A bare word
  // is never `*`, so quotedStarField adds nothing here, exactly as the general path finds.
  if (first && first.kind === 'word' && !RESERVED_WORDS.has(first.upper)) {
    const after = p.tokenAt(p.index + 1)
    if (!isOp(after, '.') && !isOp(after, '(')) {
      p.index += 1
      const collate = parseCollateSuffix(p, true)
      if (collate === NO_MATCH) return NO_MATCH
      const secondCollate = collate === null ? null : parseCollateSuffix(p)
      if (secondCollate === NO_MATCH) return NO_MATCH
      const column = first.text
      if (p.collectMeta) p.addColumnEntry(`select${QSEP}null${QSEP}${escData(column)}`)
      return { type: 'column_ref', table: null, column, collate: secondCollate ?? collate }
    }
  }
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
  // A two-part path directly before `(` is the grammar's generic qualified function call
  // (`mydb.f(x)`, `schema.f(x)`), tried by func_call before column_ref.
  if (parts.length === 2 && isOp(p.tokenAt(index), '(')) {
    p.index = index
    return parseQualifiedCall(p, parts)
  }
  // A qualifier is a lookup key in the grammar's alias map, which reads a plain object. An
  // Object.prototype member name there gets a prototype value, so such a qualifier declines.
  if (parts.length >= 2 && OBJECT_PROTOTYPE_NAMES.has(parts[parts.length - 2].text)) return p.fail('prototype-name', first)
  p.index = index
  // column_ref reads one COLLATE itself, and jsonb_expr reads a second one that overwrites it.
  const collate = parseCollateSuffix(p, true)
  if (collate === NO_MATCH) return NO_MATCH
  const secondCollate = collate === null ? null : parseCollateSuffix(p)
  if (secondCollate === NO_MATCH) return NO_MATCH
  const column = parts[parts.length - 1].text
  const effectiveCollate = secondCollate ?? collate
  if (parts.length === 1) {
    if (p.collectMeta) p.addColumnEntry(`select${QSEP}null${QSEP}${escData(column)}`)
    return { type: 'column_ref', table: null, column, ...quotedStarField(column), collate: effectiveCollate }
  }
  if (parts.length === 2) {
    if (!p.mergingSubquery) p.outerQualifiedEntries += 1
    if (p.collectMeta) p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}${escData(column)}`)
    return { type: 'column_ref', table: quotedOrPlain(parts[0]), column, ...quotedStarField(column), collate: effectiveCollate }
  }
  // finishColumnList reads the first part as the qualifier of a three-part entry and declines an
  // Object.prototype member there. The AST-only route keeps no entries, so it restarts here.
  if (!p.collectMeta && OBJECT_PROTOTYPE_NAMES.has(parts[0].text)) return p.fail('ast-only', first)
  if (p.collectMeta) p.addColumnEntry(`select${QSEP}${escData(parts[0].text)}${QSEP}${escData(parts[1].text)}${QSEP}${escData(column)}`)
  return { type: 'column_ref', db: quotedOrPlain(parts[0]), table: quotedOrPlain(parts[1]), column, ...quotedStarField(column), collate: effectiveCollate }
}

// Peggy sets quoted_star on a column_ref named `*` only when the name is backtick-quoted. Every
// column_ref this file builds from a word or backtick part reaches here, and an unquoted `*` cannot
// be a word, so a `*` column here always came from backticks.
function quotedStarField(column: string): { quoted_star?: true } {
  return column === '*' ? { quoted_star: true } : {}
}

// Words that may follow an EXISTS or NOT EXISTS subquery. THEN ends the WHEN condition (the CASE
// reader takes it after parseExpr), and ELSE ends a WHEN result, as the case rule reads them.
// Any other follower (a comparison, an arithmetic operator, IS, IN and so on) declines, because
// the grammar does not model how Peggy attaches it.
// The set-op words are statement terminators for the WHERE reader, so a NOT EXISTS operand ends
// cleanly at `... UNION SELECT ...` (WP-C3b B4); the set-op chain itself and the lock tail after it
// are pinned where the union reader already models them.
const SUBQUERY_FOLLOW_WORDS: ReadonlySet<string> = new Set([
  'AND', 'OR', 'XOR', 'AS', 'FROM', 'ORDER', 'GROUP', 'HAVING', 'LIMIT', 'WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'CROSS', 'THEN', 'ELSE',
  'UNION', 'MINUS', 'INTERSECT', 'EXCEPT',
])

function subqueryFollowOk(token: Token | undefined): boolean {
  if (!token) return true
  if (token.kind === 'word') return SUBQUERY_FOLLOW_WORDS.has(token.upper)
  return isOp(token, ',') || isOp(token, ')')
}

// The operator tokens that continue an expression chain at some level (the word side is
// OPERATOR_WORDS, checked by mayExtend). Token kinds outside this set — `.`, `(`, `:=`, a stray
// word — never fold over the EXISTS node, so the node keeps declining them.
const EXISTS_TAIL_OPS: ReadonlySet<string> = new Set([
  '+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '=', '!=', '<>', '<', '<=', '>', '>=', '<=>', '&&', '||',
])

function existsTailOk(token: Token | undefined): boolean {
  if (token === undefined) return true
  // `,` and `)` end the expression (a parenthesized or argument-list EXISTS) and keep working
  // through subqueryFollowOk; the explicit operator set adds the folding tails.
  // The text is read directly because `isOp`'s type predicate would exclude OperatorToken from
  // the `kind === 'op'` branch's narrowed type on its false side, collapsing it to never.
  if (token.kind === 'op') {
    const text = token.text
    return text === ',' || text === ')' || EXISTS_TAIL_OPS.has(text)
  }
  return subqueryFollowOk(token) || mayExtend(token)
}

const QUANTIFIER_WORDS: ReadonlySet<string> = new Set(['ANY', 'SOME', 'ALL'])

function isQuantifierWord(token: Token | undefined): boolean {
  return token !== undefined && token.kind === 'word' && QUANTIFIER_WORDS.has(token.upper)
}

// `TABLE name` as an expression operand (wave 2i): quantified_table_func (`ANY (TABLE t)`) and the
// IN operand `x IN (TABLE u)` both wrap the grammar's table_stmt node — the SELECT * FROM t shape
// the statement reader builds — inside `{ ast }`. The table name is the plain or dotted form
// (a variable name, like `TABLE @t`, declines here: these operands read table_ident parts only).
// The operand's table joins p.subqueryTables, so the statement's tableList leads with it, as
// Peggy's table_stmt action adds it to the global tableList at that point.
function readTableStmtOperand(p: ParseContext): { ast: Record<string, unknown> } | NoMatch {
  p.index += 1 // TABLE
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  const entry = `select::${name.db ?? 'null'}::${name.table}`
  const fast = p as unknown as { subqueryTables?: string[] }
  const list = fast.subqueryTables ?? p.dmlSubqueryTables
  if (!list.includes(entry)) list.push(entry)
  p.dmlSawSubquery = true
  const saw = p as unknown as { sawSubquery?: boolean }
  if (saw.sawSubquery !== undefined) saw.sawSubquery = true
  return {
    ast: {
      with: null,
      type: 'select',
      options: null,
      distinct: null,
      columns: [{ expr: { type: 'star', value: '*' }, as: null }],
      from: [{ db: name.db, table: name.table, as: null }],
      where: null,
      groupby: null,
      having: null,
      orderby: null,
      limit: null,
      into: { position: null },
      window: null,
      collate: null,
      locking_read: null,
    },
  }
}

// The right operand of a comparison operator when it is ANY, SOME or ALL followed by a parenthesized
// subquery. Peggy has no rule for it. It parses the keyword as a generic function call, named with the
// input spelling, whose only argument is the subquery. MySQL 8.4 rejects `<=> ALL (...)`, so that
// operator declines and Peggy decides it.
function parseQuantified(p: ParseContext, operator: string): ExprResult {
  if (operator === '<=>') return p.fail('quantified-operator', p.current())
  const keyword = p.current() as WordToken
  p.index += 1
  // quantified_table_func: ANY|SOME|ALL (TABLE t).
  if (isOp(p.current(), '(') && isWord(p.tokenAt(p.index + 1), 'TABLE')) {
    p.index += 1
    const operand = readTableStmtOperand(p)
    if (operand === NO_MATCH) return NO_MATCH
    if (!isOp(p.current(), ')')) return p.fail('quantified-follow', p.current())
    p.index += 1
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: keyword.upper }] },
      args: { type: 'expr_list', value: [operand] },
      over: null,
    } as unknown as Expr
  }
  const subquery = p.parseSubquery()
  if (subquery === NO_MATCH) return NO_MATCH
  if (!subqueryFollowOk(p.current())) return p.fail('quantified-follow', p.current())
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: keyword.text }] },
    args: { type: 'expr_list', value: [subquery] },
    over: null,
  } as unknown as Expr
}

// EXISTS (SELECT ...). The subquery node has no parentheses key, as in Peggy's function node. The
// function node has the same shape as a plain function call: name, args and over. A bare EXISTS
// reaches Peggy through the generic func_call, so an operator tail folds normally over the node
// (`EXISTS (SELECT 1) + 1`, corpus select/subquery.sql#45); the foldable set is mayExtend. NOT
// EXISTS instead reaches it through exists_expr, where no tail is possible (Peggy errors), so
// parseNot keeps the plain subqueryFollowOk guard.
function parseExists(p: ParseContext, token: WordToken): ExprResult {
  p.index += 1
  const subquery = p.parseSubquery()
  if (subquery === NO_MATCH) return NO_MATCH
  if (!existsTailOk(p.current())) return p.fail('exists-follow', p.current())
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: token.text }] },
    args: { type: 'expr_list', value: [subquery] },
    over: null,
  } as unknown as Expr
}

// Parenthesized expression. The grammar sets parentheses on the inner node. A parenthesized
// SELECT is a scalar subquery, which keeps parentheses on its node. The one-column rule for a
// subquery in the projection list lives in parseItem (binary_column_expr's check); a subquery in
// any other expression position may project any number of columns, as Peggy's output shows.
function parseParenthesized(p: ParseContext): ExprResult {
  if (isWord(p.peekAt(1), 'SELECT')) {
    const subquery = p.parseSubquery()
    if (subquery === NO_MATCH) return NO_MATCH
    subquery.parentheses = true
    // Peggy puts a COLLATE suffix on the subquery node as a direct `collate` key.
    const collate = parseCollateSuffix(p)
    if (collate === NO_MATCH) return NO_MATCH
    return collate === null ? subquery : ({ ...subquery, collate } as unknown as Expr)
  }
  // `(@var := expr)` is the assign primary, tried before the generic list rule, as in Peggy's
  // `primary`. The target must be a var_decl (a sigil variable); a bare name does not qualify here.
  const head = p.peekAt(1)
  if (head?.kind === 'var' && isOp(p.peekAt(2), ':=')) {
    if (isRejectedSystemVariable(head)) return p.fail('system-variable-form', head)
    p.index += 3
    const right = p.parseExpr()
    if (right === NO_MATCH) return NO_MATCH
    if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
    p.index += 1
    const left = varNode(head.prefix, head.name, head.members, head.varForm, head.quote)
    return assignNode(left, ':=', right, true)
  }
  p.index += 1
  const inner = p.parseExpr()
  if (inner === NO_MATCH) return NO_MATCH
  if (isOp(p.current(), ',')) return parseRowConstructor(p, inner)
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  inner.parentheses = true
  // jsonb_expr attaches a COLLATE to the parenthesized operand itself, overwriting any collate the
  // inner node carries (`(name COLLATE a) COLLATE b` keeps the second name).
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  if (suffix !== null) (inner as { collate?: unknown }).collate = suffix
  return inner
}

// A row constructor (a, b, ...) with two or more elements. Peggy gives expr_list with parentheses
// true. The first element is already parsed, and the current token is the comma.
function parseRowConstructor(p: ParseContext, first: Expr): ExprResult {
  const value: Expr[] = [first]
  while (isOp(p.current(), ',')) {
    p.index += 1
    const next = p.parseExpr()
    if (next === NO_MATCH) return NO_MATCH
    value.push(next)
  }
  if (!isOp(p.current(), ')')) return p.fail('unexpected-token', p.current())
  p.index += 1
  return { type: 'expr_list', value, parentheses: true } as unknown as Expr
}
