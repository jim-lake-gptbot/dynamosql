import type { Binary, Unary, Column, Function as FunctionAst } from '../../types/mysql'
// Recursive-descent parser for `SELECT <projection list>` with no FROM clause.
// The precedence chain follows pegjs/mysql.pegjs from or_expr down to primary.
// Each method returns NO_MATCH when the input is outside the supported subset,
// and records the first reason on the instance. The caller then falls back to
// the Peggy grammar. One instance is created per call, so no state is shared.

import RESERVED_WORDS from './reserved-words'
import { numericLiteral } from './number'
import type { NumericLiteral } from './number'
import { lexToken, lexError, LEX_END, LEX_FAIL } from './scanner'
import type { DeclineInfo, Token, WordToken, OperatorToken } from './scanner'

// Generic functions that reach the final proc_func_name alternative of func_call
// in pegjs/mysql.pegjs. No special-form alternative matches these names.
const SIMPLE_FUNCTIONS: ReadonlySet<string> = new Set([
  'ABS', 'CEIL', 'CEILING', 'COALESCE', 'CONCAT', 'FLOOR', 'GREATEST', 'IF', 'IFNULL',
  'LEAST', 'LENGTH', 'LOWER', 'NULLIF', 'POWER', 'ROUND', 'SQRT', 'UPPER',
])

// Words that Peggy reads as SELECT query options or modifiers, not as columns.
const SELECT_OPTION_WORDS: ReadonlySet<string> = new Set([
  'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_BIG_RESULT', 'SQL_SMALL_RESULT', 'SQL_BUFFER_RESULT',
  'HIGH_PRIORITY', 'STRAIGHT_JOIN',
])

const CAST_TARGETS: ReadonlySet<string> = new Set(['CHAR', 'SIGNED', 'UNSIGNED', 'DECIMAL', 'DATE', 'DATETIME'])

const COMPARISON_OPS: ReadonlySet<string> = new Set(['<=>', '>=', '>', '<=', '<>', '<', '=', '!='])
// Names that a plain object inherits from Object.prototype. See finishColumnList.
const OBJECT_PROTOTYPE_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype))
const UNARY_OPS: ReadonlySet<string> = new Set(['!', '-', '+', '~'])
// Aggregates in the subset. GROUP_CONCAT and the statistical and JSON forms decline.
const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])

// Returned by every method that declines. Null is a valid AST value (NULL
// literal), so a separate sentinel keeps "declined" distinct from "null".
export const NO_MATCH: unique symbol = Symbol('mysql-fast:no-match')
export type NoMatch = typeof NO_MATCH

export interface ColumnNode {
  expr: Expr
  as: string | null
}

export interface BinaryNode {
  type: 'binary_expr'
  operator: string
  left: Expr
  right: Expr
  parentheses?: boolean
}

// Compile-time shape checks against types/mysql.d.ts. Each line fails tsc when a
// node interface drifts from the published AST type it must satisfy.
type Assignable<Node, Target> = Node extends Target ? true : never
// Operand width is covered by the runtime guard in the differential, so these checks
// compare every field except the operands.
const assertBinary: Assignable<Omit<BinaryNode, 'left' | 'right'>, Omit<Binary, 'left' | 'right'>> = true
const assertUnary: Assignable<Omit<UnaryNode, 'expr'>, Omit<Unary, 'expr'>> = true
const assertColumn: Assignable<Omit<ColumnNode, 'expr'>, Omit<Column, 'expr'>> = true
const assertFunction: Assignable<Omit<FunctionNode, 'name' | 'args'>, Omit<FunctionAst, 'name' | 'args'>> = true
export const shapeChecks = [assertBinary, assertUnary, assertColumn, assertFunction]

export interface UnaryNode {
  type: 'unary_expr'
  operator: string
  expr: Expr
  parentheses?: boolean
}

export interface StringNode {
  type: 'single_quote_string'
  value: string
  parentheses?: boolean
}

export interface BoolNode {
  type: 'bool'
  value: boolean
  parentheses?: boolean
}

export interface NullNode {
  type: 'null'
  value: null
  parentheses?: boolean
}

export interface FunctionNode {
  type: 'function'
  name: { name: Array<{ type: 'default', value: string }> }
  args: { type: 'expr_list', value: Expr[] }
  over: null
  parentheses?: boolean
}

// Peggy's column_ref. Two-part names have no `db` key. A backtick part is an object,
// as the grammar returns it, and an unquoted part is a plain string.
export interface ColumnRefNode {
  type: 'column_ref'
  db?: string | QuotedPart
  table: string | QuotedPart | null
  column: string
  collate?: null
  parentheses?: boolean
}

export interface QuotedPart {
  type: 'backticks_quote_string'
  value: string
}


export type Expr =
  | ColumnRefNode
  | BinaryNode
  | UnaryNode
  | StringNode
  | BoolNode
  | NullNode
  | FunctionNode
  | NumericLiteral

export type ColumnListEntry = string

// Peggy's group_by_clause: { columns, modifiers: [wr] }. wr is the fixed origin for WITH ROLLUP, or null.
export type GroupByModifier = { type: 'origin'; value: 'with rollup' } | null

export interface GroupByNode {
  columns: Expr[]
  modifiers: [GroupByModifier]
}

// Peggy's order_by_element: { expr, type }. type is the uppercase keyword, or null when absent.
export interface OrderByItem {
  expr: Expr
  type: 'ASC' | 'DESC' | null
}

// Peggy's limit_clause: seperator is '' for one value, ',' for `n,m`, or 'offset' for `n OFFSET m`.
export type LimitSeparator = '' | ',' | 'offset'

export interface LimitNode {
  seperator: LimitSeparator
  value: Expr[]
}

export interface SelectParse {
  columns: ColumnNode[]
  from: FromNode[] | null
  where: Expr | null
  groupby: GroupByNode | null
  having: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
  columnList: ColumnListEntry[]
  tableList: string[]
}

// Peggy's base table reference: `{ db, table, as }`. db is null when the name is undotted.
export interface FromNode {
  db: string | null
  table: string
  as: string | null
}

export interface SelectDecline {
  decline: DeclineInfo | null
}

type ExprResult = Expr | NoMatch
type AliasResult = string | null | NoMatch
type OperatorMatcher = (token: Token | undefined) => string | null

function isWord(token: Token | undefined, upper: string): token is WordToken {
  return Boolean(token) && token?.kind === 'word' && token.upper === upper
}

function isOp(token: Token | undefined, text: string): token is OperatorToken {
  return Boolean(token) && token?.kind === 'op' && token.text === text
}

function quotedOrPlain(part: { text: string, quoted: boolean }): string | QuotedPart {
  return part.quoted ? { type: 'backticks_quote_string', value: part.text } : part.text
}

function binaryNode(operator: string, left: Expr, right: Expr): BinaryNode {
  return { type: 'binary_expr', operator, left, right }
}

function unaryNode(operator: string, expr: Expr): UnaryNode {
  return { type: 'unary_expr', operator, expr }
}

// Lazy token source. A token is read from the input only when the parser asks for it, and
// it is kept in `buffer` so repeated lookahead does not rescan it. `at(i)` returns the token
// with index i, or undefined at the end of input or after a scan failure. A scan failure is
// recorded in `failed`, and the parser then declines with that reason.
class TokenStream {
  private readonly input: string
  private readonly buffer: Token[] = []
  private scanPos = 0
  private done = false
  failed: DeclineInfo | null = null

  constructor(input: string) {
    this.input = input
  }

  at(index: number): Token | undefined {
    while (this.buffer.length <= index && !this.done) {
      const next = lexToken(this.input, this.scanPos)
      if (next === LEX_END) {
        this.done = true
      } else if (next === LEX_FAIL) {
        this.done = true
        this.failed = { reason: `scan:${lexError.reason}`, pos: lexError.pos, token: lexError.token }
      } else {
        this.buffer.push(next)
        this.scanPos = next.end
      }
    }
    return this.buffer[index]
  }
}

class FastSelectParser {
  private readonly stream: TokenStream
  private index: number
  private readonly columnList: ColumnListEntry[]
  decline: DeclineInfo | null

  constructor(stream: TokenStream) {
    this.stream = stream
    this.index = 0
    this.columnList = []
    this.decline = null
  }

  private tokenAt(index: number): Token | undefined {
    return this.stream.at(index)
  }

  private current(): Token | undefined {
    return this.tokenAt(this.index)
  }

  private peekAt(offset: number): Token | undefined {
    return this.tokenAt(this.index + offset)
  }

  // Records the first decline. Later declines keep the first reason.
  private fail(reason: string, token: Token | undefined | null): NoMatch {
    if (!this.decline) {
      this.decline = {
        reason,
        pos   : token ? token.pos : null,
        token : token ? token.text : null,
      }
    }
    return NO_MATCH
  }

  private atEnd(): boolean {
    return this.tokenAt(this.index) === undefined
  }

  // Left-associative chain: operand (op operand)*. matchOp returns the operator
  // text for the current token, or null when the token does not extend the chain.
  private chain(parseOperand: () => ExprResult, matchOp: OperatorMatcher): ExprResult {
    let left = parseOperand.call(this)
    if (left === NO_MATCH) return NO_MATCH
    for (;;) {
      const operator = matchOp(this.current())
      if (operator === null) return left
      this.index += 1
      const right = parseOperand.call(this)
      if (right === NO_MATCH) return NO_MATCH
      left = binaryNode(operator, left, right)
    }
  }

  // expr: or_expr.
  parseExpr(): ExprResult {
    return this.parseOr()
  }

  // or_expr: KW_OR.
  private parseOr(): ExprResult {
    return this.chain(this.parseXor, token => (isWord(token, 'OR') ? 'OR' : null))
  }

  // xor_expr: OPERATOR_XOR.
  private parseXor(): ExprResult {
    return this.chain(this.parseAnd, token => (isWord(token, 'XOR') ? 'XOR' : null))
  }

  // and_expr: KW_AND or OPERATOR_AND (&&).
  private parseAnd(): ExprResult {
    return this.chain(this.parseNot, token => {
      if (isWord(token, 'AND')) return 'AND'
      if (isOp(token, '&&')) return '&&'
      return null
    })
  }

  // not_expr: KW_NOT not_expr, otherwise comparison_expr.
  private parseNot(): ExprResult {
    const token = this.current()
    if (!isWord(token, 'NOT')) return this.parseComparison()
    // `NOT (` is parsed as a function call named NOT, so it declines.
    if (isOp(this.peekAt(1), '(')) return this.fail('function-not', token)
    // `NOT .5e1` is a column reference (table NOT, column 5e1) in Peggy.
    const next = this.peekAt(1)
    if (next && next.kind === 'number' && next.parts.intDigits === '' && next.parts.exp) {
      return this.fail('column-reference', next)
    }
    this.index += 1
    const expr = this.parseNot()
    if (expr === NO_MATCH) return NO_MATCH
    return unaryNode('NOT', expr)
  }

  // comparison_expr: comparison operators and the predicates IS, [NOT] BETWEEN, [NOT] IN and
  // [NOT] LIKE share one level and fold left. The grammar attaches a trailing IN to the whole
  // comparison chain, which is the same result as this left fold.
  private parseComparison(): ExprResult {
    let left = this.parseBitOr()
    if (left === NO_MATCH) return NO_MATCH
    for (;;) {
      const token = this.current()
      if (token && token.kind === 'op' && COMPARISON_OPS.has(token.text)) {
        this.index += 1
        const right = this.parseBitOr()
        if (right === NO_MATCH) return NO_MATCH
        left = binaryNode(token.text, left, right)
      } else if (isWord(token, 'IS')) {
        this.index += 1
        const negated = isWord(this.current(), 'NOT')
        if (negated) this.index += 1
        let right: Expr | NoMatch
        if (isWord(this.current(), 'UNKNOWN')) {
          right = { type: 'origin', value: 'UNKNOWN' } as unknown as Expr
          this.index += 1
        } else {
          right = this.parseBitOr()
        }
        if (right === NO_MATCH) return NO_MATCH
        left = binaryNode(negated ? 'IS NOT' : 'IS', left, right)
      } else if (isWord(token, 'BETWEEN') || (isWord(token, 'NOT') && isWord(this.peekAt(1), 'BETWEEN'))) {
        const negated = isWord(token, 'NOT')
        this.index += negated ? 2 : 1
        const begin = this.parseBitOr()
        if (begin === NO_MATCH) return NO_MATCH
        if (!isWord(this.current(), 'AND')) return this.fail('between', this.current())
        this.index += 1
        const end = this.parseBitOr()
        if (end === NO_MATCH) return NO_MATCH
        const range = { type: 'expr_list', value: [begin, end] } as unknown as Expr
        left = binaryNode(negated ? 'NOT BETWEEN' : 'BETWEEN', left, range)
      } else if (isWord(token, 'IN') || (isWord(token, 'NOT') && isWord(this.peekAt(1), 'IN'))) {
        const negated = isWord(token, 'NOT')
        this.index += negated ? 2 : 1
        if (!isOp(this.current(), '(')) return this.fail('in-list', this.current())
        this.index += 1
        const values = this.parseExprList()
        if (values === NO_MATCH) return NO_MATCH
        if (!isOp(this.current(), ')')) return this.fail('unexpected-token', this.current())
        this.index += 1
        left = binaryNode(negated ? 'NOT IN' : 'IN', left, values)
      } else if (isWord(token, 'LIKE') || (isWord(token, 'NOT') && isWord(this.peekAt(1), 'LIKE'))) {
        const negated = isWord(token, 'NOT')
        this.index += negated ? 2 : 1
        // Only one single-quoted pattern is in the subset. Adjacent strings, other literal
        // kinds, and column or expression operands decline, and so does ESCAPE.
        const pattern = this.current()
        if (!pattern || pattern.kind !== 'string') return this.fail('like-operand', pattern)
        const after = this.peekAt(1)
        if (after && after.kind === 'string') return this.fail('like-operand', after)
        this.index += 1
        if (isWord(this.current(), 'ESCAPE')) return this.fail('like-escape', this.current())
        const right = { type: 'single_quote_string', value: pattern.value } as unknown as Expr
        left = binaryNode(negated ? 'NOT LIKE' : 'LIKE', left, right)
      } else {
        return left
      }
    }
  }

  // expr_list: expr (',' expr)*, as used by IN (...).
  private parseExprList(): Expr | NoMatch {
    const values: Expr[] = []
    for (;;) {
      const value = this.parseExpr()
      if (value === NO_MATCH) return NO_MATCH
      values.push(value)
      if (!isOp(this.current(), ',')) break
      this.index += 1
    }
    return { type: 'expr_list', value: values } as unknown as Expr
  }

  // where_clause: or_and_where_expr. The grammar's tail only ever sees a comma, because every
  // AND, OR, XOR, && and || is consumed inside expr. A comma list becomes an expr_list.
  private parseWhere(): ExprResult {
    const first = this.parseExpr()
    if (first === NO_MATCH) return NO_MATCH
    if (!isOp(this.current(), ',')) return first
    const values: Expr[] = [first]
    while (isOp(this.current(), ',')) {
      this.index += 1
      const value = this.parseExpr()
      if (value === NO_MATCH) return NO_MATCH
      values.push(value)
    }
    return { type: 'expr_list', value: values } as unknown as Expr
  }

  private parseBitOr(): ExprResult {
    return this.chain(this.parseBitAnd, token => (isOp(token, '|') ? '|' : null))
  }

  private parseBitAnd(): ExprResult {
    return this.chain(this.parseShift, token => (isOp(token, '&') ? '&' : null))
  }

  private parseShift(): ExprResult {
    return this.chain(this.parseAdditive, token => {
      if (isOp(token, '<<')) return '<<'
      if (isOp(token, '>>')) return '>>'
      return null
    })
  }

  private parseAdditive(): ExprResult {
    return this.chain(this.parseMultiplicative, token => {
      if (isOp(token, '+')) return '+'
      if (isOp(token, '-')) return '-'
      return null
    })
  }

  // multiplicative_expr: `*`, `/`, `%`, DIV, MOD and `||`. The grammar puts `||`
  // at this level, not at the OR level.
  private parseMultiplicative(): ExprResult {
    return this.chain(this.parseBitXor, token => {
      if (isOp(token, '*')) return '*'
      if (isOp(token, '/')) return '/'
      if (isOp(token, '%')) return '%'
      if (isOp(token, '||')) return '||'
      if (isWord(token, 'DIV')) return 'DIV'
      if (isWord(token, 'MOD')) return 'MOD'
      return null
    })
  }

  private parseBitXor(): ExprResult {
    return this.chain(this.parseUnary, token => (isOp(token, '^') ? '^' : null))
  }

  // unary_expr_or_primary. A sign directly before digits belongs to the literal.
  // A sign followed by a space or by a non-digit is a unary operator.
  private parseUnary(): ExprResult {
    const token = this.current()
    if (token && (isOp(token, '-') || isOp(token, '+'))) {
      const next = this.peekAt(1)
      if (next && next.kind === 'number' && next.pos === token.end && next.parts.intDigits !== '') {
        this.index += 2
        return numericLiteral(token.text, next.parts)
      }
    }
    if (token && token.kind === 'op' && UNARY_OPS.has(token.text)) {
      this.index += 1
      const operand = this.parseUnary()
      if (operand === NO_MATCH) return NO_MATCH
      return unaryNode(token.text, operand)
    }
    return this.parsePrimary()
  }

  private parsePrimary(): ExprResult {
    const token = this.current()
    if (!token) return this.fail('unexpected-end', null)
    if (token.kind === 'number') {
      this.index += 1
      return numericLiteral('', token.parts)
    }
    if (token.kind === 'string') return this.parseStringRun()
    // Peggy also records double-quoted expressions in columnList, which this path does not
    // reproduce yet, so they decline.
    if (token.kind === 'dq') return this.fail('double-quote', token)
    if (token.kind === 'qident') return this.parseColumnRef()
    if (token.kind === 'word') return this.parseWordPrimary(token)
    if (isOp(token, '(')) return this.parseParenthesized()
    return this.fail('unexpected-token', token)
  }

  // Adjacent single-quoted literals concatenate.
  private parseStringRun(): StringNode {
    let value = ''
    let current = this.current()
    while (current && current.kind === 'string') {
      value += current.value
      this.index += 1
      current = this.current()
    }
    return { type: 'single_quote_string', value }
  }

  private parseWordPrimary(token: WordToken): ExprResult {
    if (token.upper === 'CAST' && isOp(this.peekAt(1), '(')) return this.parseCast()
    if (isOp(this.peekAt(1), '(')) {
      if (AGGREGATE_FUNCTIONS.has(token.upper)) return this.parseAggregate(token)
      return this.parseFunction(token)
    }
    if (token.upper === 'CASE') return this.parseCase()
    if (token.upper === 'TRUE' || token.upper === 'FALSE') {
      this.index += 1
      return { type: 'bool', value: token.upper === 'TRUE' }
    }
    if (token.upper === 'NULL') {
      this.index += 1
      return { type: 'null', value: null }
    }
    if (RESERVED_WORDS.has(token.upper)) return this.fail('reserved-word', token)
    return this.parseColumnRef()
  }

  // A column reference: name, t.name, or d.t.name. Each part is an unquoted word or a
  // backtick identifier. Words after a dot may be keywords, as in the grammar. Only
  // the forms the grammar accepts with these exact shapes are returned. A trailing
  // dot or a fourth part declines.
  // columnList behaves as a set: a repeated entry is kept once, at its first position.
  private addColumnEntry(entry: string): void {
    if (!this.columnList.includes(entry)) this.columnList.push(entry)
  }

  private parseColumnRef(): ExprResult {
    const first = this.current()
    const parts: Array<{ text: string, quoted: boolean }> = []
    let index = this.index
    for (;;) {
      const part = this.tokenAt(index)
      if (!part) return this.fail('unexpected-end', null)
      if (part.kind === 'word') {
        // An unquoted first part must not be a reserved word.
        if (parts.length === 0 && RESERVED_WORDS.has(part.upper)) return this.fail('reserved-word', part)
        parts.push({ text: part.text, quoted: false })
      } else if (part.kind === 'qident') {
        parts.push({ text: part.value, quoted: true })
      } else {
        return this.fail('column-reference', part)
      }
      index += 1
      const dot = this.tokenAt(index)
      if (!isOp(dot, '.')) break
      index += 1
      if (parts.length === 3) return this.fail('column-reference', dot)
    }
    if (parts.length === 1 && isOp(this.tokenAt(index), '(')) return this.fail('function', first)
    const after = this.tokenAt(index)
    if (after?.kind === 'word' && after.upper === 'COLLATE') return this.fail('collate', after)
    this.index = index
    const column = parts[parts.length - 1].text
    if (parts.length === 1) {
      this.addColumnEntry(`select::null::${column}`)
      return { type: 'column_ref', table: null, column, collate: null }
    }
    if (parts.length === 2) {
      this.addColumnEntry(`select::${parts[0].text}::${column}`)
      return { type: 'column_ref', table: quotedOrPlain(parts[0]), column, collate: null }
    }
    this.addColumnEntry(`select::${parts[0].text}::${parts[1].text}::${column}`)
    return { type: 'column_ref', db: quotedOrPlain(parts[0]), table: quotedOrPlain(parts[1]), column, collate: null }
  }

  // Generic function call. Only names in SIMPLE_FUNCTIONS are accepted.
  private parseFunction(nameToken: WordToken): ExprResult {
    if (!SIMPLE_FUNCTIONS.has(nameToken.upper)) return this.fail('function', nameToken)
    this.index += 2
    const args: Expr[] = []
    if (!isOp(this.current(), ')')) {
      const first = this.parseExpr()
      if (first === NO_MATCH) return NO_MATCH
      args.push(first)
      while (isOp(this.current(), ',')) {
        this.index += 1
        const arg = this.parseExpr()
        if (arg === NO_MATCH) return NO_MATCH
        args.push(arg)
      }
    }
    if (!isOp(this.current(), ')')) return this.fail('unexpected-token', this.current())
    this.index += 1
    if (isWord(this.current(), 'OVER')) return this.fail('window', this.current())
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
  private parseAggregate(nameToken: WordToken): ExprResult {
    this.index += 2
    const name = nameToken.upper
    if (name === 'COUNT' && isOp(this.current(), '*')) {
      this.index += 1
      if (!isOp(this.current(), ')')) return this.fail('unexpected-token', this.current())
      this.index += 1
      if (isWord(this.current(), 'OVER')) return this.fail('window', this.current())
      return {
        type: 'aggr_func',
        name,
        args: { expr: { type: 'star', value: '*' } as unknown as Expr },
        over: null,
      } as unknown as Expr
    }
    let distinct: 'DISTINCT' | null = null
    if (isWord(this.current(), 'DISTINCT')) {
      distinct = 'DISTINCT'
      this.index += 1
    }
    const expr = this.parseExpr()
    if (expr === NO_MATCH) return NO_MATCH
    if (!isOp(this.current(), ')')) return this.fail('unexpected-token', this.current())
    this.index += 1
    if (isWord(this.current(), 'OVER')) return this.fail('window', this.current())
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
  private parseCast(): ExprResult {
    this.index += 2
    const expr = this.parseExpr()
    if (expr === NO_MATCH) return NO_MATCH
    if (!isWord(this.current(), 'AS')) return this.fail('unexpected-token', this.current())
    this.index += 1
    const typeToken = this.current()
    if (typeToken?.kind !== 'word' || !CAST_TARGETS.has(typeToken.upper)) {
      return this.fail('cast-target', typeToken ?? null)
    }
    this.index += 1
    let dataType = typeToken.upper
    if ((dataType === 'SIGNED' || dataType === 'UNSIGNED') && isWord(this.current(), 'INTEGER')) {
      this.index += 1
    }
    if (isOp(this.current(), '(') || isWord(this.current(), 'CHARACTER') || isWord(this.current(), 'CHARSET')
      || isWord(this.current(), 'ARRAY')) {
      return this.fail('cast-target', this.current())
    }
    if (!isOp(this.current(), ')')) return this.fail('unexpected-token', this.current())
    this.index += 1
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
  private parseCase(): ExprResult {
    this.index += 1
    let operand: Expr | null = null
    if (!isWord(this.current(), 'WHEN')) {
      const parsed = this.parseExpr()
      if (parsed === NO_MATCH) return NO_MATCH
      operand = parsed
    }
    const args: Array<Record<string, unknown>> = []
    while (isWord(this.current(), 'WHEN')) {
      this.index += 1
      const cond = this.parseExpr()
      if (cond === NO_MATCH) return NO_MATCH
      if (isOp(this.current(), ',')) return this.fail('case-condition-list', this.current())
      if (!isWord(this.current(), 'THEN')) return this.fail('unexpected-token', this.current())
      this.index += 1
      const result = this.parseExpr()
      if (result === NO_MATCH) return NO_MATCH
      args.push({ type: 'when', cond, result })
    }
    if (args.length === 0) return this.fail('unexpected-token', this.current())
    if (isWord(this.current(), 'ELSE')) {
      this.index += 1
      const result = this.parseExpr()
      if (result === NO_MATCH) return NO_MATCH
      args.push({ type: 'else', result })
    }
    if (!isWord(this.current(), 'END')) return this.fail('unexpected-token', this.current())
    this.index += 1
    if (isWord(this.current(), 'CASE')) return this.fail('case-end-case', this.current())
    return { type: 'case', expr: operand, args } as unknown as Expr
  }

  // Parenthesized expression. The grammar sets parentheses on the inner node.
  private parseParenthesized(): ExprResult {
    this.index += 1
    const inner = this.parseExpr()
    if (inner === NO_MATCH) return NO_MATCH
    if (!isOp(this.current(), ')')) return this.fail('unexpected-token', this.current())
    this.index += 1
    inner.parentheses = true
    return inner
  }

  // alias_clause. Returns NO_MATCH when the alias is outside the subset, null when
  // there is no alias, and the alias text otherwise.
  private parseAlias(): AliasResult {
    const token = this.current()
    if (token?.kind === 'word' && token.upper === 'AS') {
      const name = this.peekAt(1)
      if (name?.kind === 'qident') {
        this.index += 2
        return name.value
      }
      if (!name || name.kind !== 'word') return this.fail('alias', token)
      // The grammar throws on a reserved word after AS, so that input must fall back.
      if (RESERVED_WORDS.has(name.upper)) return this.fail('reserved-alias', name)
      this.index += 2
      return name.text
    }
    if (token?.kind === 'qident') {
      this.index += 1
      return token.value
    }
    if (token && token.kind === 'word') {
      if (RESERVED_WORDS.has(token.upper)) return null
      this.index += 1
      return token.text
    }
    return null
  }

  // Star item: `*`, `tbl.*`, `db.tbl.*`. Returns null when the item is not a star.
  // The column list entry is `select::<table>::(.*)` with the table or db and table as
  // written. A star with no table records `select::null::(.*)`.
  private parseStarItem(): ColumnNode | NoMatch | null {
    const first = this.current()
    if (first?.kind === 'op' && first.text === '*') {
      this.index += 1
      this.addColumnEntry('select::null::(.*)')
      return { expr: { type: 'column_ref', table: null, column: '*' } as ColumnRefNode, as: null }
    }
    if (!first || (first.kind !== 'word' && first.kind !== 'qident')) return null
    // Look ahead: parts separated by dots, the last being `*`.
    const parts: Array<{ text: string, quoted: boolean }> = []
    let index = this.index
    for (;;) {
      const part = this.tokenAt(index)
      if (!part) return null
      if (part.kind === 'word') {
        if (parts.length === 0 && RESERVED_WORDS.has(part.upper)) return null
        parts.push({ text: part.text, quoted: false })
      } else if (part.kind === 'qident') {
        parts.push({ text: part.value, quoted: true })
      } else {
        return null
      }
      index += 1
      if (!isOp(this.tokenAt(index), '.')) return null
      index += 1
      if (isOp(this.tokenAt(index), '*')) {
        index += 1
        break
      }
      if (parts.length === 2) return null
    }
    this.index = index
    if (parts.length === 1) {
      this.addColumnEntry(`select::${parts[0].text}::(.*)`)
      return { expr: { type: 'column_ref', table: parts[0].text, column: '*' } as ColumnRefNode, as: null }
    }
    this.addColumnEntry(`select::${parts[0].text}::${parts[1].text}::(.*)`)
    return { expr: { type: 'column_ref', db: parts[0].text, table: parts[1].text, column: '*' } as ColumnRefNode, as: null }
  }

  // column_list_item: a star item, or an expr followed by an optional alias.
  private parseItem(): ColumnNode | NoMatch {
    const star = this.parseStarItem()
    if (star !== null) return star
    const expr = this.parseExpr()
    if (expr === NO_MATCH) return NO_MATCH
    const alias = this.parseAlias()
    if (alias === NO_MATCH) return NO_MATCH
    if (expr.type === 'single_quote_string') this.addColumnEntry(`select::null::${expr.value}`)
    return { expr, as: alias }
  }

  // One table reference: `[db.]table [[AS] alias]`. Each name is a bare word or a backtick
  // identifier. Returns NO_MATCH for anything else, including PARTITION, index hints, and
  // a dual or parenthesized source.
  private parseTableRef(): FromNode | NoMatch {
    const first = this.current()
    if (!first || (first.kind !== 'word' && first.kind !== 'qident')) return this.fail('table-ref', first)
    if (first.kind === 'word' && RESERVED_WORDS.has(first.upper)) return this.fail('reserved-word', first)
    const names: Array<{ text: string, quoted: boolean }> = []
    let index = this.index
    for (;;) {
      const part = this.tokenAt(index)
      if (!part) return this.fail('unexpected-end', null)
      if (part.kind === 'word') {
        if (RESERVED_WORDS.has(part.upper)) return this.fail('reserved-word', part)
        names.push({ text: part.text, quoted: false })
      } else if (part.kind === 'qident') {
        names.push({ text: part.value, quoted: true })
      } else {
        return this.fail('table-ref', part)
      }
      index += 1
      if (!isOp(this.tokenAt(index), '.')) break
      index += 1
      if (names.length === 2) return this.fail('table-ref', this.tokenAt(index))
    }
    this.index = index
    const table = names[names.length - 1].text
    const db = names.length === 2 ? names[0].text : null
    // The alias follows the same rules as a select-list alias.
    const alias = this.parseAlias()
    if (alias === NO_MATCH) return NO_MATCH
    // After a table, only a comma, WHERE, a clause handled by parseSelect, or the end of the
    // statement is accepted. Any other token could start a join, a hint, a partition, or a
    // clause that is not handled yet.
    const after = this.current()
    if (after !== undefined && !isOp(after, ',') && !isWord(after, 'WHERE') && !isSelectTail(after)) {
      return this.fail('table-ref', after)
    }
    return { db, table, as: alias }
  }

  // FROM list: comma-separated table references. Joins, derived tables, and other
  // forms are declined by parseTableRef, so the list only holds plain references.
  private parseFrom(): FromNode[] | NoMatch {
    const list: FromNode[] = []
    for (;;) {
      const ref = this.parseTableRef()
      if (ref === NO_MATCH) return NO_MATCH
      list.push(ref)
      if (!isOp(this.current(), ',')) break
      this.index += 1
    }
    return list
  }

  // select_stmt for the subset: SELECT, comma-separated items, an optional FROM list,
  // then end of input.
  parseSelect(): SelectParse | NoMatch {
    if (!isWord(this.current(), 'SELECT')) return this.fail('not-select', this.current())
    this.index += 1
    // Query options and modifiers (SQL_NO_CACHE, HIGH_PRIORITY, ...) sit between SELECT and the
    // columns. The fast path does not model them, and a column read would give a wrong AST.
    const headWord = this.current()
    if (headWord?.kind === 'word' && SELECT_OPTION_WORDS.has(headWord.upper)) {
      return this.fail('select-option', headWord)
    }
    const columns: ColumnNode[] = []
    for (;;) {
      const column = this.parseItem()
      if (column === NO_MATCH) return NO_MATCH
      columns.push(column)
      if (!isOp(this.current(), ',')) break
      this.index += 1
    }
    let from: FromNode[] | null = null
    if (isWord(this.current(), 'FROM')) {
      this.index += 1
      const parsed = this.parseFrom()
      if (parsed === NO_MATCH) return NO_MATCH
      from = parsed
    }
    let where: Expr | null = null
    if (isWord(this.current(), 'WHERE')) {
      this.index += 1
      const parsed = this.parseWhere()
      if (parsed === NO_MATCH) return NO_MATCH
      where = parsed
    }
    // The grammar order is group_by, having, order_by, then limit. Column references are
    // recorded in parse order, so this order also matches the grammar's columnList.
    let groupby: GroupByNode | null = null
    if (isWord(this.current(), 'GROUP') && isWord(this.peekAt(1), 'BY')) {
      this.index += 2
      const groupColumns = this.parseExprArray()
      if (groupColumns === NO_MATCH) return NO_MATCH
      // Peggy records WITH ROLLUP as one fixed origin value. Any other WITH falls through to the
      // trailing-token check.
      let modifier: GroupByModifier = null
      if (isWord(this.current(), 'WITH') && isWord(this.peekAt(1), 'ROLLUP')) {
        this.index += 2
        modifier = { type: 'origin', value: 'with rollup' }
      }
      groupby = { columns: groupColumns, modifiers: [modifier] }
    }
    let having: Expr | null = null
    if (isWord(this.current(), 'HAVING')) {
      this.index += 1
      const parsed = this.parseWhere()
      if (parsed === NO_MATCH) return NO_MATCH
      having = parsed
    }
    let orderby: OrderByItem[] | null = null
    if (isWord(this.current(), 'ORDER') && isWord(this.peekAt(1), 'BY')) {
      this.index += 2
      orderby = []
      for (;;) {
        const expr = this.parseExpr()
        if (expr === NO_MATCH) return NO_MATCH
        let direction: 'ASC' | 'DESC' | null = null
        const keyword = this.current()
        if (isWord(keyword, 'ASC') || isWord(keyword, 'DESC')) {
          direction = keyword.upper as 'ASC' | 'DESC'
          this.index += 1
        }
        orderby.push({ expr, type: direction })
        if (!isOp(this.current(), ',')) break
        this.index += 1
      }
    }
    let limit: LimitNode | null = null
    if (isWord(this.current(), 'LIMIT')) {
      this.index += 1
      const first = this.parseLimitNumber()
      if (first === NO_MATCH) return NO_MATCH
      const values: Expr[] = [first]
      let separator: LimitSeparator = ''
      if (isOp(this.current(), ',')) {
        separator = ','
      } else if (isWord(this.current(), 'OFFSET')) {
        separator = 'offset'
      }
      if (separator !== '') {
        this.index += 1
        const second = this.parseLimitNumber()
        if (second === NO_MATCH) return NO_MATCH
        values.push(second)
      }
      limit = { seperator: separator, value: values }
    }
    if (!this.atEnd()) return this.fail('trailing-token', this.current())
    // Peggy places a star entry after the other entries in columnList when it shares the list
    // (`SELECT *, a`). That order is not reproduced here, so a star with other items declines.
    const hasStar = columns.some((column) => column.expr.type === 'column_ref' && column.expr.column === '*')
    if (hasStar && columns.length > 1) return this.fail('star-with-items', null)
    const finalList = this.finishColumnList(from)
    if (finalList === NO_MATCH) return NO_MATCH
    return {
      columns,
      from,
      where,
      groupby,
      having,
      orderby,
      limit,
      columnList: finalList,
      tableList: collectTables(from),
    }
  }

  // expr (',' expr)*, returned as a plain array. Used by GROUP BY.
  private parseExprArray(): Expr[] | NoMatch {
    const values: Expr[] = []
    for (;;) {
      const value = this.parseExpr()
      if (value === NO_MATCH) return NO_MATCH
      values.push(value)
      if (!isOp(this.current(), ',')) return values
      this.index += 1
    }
  }

  // number_or_param for LIMIT, restricted to plain numbers. A sign counts only when it touches
  // the digits, as in `-1`. `- 1` declines because Peggy rejects it. `?` and other forms decline.
  private parseLimitNumber(): Expr | NoMatch {
    const token = this.current()
    if (token && (isOp(token, '-') || isOp(token, '+'))) {
      const next = this.peekAt(1)
      if (next && next.kind === 'number' && next.pos === token.end && next.parts.intDigits !== '') {
        this.index += 2
        return numericLiteral(token.text, next.parts)
      }
      return this.fail('limit-value', token)
    }
    if (token && token.kind === 'number' && token.parts.intDigits !== '') {
      this.index += 1
      return numericLiteral('', token.parts)
    }
    return this.fail('limit-value', token)
  }

  // Builds the final columnList the way the grammar does. Each FROM item records its real table
  // name and alias. Each entry `select::<q>::<rest>` has its qualifier replaced by the real table
  // name when q is an alias. The result keeps the first occurrence of each entry.
  private finishColumnList(from: FromNode[] | null): ColumnListEntry[] | NoMatch {
    // The grammar runs refreshColumnList once per table ref, after registering that ref.
    // Entries rewritten by an earlier refresh keep their real name, so a later duplicate
    // alias does not change them. Replay the same order here.
    const alias = new Map<string, string>()
    let entries: string[] = [...this.columnList]
    for (const item of from ?? []) {
      alias.set(item.table, item.table)
      if (item.as !== null) alias.set(item.as, item.table)
      const next: string[] = []
      for (const entry of entries) {
        const parts = entry.split('::')
        if (parts[1]) {
          // The grammar reads aliases from a plain object, so a qualifier that names an
          // Object.prototype member gets a prototype value there. Such input declines.
          if (OBJECT_PROTOTYPE_NAMES.has(parts[1])) return this.fail('prototype-name', null)
          const real = alias.get(parts[1])
          if (real !== undefined) parts[1] = real
        }
        const rewritten = parts.join('::')
        if (!next.includes(rewritten)) next.push(rewritten)
      }
      entries = next
    }
    const out: ColumnListEntry[] = []
    for (const entry of entries) {
      if (!out.includes(entry)) out.push(entry)
    }
    return out
  }
}

// Keywords that may follow the FROM list. Each one starts a clause that parseSelect handles.
function isSelectTail(token: Token | undefined): boolean {
  return isWord(token, 'GROUP') || isWord(token, 'HAVING') || isWord(token, 'ORDER') || isWord(token, 'LIMIT')
}

// tableList in the grammar is a Set of `select::<db or null>::<table>` strings, in FROM order.
function collectTables(from: FromNode[] | null): string[] {
  const set = new Set<string>()
  for (const item of from ?? []) set.add(`select::${item.db}::${item.table}`)
  return Array.from(set)
}

// Returns { columns, columnList } on success, or { decline: { reason, pos, token } }.
// A scan failure always declines, even when the parser reached what looked like the end of
// the input. The failure is found by reading to the end, so a successful parse also checks
// that the rest of the input scans cleanly.
export function parseSelectWithoutFrom(input: string): SelectParse | SelectDecline {
  const stream = new TokenStream(input)
  const parser = new FastSelectParser(stream)
  const result = parser.parseSelect()
  if (result === NO_MATCH) {
    return { decline: parser.decline ?? stream.failed }
  }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
