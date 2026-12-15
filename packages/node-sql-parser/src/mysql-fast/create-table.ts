import { NO_MATCH } from './ast'
import type { NoMatch } from './ast'
import type { ParseContext } from './context'
import { identAt } from './insert'
import { numericLiteral } from './number'
import RESERVED_WORDS from './reserved-words'
import { isOp, isWord } from './tokens'

// Column definitions for CREATE TABLE t (...) [ENGINE=name]. The subset:
//   item  = PRIMARY KEY (col [, col]*)  |  col type [option]*
//   type  = INT[(n)] | BIGINT | DOUBLE | TINYINT | SMALLINT | MEDIUMINT | INTEGER | FLOAT
//         | DECIMAL[(p[, s])] | VARCHAR(n) | CHAR(n) | VARCHAR | CHAR | TEXT | DATETIME | DATE
//         | JSON | BOOLEAN
//   UNSIGNED follows INT, BIGINT, DOUBLE, DECIMAL and INT(n) or DECIMAL(p[, s]) directly.
//   option = NOT NULL | NULL | DEFAULT <plain number or single-quoted string> | AUTO_INCREMENT
//          | PRIMARY KEY | UNIQUE [KEY]
// Table options: ENGINE [=] name, and nothing after it.
//
// Every other form declines, including a repeated option, a sized type that Peggy does not
// shape the same way, a scale without a comma, a string adjacent to another string, and a
// column name containing ':'. The output keys follow the order Peggy's grammar builds them.
// Peggy's column entries are `select::null::<name>` and `create::null::<name>`, added for each
// column in order. A table-level PRIMARY KEY adds no column entries.

// Sizing rules for each type:
//   int      bare, or (n). Suffix is [] or ['UNSIGNED'].
//   decimal  bare, (p), or (p, s). Suffix is [] or ['UNSIGNED'].
//   numeric  bare. Suffix is [] or ['UNSIGNED'] when `unsigned` is set.
//   length   bare, or (n). No suffix.
//   plain    bare only. No suffix.
type Sizing = 'int' | 'decimal' | 'numeric' | 'length' | 'plain'

interface TypeRule {
  sizing: Sizing
  unsigned: boolean
}

const TYPE_RULES: ReadonlyMap<string, TypeRule> = new Map<string, TypeRule>([
  ['INT', { sizing: 'int', unsigned: true }],
  ['DECIMAL', { sizing: 'decimal', unsigned: true }],
  ['BIGINT', { sizing: 'numeric', unsigned: true }],
  ['DOUBLE', { sizing: 'numeric', unsigned: true }],
  ['TINYINT', { sizing: 'numeric', unsigned: false }],
  ['SMALLINT', { sizing: 'numeric', unsigned: false }],
  ['MEDIUMINT', { sizing: 'numeric', unsigned: false }],
  ['INTEGER', { sizing: 'numeric', unsigned: false }],
  ['FLOAT', { sizing: 'numeric', unsigned: false }],
  ['VARCHAR', { sizing: 'length', unsigned: false }],
  ['CHAR', { sizing: 'length', unsigned: false }],
  ['TEXT', { sizing: 'plain', unsigned: false }],
  ['DATETIME', { sizing: 'plain', unsigned: false }],
  ['DATE', { sizing: 'plain', unsigned: false }],
  ['JSON', { sizing: 'plain', unsigned: false }],
  ['BOOLEAN', { sizing: 'plain', unsigned: false }],
])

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
  const length = sizeDigits(p)
  if (length === NO_MATCH) return NO_MATCH
  let scale: number | null = null
  if (isOp(p.current(), ',')) {
    if (rule.sizing !== 'decimal') return p.fail('type-size', p.current())
    p.index += 1
    const parsedScale = sizeDigits(p)
    if (parsedScale === NO_MATCH) return NO_MATCH
    scale = parsedScale
  }
  if (!isOp(p.current(), ')')) return p.fail('type-size', p.current())
  p.index += 1
  return { length, scale }
}

// Builds the data type node for the keyword just read as `upper`.
function parseDataType(p: ParseContext, upper: string, rule: TypeRule): CreateNode | NoMatch {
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
    if (rule.sizing === 'plain' || rule.sizing === 'length') return { dataType: upper }
    return { dataType: upper, suffix }
  }
  if (rule.sizing === 'length') {
    if (unsigned) return p.fail('type-suffix', p.current())
    return { dataType: upper, length: size.length, parentheses: true, suffix: null }
  }
  return { dataType: upper, length: size.length, scale: size.scale, parentheses: true, suffix }
}

// Reads the options after a column's type. Options are in any order, and each one appears at
// most once. The object key order is the order the options appear in the source.
function parseColumnOptions(p: ParseContext): CreateNode | NoMatch {
  const opts: CreateNode = {}
  for (;;) {
    const token = p.current()
    if (token === undefined || isOp(token, ',') || isOp(token, ')')) break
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
    } else {
      return p.fail('column-option', token)
    }
  }
  return opts
}

// A plain number, or a single-quoted string. The value of a string is its text between the
// quotes, unchanged, as Peggy keeps it. A string followed directly by another string declines.
function parseDefaultValue(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  const token = p.current()
  if (token?.kind === 'string' && token.text.startsWith("'")) {
    p.index += 1
    return { type: 'single_quote_string', value: token.text.slice(1, -1) }
  }
  if (token?.kind === 'number' && !token.parts.dot && !token.parts.exp) {
    p.index += 1
    return { ...numericLiteral('', token.parts) }
  }
  return p.fail('default-value', token)
}

// One column: name, type, options. The caller has not read the name yet.
function parseColumn(p: ParseContext): CreateNode | NoMatch {
  const name = identAt(p, p.current())
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  const typeToken = p.current()
  if (typeToken?.kind !== 'word') return p.fail('column-type', typeToken)
  const rule = TYPE_RULES.get(typeToken.upper)
  if (rule === undefined) return p.fail('column-type', typeToken)
  p.index += 1
  const definition = parseDataType(p, typeToken.upper, rule)
  if (definition === NO_MATCH) return NO_MATCH
  const opts = parseColumnOptions(p)
  if (opts === NO_MATCH) return NO_MATCH
  p.addColumnEntry(`select::null::${name}`)
  p.addColumnEntry(`create::null::${name}`)
  return {
    column: { type: 'column_ref', table: null, column: name, collate: null },
    definition,
    resource: 'column',
    ...opts,
  }
}

// PRIMARY KEY (col [, col]*) as a table-level constraint.
function parseTablePrimaryKey(p: ParseContext): CreateNode | NoMatch {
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
  return parseColumn(p)
}

// ENGINE [=] name, which must end the statement. The value is the word in uppercase.
function parseTableOptions(p: ParseContext): CreateNode[] | NoMatch {
  if (!isWord(p.current(), 'ENGINE')) return p.fail('table-option', p.current())
  p.index += 1
  let symbol: '=' | null = null
  if (isOp(p.current(), '=')) {
    symbol = '='
    p.index += 1
  }
  const value = p.current()
  if (value?.kind !== 'word' || RESERVED_WORDS.has(value.upper)) {
    return p.fail('table-option', value)
  }
  p.index += 1
  return [{ keyword: 'engine', symbol, value: value.upper }]
}

// Reads `( item [, item]* ) [ENGINE ...]` from the current token, which must be '('. The
// statement must end after the last token read.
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
  if (!p.atEnd()) {
    const options = parseTableOptions(p)
    if (options === NO_MATCH) return NO_MATCH
    tableOptions = options
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return { definitions, tableOptions }
}
