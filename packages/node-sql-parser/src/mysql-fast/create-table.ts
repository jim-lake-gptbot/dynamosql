import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { NoMatch } from './ast'
import type { ParseContext } from './context'
import { identAt, isDualPrefix, parseTableName } from './insert'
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
  ['DOUBLE', { sizing: 'double', unsigned: true }],
  ['REAL', { sizing: 'double', unsigned: true }],
  ['SERIAL', { sizing: 'numeric', unsigned: true }],
  ['TINYINT', { sizing: 'numeric', unsigned: true }],
  ['SMALLINT', { sizing: 'numeric', unsigned: true }],
  ['MEDIUMINT', { sizing: 'numeric', unsigned: true }],
  ['INTEGER', { sizing: 'numeric', unsigned: true }],
  ['FIXED', { sizing: 'decimal', unsigned: true, output: 'DECIMAL' }],
  ['DOUBLE PRECISION', { sizing: 'double', unsigned: true }],
  ['FLOAT', { sizing: 'numeric', unsigned: true }],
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

// Numeric sizings that take ZEROFILL after the size and UNSIGNED.
const ZEROFILL_SIZINGS: ReadonlySet<Sizing> = new Set<Sizing>(['int', 'decimal', 'numeric', 'double'])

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
  if (rule.sizing === 'plain') return p.fail('type-size', p.current())
  p.index += 1
  if (rule.sizing === 'fsp') {
    // Fractional seconds precision is one digit, 0 through 6, as Peggy's [0-6] accepts.
    const digit = p.current()
    if (digit?.kind !== 'number' || digit.parts.dot || digit.parts.exp) return p.fail('type-size', digit)
    if (digit.parts.intDigits.length !== 1 || digit.parts.intDigits > '6') return p.fail('type-size', digit)
  }
  const length = sizeDigits(p)
  if (length === NO_MATCH) return NO_MATCH
  // YEAR takes a display width of 2 or 4 only, as Peggy's grammar does.
  if (rule.sizing === 'year' && length !== 2 && length !== 4) return p.fail('type-size', p.current())
  let scale: number | null = null
  if (isOp(p.current(), ',')) {
    if (rule.sizing !== 'decimal' && rule.sizing !== 'double' && rule.sizing !== 'numeric') {
      return p.fail('type-size', p.current())
    }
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
  let zerofill = false
  // UNSIGNED and ZEROFILL come in either order, each at most once. Peggy writes them sorted.
  for (;;) {
    if (!unsigned && isWord(p.current(), 'UNSIGNED')) {
      if (!rule.unsigned) return p.fail('type-suffix', p.current())
      unsigned = true
      p.index += 1
    } else if (!zerofill && isWord(p.current(), 'ZEROFILL') && ZEROFILL_SIZINGS.has(rule.sizing)) {
      zerofill = true
      p.index += 1
    } else {
      break
    }
  }
  const suffix = [...(unsigned ? ['UNSIGNED'] : []), ...(zerofill ? ['ZEROFILL'] : [])]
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
  // DOUBLE, REAL and DOUBLE PRECISION take (p, s) only, as Peggy's grammar does.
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

// A single-quoted string literal, decoded the way the grammar's literal_string does: a doubled
// quote and an unrecognized backslash escape stay raw, \b \f \n \r \t and \uXXXX decode. The
// scanner's string value applies exactly these rules (see scanQuoted), so the token value is the
// grammar value. Returns null for anything else, and callers decline that. A string followed by
// another string (Peggy's adjacent-literal concatenation, grammar literal_string first alternative)
// declines when the next token check sees the second string.
function quotedStringValueAt(token: Token | undefined): string | null {
  if (token?.kind !== 'string' || !token.text.startsWith("'")) return null
  return token.value
}

// One FK action word pair for ON DELETE or ON UPDATE. Returns the lowercased action text.
function referenceActionAt(p: ParseContext): string | NoMatch {
  const first = p.current()
  if (first?.kind !== 'word') return p.fail('reference-option', first)
  if (first.upper === 'RESTRICT' || first.upper === 'CASCADE') {
    p.index += 1
    return first.upper.toLowerCase()
  }
  const second = p.peekAt(1)
  if (second?.kind === 'word') {
    const pair = `${first.upper} ${second.upper}`
    if (pair === 'SET NULL' || pair === 'SET DEFAULT' || pair === 'NO ACTION') {
      p.index += 2
      return pair.toLowerCase()
    }
  }
  return p.fail('reference-option', first)
}

// REFERENCES tbl (col [, col]*) [MATCH FULL|PARTIAL|SIMPLE] [ON DELETE a] [ON UPDATE a], with the ON
// clauses in either order. The current token is REFERENCES. Peggy's AST uses the referenced table
// and columns as written. The referenced columns add select entries to columnList, as Peggy does.
// Peggy rejects a second ON DELETE or ON UPDATE, and the fast path declines that too.
function parseReferenceDefinition(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  if (isDualPrefix(p.current())) return p.fail('table-ref', p.current())
  const tableName = parseTableName(p)
  if (tableName === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), '(')) return p.fail('index-column', p.current())
  p.index += 1
  const definition: CreateNode[] = []
  for (;;) {
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
    definition.push({ type: 'column_ref', table: null, column: name, collate: null })
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('index-column', p.current())
  p.index += 1

  let match: string | null = null
  if (isWord(p.current(), 'MATCH')) {
    const kind = p.peekAt(1)
    if (kind?.kind !== 'word' || !['FULL', 'PARTIAL', 'SIMPLE'].includes(kind.upper)) {
      return p.fail('reference-option', kind)
    }
    match = `match ${kind.upper.toLowerCase()}`
    p.index += 2
  }

  const onAction: CreateNode[] = []
  while (isWord(p.current(), 'ON')) {
    const kw = p.peekAt(1)
    if (kw?.kind !== 'word' || (kw.upper !== 'DELETE' && kw.upper !== 'UPDATE')) {
      return p.fail('reference-option', kw)
    }
    const type = `on ${kw.upper.toLowerCase()}`
    if (onAction.some(item => item.type === type)) return p.fail('reference-option', kw)
    p.index += 2
    const action = referenceActionAt(p)
    if (action === NO_MATCH) return NO_MATCH
    onAction.push({ type, value: { type: 'origin', value: action } })
  }

  return {
    definition,
    table: [{ db: tableName.db, table: tableName.table, as: null }],
    keyword: 'references',
    match,
    on_action: onAction,
  }
}

// Reads the options after a column's type. Options are in any order, and each one appears at
// most once. The object key order is the order the options appear in the source.
// `inAlter` lets an ALTER ADD item stop at FIRST or AFTER, which its caller reads. CREATE TABLE
// still declines both words.
const COLUMN_FORMAT_VALUES = new Set(['FIXED', 'DYNAMIC', 'DEFAULT'])
const STORAGE_VALUES = new Set(['DISK', 'MEMORY'])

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
      const text = quotedStringValueAt(p.peekAt(1))
      if (text === null) return p.fail('column-option', p.peekAt(1))
      opts.comment = { type: 'comment', keyword: 'comment', symbol: null, value: { type: 'single_quote_string', value: text } }
      p.index += 2
    } else if (token.upper === 'ON') {
      if (!isWord(p.peekAt(1), 'UPDATE')) return p.fail('column-option', p.peekAt(1))
      if ('on_update' in opts) return p.fail('column-option', token)
      const keyword = p.peekAt(2)
      // on_update_current_timestamp (grammar :5466): KW_CURRENT_TIMESTAMP, KW_LOCALTIMESTAMP or
      // KW_LOCALTIME with an optional ( expr_list? ), or NOW with a required list. The keyword rules
      // return their canonical uppercase text; the NOW literal keeps the input text. Only an empty
      // or single-plain-integer list is modeled (the grammar's expr_list accepts any expressions).
      if (keyword?.kind !== 'word') return p.fail('column-option', keyword)
      const isNow = keyword.upper === 'NOW'
      let canonical: string | null = null
      if (!isNow && (keyword.upper === 'CURRENT_TIMESTAMP' || keyword.upper === 'LOCALTIMESTAMP' || keyword.upper === 'LOCALTIME')) {
        canonical = keyword.upper
      } else if (isNow) {
        canonical = keyword.text
      } else {
        return p.fail('column-option', keyword)
      }
      // The NOW alternative requires its parentheses; the keyword rules do not.
      if (isNow && !isOp(p.peekAt(3), '(')) return p.fail('column-option', p.peekAt(3))
      p.index += 3
      if (!isOp(p.current(), '(')) {
        opts.on_update = { type: 'on update', keyword: canonical, parentheses: false, expr: null }
      } else {
        p.index += 1
        let expr: CreateNode | null = null
        if (isOp(p.current(), ')')) {
          p.index += 1
        } else {
          const digits = p.current()
          if (digits?.kind !== 'number' || digits.parts.dot || digits.parts.exp) return p.fail('column-option', digits)
          if (!isOp(p.peekAt(1), ')')) return p.fail('column-option', p.peekAt(1))
          expr = { type: 'expr_list', value: [numericLiteral('', digits.parts)] }
          p.index += 2
        }
        opts.on_update = { type: 'on update', keyword: canonical, parentheses: true, expr }
      }
    } else if (token.upper === 'REFERENCES') {
      if ('reference_definition' in opts) return p.fail('column-option', token)
      const ref = parseReferenceDefinition(p)
      if (ref === NO_MATCH) return NO_MATCH
      opts.reference_definition = ref
      // Peggy accepts no column option after an inline REFERENCES, and an ALTER item's FIRST or
      // AFTER is declined here too.
      const next = p.current()
      if (next !== undefined && !isOp(next, ',') && !isOp(next, ')')) return p.fail('column-option', next)
    } else if (token.upper === 'KEY') {
      // A bare KEY after a column is a primary key. Peggy keeps the keyword as 'key', not 'primary key'.
      if ('primary_key' in opts) return p.fail('column-option', token)
      opts.primary_key = 'key'
      p.index += 1
    } else if (token.upper === 'COLUMN_FORMAT') {
      if ('column_format' in opts) return p.fail('column-option', token)
      const value = p.peekAt(1)
      if (value?.kind !== 'word' || !COLUMN_FORMAT_VALUES.has(value.upper)) return p.fail('column-option', value)
      opts.column_format = { type: 'column_format', value: value.upper.toLowerCase() }
      p.index += 2
    } else if (token.upper === 'STORAGE') {
      if ('storage' in opts) return p.fail('column-option', token)
      const value = p.peekAt(1)
      if (value?.kind !== 'word' || !STORAGE_VALUES.has(value.upper)) return p.fail('column-option', value)
      opts.storage = { type: 'storage', value: value.upper.toLowerCase() }
      p.index += 2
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

// NULL, TRUE, FALSE, CURRENT_TIMESTAMP / NOW / LOCALTIME / LOCALTIMESTAMP with an optional empty
// or integer-precision argument list, a signed or unsigned number, a single-quoted or double-quoted
// string, or a bit string, read at the current token. The value of a string is the scanner's decoded
// text, equal to Peggy's literal_string value. A string followed directly by another string declines.
function parseDefaultLiteral(p: ParseContext): CreateNode | NoMatch {
  const token = p.current()
  // A single-quoted string keeps the scanner's decoded value, which applies the grammar's
  // literal_string escape rules: doubled quotes and unrecognized backslash escapes stay raw, while
  // \b \f \n \r \t and \uXXXX decode.
  if (token?.kind === 'string' && token.text.startsWith("'")) {
    p.index += 1
    return { type: 'single_quote_string', value: token.value }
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
  if ((word === 'CURRENT_TIMESTAMP' || word === 'LOCALTIMESTAMP' || word === 'LOCALTIME') && !isOp(p.peekAt(1), '(')) {
    p.index += 1
    return {
      type: 'function',
      name: { name: [{ type: 'origin', value: word }] },
      over: null,
    }
  }
  if (word === 'CURRENT_TIMESTAMP' || word === 'NOW' || word === 'LOCALTIME' || word === 'LOCALTIMESTAMP') {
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

// The optional (N) prefix of one index key part (grammar column_idx_ref, pegjs/mysql.pegjs:3519):
// `LPAREN [0-9]+ RPAREN` right after the column name. The suffix text keeps exactly the shape the
// grammar action writes, `(${parseInt(digits)})`, so `b(010)` writes (10). A non-pure-integer token
// or a value with ASC/DESC after it declines: the raw-case order_by text is unmodeled here.
function parseKeyPartSuffix(p: ParseContext): string | NoMatch | null {
  if (!isOp(p.current(), '(')) return null
  const digits = p.peekAt(1)
  const close = p.peekAt(2)
  if (digits?.kind !== 'number' || digits.text !== digits.parts.intDigits) return p.fail('index-prefix-length', p.current())
  if (!isOp(close, ')')) return p.fail('index-prefix-length', digits)
  p.index += 3
  return `(${String(parseInt(digits.parts.intDigits, 10))})`
}

// PRIMARY KEY (col [(N)] [, col [(N)]]*) as a table-level constraint.
export function parseTablePrimaryKey(p: ParseContext): CreateNode | NoMatch {
  p.index += 2
  if (!isOp(p.current(), '(')) return p.fail('primary-key', p.current())
  p.index += 1
  const parts: CreateNode[] = []
  for (;;) {
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    const suffix = parseKeyPartSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    parts.push(suffix === null
      ? { type: 'column_ref', column: name, order_by: null }
      : { type: 'column_ref', column: name, suffix, order_by: null })
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('primary-key', p.current())
  p.index += 1
  const indexOptions = parseIndexOptionsTail(p)
  if (indexOptions === NO_MATCH) return NO_MATCH
  return {
    constraint: null,
    definition: parts,
    constraint_type: 'primary key',
    keyword: null,
    index_type: null,
    resource: 'constraint',
    index_options: indexOptions,
  }
}

// One item in the parentheses. PRIMARY KEY is checked first, because it is reserved.
function parseItem(p: ParseContext): CreateNode | NoMatch {
  if (isWord(p.current(), 'PRIMARY') && isWord(p.peekAt(1), 'KEY')) return parseTablePrimaryKey(p)
  if (isWord(p.current(), 'KEY')) return parseTableKey(p)
  if (isWord(p.current(), 'UNIQUE')) return parseTableUnique(p)
  // CONSTRAINT [name] UNIQUE ... (grammar create_constraint_unique). Only the UNIQUE branch is
  // modeled; CONSTRAINT before PRIMARY KEY, FOREIGN KEY or CHECK keeps its current decline, as
  // does a CONSTRAINT name that is not followed by UNIQUE.
  if (isWord(p.current(), 'CONSTRAINT') && isUniqueConstraintAhead(p)) return parseTableUnique(p)
  return parseColumn(p)
}

// True when the CONSTRAINT item is the modeled UNIQUE form: UNIQUE directly after CONSTRAINT, or a
// plain name token and then UNIQUE. A `(` or anything else before UNIQUE is not a name. The checks
// avoid isWord on the negative side because its type predicate would exclude word tokens below.
function isUniqueConstraintAhead(p: ParseContext): boolean {
  const next = p.peekAt(1)
  if (next === undefined) return false
  if (next.kind === 'word' && next.upper === 'UNIQUE') return true
  if (isOp(next, '(')) return false
  const second = p.peekAt(2)
  const nameOk = next.kind === 'qident' || (next.kind === 'word' && !RESERVED_WORDS.has(next.upper))
  return nameOk && second !== undefined && second.kind === 'word' && second.upper === 'UNIQUE'
}

// The optional index name before a key's column list. Returns null when the list follows at once.
export function optionalIndexName(p: ParseContext): string | null | NoMatch {
  if (isOp(p.current(), '(')) return null
  const name = identAt(p, p.current())
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  return name
}

// The parenthesized column list of an index, as plain column references with no ordering, each with
// an optional (N) prefix (see parseKeyPartSuffix).
export function parseIndexColumns(p: ParseContext): CreateNode[] | NoMatch {
  if (!isOp(p.current(), '(')) return p.fail('index-column', p.current())
  p.index += 1
  const parts: CreateNode[] = []
  for (;;) {
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    const suffix = parseKeyPartSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    parts.push(suffix === null
      ? { type: 'column_ref', column: name, order_by: null }
      : { type: 'column_ref', column: name, suffix, order_by: null })
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('index-column', p.current())
  p.index += 1
  return parts
}

// The index_options after an index definition's column list. The grammar joins options with spaces
// and only the `USING BTREE | USING HASH` option (its index_type alternative) is modeled, repeated
// as often as it appears. Any other option (KEY_BLOCK_SIZE, WITH PARSER, VISIBLE, INVISIBLE,
// COMMENT) leaves the reader at that token, so the definition-item check that follows declines.
// Returns null when no USING option is present, which is what Peggy stores when the run is absent.
export function parseIndexOptionsTail(p: ParseContext): CreateNode[] | null | NoMatch {
  const options: CreateNode[] = []
  while (isWord(p.current(), 'USING')) {
    p.index += 1
    const token = p.current()
    if (!isWord(token, 'BTREE') && !isWord(token, 'HASH')) return p.fail('index-using', token)
    p.index += 1
    options.push({ keyword: 'using', type: token.upper.toLowerCase() })
  }
  return options.length > 0 ? options : null
}

// KEY [name] (col [, col]*) [USING BTREE | USING HASH]… as a table-level index.
function parseTableKey(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  const name = optionalIndexName(p)
  if (name === NO_MATCH) return NO_MATCH
  const definition = parseIndexColumns(p)
  if (definition === NO_MATCH) return NO_MATCH
  const indexOptions = parseIndexOptionsTail(p)
  if (indexOptions === NO_MATCH) return NO_MATCH
  return { index: name, definition, keyword: 'key', index_type: null, resource: 'index', index_options: indexOptions }
}

// [CONSTRAINT [name]] UNIQUE [KEY] [name] (col [, col]*) [USING BTREE | USING HASH]… as a
// table-level constraint. The constraint type is `unique key` when the KEY word is present. With a
// CONSTRAINT prefix, `keyword` is 'constraint' and `constraint` holds the name (or null).
function parseTableUnique(p: ParseContext): CreateNode | NoMatch {
  let constraint: string | null = null
  let keyword: string | null = null
  if (isWord(p.current(), 'CONSTRAINT')) {
    keyword = 'constraint'
    p.index += 1
    const nameToken = p.current()
    if (!isWord(nameToken, 'UNIQUE') && !isOp(nameToken, '(')) {
      const nm = identAt(p, nameToken)
      if (nm === NO_MATCH) return NO_MATCH
      constraint = nm
      p.index += 1
    }
  }
  if (!isWord(p.current(), 'UNIQUE')) return p.fail('unique-keyword', p.current())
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
  const indexOptions = parseIndexOptionsTail(p)
  if (indexOptions === NO_MATCH) return NO_MATCH
  return {
    constraint,
    definition,
    constraint_type: constraintType,
    keyword,
    index_type: null,
    index: name,
    resource: 'constraint',
    index_options: indexOptions,
  }
}

// A table option that CREATE TABLE and ALTER TABLE both accept, with the output Peggy gives it in
// either statement: { keyword, symbol, value }. The keyword is lowercase and keeps a DEFAULT prefix
// (`default charset`). ROW_FORMAT and ENGINE values are uppercase words. A charset or collation
// value is a bare non-reserved word, kept in its input casing, and becomes { type: 'default', value }.
// Backtick and quoted names decline. The optional `=` sets symbol.
export type SharedTableOption = { keyword: string, symbol: '=' | null, value: string | CreateNode }

const ROW_FORMAT_VALUES: ReadonlySet<string> = new Set(['DEFAULT', 'DYNAMIC', 'FIXED', 'COMPRESSED', 'REDUNDANT', 'COMPACT'])

// True when the current token starts a shared table option: ROW_FORMAT, ENGINE, CHARSET, CHARACTER SET,
// COLLATE, or one of the charset or collation forms with a DEFAULT prefix.
export function isSharedTableOptionStart(p: ParseContext): boolean {
  const token = p.current()
  if (isWord(token, 'ROW_FORMAT') || isWord(token, 'ENGINE') || isWord(token, 'CHARSET') || isWord(token, 'COLLATE')) {
    return true
  }
  if (isWord(token, 'CHARACTER')) return isWord(p.peekAt(1), 'SET')
  if (isWord(token, 'DEFAULT')) {
    const next = p.peekAt(1)
    return isWord(next, 'CHARSET') || isWord(next, 'COLLATE') || (isWord(next, 'CHARACTER') && isWord(p.peekAt(2), 'SET'))
  }
  return false
}

// The optional `=` after a table option keyword. Returns '=' when present, otherwise null.
function optionalEquals(p: ParseContext): '=' | null {
  if (!isOp(p.current(), '=')) return null
  p.index += 1
  return '='
}

// Reads one shared table option at the current token, which isSharedTableOptionStart accepted.
export function parseSharedTableOption(p: ParseContext): SharedTableOption | NoMatch {
  let prefix: string | null = null
  if (isWord(p.current(), 'DEFAULT')) {
    prefix = 'default'
    p.index += 1
  }
  const kw = p.current()
  const upper = kw?.kind === 'word' ? kw.upper : null
  if (upper === 'ROW_FORMAT' || upper === 'ENGINE') {
    // Peggy has no DEFAULT prefix for these two keywords.
    if (prefix !== null) return p.fail('table-option', kw)
    p.index += 1
    const symbol = optionalEquals(p)
    const value = p.current()
    const valueUpper = value?.kind === 'word' ? value.upper : null
    if (valueUpper === null) return p.fail('table-option', value)
    if (upper === 'ROW_FORMAT' && !ROW_FORMAT_VALUES.has(valueUpper)) return p.fail('table-option', value)
    if (upper === 'ENGINE' && RESERVED_WORDS.has(valueUpper)) return p.fail('table-option', value)
    p.index += 1
    return { keyword: upper.toLowerCase(), symbol, value: valueUpper }
  }
  let name: string
  if (upper === 'CHARACTER') {
    if (!isWord(p.peekAt(1), 'SET')) return p.fail('table-option', p.peekAt(1))
    name = 'character set'
    p.index += 2
  } else if (upper === 'CHARSET' || upper === 'COLLATE') {
    name = upper.toLowerCase()
    p.index += 1
  } else {
    return p.fail('table-option', kw)
  }
  const keyword = prefix === null ? name : `${prefix} ${name}`
  const symbol = optionalEquals(p)
  const word = plainWordAt(p.current())
  if (word === null) return p.fail('table-option', p.current())
  p.index += 1
  return { keyword, symbol, value: { type: 'default', value: word } }
}

// One table option: a shared option, AUTO_INCREMENT [=] n, or COMMENT [=] 'text'. The auto-increment
// value is an unsigned integer with no leading zero.
// Table options whose value is an unsigned integer, and the lowercase keyword Peggy emits for each.
const NUMERIC_TABLE_OPTIONS: ReadonlyMap<string, string> = new Map([
  ['AUTO_INCREMENT', 'auto_increment'],
  ['AVG_ROW_LENGTH', 'avg_row_length'],
  ['KEY_BLOCK_SIZE', 'key_block_size'],
  ['MAX_ROWS', 'max_rows'],
  ['MIN_ROWS', 'min_rows'],
  ['STATS_SAMPLE_PAGES', 'stats_sample_pages'],
])

// Table options whose value is a single-quoted string, which Peggy keeps with its quotes.
const STRING_TABLE_OPTIONS: ReadonlyMap<string, string> = new Map([
  ['CONNECTION', 'connection'],
  ['SECONDARY_ENGINE_ATTRIBUTE', 'secondary_engine_attribute'],
])

// COMPRESSION values MySQL 8.4 accepts, which Peggy keeps with their quotes.
const COMPRESSION_VALUES: ReadonlySet<string> = new Set(["'ZLIB'", "'LZ4'", "'NONE'"])

// CHECKSUM and DELAY_KEY_WRITE take any unsigned number. Peggy emits the number text as a string.
// The fast path reads plain integers only; decimals, exponents and hex decline to Peggy.
const BOOLEAN_TABLE_OPTIONS: ReadonlyMap<string, string> = new Map([
  ['CHECKSUM', 'checksum'],
  ['DELAY_KEY_WRITE', 'delay_key_write'],
])

// True when the token starts an option that parseTableOption reads beyond the shared set: COMMENT,
// COMPRESSION, and the numeric, quoted and boolean-style options above.
export function isExtraTableOptionStart(token: Token | undefined): boolean {
  if (token?.kind !== 'word') return false
  return token.upper === 'COMMENT' || token.upper === 'COMPRESSION' || NUMERIC_TABLE_OPTIONS.has(token.upper) ||
    STRING_TABLE_OPTIONS.has(token.upper) || BOOLEAN_TABLE_OPTIONS.has(token.upper)
}

export function parseTableOption(p: ParseContext): CreateNode | NoMatch {
  if (isSharedTableOptionStart(p)) return parseSharedTableOption(p)
  const keyword = p.current()
  const upper = keyword?.kind === 'word' ? keyword.upper : null
  const numericName = upper === null ? undefined : NUMERIC_TABLE_OPTIONS.get(upper)
  const stringName = upper === null ? undefined : STRING_TABLE_OPTIONS.get(upper)
  const booleanName = upper === null ? undefined : BOOLEAN_TABLE_OPTIONS.get(upper)
  if (upper !== 'COMMENT' && upper !== 'COMPRESSION' && numericName === undefined && stringName === undefined && booleanName === undefined) {
    return p.fail('table-option', keyword)
  }
  p.index += 1
  const symbol = optionalEquals(p)
  // COMMENT takes a single-quoted string, decoded like the grammar's literal_string, so `''` and
  // raw-kept escapes stay, while \n-style escapes decode before the value is re-wrapped.
  if (upper === 'COMMENT' || stringName !== undefined || upper === 'COMPRESSION') {
    const token = p.current()
    const text = quotedStringValueAt(token)
    if (text === null) return p.fail('table-option', token)
    if (upper === 'COMPRESSION' && !COMPRESSION_VALUES.has(token?.text ?? '')) return p.fail('table-option', token)
    p.index += 1
    const name = upper === 'COMMENT' ? 'comment' : upper === 'COMPRESSION' ? 'compression' : stringName
    // The grammar re-wraps the decoded literal_string value in single quotes (`'${c.value}'`), so
    // the stored text equals the input only when no escape decodes. COMPRESSION stores the raw text.
    return { keyword: name, symbol, value: upper === 'COMPRESSION' ? token?.text : `'${text}'` }
  }
  const digits = p.current()
  if (digits?.kind !== 'number' || digits.parts.dot || digits.parts.exp) return p.fail('table-option', digits)
  const text = digits.parts.intDigits
  if (booleanName !== undefined) {
    if (digits.text !== text) return p.fail('table-option', digits)
    p.index += 1
    return { keyword: booleanName, symbol, value: text }
  }
  if (text.length > MAX_SIZE_DIGITS || (text.length > 1 && text.startsWith('0'))) {
    return p.fail('table-option', digits)
  }
  p.index += 1
  return { keyword: numericName ?? 'auto_increment', symbol, value: Number(text) }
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
