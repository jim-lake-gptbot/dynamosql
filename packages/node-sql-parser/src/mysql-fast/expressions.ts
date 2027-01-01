import { QSEP, escData } from './ast'
import { NO_MATCH, assignNode, binaryNode, unaryNode, quotedOrPlain, varNode } from './ast'
import type { CollateNode, DoubleQuoteStringNode, Expr, ExprResult, NoMatch, OriginNode, StringNode } from './ast'
import type { ParseContext } from './context'
import type { DoubleQuoteToken } from './scanner'
import RESERVED_WORDS from './reserved-words'
import {
  CODE_COUNT, CODE_IS_OP, CODE_IS_WORD, CODE_UPPER, C_FIRST_KEYWORD, OP_CODE,
  C_ALL, C_AND, C_AND2, C_AMP, C_ARROW, C_ARROW2, C_ASSIGN, C_BETWEEN, C_BINARY, C_BIT, C_CARET, C_CASE, C_CAST, C_COLLATE,
  C_COMMA, C_CONVERT, C_CURRENT_USER, C_DATE, C_DATE_TRUNC, C_DASH, C_DEFAULT, C_DIV, C_DOT, C_DQ, C_EOF, C_ESCAPE,
  C_EXISTS, C_EXTRACT, C_FAIL, C_FALSE, C_GROUP_CONCAT, C_HEX, C_IN, C_INSERT, C_INTERVAL, C_IS, C_JSON_VALUE, C_LIKE,
  C_LP, C_MATCH, C_MEMBER, C_MOD, C_N, C_NOT, C_NULL, C_NUM, C_OF, C_OR, C_OR2, C_PARAM, C_PERCENT, C_PIPE, C_PLUS,
  C_POSITION, C_QIDENT, C_REGEXP, C_RLIKE, C_RP, C_SELECT, C_SHL, C_SHR, C_SLASH, C_STAR, C_STR, C_TABLE, C_TIME,
  C_TIMESTAMP, C_TIMESTAMPADD, C_TIMESTAMPDIFF, C_TRUE, C_VALUES, C_VAR, C_WORD, C_XOR,
} from './codes'
import { COMPARISON_OPS, UNARY_OPS, AGGREGATE_FUNCTIONS, STAT_AGGREGATE_FUNCTIONS, OBJECT_PROTOTYPE_NAMES } from './constants'
import { numericLiteral } from './number'
import { parseCollateSuffix } from './collate'
import { parseTableName } from './insert'
import { parseFunction, parseDefaultFunction, parseUtcFunction, UTC_FUNCTIONS, parseCurrentTimeFunction, CURRENT_TIME_FUNCTIONS, parseAggregate, parseStatAggregate, parseCast, parseMatch, parseCase, parseIntervalExpr, parseJsonValue, parseTimestampDiff, parseTrim, parsePosition, parseExtract, parseConvert, parseGroupConcat, parseArgFunction, parseNotCall, parseDateTrunc, parseQualifiedCall } from './functions'
import type { VariableToken, LiteralToken } from './scanner'

// — v2 stream reads for this ported module (bench-results/design/token-stream-v1.md §Grammar
// consumption). Predicate reads go to codeAt + the code tables below; payload reads go to the
// lazy upperAt/textAt/valueAt/partsAt/varAt accessors; decline diagnostics go to p.failAt.

// code → dedicated word upper spelling, built from the generated table (reverse of CODE_UPPER).
const WORD_CODE = new Map<string, number>()
for (let c = C_FIRST_KEYWORD; c < CODE_COUNT; c += 1) {
  if (CODE_IS_WORD[c] === 1) WORD_CODE.set(CODE_UPPER[c] as string, c)
}

// Tables built from the ORIGINAL text sets so membership stays exactly as before: an op text has
// one dedicated code (OP_CODE), a word spelling has one dedicated code (WORD_CODE). A set member
// with no dedicated code (codebook overflow) keeps its upper compare as the documented C_WORD
// fallback at the site that uses the table.
const tableForUppers = (uppers: Iterable<string>): Uint8Array => {
  const table = new Uint8Array(CODE_COUNT)
  for (const u of uppers) { const c = WORD_CODE.get(u); if (c !== undefined) table[c] = 1 }
  return table
}
const tableForOps = (texts: Iterable<string>): Uint8Array => {
  const table = new Uint8Array(CODE_COUNT)
  for (const t of texts) table[OP_CODE[t]] = 1
  return table
}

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
  const code = p.code()
  if (code === C_NOT) return parseOr(p)
  if (code === C_INTERVAL && p.peekCode(1) !== C_LP) return parseOr(p)
  if (atIntervalLead(p, code)) return parseOr(p)
  // B (survey-B §4): the head code read above is still the code at p.index here (nothing consumed),
  // so it threads down the operand spine instead of being re-read at each level (R1).
  const first = parseUnary(p, code)
  if (first === NO_MATCH) return NO_MATCH
  // B R2: ONE read of the post-operand continuation ordinal feeds both the mayExtendAt table test
  // and the first climbLoop iteration, which used to read the same ordinal twice.
  const cont = p.code()
  if (!mayExtendAt(p, p.index, cont)) return first
  return climbLoop(p, first, 1, 11, cont)
}

// Words that continue an expression at some level: the logical operators, the comparison
// predicates, and DIV and MOD.
const OPERATOR_WORDS: ReadonlySet<string> = new Set([
  'OR', 'XOR', 'AND', 'NOT', 'IS', 'BETWEEN', 'IN', 'LIKE', 'SOUNDS', 'DIV', 'MOD', 'MEMBER', 'REGEXP', 'RLIKE',
])
// 13 of the 14 members carry dedicated codes; SOUNDS is codebook overflow (C_WORD upper compare).
const EXTENDS_WORD: Uint8Array = tableForUppers(OPERATOR_WORDS)
// All COMPARISON_OPS texts are dedicated operator codes (pure table test).
const COMPARISON_CODES: Uint8Array = tableForOps(COMPARISON_OPS)

// False when no level's operator loop can take this token, so the operand is the whole
// expression. Every operator test in the levels below is a word in OPERATOR_WORDS or an
// operator token, so any other word, a comma, a closing parenthesis, any other token kind, or
// the end of input stops every loop. (The old `mayExtend(token)` over the stream: C_EOF/C_FAIL
// are neither word nor op codes, so the old `token === undefined` branch is reproduced with a
// false result.)
function mayExtendAt(p: ParseContext, index: number, code = index === p.index ? p.code() : p.stream.codeAt(index)): boolean {
  if (CODE_IS_WORD[code] === 1) return EXTENDS_WORD[code] === 1 || (code === C_WORD && p.stream.upperAt(index) === 'SOUNDS')
  if (CODE_IS_OP[code] === 1) return code !== C_COMMA && code !== C_RP
  return false
}

// §3.3(b) Code-indexed precedence levels (1..10, comparison = 4), mirroring the old chainFrom
// ladder: a code appears at exactly one level, the same level whose matchX matcher accepted it.
// The unified loop below reads the head code once per position change and consults this table,
// instead of every level head re-reading it through ten nested chainFrom loops.
const BIN_LEVEL: Uint8Array = new Uint8Array(CODE_COUNT)
BIN_LEVEL[C_OR] = 1
BIN_LEVEL[C_OR2] = 1
BIN_LEVEL[C_XOR] = 2
BIN_LEVEL[C_AND] = 3
BIN_LEVEL[C_AND2] = 3
for (let c = 0; c < CODE_COUNT; c += 1) if (COMPARISON_CODES[c] === 1) BIN_LEVEL[c] = 4
BIN_LEVEL[C_IS] = 4
BIN_LEVEL[C_BETWEEN] = 4
BIN_LEVEL[C_IN] = 4
BIN_LEVEL[C_LIKE] = 4
BIN_LEVEL[C_MEMBER] = 4
BIN_LEVEL[C_REGEXP] = 4
BIN_LEVEL[C_RLIKE] = 4
// C_NOT belongs to the comparison level only when a BETWEEN/IN/LIKE/REGEXP/RLIKE follows it;
// otherwise the level-4 chain falls through without consuming (old comparisonFrom behavior).
BIN_LEVEL[C_NOT] = 4
BIN_LEVEL[C_PIPE] = 5
BIN_LEVEL[C_AMP] = 6
BIN_LEVEL[C_SHL] = 7
BIN_LEVEL[C_SHR] = 7
BIN_LEVEL[C_PLUS] = 8
BIN_LEVEL[C_DASH] = 8
BIN_LEVEL[C_STAR] = 9
BIN_LEVEL[C_SLASH] = 9
BIN_LEVEL[C_PERCENT] = 9
BIN_LEVEL[C_DIV] = 9
BIN_LEVEL[C_MOD] = 9
BIN_LEVEL[C_CARET] = 10

// The right operand of a level-L operator: the next-inner level's chain entry, exactly the
// operand function the old chainFrom call for that level passed.
function rhsHead(p: ParseContext, level: number): ExprResult {
  switch (level) {
    case 1: return parseXor(p)
    case 2: return parseAnd(p)
    case 3: return parseNot(p)
    case 5: return parseBitAnd(p)
    case 6: return parseShift(p)
    case 7: return parseAdditive(p)
    case 8: return parseAdditiveOperand(p)
    case 9: return parseBitXor(p)
    default: return parseUnary(p) // level 10
  }
}

// The whole precedence chain from an already-parsed operand, in one loop. The old form (climbFrom
// running ten chainFrom loops plus the comparisonFrom form chain) is equivalent to this: each
// level's chain is a loop over its own operators whose right operand is the next-inner level's
// chain, so the head only ever meets levels ≥ minLevel, and the table lookup replaces the per-level
// matcher. Operator text is CODE_UPPER[code] — the fixed string every old matchX returned for
// these dedicated codes. Short-circuit order: the head reads p.code() (the old first level head's
// read), and the SOUNDS/NOT overflow peeks happen exactly where the old comparisonFrom chain ran
// them (SOUNDS: upper before peek; NOT: BETWEEN, IN, LIKE, then REGEXP/RLIKE peeks).
// B R2: headCode is the code at p.index as of entry, valid ONLY while p.index does not move. Every
// consuming path re-reads it at the loop top before the next test; a caller passes it only when its
// own last read was at the current ordinal (parseExpression's `cont`).
function climbLoop(p: ParseContext, left: Expr, minLevel: number, startCap = 11, headCode = p.code()): ExprResult {
  const stream = p.stream
  // M3 (difftest b44/b45/b73/b79/replay-t22): the old climbFrom ran each level's chainFrom loop
  // EXACTLY ONCE in strict order 10→1, so after a level L operator was folded, any tighter-level
  // operator could only appear INSIDE an operand (rhsHead parses those) — never as the loop's next
  // token; such a token was left over for the caller to decline (`a > '' LIKE '' + 1` is a Peggy
  // error, not `((a > '') LIKE '') + 1`). The unified loop must enforce the same strict descent:
  // after consuming level L only levels ≤ L may follow. Tighter nesting restarts a fresh descent
  // per nested call (its own cap), exactly like the nested ladder functions did.
  // M3b (difftest b45): the starting cap must also respect the first operand's descent. A chain()
  // wrapper's first operand (parseOperand) already ran every tighter level's loop, exactly like
  // the old per-level chainFrom loops that matched only matchX, so the wrapper loop may only fold
  // its own level: its cap starts at minLevel (chain() passes it). Only the flat descent from
  // parseExpression, whose first operand is a bare parseUnary primary, may open at any level
  // (cap 11). Without the wrapper start cap, `NOT x MEMBER OF (1) DIV 2` folded `DIV` over the
  // NOT node (the old ladder declined at `DIV` with a trailing token).
  let cap = startCap
  let code = headCode
  let first = true
  for (;;) {
    // The threaded head code covers only the entry ordinal; after any consumed operator the loop
    // re-reads (every `continue` path below moved p.index).
    if (first) first = false
    else code = p.code()
    let level = BIN_LEVEL[code]
    if (level === 0) {
      // SOUNDS is codebook overflow; only the comparison level continues on it. Read order matches
      // the old `code === C_WORD && upperAt === 'SOUNDS' && peekCode(1) === C_LIKE` test.
      if (minLevel <= 4 && code === C_WORD && stream.upperAt(p.index) === 'SOUNDS' && p.peekCode(1) === C_LIKE) level = 4
      else return left
    }
    if (level < minLevel) return left
    if (level > cap) return left
    cap = level
    if (level === 4) {
      // — the comparison level, the old comparisonFrom loop body over one head token —
      if (COMPARISON_CODES[code] === 1) {
        const opText = CODE_UPPER[code] as string
        p.index += 1
        const quantified = isQuantifierWordAt(p, p.index) && p.peekCode(1) === C_LP
        const right = quantified ? parseQuantified(p, opText) : parseBitOr(p)
        if (right === NO_MATCH) return NO_MATCH
        // Row and non-row sides compare as a plain binary_expr whatever the widths are (wave 2i
        // dump: `(a, b) = (c)`, `(a, b) > c`, `(a, b) = (c, d, e)` all give the same node shape as
        // same-width rows; the old width guard rested on an unverified belief). A parenthesized
        // `( SELECT ... )` operand on the right of a row comparison is the row-subquery form
        // (select.sql#717), unchanged.
        left = binaryNode(opText, left, right)
        continue
      }
      if (code === C_IS) {
        p.index += 1
        const negated = p.code() === C_NOT
        if (negated) p.index += 1
        let right: Expr | NoMatch
        // UNKNOWN is codebook overflow (no dedicated code): one upper compare on a C_WORD ordinal.
        if (p.code() === C_WORD && stream.upperAt(p.index) === 'UNKNOWN') {
          right = { type: 'origin', value: 'UNKNOWN' }
          p.index += 1
        } else {
          right = parseBitOr(p)
        }
        if (right === NO_MATCH) return NO_MATCH
        left = binaryNode(negated ? 'IS NOT' : 'IS', left, right)
        continue
      }
      if (code === C_BETWEEN || (code === C_NOT && p.peekCode(1) === C_BETWEEN)) {
        const negated = code === C_NOT
        p.index += negated ? 2 : 1
        const begin = parseBitOr(p)
        if (begin === NO_MATCH) return NO_MATCH
        if (p.code() !== C_AND) return p.failAt('between', p.index)
        p.index += 1
        const end = parseBitOr(p)
        if (end === NO_MATCH) return NO_MATCH
        const range = { type: 'expr_list', value: [begin, end] } as unknown as Expr
        left = binaryNode(negated ? 'NOT BETWEEN' : 'BETWEEN', left, range)
        continue
      }
      if (code === C_IN || (code === C_NOT && p.peekCode(1) === C_IN)) {
        const negated = code === C_NOT
        p.index += negated ? 2 : 1
        if (p.code() !== C_LP) return p.failAt('in-list', p.index)
        // `x IN (TABLE u)` — the same expr_list operand shape as the SELECT form (wave 2i).
        if (p.peekCode(1) === C_TABLE) {
          p.index += 1
          const operand = readTableStmtOperand(p)
          if (operand === NO_MATCH) return NO_MATCH
          if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
          p.index += 1
          left = binaryNode(negated ? 'NOT IN' : 'IN', left, { type: 'expr_list', value: [operand] } as unknown as Expr)
          continue
        }
        if (p.peekCode(1) === C_SELECT) {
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
        if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
        p.index += 1
        left = binaryNode(negated ? 'NOT IN' : 'IN', left, values)
        continue
      }
      if (code === C_LIKE || (code === C_NOT && p.peekCode(1) === C_LIKE)) {
        const negated = code === C_NOT
        p.index += negated ? 2 : 1
        const result = parseLikeRight(p, left, negated ? 'NOT LIKE' : 'LIKE')
        if (result === NO_MATCH) return NO_MATCH
        left = result
        continue
      }
      if (code === C_WORD && stream.upperAt(p.index) === 'SOUNDS' && p.peekCode(1) === C_LIKE) {
        // SOUNDS LIKE takes the same operand as LIKE. Peggy gives the operator text `SOUNDS LIKE`, and
        // NOT SOUNDS LIKE is rejected, so there is no negated form.
        p.index += 2
        const result = parseLikeRight(p, left, 'SOUNDS LIKE')
        if (result === NO_MATCH) return NO_MATCH
        left = result
        continue
      }
      if (code === C_MEMBER && p.peekCode(1) === C_OF) {
        // member_of_op_right: MEMBER OF ( expr ) becomes an expr_list holding one expression, with
        // parentheses set. A nested parenthesis or SELECT after the outer one declines.
        p.index += 2
        if (p.code() !== C_LP) return p.failAt('member-of', p.index)
        if (p.peekCode(1) === C_SELECT || p.peekCode(1) === C_LP) return p.failAt('member-of', p.index + 1)
        p.index += 1
        const inner = p.parseExpr()
        if (inner === NO_MATCH) return NO_MATCH
        if (p.code() !== C_RP) return p.failAt('member-of', p.index)
        p.index += 1
        const list = { type: 'expr_list', value: [inner], parentheses: true } as unknown as Expr
        left = binaryNode('MEMBER OF', left, list)
        continue
      }
      if (code === C_REGEXP || code === C_RLIKE ||
        (code === C_NOT && (p.peekCode(1) === C_REGEXP || p.peekCode(1) === C_RLIKE))) {
        // regexp_op_right: [NOT] REGEXP|RLIKE [BINARY] operand. The keyword part of the operator is
        // upper case, but the baseline keeps the source casing of BINARY, so `regexp binary` gives
        // the operator `REGEXP binary`. The parts are joined by single spaces.
        const negated = code === C_NOT
        if (negated) p.index += 1
        const keywordCode = p.code()
        if (CODE_IS_WORD[keywordCode] !== 1) return p.failAt('regexp-operator', p.index)
        p.index += 1
        let operator = negated ? `NOT ${CODE_UPPER[keywordCode]}` : CODE_UPPER[keywordCode] as string
        // Peggy matches BINARY without an identifier boundary, so `binaryd` is BINARY then operand d.
        // The scanner reads that as one word, so a longer word starting with BINARY declines. Only
        // the dedicated C_BINARY code can be the exact word; a generic prefix word declines.
        const akIndex = p.index
        const akCode = p.code()
        if (akCode === C_BINARY) {
          operator += ` ${stream.textAt(akIndex)}`
          p.index += 1
        } else if (akCode === C_WORD && stream.upperAt(akIndex).startsWith('BINARY')) {
          return p.failAt('regexp-binary-prefix', akIndex)
        }
        const right = parseRegexpOperand(p)
        if (right === NO_MATCH) return NO_MATCH
        left = binaryNode(operator, left, right)
        continue
      }
      return left
    }
    p.index += 1
    const right = rhsHead(p, level)
    if (right === NO_MATCH) return NO_MATCH
    left = binaryNode(CODE_UPPER[code] as string, left, right)
  }
}

// `||` is OR in the default sql_mode, at the OR level (see or_expr in mysql.pegjs). §3.3(b): the
// per-level matchX matchers are gone — BIN_LEVEL is their table form, and every operator text the
// old matchers returned equals CODE_UPPER[code] for these dedicated codes.
//
// A level-L chain: operand (op operand)*, folded by the unified loop from minLevel L. The operand
// came from the next-inner wrapper, whose loop already ran every level ≥ minLevel+1 exactly like
// the old chainFrom ladder did, so this loop can only ever fold its own level: startCap = minLevel
// (M3b). The old chain ran matchX, which matched only level-L operators.
function chain(p: ParseContext, parseOperand: (p: ParseContext) => ExprResult, minLevel: number): ExprResult {
  const first = parseOperand(p)
  if (first === NO_MATCH) return NO_MATCH
  return climbLoop(p, first, minLevel, minLevel)
}

// or_expr: KW_OR.
function parseOr(p: ParseContext): ExprResult {
  return chain(p, parseXor, 1)
}

// xor_expr: OPERATOR_XOR.
function parseXor(p: ParseContext): ExprResult {
  return chain(p, parseAnd, 2)
}

// and_expr: KW_AND or OPERATOR_AND (&&).
function parseAnd(p: ParseContext): ExprResult {
  return chain(p, parseNot, 3)
}

// not_expr: KW_NOT not_expr, otherwise comparison_expr.
function parseNot(p: ParseContext): ExprResult {
  if (p.code() !== C_NOT) return parseComparison(p)
  // `NOT EXISTS (SELECT ...)` is a unary operator in Peggy, with the subquery as its operand.
  if (p.peekCode(1) === C_EXISTS && p.peekCode(2) === C_LP && p.peekCode(3) === C_SELECT) {
    p.index += 2
    const subquery = p.parseSubquery()
    if (subquery === NO_MATCH) return NO_MATCH
    if (!subqueryFollowOkAt(p, p.index)) return p.failAt('exists-follow', p.index)
    return unaryNode('NOT EXISTS', { ...subquery, parentheses: true } as Expr)
  }
  // `NOT (` is a function call named NOT, a primary, so it goes through the comparison level.
  if (p.peekCode(1) === C_LP) return parseComparison(p)
  // `NOT .5e1` is a column reference (table NOT, column 5e1) in Peggy.
  if (p.peekCode(1) === C_NUM) {
    const parts = p.stream.partsAt(p.index + 1)
    if (parts.intDigits === '' && parts.exp) return p.failAt('column-reference', p.index + 1)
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
  return chain(p, parseBitOr, 4)
}

// A parenthesized row constructor: an expr_list built by parseRowConstructor, marked parentheses.
function isRow(expr: Expr): boolean {
  return (expr as unknown as { type: string }).type === 'expr_list' && (expr as unknown as { parentheses?: boolean }).parentheses === true
}

// The number of tokens in a literal-looking LIKE pattern at the current position: a number, a hex or
// bit literal, TRUE, FALSE or NULL, a typed literal (`DATE 'x'`), or a sign before a number. Returns 0
// when the pattern does not start with one of these.
function likeLiteralLength(p: ParseContext): number {
  const stream = p.stream
  const code = p.code()
  if (code === C_NUM || code === C_HEX || code === C_BIT) return 1
  if (CODE_IS_WORD[code] === 1) {
    if (code === C_TRUE || code === C_FALSE || code === C_NULL) return 1
    if ((code === C_DATE || code === C_TIME || code === C_TIMESTAMP) &&
      (stream.codeAt(p.index + 1) === C_STR || stream.codeAt(p.index + 1) === C_DQ)) return 2
    return 0
  }
  if ((code === C_PLUS || code === C_DASH) && stream.codeAt(p.index + 1) === C_NUM) return 2
  return 0
}

// True when the current token is a `+` or `-` directly before a `0x` or `0b` literal, the signed
// form that Peggy splits into a numeric zero and an alias. `X'..'` and `b'..'` are not included.
function isSignedZeroXOrBit(p: ParseContext): boolean {
  const stream = p.stream
  const code = p.code()
  if (code !== C_DASH && code !== C_PLUS) return false
  const litIndex = p.index + 1
  const litCode = stream.codeAt(litIndex)
  return (litCode === C_HEX || litCode === C_BIT) &&
    (stream.textAt(litIndex).startsWith('0x') || stream.textAt(litIndex).startsWith('0b'))
}

// The right operand of LIKE or SOUNDS LIKE, after the operator words. A single-quoted or
// double-quoted pattern is parsed as a literal; a NULL pattern takes an ESCAPE clause. Adjacent
// strings, COLLATE after the pattern, and every other literal-with-tail decline. Any other
// pattern goes to parseLikeOperand. Returns the new binary node.
function parseLikeRight(p: ParseContext, left: Expr, operator: string): ExprResult {
  const stream = p.stream
  const patternIndex = p.index
  const patternCode = p.code()
  if (patternCode === C_EOF || patternCode === C_FAIL) return p.fail('like-operand', null)
  // Peggy reads `0b01` as the number 0 with alias `b01`, so a `0b` bit literal declines here.
  if ((patternCode === C_HEX || patternCode === C_BIT) && stream.textAt(patternIndex).startsWith('0b')) return p.failAt('like-operand', patternIndex)
  // Peggy reads a numeric, bit, typed or signed-number pattern as a literal before comparison_expr,
  // so a following operator, COLLATE or ESCAPE is rejected there. Decline those forms. NULL is a
  // literal too, but escape_op attaches to it (corpus expression/like_escape.sql#20-21): the
  // right node is `{ type: 'null', value: null }` with the `escape` key added beside `value`.
  const literalLength = likeLiteralLength(p)
  if (literalLength > 0) {
    const nextIndex = patternIndex + literalLength
    const nextCode = stream.codeAt(nextIndex)
    const ends = nextCode === C_AND || nextCode === C_OR || nextCode === C_OR2 || nextCode === C_XOR || nextCode === C_AND2
    if (patternCode === C_NULL && nextCode === C_ESCAPE && operator !== 'SOUNDS LIKE') {
      p.index += literalLength
      const escape = parseLikeEscape(p)
      if (escape === NO_MATCH) return NO_MATCH
      return binaryNode(operator, left, { type: 'null', value: null, escape } as unknown as Expr)
    }
    if (nextCode !== C_EOF && nextCode !== C_FAIL && !ends &&
      (mayExtendAt(p, nextIndex, nextCode) || nextCode === C_COLLATE || nextCode === C_ESCAPE)) {
      return p.failAt('like-operand', nextIndex)
    }
  }
  // MySQL 8.4 rejects an arithmetic, bitwise, DIV, MOD or IN tail after a signed 0x or 0b literal in
  // LIKE and NOT LIKE (`+ 1`, `- 1`, `* 2`, `/ 2`, `DIV 2`, `MOD 2`, `| 3`, `& 1`, `^ 1`, `<< 1`,
  // `IN (1, 2)`). Those tails decline here so Peggy decides. `&&`, AND, OR, `||` and XOR end or
  // continue the operand as MySQL does, so they are not declined. SOUNDS LIKE is not declined.
  // Comparison tails (`= 1`, `IS NULL`) decline in parseLikeOperand as they did before.
  if (operator !== 'SOUNDS LIKE' && isSignedZeroXOrBit(p)) {
    const nextIndex = p.index + 2
    const nextCode = stream.codeAt(nextIndex)
    const passes = nextCode === C_AND || nextCode === C_OR || nextCode === C_OR2 || nextCode === C_XOR || nextCode === C_AND2
    if (nextCode !== C_EOF && nextCode !== C_FAIL && !passes && mayExtendAt(p, nextIndex, nextCode)) return p.failAt('like-operand', nextIndex)
  }
  if (patternCode !== C_STR && patternCode !== C_DQ) {
    const operand = parseLikeOperand(p, operator === 'SOUNDS LIKE')
    if (operand === NO_MATCH) return NO_MATCH
    return binaryNode(operator, left, operand)
  }
  const afterCode = stream.codeAt(patternIndex + 1)
  if (afterCode === C_STR || afterCode === C_DQ) {
    return p.failAt('like-operand', patternIndex + 1)
  }
  const patternValue = stream.valueAt(patternIndex)
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  let escape: LikeEscape | null = null
  if (p.code() === C_ESCAPE) {
    // Peggy attaches ESCAPE to LIKE and NOT LIKE patterns of either quote kind; SOUNDS LIKE has no
    // escape clause, and a COLLATE-ed pattern declines here because the reader does not prove it.
    if (operator === 'SOUNDS LIKE' || suffix !== null) return p.failAt('like-escape', p.index)
    const parsed = parseLikeEscape(p)
    if (parsed === NO_MATCH) return NO_MATCH
    escape = parsed
  }
  const right = (patternCode === C_STR
    ? withSuffix({ type: 'single_quote_string', value: patternValue } as StringNode, suffix)
    : withSuffix({ type: 'double_quote_string', value: patternValue } as DoubleQuoteStringNode, suffix)) as unknown as Expr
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
  const stream = p.stream
  const valueIndex = p.index + 1
  const valueCode = stream.codeAt(valueIndex)
  let escapeValue: LikeEscape['value']
  if (valueCode === C_STR || valueCode === C_DQ) {
    escapeValue = {
      type: valueCode === C_STR ? 'single_quote_string' : 'double_quote_string',
      value: stream.valueAt(valueIndex),
    }
  } else if (valueCode === C_NULL) {
    escapeValue = { type: 'null', value: null }
  } else {
    return p.failAt('like-escape', valueIndex)
  }
  const nextIndex = p.index + 2
  const nextCode = stream.codeAt(nextIndex)
  const ends = nextCode === C_AND || nextCode === C_OR || nextCode === C_OR2 || nextCode === C_XOR || nextCode === C_AND2
  if (nextCode !== C_EOF && nextCode !== C_FAIL && !ends &&
    (nextCode === C_STR || nextCode === C_DQ || nextCode === C_COLLATE || mayExtendAt(p, nextIndex, nextCode))) {
    return p.failAt('like-escape', nextIndex)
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
    if (isRow(operand)) return p.failAt('like-operand', p.index)
    if (p.code() === C_ESCAPE) return p.failAt('sounds-escape', p.index)
    return operand
  }
  if (p.code() === C_LP) {
    const parenthesized = parseComparison(p)
    if (parenthesized === NO_MATCH) return NO_MATCH
    return finishLikeOperand(p, parenthesized)
  }
  const operand = parseBitOr(p)
  if (operand === NO_MATCH) return NO_MATCH
  if (isRow(operand)) return p.failAt('like-operand', p.index)
  return finishLikeOperand(p, operand)
}

// The ESCAPE chain after a LIKE operand. Peggy attaches ESCAPE to the operand node for these kinds
// only; a COLLATE-ed or suffixed operand declines. AND, OR, XOR, && and || end the operand.
function finishLikeOperand(p: ParseContext, operand: Expr): Expr | NoMatch {
  const nextCode = p.code()
  if (nextCode === C_ESCAPE) {
    const typed = operand as unknown as { type?: string, ast?: unknown, collate?: unknown, suffix?: unknown }
    const escapable = LIKE_ESCAPE_OPERAND_TYPES.has(typed.type ?? '') || typed.ast !== undefined
    if (!escapable || (typed.collate ?? null) !== null || (typed.suffix ?? null) !== null) {
      return p.failAt('like-escape', p.index)
    }
    const escape = parseLikeEscape(p)
    if (escape === NO_MATCH) return NO_MATCH
    return { ...operand, escape } as unknown as Expr
  }
  if (nextCode === C_AND || nextCode === C_OR || nextCode === C_OR2 || nextCode === C_XOR || nextCode === C_AND2) return operand
  // nextCode is p.code() from the top of this function; nothing consumed since (survey-B §4).
  if (mayExtendAt(p, p.index, nextCode)) return p.failAt('like-operand', p.index)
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
  const stream = p.stream
  const tokenIndex = p.index
  const tokenCode = stream.codeAt(tokenIndex)
  if (tokenCode === C_EOF || tokenCode === C_FAIL) return p.fail('regexp-operand', null)
  if (CODE_IS_WORD[tokenCode] === 1) {
    if (stream.codeAt(tokenIndex + 1) === C_LP) return p.failAt('regexp-operand', tokenIndex)
  } else if (tokenCode !== C_STR && tokenCode !== C_DQ && tokenCode !== C_QIDENT) {
    return p.failAt('regexp-operand', tokenIndex)
  }
  // The guard above already read the head code at p.index === tokenIndex and consumed nothing.
  const node = parsePrimary(p, tokenCode)
  if (node === NO_MATCH) return NO_MATCH
  const typed = node as unknown as { type: string, collate?: unknown, suffix?: unknown }
  if (!REGEXP_OPERAND_TYPES.has(typed.type)) return p.failAt('regexp-operand', tokenIndex)
  if ((typed.collate ?? null) !== null || (typed.suffix ?? null) !== null) return p.failAt('regexp-operand', p.index)
  return node
}

// expr_list: expr (',' expr)*, as used by IN (...).
function parseExprList(p: ParseContext): Expr | NoMatch {
  const values: Expr[] = []
  for (;;) {
    // A scalar subquery as a list element has a key order the fast path does not reproduce.
    if (p.code() === C_LP && p.peekCode(1) === C_SELECT) {
      return p.failAt('scalar-subquery-in-list', p.index)
    }
    const value = p.parseExpr()
    if (value === NO_MATCH) return NO_MATCH
    values.push(value)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return { type: 'expr_list', value: values } as unknown as Expr
}

function parseBitOr(p: ParseContext): ExprResult {
  return chain(p, parseBitAnd, 5)
}

function parseBitAnd(p: ParseContext): ExprResult {
  return chain(p, parseShift, 6)
}

function parseShift(p: ParseContext): ExprResult {
  return chain(p, parseAdditive, 7)
}

// All UNARY_OPS texts are dedicated operator codes (pure table test).
const UNARY_CODES: Uint8Array = tableForOps(UNARY_OPS)

// additive_expr. A leading INTERVAL term and the right operands of + and - are handled below.
export function parseAdditive(p: ParseContext): ExprResult {
  // B (survey-B §4): one read of the head code, shared by the INTERVAL test and atIntervalLead's
  // first probe (they used to read the same ordinal twice).
  const firstCode = p.code()
  // A leading INTERVAL is the first operand of the additive_expr, as in `INTERVAL 1 DAY + NOW()`.
  // INTERVAL( is the function, so it takes the normal path.
  if (firstCode === C_INTERVAL && p.peekCode(1) !== C_LP) {
    const leading = parseIntervalOperand(p)
    if (leading === NO_MATCH) return NO_MATCH
    return chainAfterLeadingInterval(p, leading)
  }
  // A unary operator run before a bare INTERVAL is the grammar's interval_lead, allowed only as
  // the additive_expr head operand (`-INTERVAL 1 DAY + NOW()`).
  if (atIntervalLead(p, firstCode)) {
    const leading = parseIntervalLead(p)
    if (leading === NO_MATCH) return NO_MATCH
    return chainAfterLeadingInterval(p, leading)
  }
  const first = parseMultiplicative(p)
  if (first === NO_MATCH) return NO_MATCH
  return climbLoop(p, first, 8)
}

// True when the current position starts an interval_lead: one or more unary operators, then the
// INTERVAL word (not the INTERVAL function). MySQL takes the run only as an additive head, so
// every other position declines it and this probe never matches there.
function atIntervalLead(p: ParseContext, firstCode = p.stream.codeAt(p.index)): boolean {
  const stream = p.stream
  let i = 0
  for (;;) {
    // B: the i=0 probe is the caller's already-read head code; later probes are new ordinals.
    const code = i === 0 ? firstCode : stream.codeAt(p.index + i)
    if (CODE_IS_OP[code] === 1 && UNARY_CODES[code] === 1) {
      i += 1
      continue
    }
    if (i === 0) return false
    return code === C_INTERVAL && stream.codeAt(p.index + i + 1) !== C_LP
  }
}

// interval_lead: the unary-operator run, then the bare INTERVAL term. The operators nest as plain
// unary_expr nodes over the interval, innermost last, as the grammar's createUnaryExpr does.
function parseIntervalLead(p: ParseContext): ExprResult {
  const code = p.code()
  if (CODE_IS_OP[code] === 1 && UNARY_CODES[code] === 1) {
    p.index += 1
    const inner = parseIntervalLead(p)
    if (inner === NO_MATCH) return NO_MATCH
    return unaryNode(CODE_UPPER[code] as string, inner)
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
    const headCode = p.code()
    const operator = headCode === C_PLUS ? '+' : headCode === C_DASH ? '-' : null
    if (operator === null) break
    p.index += 1
    const isInterval = p.code() === C_INTERVAL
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
  if (firstPlain === -1) return p.failAt('interval-operand', p.index)
  if (ops.slice(0, firstPlain + 1).some((operator) => operator !== '+')) return p.failAt('interval-operand', p.index)
  const tailedIndex = operands.findIndex((operand) => operand.tailed)
  if (tailedIndex !== -1 && tailedIndex !== operands.length - 1) return p.failAt('interval-operand', p.index)
  return left
}

// INTERVAL expr unit, then the ^ and multiplicative operators that Peggy's interval operand takes.
function parseIntervalOperand(p: ParseContext): ExprResult {
  const interval = parseIntervalExpr(p)
  if (interval === NO_MATCH) return NO_MATCH
  // bit_xor_interval_expr: INTERVAL expr unit (^ unary_expr_or_primary)*
  const caret = climbLoop(p, interval, 10)
  if (caret === NO_MATCH) return NO_MATCH
  return climbLoop(p, caret, 9)
}

// Right operand of + or -. Peggy's additive_operand starts with an optional INTERVAL
// expression, which may take `^` operands, and then takes the multiplicative operators, so
// `d + INTERVAL 1 DAY * 2` groups as d + (INTERVAL 1 DAY * 2). Without INTERVAL, this is a
// plain multiplicative_expr.
function parseAdditiveOperand(p: ParseContext): ExprResult {
  if (p.code() !== C_INTERVAL) return parseMultiplicative(p)
  // INTERVAL( is the INTERVAL function here. Its form after + is not verified, so it declines.
  if (p.peekCode(1) === C_LP) return p.failAt('interval-function', p.index)
  const interval = parseIntervalExpr(p)
  if (interval === NO_MATCH) return NO_MATCH
  // bit_xor_interval_expr: INTERVAL expr unit (^ unary_expr_or_primary)*
  const caret = climbLoop(p, interval, 10)
  if (caret === NO_MATCH) return NO_MATCH
  return climbLoop(p, caret, 9)
}

// multiplicative_expr: `*`, `/`, `%`, DIV and MOD. `||` is at the OR level.
function parseMultiplicative(p: ParseContext): ExprResult {
  return chain(p, parseBitXor, 9)
}

function parseBitXor(p: ParseContext): ExprResult {
  return chain(p, parseUnary, 10)
}

// unary_expr_or_primary. A sign directly before digits belongs to the literal.
// A sign followed by a space or by a non-digit is a unary operator.
function parseUnary(p: ParseContext, code = p.code()): ExprResult {
  const stream = p.stream
  if (code === C_DASH || code === C_PLUS) {
    const signIndex = p.index
    const nextIndex = signIndex + 1
    if (stream.codeAt(nextIndex) === C_NUM && stream.startAt(nextIndex) === stream.endAt(signIndex)
      && stream.partsAt(nextIndex).intDigits !== '') {
      p.index += 2
      // Peggy's jsonb_expr ce takes a COLLATE suffix onto the signed number node, as it does
      // for the unsigned one (see parsePrimary's number branch).
      const suffix = parseCollateSuffix(p)
      if (suffix === NO_MATCH) return NO_MATCH
      const node = numericLiteral(CODE_UPPER[code] as string, stream.partsAt(nextIndex))
      return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
    }
  }
  if (CODE_IS_OP[code] === 1 && UNARY_CODES[code] === 1) {
    p.index += 1
    const operand = parseUnary(p)
    if (operand === NO_MATCH) return NO_MATCH
    return unaryNode(CODE_UPPER[code] as string, operand)
  }
  // Unary BINARY (the string comparison prefix). Peggy nests the whole unary operand inside it,
  // so `BINARY a = b` is `(BINARY a) = b`. The operator is uppercased, even when the input is not.
  // The operand is parsed as any unary operand, so a missing operand or a reserved word that is
  // not a value declines there.
  if (code === C_BINARY) {
    p.index += 1
    const operand = parseUnary(p)
    if (operand === NO_MATCH) return NO_MATCH
    return unaryNode('BINARY', operand)
  }
  // The head code is unchanged through the sign/unary/BINARY tests above (nothing consumed), so
  // it threads into parsePrimary (survey-B §4 item 2).
  const primary = parsePrimary(p, code)
  if (primary === NO_MATCH) return NO_MATCH
  // B R2: one read of the post-primary continuation ordinal feeds both the arrowText test here and
  // the first arrowChain iteration (arrowChain:806 used to re-read the same ordinal on hit).
  const contCode = p.code()
  if (arrowText(contCode) === null) return primary
  return arrowChain(p, primary, contCode)
}

// The JSON path operators. Peggy's jsonb_expr takes them between primaries, below the unary
// operators and above every binary operator.
function arrowText(code: number): string | null {
  if (code === C_ARROW) return '->'
  if (code === C_ARROW2) return '->>'
  return null
}

// primary (arrow primary)* as a left fold. Only a plain column reference (no COLLATE, no
// parentheses) may start the chain, and only a single-quoted string may follow an arrow. Adjacent
// strings and any other operand decline. A COLLATE directly after the path is literal_basic's own
// collate_expr: it attaches to the path string node as `suffix: { collate }` (corpus
// memory/memory_json_collation.sql#78), and the chain continues after it.
function arrowChain(p: ParseContext, first: Expr, headCode = p.code()): ExprResult {
  const stream = p.stream
  const head = first as unknown as { type: string, collate: unknown, parentheses?: boolean }
  if (head.type !== 'column_ref' || head.collate !== null || head.parentheses) {
    return p.failAt('arrow-operand', p.index)
  }
  let left: Expr = first
  // The threaded headCode covers the entry ordinal only; every loop-back consumed tokens.
  let code = headCode
  let entry = true
  for (;;) {
    if (entry) entry = false
    else code = p.code()
    const operator = arrowText(code)
    if (operator === null) return left
    const operandIndex = p.index + 1
    const operandCode = stream.codeAt(operandIndex)
    // The old fail target was `operand ?? p.current()`: an EOF operand declines at the arrow token.
    if (operandCode !== C_STR) {
      if (operandCode === C_EOF || operandCode === C_FAIL) return p.failAt('arrow-operand', p.index)
      return p.failAt('arrow-operand', operandIndex)
    }
    const afterIndex = p.index + 2
    const afterCode = stream.codeAt(afterIndex)
    if (afterCode === C_STR || afterCode === C_DQ) {
      return p.failAt('arrow-operand', afterIndex)
    }
    const pathValue = stream.valueAt(operandIndex)
    p.index += 2
    const path = { type: 'single_quote_string', value: pathValue } as StringNode
    let right: Expr = path
    if (p.code() === C_COLLATE) {
      const suffix = parseCollateSuffix(p)
      if (suffix === NO_MATCH) return NO_MATCH
      right = withSuffix(path, suffix) as unknown as Expr
    }
    left = binaryNode(operator, left, right)
  }
}

function parsePrimary(p: ParseContext, code = p.code()): ExprResult {
  const stream = p.stream
  if (code === C_EOF || code === C_FAIL) return p.fail('unexpected-end', null)
  const tokenIndex = p.index
  if (code === C_NUM) {
    p.index += 1
    // Peggy puts a COLLATE suffix on the number node as a direct `collate` key.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    const node = numericLiteral('', stream.partsAt(tokenIndex))
    return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
  }
  if (code === C_STR) return parseStringRun(p)
  if (code === C_DQ) return doubleQuoteRunAt(p, stream.valueAt(tokenIndex))
  if (code === C_HEX || code === C_BIT) return parseHexOrBitAt(p, code, tokenIndex)
  if (code === C_QIDENT) return parseColumnRef(p, code)
  if (code === C_VAR) return parseVariableAt(p, tokenIndex)
  if (code === C_PARAM) return parseParamMarkerAt(p)
  if (CODE_IS_WORD[code] === 1) return parseWordPrimaryAt(p, tokenIndex, code)
  if (code === C_LP) return parseParenthesized(p)
  return p.failAt('unexpected-token', tokenIndex)
}

// A bare `?` marker is a general primary, emitted as Peggy's origin node. An adjacent marker or a
// COLLATE suffix declines, so Peggy decides those forms.
function parseParamMarkerAt(p: ParseContext): ExprResult {
  if (p.peekCode(1) === C_PARAM) return p.failAt('param', p.index + 1)
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix !== null) return NO_MATCH
  return { type: 'origin', value: '?' }
}

// A double-quoted literal is a general primary. Peggy gives it type double_quote_string and keeps
// the raw text between the quotes. An adjacent double-quoted literal declines. A COLLATE suffix is
// read by parseCollateSuffix. `value` is the dq token's decoded value, read by the caller through
// the stream (or from the token object in the unported other-dml wrapper).
function doubleQuoteRunAt(p: ParseContext, value: string): ExprResult {
  if (p.peekCode(1) === C_DQ) return p.failAt('double-quote', p.index + 1)
  p.index += 1
  const suffix = parseCollateSuffix(p, true)
  if (suffix === NO_MATCH) return NO_MATCH
  const second = suffix === null ? null : parseCollateSuffix(p)
  if (second === NO_MATCH) return NO_MATCH
  const node = withSuffix({ type: 'double_quote_string', value } as DoubleQuoteStringNode, suffix)
  return (second === null ? node : { ...node, collate: second }) as unknown as Expr
}

export function parseDoubleQuoteRun(p: ParseContext, token: DoubleQuoteToken): ExprResult {
  // All external callers pass the token at p.index (other-dml checked before entering).
  return doubleQuoteRunAt(p, token.value)
}

// Attaches a COLLATE suffix to a literal. Without one the node gets no suffix key at all, as Peggy's
// literal node has none.
function withSuffix<T extends StringNode | DoubleQuoteStringNode>(node: T, suffix: CollateNode | null): T {
  if (suffix === null) return node
  return { ...node, suffix: { collate: suffix } }
}

// Hex or bit literal: 0x41, X'41', 0b1010 and b'1010'. Peggy gives the node type, a null prefix and
// the digits as typed. A COLLATE suffix declines, because Peggy attaches a collate node to it.
function parseHexOrBitAt(p: ParseContext, code: number, index: number): ExprResult {
  const stream = p.stream
  // Same node type the resolver picked for the bridge token: a 0-prefixed hex is full_hex_string,
  // a quoted X'..' is hex_string, and both bit forms are bit_string.
  const type = code === C_BIT ? 'bit_string'
    : (stream.source.charCodeAt(stream.startAt(index)) === 48 ? 'full_hex_string' : 'hex_string')
  return hexOrBitNode(p, type, stream.valueAt(index))
}

export function parseHexOrBitLiteral(p: ParseContext, token: LiteralToken): ExprResult {
  return hexOrBitNode(p, token.type, token.value)
}

function hexOrBitNode(p: ParseContext, type: string, value: string): ExprResult {
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = { type, prefix: null, value }
  return (suffix === null ? node : { ...node, suffix: { collate: suffix } }) as unknown as Expr
}

// True for a variable form MySQL 8.4 rejects with a syntax error, though Peggy accepts it. A `@@`
// name with two or more members (`@@a.b.c`), a `@@` name that is an unquoted reserved word
// (`@@select`), and a bare `@@` scope word (`@@global`, `@@session`, `@@local`) all decline.
const BARE_SCOPE_WORDS: ReadonlySet<string> = new Set(['GLOBAL', 'SESSION', 'LOCAL', 'PERSIST'])

function rejectedSystemVar(v: { prefix: string, name: string, members: string[] }): boolean {
  if (v.prefix !== '@@') return false
  if (v.members.length > 1) return true
  const upper = v.name.toUpperCase()
  if (v.members.length === 0 && BARE_SCOPE_WORDS.has(upper)) return true
  return RESERVED_WORDS.has(upper)
}

export function isRejectedSystemVariable(token: VariableToken): boolean {
  return rejectedSystemVar(token)
}

// A user or system variable. Peggy's var node has the name and members as typed. A COLLATE
// suffix after a variable declines, because Peggy attaches a collate node that is not in this subset.
function parseVariableAt(p: ParseContext, index: number): ExprResult {
  const v = p.stream.varAt(index)
  if (rejectedSystemVar(v)) return p.failAt('system-variable-form', index)
  p.index += 1
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = varNode(v.prefix, v.name, v.members, v.varForm, v.quote)
  return (suffix === null ? node : { ...node, collate: suffix }) as unknown as Expr
}

// Adjacent single-quoted literals concatenate. A COLLATE suffix follows the run and lands in
// `suffix` (literal_basic's own ce); a second COLLATE, the jsonb_expr one, lands as a direct
// `collate` key beside it.
export function parseStringRun(p: ParseContext): ExprResult {
  const stream = p.stream
  let value = ''
  while (p.code() === C_STR) {
    value += stream.valueAt(p.index)
    p.index += 1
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
function parseTypedLiteralAt(p: ParseContext, index: number): ExprResult {
  const stream = p.stream
  const litIndex = index + 1
  const litCode = stream.codeAt(litIndex)
  if (litCode !== C_STR && litCode !== C_DQ) return NO_MATCH
  if (litCode === C_DQ && stream.codeAt(litIndex + 1) === C_DQ) return p.failAt('double-quote', litIndex + 1)
  const litValue = stream.valueAt(litIndex)
  p.index += 2
  const suffix = parseCollateSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  const node = { type: stream.upperAt(index).toLowerCase(), value: litValue }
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
// B R1: wordCode threads from parseWordPrimaryAt (its head code, read at the same ordinal p.index
// === index); the default keeps every other entry correct by re-reading.
function parseIntroducerAt(p: ParseContext, index: number, wordCode = p.code()): ExprResult | null {
  const stream = p.stream
  const litIndex = index + 1
  const litCode = stream.codeAt(litIndex)
  if (litCode === C_EOF || litCode === C_FAIL) return null
  if (stream.startAt(litIndex) !== stream.endAt(index)) return null
  // Every introducer spelling except `N` (dedicated C_N) is a codebook-overflow word, so the
  // upper map lookup and the _BINARY compare only need to run for C_WORD ordinals.
  const upper = wordCode === C_WORD ? stream.upperAt(index) : ''
  const charset = INTRODUCER_CHARSETS.get(upper)
  const isNational = wordCode === C_N && litCode === C_STR
  const isBinary = upper === '_BINARY' && (litCode === C_STR || litCode === C_DQ)
  const isCharset = charset !== undefined && litCode === C_STR
  // Peggy reads `_utf8mb4"x"` as a column named _utf8mb4 with the alias x, so that form declines.
  if (charset !== undefined && litCode === C_DQ) return p.failAt('introducer', litIndex)
  if (!isNational && !isBinary && !isCharset) return null
  const afterCode = stream.codeAt(litIndex + 1)
  if (afterCode === C_DQ) return p.failAt('introducer', litIndex + 1)
  // Adjacent single-quoted literals after the introducer concatenate into the node (literal_string's
  // head+tail run, WP-C3b B10). N'x' and the double-quoted _binary form have no such run, so they
  // keep declining.
  if (afterCode === C_STR && (isNational || litCode === C_DQ)) return p.failAt('introducer', litIndex + 1)
  const litValue = stream.valueAt(litIndex)
  p.index += 2
  if (isNational) {
    if (p.code() === C_COLLATE) return p.failAt('introducer', p.index)
    return { type: 'natural_string', value: litValue } as unknown as Expr
  }
  let value = litValue
  for (;;) {
    if (p.code() !== C_STR) break
    value += stream.valueAt(p.index)
    p.index += 1
  }
  const suffix = parseCollateSuffix(p, true)
  if (suffix === NO_MATCH) return NO_MATCH
  const second = suffix === null ? null : parseCollateSuffix(p)
  if (second === NO_MATCH) return NO_MATCH
  // Peggy lowercases the prefix of a double-quoted _binary, and keeps the typed spelling for a
  // single-quoted literal. literal_basic's own ce holds the first COLLATE in `suffix`; a second
  // one, from jsonb_expr, lands on a direct `collate` key beside it.
  const isDouble = litCode === C_DQ
  const node: Record<string, unknown> = {
    type: isDouble ? 'double_quote_string' : 'single_quote_string',
    value,
    prefix: isDouble ? '_binary' : stream.textAt(index),
  }
  if (suffix !== null) node.suffix = { collate: suffix }
  if (second !== null) node.collate = second
  return node as unknown as Expr
}

// Ladder tables: every member of UTC_FUNCTIONS, CURRENT_TIME_FUNCTIONS and TYPED_LITERAL_WORDS
// carries a dedicated code (verified against the frozen codebook), so the table tests stand in for
// the old set membership with no C_WORD fallback.
const UTC_CODES: Uint8Array = tableForUppers(UTC_FUNCTIONS)
const CURTIME_CODES: Uint8Array = tableForUppers(CURRENT_TIME_FUNCTIONS)
const TYPED_LITERAL_CODES: Uint8Array = tableForUppers(TYPED_LITERAL_WORDS)

// §3.3(b) code-indexed word-primary classes. The old ladder ran every word code through ~19
// dedicated-code tests before reaching the generic path; one table load now routes it. Classes are
// built FROM the same sets/codes the old tests used (UTC_CODES, CURTIME_CODES,
// TYPED_LITERAL_CODES, and the dedicated code constants the old `code === C_X` tests named), and
// each dedicated word appears in exactly one old test, so the switch reproduces the ladder's
// first-match semantics for every dedicated code. A class whose side guard fails resumes at the
// shared tail — the same fall-through the old ordered ladder had (no later dedicated test can
// match the same code; the C_WORD overflow tests, TRIM and ANY/SOME quantifiers, keep their
// original positions on the C_WORD path).
const W_WORD_OVERFLOW = 0
const W_CAST = 1
const W_MATCH = 2
const W_DEFAULT = 3
const W_CURRENT_USER = 4
const W_UTC = 5
const W_CURTIME = 6
const W_TYPED_LIT = 7
const W_VALUES = 8
const W_JSON_VALUE = 9
const W_TS_DIFF_ADD = 10
const W_INTERVAL_INSERT = 11
const W_NOT = 12
const W_POSITION = 13
const W_EXTRACT = 14
const W_CONVERT = 15
const W_GROUP_CONCAT = 16
const W_DATE_TRUNC = 17
const W_EXISTS = 18
const W_QUANT_ALL = 19
const W_CASE = 20
const W_TRUE_FALSE = 21
const W_NULL = 22
const WP_CLASS: Uint8Array = new Uint8Array(CODE_COUNT)
WP_CLASS[C_WORD] = W_WORD_OVERFLOW
WP_CLASS[C_CAST] = W_CAST
WP_CLASS[C_MATCH] = W_MATCH
WP_CLASS[C_DEFAULT] = W_DEFAULT
WP_CLASS[C_CURRENT_USER] = W_CURRENT_USER
for (let c = 0; c < CODE_COUNT; c += 1) {
  if (UTC_CODES[c] === 1) WP_CLASS[c] = W_UTC
  else if (CURTIME_CODES[c] === 1) WP_CLASS[c] = W_CURTIME
  else if (TYPED_LITERAL_CODES[c] === 1) WP_CLASS[c] = W_TYPED_LIT
}
WP_CLASS[C_VALUES] = W_VALUES
WP_CLASS[C_JSON_VALUE] = W_JSON_VALUE
WP_CLASS[C_TIMESTAMPDIFF] = W_TS_DIFF_ADD
WP_CLASS[C_TIMESTAMPADD] = W_TS_DIFF_ADD
WP_CLASS[C_INTERVAL] = W_INTERVAL_INSERT
WP_CLASS[C_INSERT] = W_INTERVAL_INSERT
WP_CLASS[C_NOT] = W_NOT
WP_CLASS[C_POSITION] = W_POSITION
WP_CLASS[C_EXTRACT] = W_EXTRACT
WP_CLASS[C_CONVERT] = W_CONVERT
WP_CLASS[C_GROUP_CONCAT] = W_GROUP_CONCAT
WP_CLASS[C_DATE_TRUNC] = W_DATE_TRUNC
WP_CLASS[C_EXISTS] = W_EXISTS
WP_CLASS[C_ALL] = W_QUANT_ALL
WP_CLASS[C_CASE] = W_CASE
WP_CLASS[C_TRUE] = W_TRUE_FALSE
WP_CLASS[C_FALSE] = W_TRUE_FALSE
WP_CLASS[C_NULL] = W_NULL

// quantified_table_func at the primary level (`SELECT ANY(TABLE t)`): the `ANY (TABLE` prefix is
// already matched; consume `ANY (` so the reader starts at the TABLE keyword. Verbatim old body.
function parseQuantifiedTableAt(p: ParseContext, index: number): ExprResult {
  const stream = p.stream
  p.index += 2
  const operand = readTableStmtOperand(p)
  if (operand === NO_MATCH) return NO_MATCH
  if (p.code() !== C_RP) return p.failAt('quantified-follow', p.index)
  p.index += 1
  // A COLLATE suffix lands on the quantified function node, as jsonb_expr attaches it.
  const quantCollate = parseCollateSuffix(p)
  if (quantCollate === NO_MATCH) return NO_MATCH
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: stream.upperAt(index) }] },
    args: { type: 'expr_list', value: [operand] },
    over: null,
    ...(quantCollate === null ? {} : { collate: quantCollate }),
  } as unknown as Expr
}

// B R1: `code` is the head code at `index` (== p.index at entry); callers thread it (survey-B §4
// item 3), following the parseHexOrBitAt(p, code, index) precedent.
function parseWordPrimaryAt(p: ParseContext, index: number, code = p.code()): ExprResult {
  const stream = p.stream
  if (code === C_N || code === C_WORD) {
    // Every introducer spelling except `N` is a codebook-overflow word, so no other dedicated
    // code can produce an introducer node — the probe (and its `index + 1` read) runs only here.
    // p.index still equals `index` here (nothing consumed), so the same code threads (R1).
    const introducer = parseIntroducerAt(p, index, code)
    if (introducer !== null) return introducer
  }
  const cls = WP_CLASS[code]
  if (code === C_WORD) {
    // Overflow tests in their old ladder positions: TRIM, then the ANY/SOME quantifier form.
    if (stream.upperAt(index) === 'TRIM' && stream.codeAt(index + 1) === C_LP) return parseTrim(p)
    if (isQuantifierWordAt(p, index) && stream.codeAt(index + 1) === C_LP && stream.codeAt(index + 2) === C_TABLE) {
      return parseQuantifiedTableAt(p, index)
    }
  } else {
    switch (cls) {
      case W_CAST:
        if (stream.codeAt(index + 1) === C_LP) return parseCast(p)
        break
      case W_MATCH:
        if (stream.codeAt(index + 1) === C_LP) return parseMatch(p)
        break
      case W_DEFAULT:
        if (stream.codeAt(index + 1) === C_LP) return parseDefaultFunction(p, index)
        // Bare DEFAULT in an expression is primary's `'DEFAULT'i !ident_part`: the origin node, with
        // at most jsonb_expr's own collate suffix as a direct key (unlike column_ref, the rule itself
        // carries no ce part). SET-list RHS (`col = DEFAULT`) and WHERE comparands reach it here.
        p.index += 1
        const suffix = parseCollateSuffix(p)
        if (suffix === NO_MATCH) return NO_MATCH
        const node: OriginNode = { type: 'origin', value: 'default' }
        return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
      case W_CURRENT_USER:
        if (stream.codeAt(index + 1) !== C_LP) return parseCurrentTimeFunction(p, index)
        break
      case W_UTC:
        return parseUtcFunction(p, index)
      case W_CURTIME:
        return parseCurrentTimeFunction(p, index)
      case W_TYPED_LIT:
        if (stream.codeAt(index + 1) === C_STR || stream.codeAt(index + 1) === C_DQ) return parseTypedLiteralAt(p, index)
        break
      case W_VALUES:
        if (p.allowValuesCall && stream.codeAt(index + 1) === C_LP) return parseFunction(p, index, true)
        break
      case W_JSON_VALUE:
        if (stream.codeAt(index + 1) === C_LP) return parseJsonValue(p, index)
        break
      case W_TS_DIFF_ADD:
        if (stream.codeAt(index + 1) === C_LP) return parseTimestampDiff(p, index)
        break
      case W_INTERVAL_INSERT:
        if (stream.codeAt(index + 1) === C_LP) return parseArgFunction(p, index)
        break
      case W_NOT:
        if (stream.codeAt(index + 1) === C_LP) return parseNotCall(p, index)
        break
      case W_POSITION:
        if (stream.codeAt(index + 1) === C_LP) return parsePosition(p)
        break
      case W_EXTRACT:
        if (stream.codeAt(index + 1) === C_LP) return parseExtract(p)
        break
      case W_CONVERT:
        if (stream.codeAt(index + 1) === C_LP) return parseConvert(p)
        break
      case W_GROUP_CONCAT:
        if (stream.codeAt(index + 1) === C_LP) return parseGroupConcat(p)
        break
      case W_DATE_TRUNC:
        if (stream.codeAt(index + 1) === C_LP) return parseDateTrunc(p, index)
        break
      case W_EXISTS:
        if (stream.codeAt(index + 1) === C_LP && stream.codeAt(index + 2) === C_SELECT) return parseExists(p, index)
        break
      case W_QUANT_ALL:
        if (stream.codeAt(index + 1) === C_LP && stream.codeAt(index + 2) === C_TABLE) return parseQuantifiedTableAt(p, index)
        break
      default:
        break
    }
  }
  if (stream.codeAt(index + 1) === C_LP) {
    // AGGREGATE/STAT names are all codebook overflow; the upper is also the name payload, so one
    // upperAt read feeds both the set tests and the call handlers.
    const upper = stream.upperAt(index)
    if (AGGREGATE_FUNCTIONS.has(upper)) return parseAggregate(p, index)
    if (STAT_AGGREGATE_FUNCTIONS.has(upper)) return parseStatAggregate(p, index)
    return parseFunction(p, index)
  }
  if (cls === W_CASE) return parseCase(p)
  if (cls === W_TRUE_FALSE) {
    p.index += 1
    // Peggy puts a COLLATE suffix on the bool node as a direct `collate` key.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    const node = { type: 'bool' as const, value: code === C_TRUE }
    return suffix === null ? node : ({ ...node, collate: suffix } as unknown as Expr)
  }
  if (cls === W_NULL) {
    p.index += 1
    // Peggy puts a COLLATE suffix on the null node as a direct `collate` key (jsonb_expr's ce;
    // literal_null itself has no ce part). This is also the node `IS NULL` reads.
    const suffix = parseCollateSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    return suffix === null
      ? { type: 'null', value: null }
      : ({ type: 'null', value: null, collate: suffix } as unknown as Expr)
  }
  if (stream.reservedCodeAt(code, index)) {
    // (head code at `code`/`index` is the current ordinal: nothing on the fall-through path consumed)
    // proc_func_name's parts are raw ident_names, so a reserved word is a legal schema qualifier
    // for a generic call: `schema.myfunc(id)` is a function node, not the reserved-word decline.
    if (stream.codeAt(index + 1) === C_DOT) {
      const secondCode = stream.codeAt(index + 2)
      if (CODE_IS_WORD[secondCode] === 1 || secondCode === C_QIDENT) {
        if (stream.codeAt(index + 3) === C_LP) {
          const parts = [
            { text: stream.textAt(index), quoted: false },
            CODE_IS_WORD[secondCode] === 1
              ? { text: stream.textAt(index + 2), quoted: false }
              : { text: stream.valueAt(index + 2), quoted: true },
          ]
          p.index += 3
          return parseQualifiedCall(p, parts)
        }
      }
    }
    return p.failAt('reserved-word', index)
  }
  // Fall-through here consumes nothing, so the head code at `index` is still p.code() (B R1).
  return parseColumnRef(p, code)
}

// A column reference: name, t.name, or d.t.name. Each part is an unquoted word or a
// backtick identifier. Words after a dot may be keywords, as in the grammar. Only
// the forms the grammar accepts with these exact shapes are returned. A trailing
// dot or a fourth part declines.
// B R1: firstCode threads from parsePrimary (C_QIDENT branch) and parseWordPrimaryAt's bare-word
// tail (both at an unmoved p.index; survey-B §4 item 5). The default keeps the external
// other-dml.ts caller correct by re-reading.
export function parseColumnRef(p: ParseContext, firstCode = p.code()): ExprResult {
  const stream = p.stream
  const firstIndex = p.index
  // Single bare-word fast path: one name, no following dot, no following `(` (the general loop
  // declines that as a function). Skips the parts array and its per-part objects. A bare word
  // is never `*`, so quotedStarField adds nothing here, exactly as the general path finds.
  if (CODE_IS_WORD[firstCode] === 1 && !stream.reservedCodeAt(firstCode, firstIndex)) {
    const afterCode = stream.codeAt(firstIndex + 1)
    if (afterCode !== C_DOT && afterCode !== C_LP) {
      const column = stream.textAt(firstIndex)
      p.index += 1
      const collate = parseCollateSuffix(p, true)
      if (collate === NO_MATCH) return NO_MATCH
      const secondCollate = collate === null ? null : parseCollateSuffix(p)
      if (secondCollate === NO_MATCH) return NO_MATCH
      if (p.collectMeta) p.addColumnEntry(`select${QSEP}null${QSEP}${escData(column)}`)
      return { type: 'column_ref', table: null, column, collate: secondCollate ?? collate }
    }
  }
  const parts: Array<{ text: string, quoted: boolean }> = []
  let index = p.index
  for (;;) {
    const partCode = stream.codeAt(index)
    if (partCode === C_EOF || partCode === C_FAIL) return p.fail('unexpected-end', null)
    if (CODE_IS_WORD[partCode] === 1) {
      // An unquoted first part must not be a reserved word.
      if (parts.length === 0 && stream.reservedCodeAt(partCode, index)) return p.failAt('reserved-word', index)
      parts.push({ text: stream.textAt(index), quoted: false })
    } else if (partCode === C_QIDENT) {
      parts.push({ text: stream.valueAt(index), quoted: true })
    } else {
      return p.failAt('column-reference', index)
    }
    index += 1
    const dotIndex = index
    if (stream.codeAt(dotIndex) !== C_DOT) break
    index += 1
    if (parts.length === 3) return p.failAt('column-reference', dotIndex)
  }
  if (parts.length === 1 && stream.codeAt(index) === C_LP) return p.failAt('function', firstIndex)
  // A two-part path directly before `(` is the grammar's generic qualified function call
  // (`mydb.f(x)`, `schema.f(x)`), tried by func_call before column_ref.
  if (parts.length === 2 && stream.codeAt(index) === C_LP) {
    p.index = index
    return parseQualifiedCall(p, parts)
  }
  // A qualifier is a lookup key in the grammar's alias map, which reads a plain object. An
  // Object.prototype member name there gets a prototype value, so such a qualifier declines.
  if (parts.length >= 2 && OBJECT_PROTOTYPE_NAMES.has(parts[parts.length - 2].text)) return p.failAt('prototype-name', firstIndex)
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
  if (!p.collectMeta && OBJECT_PROTOTYPE_NAMES.has(parts[0].text)) return p.failAt('ast-only', firstIndex)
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
// Dedicated members + the `,`/`)` operator codes the old op branch accepted; THEN is codebook
// overflow (C_WORD upper compare in the function below).
const SUBQUERY_FOLLOW: Uint8Array = tableForUppers(SUBQUERY_FOLLOW_WORDS)
SUBQUERY_FOLLOW[C_COMMA] = 1
SUBQUERY_FOLLOW[C_RP] = 1

function subqueryFollowOkAt(p: ParseContext, index: number): boolean {
  const code = index === p.index ? p.code() : p.stream.codeAt(index)
  if (code === C_EOF || code === C_FAIL) return true
  if (SUBQUERY_FOLLOW[code] === 1) return true
  return code === C_WORD && p.stream.upperAt(index) === 'THEN'
}

// The operator tokens that continue an expression chain at some level (the word side is
// OPERATOR_WORDS, checked by mayExtend). Token kinds outside this set — `.`, `(`, `:=`, a stray
// word — never fold over the EXISTS node, so the node keeps declining them.
const EXISTS_TAIL_OPS: ReadonlySet<string> = new Set([
  '+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '=', '!=', '<>', '<', '<=', '>', '>=', '<=>', '&&', '||',
])
// All EXISTS_TAIL_OPS texts are dedicated operator codes (pure table test).
const EXISTS_TAIL_CODES: Uint8Array = tableForOps(EXISTS_TAIL_OPS)

function existsTailOkAt(p: ParseContext, index: number): boolean {
  const stream = p.stream
  const code = index === p.index ? p.code() : stream.codeAt(index)
  if (code === C_EOF || code === C_FAIL) return true
  // `,` and `)` end the expression (a parenthesized or argument-list EXISTS) and keep working
  // through subqueryFollowOk; the explicit operator set adds the folding tails.
  if (CODE_IS_OP[code] === 1) return code === C_COMMA || code === C_RP || EXISTS_TAIL_CODES[code] === 1
  // The old `subqueryFollowOk(token) || mayExtend(token)` for a word: the follow-set words, the
  // OPERATOR_WORDS, and their two overflow spellings THEN/SOUNDS; literal kinds fail both sides.
  if (CODE_IS_WORD[code] === 1) {
    if (SUBQUERY_FOLLOW[code] === 1 || EXTENDS_WORD[code] === 1) return true
    if (code === C_WORD) {
      const u = stream.upperAt(index)
      return u === 'THEN' || u === 'SOUNDS'
    }
    return false
  }
  return false
}

const QUANTIFIER_WORDS: ReadonlySet<string> = new Set(['ANY', 'SOME', 'ALL'])
// ALL carries a dedicated code; ANY/SOME are codebook overflow (C_WORD upper compare below).
const QUANTIFIER_CODES: Uint8Array = tableForUppers(QUANTIFIER_WORDS)

function isQuantifierWordAt(p: ParseContext, index: number): boolean {
  const stream = p.stream
  const code = index === p.index ? p.code() : stream.codeAt(index)
  if (QUANTIFIER_CODES[code] === 1) return true
  if (code === C_WORD) {
    const u = stream.upperAt(index)
    return u === 'ANY' || u === 'SOME'
  }
  return false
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
  const stream = p.stream
  if (operator === '<=>') return p.failAt('quantified-operator', p.index)
  const keywordIndex = p.index
  p.index += 1
  // quantified_table_func: ANY|SOME|ALL (TABLE t).
  if (p.code() === C_LP && stream.codeAt(p.index + 1) === C_TABLE) {
    p.index += 1
    const operand = readTableStmtOperand(p)
    if (operand === NO_MATCH) return NO_MATCH
    if (p.code() !== C_RP) return p.failAt('quantified-follow', p.index)
    p.index += 1
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: stream.upperAt(keywordIndex) }] },
      args: { type: 'expr_list', value: [operand] },
      over: null,
    } as unknown as Expr
  }
  const subquery = p.parseSubquery()
  if (subquery === NO_MATCH) return NO_MATCH
  if (!subqueryFollowOkAt(p, p.index)) return p.failAt('quantified-follow', p.index)
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: stream.textAt(keywordIndex) }] },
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
function parseExists(p: ParseContext, index: number): ExprResult {
  p.index += 1
  const subquery = p.parseSubquery()
  if (subquery === NO_MATCH) return NO_MATCH
  if (!existsTailOkAt(p, p.index)) return p.failAt('exists-follow', p.index)
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: p.stream.textAt(index) }] },
    args: { type: 'expr_list', value: [subquery] },
    over: null,
  } as unknown as Expr
}

// Parenthesized expression. The grammar sets parentheses on the inner node. A parenthesized
// SELECT is a scalar subquery, which keeps parentheses on its node. The one-column rule for a
// subquery in the projection list lives in parseItem (binary_column_expr's check); a subquery in
// any other expression position may project any number of columns, as Peggy's output shows.
function parseParenthesized(p: ParseContext): ExprResult {
  const stream = p.stream
  if (stream.codeAt(p.index + 1) === C_SELECT) {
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
  const headIndex = p.index + 1
  if (stream.codeAt(headIndex) === C_VAR && stream.codeAt(p.index + 2) === C_ASSIGN) {
    const v = stream.varAt(headIndex)
    if (rejectedSystemVar(v)) return p.failAt('system-variable-form', headIndex)
    p.index += 3
    const right = p.parseExpr()
    if (right === NO_MATCH) return NO_MATCH
    if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
    p.index += 1
    const left = varNode(v.prefix, v.name, v.members, v.varForm, v.quote)
    return assignNode(left, ':=', right, true)
  }
  p.index += 1
  const inner = p.parseExpr()
  if (inner === NO_MATCH) return NO_MATCH
  if (p.code() === C_COMMA) return parseRowConstructor(p, inner)
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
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
  while (p.code() === C_COMMA) {
    p.index += 1
    const next = p.parseExpr()
    if (next === NO_MATCH) return NO_MATCH
    value.push(next)
  }
  if (p.code() !== C_RP) return p.failAt('unexpected-token', p.index)
  p.index += 1
  return { type: 'expr_list', value, parentheses: true } as unknown as Expr
}
