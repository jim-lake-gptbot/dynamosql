import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { NoMatch } from './ast'
import type { ParseContext } from './context'
import { identAtIndex, parseTableName } from './insert'
import { numericLiteral } from './number'
import {
  C_AFTER, C_AS, C_AUTO_INCREMENT, C_BIT, C_BTREE, C_CASCADE, C_CHARACTER, C_CHARSET, C_COLLATE,
  C_COLUMN_FORMAT, C_COMMENT, C_COMMA, C_COMPRESSION, C_CONSTRAINT, C_CURRENT_TIMESTAMP,
  C_DASH, C_DEFAULT, C_DELETE, C_DQ, C_DUAL, C_ENGINE, C_EQ, C_EOF, C_FAIL, C_FALSE, C_FIRST, C_FULL,
  C_HASH, C_IGNORE, C_KEY, C_LOCALTIME, C_LOCALTIMESTAMP, C_LP, C_MATCH, C_NOT, C_NOW, C_NULL,
  C_NUM, C_ON, C_PRIMARY, C_QIDENT, C_REFERENCES, C_REPLACE, C_RESTRICT, C_RP, C_ROW_FORMAT,
  C_SELECT, C_SET, C_STR, C_TRUE, C_UNIQUE, C_UPDATE, C_USING, C_WORD, CODE_IS_WORD, CODE_UPPER,
} from './codes'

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

// v2 stream reads (port-ddl, patterns per bench-results/port-ef): predicate reads via
// p.codeAt/code/peekCode, declines via p.failAt, payloads via textAt/upperAt/valueAt/partsAt/
// numberTextAt. The type-word ladders stay keyed on the TYPE_RULES map over upperAt — the type
// words (INT/DECIMAL/VARCHAR/…/BIT/UNSIGNED/ZEROFILL) overflow the codebook by design (wordmap.mts),
// so the first-match ORDER of every alternative below is preserved exactly. Dedicated option
// words (NOT/NULL/DEFAULT/AUTO_INCREMENT/PRIMARY/KEY/UNIQUE/CHARACTER/COLLATE/COMMENT/ON/UPDATE/
// REFERENCES/COLUMN_FORMAT/CONSTRAINT/MATCH/FULL/DELETE/RESTRICT/CASCADE/USING/BTREE/HASH/
// ROW_FORMAT/ENGINE/IGNORE/REPLACE/AS/SELECT/SET) compare via codes; STORAGE, PARTIAL, SIMPLE and
// the action pair words stay upperAt payload compares.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

// insert.ts isDualPrefix over an ordinal (identical rule to select.ts/delete.ts).
function isDualPrefixAt(p: ParseContext, index: number): boolean {
  const code = p.stream.codeAt(index)
  return code === C_DUAL || (code === C_WORD && p.stream.upperAt(index).startsWith('DUAL'))
}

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
  const code = p.code()
  if (code !== C_NUM) return p.failAt('type-size', p.index)
  const parts = p.stream.partsAt(p.index)
  if (parts.dot || parts.exp) return p.failAt('type-size', p.index)
  if (parts.intDigits.length > MAX_SIZE_DIGITS) return p.failAt('type-size', p.index)
  p.index += 1
  return Number(parts.intDigits)
}

// The parenthesized size after a type name, when one is present.
function parseSize(
  p: ParseContext,
  rule: TypeRule,
): { length: number, scale: number | null } | null | NoMatch {
  if (p.code() !== C_LP) return null
  if (rule.sizing === 'plain') return p.failAt('type-size', p.index)
  p.index += 1
  if (rule.sizing === 'fsp') {
    // Fractional seconds precision is one digit, 0 through 6, as Peggy's [0-6] accepts.
    const digitCode = p.code()
    if (digitCode !== C_NUM) return p.failAt('type-size', p.index)
    const digitParts = p.stream.partsAt(p.index)
    if (digitParts.dot || digitParts.exp) return p.failAt('type-size', p.index)
    if (digitParts.intDigits.length !== 1 || digitParts.intDigits > '6') return p.failAt('type-size', p.index)
  }
  const length = sizeDigits(p)
  if (length === NO_MATCH) return NO_MATCH
  // YEAR takes a display width of 2 or 4 only, as Peggy's grammar does.
  if (rule.sizing === 'year' && length !== 2 && length !== 4) return p.failAt('type-size', p.index)
  let scale: number | null = null
  if (p.code() === C_COMMA) {
    if (rule.sizing !== 'decimal' && rule.sizing !== 'double' && rule.sizing !== 'numeric') {
      return p.failAt('type-size', p.index)
    }
    p.index += 1
    const parsedScale = sizeDigits(p)
    if (parsedScale === NO_MATCH) return NO_MATCH
    scale = parsedScale
  }
  if (p.code() !== C_RP) return p.failAt('type-size', p.index)
  p.index += 1
  return { length, scale }
}

// The value list of ENUM or SET: ('a', 'b'). Each value is a single-quoted string with no quote
// or backslash in it, and a string may not sit directly against another string.
function parseValueList(p: ParseContext, upper: string): CreateNode | NoMatch {
  if (p.code() !== C_LP) return p.failAt('type-size', p.index)
  p.index += 1
  const values: CreateNode[] = []
  for (;;) {
    // The scanner only assigns C_STR to a `'`-initial literal, so the old `text.startsWith("'")`
    // guard (port-ef precedent, parseStringRun) is implied by the code test.
    if (p.code() !== C_STR) return p.failAt('type-size', p.index)
    const text = p.stream.textAt(p.index).slice(1, -1)
    if (text.includes("'") || text.includes('\\')) return p.failAt('type-size', p.index)
    p.index += 1
    if (p.code() === C_STR) return p.failAt('type-size', p.index)
    values.push({ type: 'single_quote_string', value: text })
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('type-size', p.index)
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
  // UNSIGNED and ZEROFILL come in either order, each at most once. Peggy writes them sorted. Both
  // overflow the codebook (g2), so they are generic-word upperAt compares.
  for (;;) {
    const code = p.code()
    if (!unsigned && code === C_WORD && p.stream.upperAt(p.index) === 'UNSIGNED') {
      if (!rule.unsigned) return p.failAt('type-suffix', p.index)
      unsigned = true
      p.index += 1
    } else if (!zerofill && code === C_WORD && p.stream.upperAt(p.index) === 'ZEROFILL' && ZEROFILL_SIZINGS.has(rule.sizing)) {
      zerofill = true
      p.index += 1
    } else {
      break
    }
  }
  const suffix = [...(unsigned ? ['UNSIGNED'] : []), ...(zerofill ? ['ZEROFILL'] : [])]
  if (size === null) {
    if (rule.needsSize) return p.failAt('type-size', p.index)
    if (rule.bareOutput !== undefined) return { dataType: rule.bareOutput }
    if (rule.sizing === 'plain' || rule.sizing === 'length' || rule.sizing === 'binary' || rule.sizing === 'fsp') {
      return { dataType: name }
    }
    if (rule.sizing === 'time') return { dataType: name, suffix: null }
    if (rule.sizing === 'year' && !unsigned) return { dataType: name }
    return { dataType: name, suffix }
  }
  // DOUBLE, REAL and DOUBLE PRECISION take (p, s) only, as Peggy's grammar does.
  if (rule.sizing === 'double' && size.scale === null) return p.failAt('type-size', p.index)
  if (rule.sizing === 'charsized') {
    if (unsigned) return p.failAt('type-suffix', p.index)
    return { dataType: name, length: size.length, parentheses: true }
  }
  if (rule.sizing === 'length') {
    if (unsigned) return p.failAt('type-suffix', p.index)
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
// was written in, as Peggy keeps it. Returns null for anything else. Ordinal form (port-ddl): the
// word class via CODE_IS_WORD and reservedness via isReservedAt, exactly the old kind + set test.
function plainWordAt(p: ParseContext, index: number): string | null {
  const stream = p.stream
  const code = stream.codeAt(index)
  if (CODE_IS_WORD[code] !== 1 || stream.isReservedAt(index)) return null
  return stream.textAt(index)
}

// A single-quoted string literal, decoded the way the grammar's literal_string does: a doubled
// quote and an unrecognized backslash escape stay raw, \b \f \n \r \t and \uXXXX decode. The
// scanner's string value applies exactly these rules (see scanQuoted), so the ordinal's value is
// the grammar value. Returns null for anything else, and callers decline that. A string followed by
// another string (Peggy's adjacent-literal concatenation, grammar literal_string first alternative)
// declines when the next token check sees the second string. The scanner only assigns C_STR to a
// `'`-initial literal, so the old startsWith("'") guard is implied by the code test.
function quotedStringValueAt(p: ParseContext, index: number): string | null {
  const stream = p.stream
  if (stream.codeAt(index) !== C_STR) return null
  return stream.valueAt(index)
}

// One FK action word pair for ON DELETE or ON UPDATE. Returns the lowercased action text.
// The action words are payload: RESTRICT/CASCADE/SET/NULL/DEFAULT are dedicated but the pair-form
// tests compare upper spellings, so the ordinal's memoized upper is read once and kept.
function referenceActionAt(p: ParseContext): string | NoMatch {
  const firstCode = p.code()
  if (CODE_IS_WORD[firstCode] !== 1) return p.failAt('reference-option', p.index)
  const firstUpper = p.stream.upperAt(p.index)
  // RESTRICT/CASCADE are dedicated; the payload upper is still needed below for the pair tests.
  if (firstCode === C_RESTRICT || firstCode === C_CASCADE) {
    p.index += 1
    return firstUpper.toLowerCase()
  }
  const secondCode = p.peekCode(1)
  if (CODE_IS_WORD[secondCode] === 1) {
    const pair = `${firstUpper} ${p.stream.upperAt(p.index + 1)}`
    if (pair === 'SET NULL' || pair === 'SET DEFAULT' || pair === 'NO ACTION') {
      p.index += 2
      return pair.toLowerCase()
    }
  }
  return p.failAt('reference-option', p.index)
}

// REFERENCES tbl (col [, col]*) [MATCH FULL|PARTIAL|SIMPLE] [ON DELETE a] [ON UPDATE a], with the ON
// clauses in either order. The current token is REFERENCES. Peggy's AST uses the referenced table
// and columns as written. The referenced columns add select entries to columnList, as Peggy does.
// Peggy rejects a second ON DELETE or ON UPDATE, and the fast path declines that too.
function parseReferenceDefinition(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  if (isDualPrefixAt(p, p.index)) return p.failAt('table-ref', p.index)
  const tableName = parseTableName(p)
  if (tableName === NO_MATCH) return NO_MATCH
  if (p.code() !== C_LP) return p.failAt('index-column', p.index)
  p.index += 1
  const definition: CreateNode[] = []
  for (;;) {
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
    definition.push({ type: 'column_ref', table: null, column: name, collate: null })
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('index-column', p.index)
  p.index += 1

  let match: string | null = null
  if (p.code() === C_MATCH) {
    // PARTIAL and SIMPLE overflow the codebook; FULL is dedicated.
    const kindCode = p.peekCode(1)
    if (CODE_IS_WORD[kindCode] !== 1) return p.failAt('reference-option', p.index + 1)
    const kindUpper = p.stream.upperAt(p.index + 1)
    if (kindCode !== C_FULL && kindUpper !== 'PARTIAL' && kindUpper !== 'SIMPLE') {
      return p.failAt('reference-option', p.index + 1)
    }
    match = `match ${kindUpper.toLowerCase()}`
    p.index += 2
  }

  const onAction: CreateNode[] = []
  while (p.code() === C_ON) {
    const kwCode = p.peekCode(1)
    if (kwCode !== C_DELETE && kwCode !== C_UPDATE) {
      return p.failAt('reference-option', p.index + 1)
    }
    const type = `on ${(CODE_UPPER[kwCode] as string).toLowerCase()}`
    if (onAction.some(item => item.type === type)) return p.failAt('reference-option', p.index + 1)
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
    const code = p.code()
    if (code === C_EOF || code === C_FAIL || code === C_COMMA || code === C_RP) break
    if (inAlter && (code === C_FIRST || code === C_AFTER)) break
    if (CODE_IS_WORD[code] !== 1) return p.failAt('column-option', p.index)
    if (code === C_NOT) {
      if (p.peekCode(1) !== C_NULL) return p.failAt('column-option', p.index + 1)
      if ('nullable' in opts) return p.failAt('column-option', p.index)
      opts.nullable = { type: 'not null', value: 'not null' }
      p.index += 2
    } else if (code === C_NULL) {
      if ('nullable' in opts) return p.failAt('column-option', p.index)
      opts.nullable = { type: 'null', value: 'null' }
      p.index += 1
    } else if (code === C_DEFAULT) {
      if ('default_val' in opts) return p.failAt('column-option', p.index)
      const value = parseDefaultValue(p)
      if (value === NO_MATCH) return NO_MATCH
      // Peggy attaches a COLLATE that directly follows the default value to that value node
      // (`default_val.value.collate`), not to the column. The fast path declines that shape.
      if (p.code() === C_COLLATE) return p.failAt('column-option', p.index)
      opts.default_val = { type: 'default', value }
    } else if (code === C_AUTO_INCREMENT) {
      if ('auto_increment' in opts) return p.failAt('column-option', p.index)
      opts.auto_increment = 'auto_increment'
      p.index += 1
    } else if (code === C_PRIMARY) {
      if (p.peekCode(1) !== C_KEY) return p.failAt('column-option', p.index + 1)
      if ('primary_key' in opts) return p.failAt('column-option', p.index)
      opts.primary_key = 'primary key'
      p.index += 2
    } else if (code === C_UNIQUE) {
      if ('unique' in opts) return p.failAt('column-option', p.index)
      if (p.peekCode(1) === C_KEY) {
        opts.unique = 'unique key'
        p.index += 2
      } else {
        opts.unique = 'unique'
        p.index += 1
      }
    } else if (code === C_CHARACTER) {
      if (p.peekCode(1) !== C_SET) return p.failAt('column-option', p.index + 1)
      if ('character_set' in opts) return p.failAt('column-option', p.index)
      const name = plainWordAt(p, p.index + 2)
      if (name === null) return p.failAt('column-option', p.index + 2)
      opts.character_set = { type: 'CHARACTER SET', value: { type: 'default', value: name }, symbol: null }
      p.index += 3
    } else if (code === C_COLLATE) {
      if ('collate' in opts) return p.failAt('column-option', p.index)
      const name = plainWordAt(p, p.index + 1)
      if (name === null) return p.failAt('column-option', p.index + 1)
      opts.collate = { type: 'collate', keyword: 'collate', collate: { name, symbol: null } }
      p.index += 2
    } else if (code === C_COMMENT) {
      if ('comment' in opts) return p.failAt('column-option', p.index)
      const text = quotedStringValueAt(p, p.index + 1)
      if (text === null) return p.failAt('column-option', p.index + 1)
      opts.comment = { type: 'comment', keyword: 'comment', symbol: null, value: { type: 'single_quote_string', value: text } }
      p.index += 2
    } else if (code === C_ON) {
      if (p.peekCode(1) !== C_UPDATE) return p.failAt('column-option', p.index + 1)
      if ('on_update' in opts) return p.failAt('column-option', p.index)
      // on_update_current_timestamp (grammar :5466): KW_CURRENT_TIMESTAMP, KW_LOCALTIMESTAMP or
      // KW_LOCALTIME with an optional ( expr_list? ), or NOW with a required list. The keyword rules
      // return their canonical uppercase text; the NOW literal keeps the input text. Only an empty
      // or single-plain-integer list is modeled (the grammar's expr_list accepts any expressions).
      const keywordCode = p.peekCode(2)
      if (CODE_IS_WORD[keywordCode] !== 1) return p.failAt('column-option', p.index + 2)
      const isNow = keywordCode === C_NOW
      let canonical: string | null = null
      if (!isNow && (keywordCode === C_CURRENT_TIMESTAMP || keywordCode === C_LOCALTIMESTAMP || keywordCode === C_LOCALTIME)) {
        canonical = CODE_UPPER[keywordCode] as string
      } else if (isNow) {
        canonical = p.stream.textAt(p.index + 2)
      } else {
        return p.failAt('column-option', p.index + 2)
      }
      // The NOW alternative requires its parentheses; the keyword rules do not.
      if (isNow && p.peekCode(3) !== C_LP) return p.failAt('column-option', p.index + 3)
      p.index += 3
      if (p.code() !== C_LP) {
        opts.on_update = { type: 'on update', keyword: canonical, parentheses: false, expr: null }
      } else {
        p.index += 1
        let expr: CreateNode | null = null
        if (p.code() === C_RP) {
          p.index += 1
        } else {
          const digitsCode = p.code()
          if (digitsCode !== C_NUM) return p.failAt('column-option', p.index)
          const digitsParts = p.stream.partsAt(p.index)
          if (digitsParts.dot || digitsParts.exp) return p.failAt('column-option', p.index)
          if (p.peekCode(1) !== C_RP) return p.failAt('column-option', p.index + 1)
          expr = { type: 'expr_list', value: [numericLiteral('', digitsParts)] }
          p.index += 2
        }
        opts.on_update = { type: 'on update', keyword: canonical, parentheses: true, expr }
      }
    } else if (code === C_REFERENCES) {
      if ('reference_definition' in opts) return p.failAt('column-option', p.index)
      const ref = parseReferenceDefinition(p)
      if (ref === NO_MATCH) return NO_MATCH
      opts.reference_definition = ref
      // Peggy accepts no column option after an inline REFERENCES, and an ALTER item's FIRST or
      // AFTER is declined here too.
      const nextCode = p.code()
      if (nextCode !== C_EOF && nextCode !== C_FAIL && nextCode !== C_COMMA && nextCode !== C_RP) return p.failAt('column-option', p.index)
    } else if (code === C_KEY) {
      // A bare KEY after a column is a primary key. Peggy keeps the keyword as 'key', not 'primary key'.
      if ('primary_key' in opts) return p.failAt('column-option', p.index)
      opts.primary_key = 'key'
      p.index += 1
    } else if (code === C_COLUMN_FORMAT) {
      if ('column_format' in opts) return p.failAt('column-option', p.index)
      const valueCode = p.peekCode(1)
      if (CODE_IS_WORD[valueCode] !== 1) return p.failAt('column-option', p.index + 1)
      const valueUpper = p.stream.upperAt(p.index + 1)
      if (!COLUMN_FORMAT_VALUES.has(valueUpper)) return p.failAt('column-option', p.index + 1)
      opts.column_format = { type: 'column_format', value: valueUpper.toLowerCase() }
      p.index += 2
    } else if (code === C_WORD && p.stream.upperAt(p.index) === 'STORAGE') {
      // STORAGE overflows the codebook (g2).
      if ('storage' in opts) return p.failAt('column-option', p.index)
      const valueCode = p.peekCode(1)
      if (CODE_IS_WORD[valueCode] !== 1) return p.failAt('column-option', p.index + 1)
      const valueUpper = p.stream.upperAt(p.index + 1)
      if (!STORAGE_VALUES.has(valueUpper)) return p.failAt('column-option', p.index + 1)
      opts.storage = { type: 'storage', value: valueUpper.toLowerCase() }
      p.index += 2
    } else {
      return p.failAt('column-option', p.index)
    }
  }
  return opts
}

// DEFAULT and its value. A bare literal (see parseDefaultLiteral), or a parenthesized expression
// read by the expression parser, as in DEFAULT (a + 1). The expression parser sets parentheses on
// the inner node, as Peggy does. A parenthesized SELECT and a row constructor decline.
function parseDefaultValue(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  if (p.code() !== C_LP) return parseDefaultLiteral(p)
  if (p.peekCode(1) === C_SELECT) return p.failAt('default-value', p.index + 1)
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  if ((value as unknown as { type: string }).type === 'expr_list') return p.failAt('default-value', p.index)
  return value as unknown as CreateNode
}

// NULL, TRUE, FALSE, CURRENT_TIMESTAMP / NOW / LOCALTIME / LOCALTIMESTAMP with an optional empty
// or integer-precision argument list, a signed or unsigned number, a single-quoted or double-quoted
// string, or a bit string, read at the current token. The value of a string is the scanner's decoded
// text, equal to Peggy's literal_string value. A string followed directly by another string declines.
function parseDefaultLiteral(p: ParseContext): CreateNode | NoMatch {
  const code = p.code()
  const stream = p.stream
  // A single-quoted string keeps the scanner's decoded value, which applies the grammar's
  // literal_string escape rules: doubled quotes and unrecognized backslash escapes stay raw, while
  // \b \f \n \r \t and \uXXXX decode. (The old text.startsWith("'") guard is implied by C_STR.)
  if (code === C_STR) {
    const value = stream.valueAt(p.index)
    p.index += 1
    return { type: 'single_quote_string', value }
  }
  if (code === C_DQ) {
    if (stream.textAt(p.index).includes('\\')) return p.failAt('default-value', p.index)
    if (p.peekCode(1) === C_DQ) return p.failAt('double-quote', p.index + 1)
    const value = stream.valueAt(p.index)
    p.index += 1
    return { type: 'double_quote_string', value }
  }
  // The bridge's kind 'lit' + type 'bit_string' is exactly the C_BIT literal (C_HEX is
  // hex_string/full_hex_string — port-ef mapping).
  if (code === C_BIT) {
    const value = stream.valueAt(p.index)
    p.index += 1
    return { type: 'bit_string', prefix: null, value }
  }
  const word = CODE_IS_WORD[code] === 1 ? stream.textAt(p.index) : null
  if (word === 'NULL') {
    p.index += 1
    return { type: 'null', value: null }
  }
  if (code === C_TRUE || code === C_FALSE) {
    p.index += 1
    return { type: 'bool', value: code === C_TRUE }
  }
  if ((word === 'CURRENT_TIMESTAMP' || word === 'LOCALTIMESTAMP' || word === 'LOCALTIME') && p.peekCode(1) !== C_LP) {
    p.index += 1
    return {
      type: 'function',
      name: { name: [{ type: 'origin', value: word }] },
      over: null,
    }
  }
  if (word === 'CURRENT_TIMESTAMP' || word === 'NOW' || word === 'LOCALTIME' || word === 'LOCALTIMESTAMP') {
    if (p.peekCode(1) !== C_LP) return p.failAt('default-value', p.index + 1)
    return parseTimestampCall(p, word)
  }
  if (code === C_DASH) {
    // Peggy reads `-1` as one signed number only when the digits touch the sign. `- 1` is a unary
    // expression in the baseline, so a gap between the two tokens declines.
    const digitsCode = p.peekCode(1)
    if (digitsCode !== C_NUM) return p.failAt('default-value', p.index + 1)
    const digitsParts = stream.partsAt(p.index + 1)
    if (digitsParts.exp) return p.failAt('default-value', p.index + 1)
    if (stream.endAt(p.index) !== stream.startAt(p.index + 1)) return p.failAt('default-value', p.index + 1)
    p.index += 2
    return { ...numericLiteral('-', digitsParts) }
  }
  if (code === C_NUM) {
    const parts = stream.partsAt(p.index)
    if (!parts.exp) {
      p.index += 1
      return { ...numericLiteral('', parts) }
    }
  }
  return p.failAt('default-value', p.index)
}

// CURRENT_TIMESTAMP(), or CURRENT_TIMESTAMP(n) with one plain integer precision, as Peggy builds
// it: name type default, the args expr_list, and over null. The caller has checked that `(` follows
// the name. Any other argument declines.
function parseTimestampCall(p: ParseContext, fnName: string): CreateNode | NoMatch {
  const argCode = p.peekCode(2)
  const name = { name: [{ type: 'default', value: fnName }] }
  if (argCode === C_RP) {
    p.index += 3
    return { type: 'function', name, args: { type: 'expr_list', value: [] }, over: null }
  }
  if (argCode !== C_NUM) return p.failAt('default-value', p.index + 2)
  const argParts = p.stream.partsAt(p.index + 2)
  if (argParts.dot || argParts.exp) return p.failAt('default-value', p.index + 2)
  if (p.peekCode(3) !== C_RP) return p.failAt('default-value', p.index + 3)
  p.index += 4
  return {
    type: 'function',
    name,
    args: { type: 'expr_list', value: [numericLiteral('', argParts)] },
    over: null,
  }
}

export function parseColumn(p: ParseContext, inAlter = false): CreateNode | NoMatch {
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  const typeCode = p.code()
  if (CODE_IS_WORD[typeCode] !== 1) return p.failAt('column-type', p.index)
  // Two-word type keywords: DOUBLE PRECISION, CHARACTER VARYING and NATIONAL CHAR. A second word
  // that does not complete one of them leaves the first word as the keyword.
  const typeKey = p.stream.upperAt(p.index)
  let typeKeyFinal = typeKey
  let width = 1
  const secondCode = p.peekCode(1)
  if (CODE_IS_WORD[secondCode] === 1) {
    const pair = `${typeKey} ${p.stream.upperAt(p.index + 1)}`
    if (TWO_WORD_TYPES.has(pair)) {
      typeKeyFinal = pair
      width = 2
    }
  }
  const rule = TYPE_RULES.get(typeKeyFinal)
  if (rule === undefined) return p.failAt('column-type', p.index)
  p.index += width
  const definition = parseDataType(p, typeKeyFinal, rule)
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
// The old `digits.text !== digits.parts.intDigits` pure-integer test is numberTextAt vs intDigits
// (port-select rule — textAt is invalid for C_NUM).
function parseKeyPartSuffix(p: ParseContext): string | NoMatch | null {
  if (p.code() !== C_LP) return null
  const digitsCode = p.peekCode(1)
  if (digitsCode !== C_NUM) return p.failAt('index-prefix-length', p.index)
  const digitsParts = p.stream.partsAt(p.index + 1)
  if (p.stream.numberTextAt(p.index + 1) !== digitsParts.intDigits) return p.failAt('index-prefix-length', p.index)
  if (p.peekCode(2) !== C_RP) return p.failAt('index-prefix-length', p.index + 1)
  p.index += 3
  return `(${String(parseInt(digitsParts.intDigits, 10))})`
}

// PRIMARY KEY (col [(N)] [, col [(N)]]*) as a table-level constraint.
export function parseTablePrimaryKey(p: ParseContext): CreateNode | NoMatch {
  p.index += 2
  if (p.code() !== C_LP) return p.failAt('primary-key', p.index)
  p.index += 1
  const parts: CreateNode[] = []
  for (;;) {
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    const suffix = parseKeyPartSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    parts.push(suffix === null
      ? { type: 'column_ref', column: name, order_by: null }
      : { type: 'column_ref', column: name, suffix, order_by: null })
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('primary-key', p.index)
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
  if (p.code() === C_PRIMARY && p.peekCode(1) === C_KEY) return parseTablePrimaryKey(p)
  if (p.code() === C_KEY) return parseTableKey(p)
  if (p.code() === C_UNIQUE) return parseTableUnique(p)
  // CONSTRAINT [name] UNIQUE ... (grammar create_constraint_unique). Only the UNIQUE branch is
  // modeled; CONSTRAINT before PRIMARY KEY, FOREIGN KEY or CHECK keeps its current decline, as
  // does a CONSTRAINT name that is not followed by UNIQUE.
  if (p.code() === C_CONSTRAINT && isUniqueConstraintAhead(p)) return parseTableUnique(p)
  return parseColumn(p)
}

// True when the CONSTRAINT item is the modeled UNIQUE form: UNIQUE directly after CONSTRAINT, or a
// plain name token and then UNIQUE. A `(` or anything else before UNIQUE is not a name. The checks
// avoid word-class tests on the negative side because their ordinal meaning differs (port-ddl note
// of the old "avoid isWord on the negative side" rule — the C_WORD/other-code tests stay code-based).
function isUniqueConstraintAhead(p: ParseContext): boolean {
  const nextCode = p.peekCode(1)
  if (nextCode === C_EOF || nextCode === C_FAIL) return false
  if (nextCode === C_UNIQUE) return true
  if (nextCode === C_LP) return false
  const nameOk = nextCode === C_QIDENT || (CODE_IS_WORD[nextCode] === 1 && !p.stream.isReservedAt(p.index + 1))
  if (!nameOk) return false
  const secondCode = p.peekCode(2)
  return secondCode !== C_EOF && secondCode !== C_FAIL && secondCode === C_UNIQUE
}

// The optional index name before a key's column list. Returns null when the list follows at once.
export function optionalIndexName(p: ParseContext): string | null | NoMatch {
  if (p.code() === C_LP) return null
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  return name
}

// The parenthesized column list of an index, as plain column references with no ordering, each with
// an optional (N) prefix (see parseKeyPartSuffix).
export function parseIndexColumns(p: ParseContext): CreateNode[] | NoMatch {
  if (p.code() !== C_LP) return p.failAt('index-column', p.index)
  p.index += 1
  const parts: CreateNode[] = []
  for (;;) {
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    const suffix = parseKeyPartSuffix(p)
    if (suffix === NO_MATCH) return NO_MATCH
    parts.push(suffix === null
      ? { type: 'column_ref', column: name, order_by: null }
      : { type: 'column_ref', column: name, suffix, order_by: null })
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('index-column', p.index)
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
  while (p.code() === C_USING) {
    p.index += 1
    const code = p.code()
    if (code !== C_BTREE && code !== C_HASH) return p.failAt('index-using', p.index)
    p.index += 1
    options.push({ keyword: 'using', type: (CODE_UPPER[code] as string).toLowerCase() })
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
  if (p.code() === C_CONSTRAINT) {
    keyword = 'constraint'
    p.index += 1
    const nameCode = p.code()
    if (nameCode !== C_UNIQUE && nameCode !== C_LP) {
      const nm = identAtIndex(p, p.index)
      if (nm === NO_MATCH) return NO_MATCH
      constraint = nm
      p.index += 1
    }
  }
  if (p.code() !== C_UNIQUE) return p.failAt('unique-keyword', p.index)
  p.index += 1
  let constraintType = 'unique'
  if (p.code() === C_KEY) {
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
  const code = p.code()
  if (code === C_ROW_FORMAT || code === C_ENGINE || code === C_CHARSET || code === C_COLLATE) {
    return true
  }
  if (code === C_CHARACTER) return p.peekCode(1) === C_SET
  if (code === C_DEFAULT) {
    const nextCode = p.peekCode(1)
    return nextCode === C_CHARSET || nextCode === C_COLLATE || (nextCode === C_CHARACTER && p.peekCode(2) === C_SET)
  }
  return false
}

// The optional `=` after a table option keyword. Returns '=' when present, otherwise null.
function optionalEquals(p: ParseContext): '=' | null {
  if (p.code() !== C_EQ) return null
  p.index += 1
  return '='
}

// Reads one shared table option at the current token, which isSharedTableOptionStart accepted.
export function parseSharedTableOption(p: ParseContext): SharedTableOption | NoMatch {
  let prefix: string | null = null
  if (p.code() === C_DEFAULT) {
    prefix = 'default'
    p.index += 1
  }
  const kwCode = p.code()
  if (kwCode === C_ROW_FORMAT || kwCode === C_ENGINE) {
    const upper = CODE_UPPER[kwCode] as string
    // Peggy has no DEFAULT prefix for these two keywords.
    if (prefix !== null) return p.failAt('table-option', p.index)
    p.index += 1
    const symbol = optionalEquals(p)
    const valueCode = p.code()
    const valueUpper = CODE_IS_WORD[valueCode] === 1 ? p.stream.upperAt(p.index) : null
    if (valueUpper === null) return p.failAt('table-option', p.index)
    if (kwCode === C_ROW_FORMAT && !ROW_FORMAT_VALUES.has(valueUpper)) return p.failAt('table-option', p.index)
    if (kwCode === C_ENGINE && p.stream.isReservedAt(p.index)) return p.failAt('table-option', p.index)
    p.index += 1
    return { keyword: upper.toLowerCase(), symbol, value: valueUpper }
  }
  let name: string
  if (kwCode === C_CHARACTER) {
    if (p.peekCode(1) !== C_SET) return p.failAt('table-option', p.index + 1)
    name = 'character set'
    p.index += 2
  } else if (kwCode === C_CHARSET || kwCode === C_COLLATE) {
    name = (CODE_UPPER[kwCode] as string).toLowerCase()
    p.index += 1
  } else {
    return p.failAt('table-option', p.index)
  }
  const keyword = prefix === null ? name : `${prefix} ${name}`
  const symbol = optionalEquals(p)
  const word = plainWordAt(p, p.index)
  if (word === null) return p.failAt('table-option', p.index)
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

// True when the ordinal starts an option that parseTableOption reads beyond the shared set:
// COMMENT, COMPRESSION, and the numeric, quoted and boolean-style options above. AUTO_INCREMENT,
// COMMENT and COMPRESSION are dedicated; the remaining names overflow the codebook, so they go
// through the set on the ordinal's memoized upper (port-ddl signature change: this export is only
// consumed by alter.ts, both files in the same wave — the old token-object form is dropped).
export function isExtraTableOptionStart(p: ParseContext, index: number): boolean {
  const stream = p.stream
  const code = stream.codeAt(index)
  if (code === C_COMMENT || code === C_COMPRESSION || code === C_AUTO_INCREMENT) return true
  if (CODE_IS_WORD[code] !== 1) return false
  const upper = stream.upperAt(index)
  return NUMERIC_TABLE_OPTIONS.has(upper) || STRING_TABLE_OPTIONS.has(upper) || BOOLEAN_TABLE_OPTIONS.has(upper)
}

export function parseTableOption(p: ParseContext): CreateNode | NoMatch {
  if (isSharedTableOptionStart(p)) return parseSharedTableOption(p)
  const code = p.code()
  const upper = CODE_IS_WORD[code] === 1 ? p.stream.upperAt(p.index) : null
  const numericName = upper === null ? undefined : NUMERIC_TABLE_OPTIONS.get(upper)
  const stringName = upper === null ? undefined : STRING_TABLE_OPTIONS.get(upper)
  const booleanName = upper === null ? undefined : BOOLEAN_TABLE_OPTIONS.get(upper)
  if (code !== C_COMMENT && code !== C_COMPRESSION && numericName === undefined && stringName === undefined && booleanName === undefined) {
    return p.failAt('table-option', p.index)
  }
  p.index += 1
  const symbol = optionalEquals(p)
  // COMMENT takes a single-quoted string, decoded like the grammar's literal_string, so `''` and
  // raw-kept escapes stay, while \n-style escapes decode before the value is re-wrapped.
  if (code === C_COMMENT || stringName !== undefined || code === C_COMPRESSION) {
    const text = quotedStringValueAt(p, p.index)
    if (text === null) return p.failAt('table-option', p.index)
    const rawText = p.stream.textAt(p.index)
    if (code === C_COMPRESSION && !COMPRESSION_VALUES.has(rawText)) return p.failAt('table-option', p.index)
    p.index += 1
    const name = code === C_COMMENT ? 'comment' : code === C_COMPRESSION ? 'compression' : stringName
    // The grammar re-wraps the decoded literal_string value in single quotes (`'${c.value}'`), so
    // the stored text equals the input only when no escape decodes. COMPRESSION stores the raw text.
    return { keyword: name, symbol, value: code === C_COMPRESSION ? rawText : `'${text}'` }
  }
  const digitsCode = p.code()
  if (digitsCode !== C_NUM) return p.failAt('table-option', p.index)
  const parts = p.stream.partsAt(p.index)
  if (parts.dot || parts.exp) return p.failAt('table-option', p.index)
  const text = parts.intDigits
  if (booleanName !== undefined) {
    // Old `digits.text !== text` — the pure-integer rule via numberTextAt (port-select).
    if (p.stream.numberTextAt(p.index) !== text) return p.failAt('table-option', p.index)
    p.index += 1
    return { keyword: booleanName, symbol, value: text }
  }
  if (text.length > MAX_SIZE_DIGITS || (text.length > 1 && text.startsWith('0'))) {
    return p.failAt('table-option', p.index)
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
    if (streamEnded(p) || startsSelectTailCode(p.code())) break
    if (p.code() === C_COMMA) p.index += 1
  }
  return options
}

// IGNORE, REPLACE, AS or SELECT after the column list starts the select tail, which create.ts reads.
function startsSelectTailCode(code: number): boolean {
  return code === C_IGNORE || code === C_REPLACE || code === C_AS || code === C_SELECT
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
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (p.code() !== C_RP) return p.failAt('column-list-end', p.index)
  p.index += 1
  let tableOptions: CreateNode[] | null = null
  if (!streamEnded(p) && !startsSelectTailCode(p.code())) {
    const options = parseTableOptions(p)
    if (options === NO_MATCH) return NO_MATCH
    tableOptions = options
  }
  if (!streamEnded(p) && !startsSelectTailCode(p.code())) return p.failAt('trailing-token', p.index)
  return { definitions, tableOptions }
}
