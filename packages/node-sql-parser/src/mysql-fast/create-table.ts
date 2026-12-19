import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { NoMatch } from './ast'
import type { ParseContext } from './context'
import { identAt } from './insert'
import { numericLiteral } from './number'
import RESERVED_WORDS from './reserved-words'
import type { Token } from './scanner'
import { isOp, isWord } from './tokens'

// Column definitions for CREATE TABLE t (...) [ENGINE=name]. The subset:
//   item  = PRIMARY KEY (col [, col]*)  |  col type [option]*
//   type  = INT[(n)] | BIGINT | DOUBLE | TINYINT | SMALLINT | MEDIUMINT | INTEGER | FLOAT | REAL
//         | SERIAL | DECIMAL[(p[, s])] | DEC[(p[, s])] | NUMERIC[(p[, s])] | VARCHAR(n) | CHAR(n)
//         | VARCHAR | CHAR | VARBINARY(n) | VARBINARY | BINARY[(n)] | BIT[(n)] | TIME[(n)]
//         | TIMESTAMP[(n)] | YEAR[(n)] | TEXT | TINYTEXT | MEDIUMTEXT | LONGTEXT | BLOB | TINYBLOB
//         | MEDIUMBLOB | LONGBLOB | ENUM(list) | SET(list) | DATETIME | DATE | JSON | BOOLEAN | BOOL
//   list  = 'value' [, 'value']*, where a value has no quote or backslash in it
//   UNSIGNED follows INT, BIGINT, DOUBLE, DECIMAL, DEC, NUMERIC, REAL, SERIAL and YEAR, with or
//   without their size. The other types decline it.
//   option = NOT NULL | NULL | DEFAULT <plain number or single-quoted string> | AUTO_INCREMENT
//          | PRIMARY KEY | UNIQUE [KEY]
// Table options: ENGINE [=] name, and nothing after it.
//
// Every other form declines, including a repeated option, a sized type that Peggy does not
// shape the same way (BLOB(n) and TEXT(n) among them), a scale without a comma, a string adjacent
// to another string, and a column name containing ':'. The output keys follow the order Peggy's
// grammar builds them. Peggy's column entries are `select::null::<name>` and `create::null::<name>`,
// added for each column in order. A table-level PRIMARY KEY adds no column entries.

// Sizing rules for each type:
//   int      bare, or (n). Suffix is [] or ['UNSIGNED'].
//   decimal  bare, (p), or (p, s). Suffix is [] or ['UNSIGNED'].
//   numeric  bare. Suffix is [] or ['UNSIGNED'] when `unsigned` is set.
//   length   bare, or (n). No suffix.
//   plain    bare only. No suffix.
//   binary   bare, or (n). The sized form has suffix [] and no scale key.
//   bit      bare, or (n). Suffix is []. The sized form has scale null.
//   time     bare, or (n). Suffix is null, and the sized form has no scale key.
//   year     bare, or (n). Suffix is absent when bare and not unsigned, else ['UNSIGNED'] or [].
//   list     (value, ...). Only ENUM and SET use it. No suffix.
//   double   DOUBLE PRECISION: bare, or (p, s). A size with no scale declines, as Peggy's does.
//   charsized CHARACTER and NATIONAL CHAR: (n) only. The sized form has no suffix key.
type Sizing = 'int' | 'decimal' | 'numeric' | 'length' | 'plain' | 'binary' | 'bit' | 'time' | 'year' | 'list' | 'fsp' | 'double' | 'charsized'

interface TypeRule {
  sizing: Sizing
  unsigned: boolean
  // The dataType Peggy writes, when it differs from the keyword (FIXED writes DECIMAL).
  output?: string
  // The dataType for the bare keyword, when it differs from output. Bare CHARACTER is CHAR
  // in MySQL, so it writes CHAR with no suffix key.
  bareOutput?: string
  // True when the keyword needs its size, so the bare form declines.
  needsSize?: boolean
}

const TYPE_RULES: ReadonlyMap<string, TypeRule> = new Map<string, TypeRule>([
  ['INT', { sizing: 'int', unsigned: true }],
  ['DECIMAL', { sizing: 'decimal', unsigned: true }],
  ['DEC', { sizing: 'decimal', unsigned: true }],
  ['NUMERIC', { sizing: 'decimal', unsigned: true }],
  ['BIGINT', { sizing: 'numeric', unsigned: true }],
  ['DOUBLE', { sizing: 'numeric', unsigned: true }],
  ['REAL', { sizing: 'numeric', unsigned: true }],
  ['SERIAL', { sizing: 'numeric', unsigned: true }],
  ['TINYINT', { sizing: 'numeric', unsigned: true }],
  ['SMALLINT', { sizing: 'numeric', unsigned: true }],
  ['MEDIUMINT', { sizing: 'numeric', unsigned: true }],
  ['INTEGER', { sizing: 'numeric', unsigned: true }],
  ['FIXED', { sizing: 'decimal', unsigned: true, output: 'DECIMAL' }],
  ['DOUBLE PRECISION', { sizing: 'double', unsigned: true }],
  ['FLOAT', { sizing: 'numeric', unsigned: false }],
  ['VARCHAR', { sizing: 'length', unsigned: false }],
  ['CHAR', { sizing: 'length', unsigned: false }],
  ['CHARACTER', { sizing: 'charsized', unsigned: false, output: 'CHAR', bareOutput: 'CHAR' }],
  ['NATIONAL CHAR', { sizing: 'charsized', unsigned: false, output: 'CHAR', needsSize: true }],
  ['CHARACTER VARYING', { sizing: 'length', unsigned: false, needsSize: true }],
  ['VARBINARY', { sizing: 'binary', unsigned: false }],
  ['BINARY', { sizing: 'binary', unsigned: false }],
  ['BIT', { sizing: 'bit', unsigned: false }],
  ['TIME', { sizing: 'time', unsigned: false }],
  ['TIMESTAMP', { sizing: 'time', unsigned: false }],
  ['YEAR', { sizing: 'year', unsigned: true }],
  ['ENUM', { sizing: 'list', unsigned: false }],
  ['SET', { sizing: 'list', unsigned: false }],
  ['TEXT', { sizing: 'plain', unsigned: false }],
  ['TINYTEXT', { sizing: 'plain', unsigned: false }],
  ['MEDIUMTEXT', { sizing: 'plain', unsigned: false }],
  ['LONGTEXT', { sizing: 'plain', unsigned: false }],
  ['BLOB', { sizing: 'plain', unsigned: false }],
  ['TINYBLOB', { sizing: 'plain', unsigned: false }],
  ['MEDIUMBLOB', { sizing: 'plain', unsigned: false }],
  ['LONGBLOB', { sizing: 'plain', unsigned: false }],
  ['DATETIME', { sizing: 'fsp', unsigned: false }],
  ['DATE', { sizing: 'plain', unsigned: false }],
  ['JSON', { sizing: 'plain', unsigned: false }],
  ['BOOLEAN', { sizing: 'plain', unsigned: false }],
  ['BOOL', { sizing: 'plain', unsigned: false }],
])

// Type keywords written as two words. parseColumn reads the second word only for these pairs.
const TWO_WORD_TYPES: ReadonlySet<string> = new Set(['DOUBLE PRECISION', 'CHARACTER VARYING', 'NATIONAL CHAR'])

// Longer digit runs decline, so the length stays an exact JavaScript number.
const MAX_SIZE_DIGITS = 9

export type CreateNode = Record<string, unknown>

export interface CreateBody {
  definitions: CreateNode[]
  tableOptions: CreateNode[] | null
}

// One unsigned integer token for a length or scale. Leading zeros parse as Peggy does.
function sizeDigits(p: ParseContext): number | NoMatch {
  const token = p.current()
  if (token?.kind !== 'number' || token.parts.dot || token.parts.exp) {
    return p.fail('type-size', token)
  }
  if (token.parts.intDigits.length > MAX_SIZE_DIGITS) return p.fail('type-size', token)
  p.index += 1
  return Number(token.parts.intDigits)
}

// The parenthesized size after a type name, when one is present.
function parseSize(
  p: ParseContext,
  rule: TypeRule,
): { length: number, scale: number | null } | null | NoMatch {
  if (!isOp(p.current(), '(')) return null
  if (rule.sizing === 'numeric' || rule.sizing === 'plain') return p.fail('type-size', p.current())
  p.index += 1
  if (rule.sizing === 'fsp') {
    // Fractional seconds precision is one digit, 0 through 6, as Peggy's [0-6] accepts.
    const digit = p.current()
    if (digit?.kind !== 'number' || digit.parts.dot || digit.parts.exp) return p.fail('type-size', digit)
    if (digit.parts.intDigits.length !== 1 || digit.parts.intDigits > '6') return p.fail('type-size', digit)
  }
  const length = sizeDigits(p)
  if (length === NO_MATCH) return NO_MATCH
  let scale: number | null = null
  if (isOp(p.current(), ',')) {
    if (rule.sizing !== 'decimal' && rule.sizing !== 'double') return p.fail('type-size', p.current())
    p.index += 1
    const parsedScale = sizeDigits(p)
    if (parsedScale === NO_MATCH) return NO_MATCH
    scale = parsedScale
  }
  if (!isOp(p.current(), ')')) return p.fail('type-size', p.current())
  p.index += 1
  return { length, scale }
}

// The value list of ENUM or SET: ('a', 'b'). Each value is a single-quoted string with no quote
// or backslash in it, and a string may not sit directly against another string.
function parseValueList(p: ParseContext, upper: string): CreateNode | NoMatch {
  if (!isOp(p.current(), '(')) return p.fail('type-size', p.current())
  p.index += 1
  const values: CreateNode[] = []
  for (;;) {
    const token = p.current()
    if (token?.kind !== 'string' || !token.text.startsWith("'")) return p.fail('type-size', token)
    const text = token.text.slice(1, -1)
    if (text.includes("'") || text.includes('\\')) return p.fail('type-size', token)
    p.index += 1
    if (p.current()?.kind === 'string') return p.fail('type-size', p.current())
    values.push({ type: 'single_quote_string', value: text })
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('type-size', p.current())
  p.index += 1
  return { dataType: upper, expr: { type: 'expr_list', value: values, prefix: null, parentheses: true } }
}

// Builds the data type node for the keyword just read as `upper`.
function parseDataType(p: ParseContext, upper: string, rule: TypeRule): CreateNode | NoMatch {
  if (rule.sizing === 'list') return parseValueList(p, upper)
  const name = rule.output ?? upper
  const size = parseSize(p, rule)
  if (size === NO_MATCH) return NO_MATCH
  let unsigned = false
  if (isWord(p.current(), 'UNSIGNED')) {
    if (!rule.unsigned) return p.fail('type-suffix', p.current())
    unsigned = true
    p.index += 1
  }
  const suffix = unsigned ? ['UNSIGNED'] : []
  if (size === null) {
    if (rule.needsSize) return p.fail('type-size', p.current())
    if (rule.bareOutput !== undefined) return { dataType: rule.bareOutput }
    if (rule.sizing === 'plain' || rule.sizing === 'length' || rule.sizing === 'binary' || rule.sizing === 'fsp') {
      return { dataType: name }
    }
    if (rule.sizing === 'time') return { dataType: name, suffix: null }
    if (rule.sizing === 'year' && !unsigned) return { dataType: name }
    return { dataType: name, suffix }
  }
  // DOUBLE PRECISION takes (p, s) only, as Peggy's grammar does.
  if (rule.sizing === 'double' && size.scale === null) return p.fail('type-size', p.current())
  if (rule.sizing === 'charsized') {
    if (unsigned) return p.fail('type-suffix', p.current())
    return { dataType: name, length: size.length, parentheses: true }
  }
  if (rule.sizing === 'length') {
    if (unsigned) return p.fail('type-suffix', p.current())
    return { dataType: name, length: size.length, parentheses: true, suffix: null }
  }
  if (rule.sizing === 'time') {
    return { dataType: name, length: size.length, parentheses: true, suffix: null }
  }
  if (rule.sizing === 'binary' || rule.sizing === 'fsp') {
    return { dataType: name, length: size.length, parentheses: true, suffix: [] }
  }
  if (rule.sizing === 'bit') {
    return { dataType: name, length: size.length, scale: null, parentheses: true, suffix: [] }
  }
  if (rule.sizing === 'year') {
    return { dataType: name, length: size.length, parentheses: true, suffix }
  }
  return { dataType: name, length: size.length, scale: size.scale, parentheses: true, suffix }
}

// The data type for a type keyword that the caller has already consumed, with the same shape Peggy
// gives it in CREATE TABLE. Returns null when the keyword is not a known type. Lists (ENUM, SET)
// are not types for this use and also return null.
export function parseTypeKeyword(p: ParseContext, upper: string): CreateNode | NoMatch | null {
  const rule = TYPE_RULES.get(upper)
  if (rule === undefined || rule.sizing === 'list') return null
  return parseDataType(p, upper, rule)
}

// A bare word that can name a character set or collation: not reserved, and kept in the case it
// was written in, as Peggy keeps it. Returns null for anything else.
function plainWordAt(token: Token | undefined): string | null {
  if (token?.kind !== 'word' || RESERVED_WORDS.has(token.upper)) return null
  return token.text
}

// A single-quoted string with no quote or backslash in it. Returns its text between the quotes.
function plainStringAt(token: Token | undefined): string | null {
  if (token?.kind !== 'string' || !token.text.startsWith("'")) return null
  const text = token.text.slice(1, -1)
  if (text.includes("'") || text.includes('\\')) return null
  return text
}

// Reads the options after a column's type. Options are in any order, and each one appears at
// most once. The object key order is the order the options appear in the source.
// `inAlter` lets an ALTER ADD item stop at FIRST or AFTER, which its caller reads. CREATE TABLE
// still declines both words.
function parseColumnOptions(p: ParseContext, inAlter: boolean): CreateNode | NoMatch {
  const opts: CreateNode = {}
  for (;;) {
    const token = p.current()
    if (token === undefined || isOp(token, ',') || isOp(token, ')')) break
    if (inAlter && (isWord(token, 'FIRST') || isWord(token, 'AFTER'))) break
    if (token.kind !== 'word') return p.fail('column-option', token)
    if (token.upper === 'NOT') {
      if (!isWord(p.peekAt(1), 'NULL')) return p.fail('column-option', p.peekAt(1))
      if ('nullable' in opts) return p.fail('column-option', token)
      opts.nullable = { type: 'not null', value: 'not null' }
      p.index += 2
    } else if (token.upper === 'NULL') {
      if ('nullable' in opts) return p.fail('column-option', token)
      opts.nullable = { type: 'null', value: 'null' }
      p.index += 1
    } else if (token.upper === 'DEFAULT') {
      if ('default_val' in opts) return p.fail('column-option', token)
      const value = parseDefaultValue(p)
      if (value === NO_MATCH) return NO_MATCH
      // Peggy attaches a COLLATE that directly follows the default value to that value node
      // (`default_val.value.collate`), not to the column. The fast path declines that shape.
      if (isWord(p.current(), 'COLLATE')) return p.fail('column-option', p.current())
      opts.default_val = { type: 'default', value }
    } else if (token.upper === 'AUTO_INCREMENT') {
      if ('auto_increment' in opts) return p.fail('column-option', token)
      opts.auto_increment = 'auto_increment'
      p.index += 1
    } else if (token.upper === 'PRIMARY') {
      if (!isWord(p.peekAt(1), 'KEY')) return p.fail('column-option', p.peekAt(1))
      if ('primary_key' in opts) return p.fail('column-option', token)
      opts.primary_key = 'primary key'
      p.index += 2
    } else if (token.upper === 'UNIQUE') {
      if ('unique' in opts) return p.fail('column-option', token)
      if (isWord(p.peekAt(1), 'KEY')) {
        opts.unique = 'unique key'
        p.index += 2
      } else {
        opts.unique = 'unique'
        p.index += 1
      }
    } else if (token.upper === 'CHARACTER') {
      if (!isWord(p.peekAt(1), 'SET')) return p.fail('column-option', p.peekAt(1))
      if ('character_set' in opts) return p.fail('column-option', token)
      const name = plainWordAt(p.peekAt(2))
      if (name === null) return p.fail('column-option', p.peekAt(2))
      opts.character_set = { type: 'CHARACTER SET', value: { type: 'default', value: name }, symbol: null }
      p.index += 3
    } else if (token.upper === 'COLLATE') {
      if ('collate' in opts) return p.fail('column-option', token)
      const name = plainWordAt(p.peekAt(1))
      if (name === null) return p.fail('column-option', p.peekAt(1))
      opts.collate = { type: 'collate', keyword: 'collate', collate: { name, symbol: null } }
      p.index += 2
    } else if (token.upper === 'COMMENT') {
      if ('comment' in opts) return p.fail('column-option', token)
      const text = plainStringAt(p.peekAt(1))
      if (text === null) return p.fail('column-option', p.peekAt(1))
      opts.comment = { type: 'comment', keyword: 'comment', symbol: null, value: { type: 'single_quote_string', value: text } }
      p.index += 2
    } else if (token.upper === 'ON') {
      if (!isWord(p.peekAt(1), 'UPDATE')) return p.fail('column-option', p.peekAt(1))
      if ('on_update' in opts) return p.fail('column-option', token)
      const keyword = p.peekAt(2)
      if (keyword?.kind !== 'word' || keyword.upper !== 'CURRENT_TIMESTAMP') return p.fail('column-option', keyword)
      p.index += 3
      if (!isOp(p.current(), '(')) {
        opts.on_update = { type: 'on update', keyword: 'CURRENT_TIMESTAMP', parentheses: false, expr: null }
      } else {
        const digits = p.peekAt(1)
        if (digits?.kind !== 'number' || digits.parts.dot || digits.parts.exp) return p.fail('column-option', digits)
        if (!isOp(p.peekAt(2), ')')) return p.fail('column-option', p.peekAt(2))
        p.index += 3
        opts.on_update = {
          type: 'on update',
          keyword: 'CURRENT_TIMESTAMP',
          parentheses: true,
          expr: { type: 'expr_list', value: [numericLiteral('', digits.parts)] },
        }
      }
    } else {
      return p.fail('column-option', token)
    }
  }
  return opts
}

// DEFAULT and its value. A bare literal (see parseDefaultLiteral), or a parenthesized expression
// read by the expression parser, as in DEFAULT (a + 1). The expression parser sets parentheses on
// the inner node, as Peggy does. A parenthesized SELECT and a row constructor decline.
function parseDefaultValue(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  if (!isOp(p.current(), '(')) return parseDefaultLiteral(p)
  if (isWord(p.peekAt(1), 'SELECT')) return p.fail('default-value', p.peekAt(1))
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  if ((value as unknown as { type: string }).type === 'expr_list') return p.fail('default-value', p.current())
  return value as unknown as CreateNode
}

// NULL, TRUE, FALSE, CURRENT_TIMESTAMP with optional precision, a signed or unsigned number, a
// single-quoted or double-quoted string, or a bit string, read at the current token. The value of
// a string is its text between the quotes, unchanged, as Peggy keeps it. A string followed directly
// by another string declines.
function parseDefaultLiteral(p: ParseContext): CreateNode | NoMatch {
  const token = p.current()
  // A raw backslash means an escape sequence. Peggy decodes escapes and this path does not slice the
  // decoded text, so any backslash in the raw token declines.
  if (token?.kind === 'string' && token.text.startsWith("'")) {
    if (token.text.includes('\\')) return p.fail('default-value', token)
    p.index += 1
    return { type: 'single_quote_string', value: token.text.slice(1, -1) }
  }
  if (token?.kind === 'dq') {
    if (token.text.includes('\\')) return p.fail('default-value', token)
    if (p.peekAt(1)?.kind === 'dq') return p.fail('double-quote', p.peekAt(1))
    p.index += 1
    return { type: 'double_quote_string', value: token.value }
  }
  if (token?.kind === 'lit' && token.type === 'bit_string') {
    p.index += 1
    return { type: 'bit_string', prefix: null, value: token.value }
  }
  const word = token?.kind === 'word' ? token.text : null
  if (word === 'NULL') {
    p.index += 1
    return { type: 'null', value: null }
  }
  if (token?.kind === 'word' && (token.upper === 'TRUE' || token.upper === 'FALSE')) {
    p.index += 1
    return { type: 'bool', value: token.upper === 'TRUE' }
  }
  if ((word === 'CURRENT_TIMESTAMP' || word === 'LOCALTIMESTAMP') && !isOp(p.peekAt(1), '(')) {
    p.index += 1
    return {
      type: 'function',
      name: { name: [{ type: 'origin', value: word }] },
      over: null,
    }
  }
  if (word === 'CURRENT_TIMESTAMP' || word === 'NOW') {
    if (!isOp(p.peekAt(1), '(')) return p.fail('default-value', p.peekAt(1))
    return parseTimestampCall(p, word)
  }
  if (isOp(token, '-')) {
    // Peggy reads `-1` as one signed number only when the digits touch the sign. `- 1` is a unary
    // expression in the baseline, so a gap between the two tokens declines.
    const digits = p.peekAt(1)
    if (digits?.kind !== 'number' || digits.parts.exp) return p.fail('default-value', digits)
    if (token.end !== digits.pos) return p.fail('default-value', digits)
    p.index += 2
    return { ...numericLiteral('-', digits.parts) }
  }
  if (token?.kind === 'number' && !token.parts.exp) {
    p.index += 1
    return { ...numericLiteral('', token.parts) }
  }
  return p.fail('default-value', token)
}


// CURRENT_TIMESTAMP(), or CURRENT_TIMESTAMP(n) with one plain integer precision, as Peggy builds
// it: name type default, the args expr_list, and over null. The caller has checked that `(` follows
// the name. Any other argument declines.
function parseTimestampCall(p: ParseContext, fnName: string): CreateNode | NoMatch {
  const arg = p.peekAt(2)
  const name = { name: [{ type: 'default', value: fnName }] }
  if (isOp(arg, ')')) {
    p.index += 3
    return { type: 'function', name, args: { type: 'expr_list', value: [] }, over: null }
  }
  if (arg?.kind !== 'number' || arg.parts.dot || arg.parts.exp) return p.fail('default-value', arg)
  if (!isOp(p.peekAt(3), ')')) return p.fail('default-value', p.peekAt(3))
  p.index += 4
  return {
    type: 'function',
    name,
    args: { type: 'expr_list', value: [numericLiteral('', arg.parts)] },
    over: null,
  }
}

export function parseColumn(p: ParseContext, inAlter = false): CreateNode | NoMatch {
  const name = identAt(p, p.current())
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  const typeToken = p.current()
  if (typeToken?.kind !== 'word') return p.fail('column-type', typeToken)
  // Two-word type keywords: DOUBLE PRECISION, CHARACTER VARYING and NATIONAL CHAR. A second word
  // that does not complete one of them leaves the first word as the keyword.
  let typeKey = typeToken.upper
  let width = 1
  const second = p.peekAt(1)
  if (second?.kind === 'word') {
    const pair = `${typeToken.upper} ${second.upper}`
    if (TWO_WORD_TYPES.has(pair)) {
      typeKey = pair
      width = 2
    }
  }
  const rule = TYPE_RULES.get(typeKey)
  if (rule === undefined) return p.fail('column-type', typeToken)
  p.index += width
  const definition = parseDataType(p, typeKey, rule)
  if (definition === NO_MATCH) return NO_MATCH
  // Peggy adds the select entry before the option expressions, which can name other columns, and
  // the create entry after them.
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
  const opts = parseColumnOptions(p, inAlter)
  if (opts === NO_MATCH) return NO_MATCH
  p.addColumnEntry(`create${QSEP}null${QSEP}${escData(name)}`)
  return {
    column: { type: 'column_ref', table: null, column: name, collate: null },
    definition,
    resource: 'column',
    ...opts,
  }
}

// PRIMARY KEY (col [, col]*) as a table-level constraint.
export function parseTablePrimaryKey(p: ParseContext): CreateNode | NoMatch {
  p.index += 2
  if (!isOp(p.current(), '(')) return p.fail('primary-key', p.current())
  p.index += 1
  const parts: CreateNode[] = []
  for (;;) {
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    parts.push({ type: 'column_ref', column: name, order_by: null })
    p.index += 1
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('primary-key', p.current())
  p.index += 1
  return {
    constraint: null,
    definition: parts,
    constraint_type: 'primary key',
    keyword: null,
    index_type: null,
    resource: 'constraint',
    index_options: null,
  }
}

// One item in the parentheses. PRIMARY KEY is checked first, because it is reserved.
function parseItem(p: ParseContext): CreateNode | NoMatch {
  if (isWord(p.current(), 'PRIMARY') && isWord(p.peekAt(1), 'KEY')) return parseTablePrimaryKey(p)
  if (isWord(p.current(), 'KEY')) return parseTableKey(p)
  if (isWord(p.current(), 'UNIQUE')) return parseTableUnique(p)
  return parseColumn(p)
}

// The optional index name before a key's column list. Returns null when the list follows at once.
export function optionalIndexName(p: ParseContext): string | null | NoMatch {
  if (isOp(p.current(), '(')) return null
  const name = identAt(p, p.current())
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  return name
}

// The parenthesized column list of an index, as plain column references with no ordering.
export function parseIndexColumns(p: ParseContext): CreateNode[] | NoMatch {
  if (!isOp(p.current(), '(')) return p.fail('index-column', p.current())
  p.index += 1
  const parts: CreateNode[] = []
  for (;;) {
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    parts.push({ type: 'column_ref', column: name, order_by: null })
    p.index += 1
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('index-column', p.current())
  p.index += 1
  return parts
}

// KEY [name] (col [, col]*) as a table-level index.
function parseTableKey(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  const name = optionalIndexName(p)
  if (name === NO_MATCH) return NO_MATCH
  const definition = parseIndexColumns(p)
  if (definition === NO_MATCH) return NO_MATCH
  return { index: name, definition, keyword: 'key', index_type: null, resource: 'index', index_options: null }
}

// UNIQUE [KEY] [name] (col [, col]*) as a table-level constraint. The constraint type is
// `unique key` when the KEY word is present.
function parseTableUnique(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  let constraintType = 'unique'
  if (isWord(p.current(), 'KEY')) {
    constraintType = 'unique key'
    p.index += 1
  }
  const name = optionalIndexName(p)
  if (name === NO_MATCH) return NO_MATCH
  const definition = parseIndexColumns(p)
  if (definition === NO_MATCH) return NO_MATCH
  return {
    constraint: null,
    definition,
    constraint_type: constraintType,
    keyword: null,
    index_type: null,
    index: name,
    resource: 'constraint',
    index_options: null,
  }
}

// One table option: ENGINE [=] name, or AUTO_INCREMENT [=] n. The engine value is the word in
// uppercase. The auto-increment value is an unsigned integer with no leading zero.
function parseTableOption(p: ParseContext): CreateNode | NoMatch {
  const keyword = p.current()
  if (!isWord(keyword, 'ENGINE') && !isWord(keyword, 'AUTO_INCREMENT') && !isWord(keyword, 'COMMENT')) {
    return p.fail('table-option', keyword)
  }
  p.index += 1
  let symbol: '=' | null = null
  if (isOp(p.current(), '=')) {
    symbol = '='
    p.index += 1
  }
  // COMMENT takes a single-quoted string with no quote or backslash inside, as the column option does.
  // The value keeps the quotes, as Peggy's raw text does.
  if (isWord(keyword, 'COMMENT')) {
    const token = p.current()
    if (plainStringAt(token) === null) return p.fail('table-option', token)
    p.index += 1
    return { keyword: 'comment', symbol, value: token?.text }
  }
  if (isWord(keyword, 'ENGINE')) {
    const value = p.current()
    if (value?.kind !== 'word' || RESERVED_WORDS.has(value.upper)) return p.fail('table-option', value)
    p.index += 1
    return { keyword: 'engine', symbol, value: value.upper }
  }
  const digits = p.current()
  if (digits?.kind !== 'number' || digits.parts.dot || digits.parts.exp) return p.fail('table-option', digits)
  const text = digits.parts.intDigits
  if (text.length > MAX_SIZE_DIGITS || (text.length > 1 && text.startsWith('0'))) {
    return p.fail('table-option', digits)
  }
  p.index += 1
  return { keyword: 'auto_increment', symbol, value: Number(text) }
}

// Table options separated by optional commas, read to the end of the statement.
export function parseTableOptions(p: ParseContext): CreateNode[] | NoMatch {
  const options: CreateNode[] = []
  for (;;) {
    const option = parseTableOption(p)
    if (option === NO_MATCH) return NO_MATCH
    options.push(option)
    // The options end at the select tail. A comma directly before the tail is not accepted, as Peggy rejects it.
    if (p.atEnd() || startsSelectTail(p.current())) break
    if (isOp(p.current(), ',')) p.index += 1
  }
  return options
}

// IGNORE, REPLACE, AS or SELECT after the column list starts the select tail, which create.ts reads.
function startsSelectTail(token: Token | undefined): boolean {
  return isWord(token, 'IGNORE') || isWord(token, 'REPLACE') || isWord(token, 'AS') || isWord(token, 'SELECT')
}

// Reads `( item [, item]* ) [ENGINE ...]` from the current token, which must be '('. The
// statement must end after the last token read, or at a select tail, which the caller reads.
export function parseCreateBody(p: ParseContext): CreateBody | NoMatch {
  p.index += 1
  const definitions: CreateNode[] = []
  for (;;) {
    const item = parseItem(p)
    if (item === NO_MATCH) return NO_MATCH
    definitions.push(item)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('column-list-end', p.current())
  p.index += 1
  let tableOptions: CreateNode[] | null = null
  if (!p.atEnd() && !startsSelectTail(p.current())) {
    const options = parseTableOptions(p)
    if (options === NO_MATCH) return NO_MATCH
    tableOptions = options
  }
  if (!p.atEnd() && !startsSelectTail(p.current())) return p.fail('trailing-token', p.current())
  return { definitions, tableOptions }
}
