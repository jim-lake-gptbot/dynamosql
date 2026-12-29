import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { NoMatch } from './ast'
import type { ParseContext } from './context'
import { identAt, parseTableName } from './insert'
import RESERVED_WORDS from './reserved-words'
import { isOp, isWord } from './tokens'

// CREATE DATABASE / CREATE SCHEMA and CREATE [UNIQUE] INDEX for the subset:
//   CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] [db.]name
//     [{DEFAULT} {CHARACTER SET | CHARSET | COLLATE} [=] charset]...
//   CREATE [UNIQUE] INDEX name [USING {BTREE | HASH}] ON [db.]tbl (col [ASC | DESC] [, ...]*)
//     [USING {BTREE | HASH}]*
// A name is a bare non-reserved word or a backtick identifier. The statement must end after the
// last part, so a trailing `;` or any other option declines.
//
// Declines: a quoted charset value, a reserved word as charset (the grammar allows only BINARY, GO
// and MINUS of those), a prefix length `col(10)`, FULLTEXT and SPATIAL,
// ALGORITHM and LOCK, COMMENT, VISIBLE, KEY_BLOCK_SIZE, functional key parts, a qualified column
// name, and a reserved word as any name.
//
// The database node keeps the Peggy key `db` with an undefined value when the name is not
// qualified. The index node has tableList [] and no CREATE entry, as the baseline does.

export interface NamePart {
  type: 'default' | 'backticks_quote_string'
  value: string
}

export interface CreateNameNode {
  db: NamePart | undefined
  schema: NamePart[]
}

// One create_db_definition option (grammar :802/:2524): [DEFAULT] {CHARACTER SET | CHARSET |
// COLLATE} [=] mysql_charset_value. `keyword` is lowercase and carries the `default ` prefix when
// DEFAULT led, `symbol` is '=' when the optional equal sign was present, and a bare charset value is
// { type: 'default', value } with the input casing. Quoted charset values decline.
export interface CreateDbOptionValue {
  type: 'default'
  value: string
}

export interface CreateDbOption {
  keyword: string
  symbol: '=' | null
  value: CreateDbOptionValue
}

export interface CreateDatabaseAst {
  type: 'create'
  keyword: 'database'
  if_not_exists: 'IF NOT EXISTS' | null
  database: CreateNameNode
  create_definitions: CreateDbOption[] | null
}

export interface CreateSchemaAst {
  type: 'create'
  keyword: 'schema'
  if_not_exists: 'IF NOT EXISTS' | null
  schema: CreateNameNode
  create_definitions: CreateDbOption[] | null
}

export interface CreateIndexUsing {
  keyword: 'using'
  type: 'btree' | 'hash'
}

export interface CreateIndexColumn {
  type: 'column_ref'
  table: null
  column: string
  collate: null
  order_by: 'asc' | 'desc' | null
}

export interface CreateIndexAst {
  type: 'create'
  index_type: 'unique' | null
  keyword: 'index'
  index: string
  on_kw: 'on'
  table: { db: string | null, table: string }
  index_columns: CreateIndexColumn[]
  index_using: CreateIndexUsing | null
  index_options: CreateIndexUsing[] | null
  algorithm_option: null
  lock_option: null
}

export interface CreateDatabaseParse {
  tableList: string[]
  columnList: string[]
  ast: CreateDatabaseAst | CreateSchemaAst
}

export interface CreateIndexParse {
  tableList: string[]
  columnList: string[]
  ast: CreateIndexAst
}

// A bare non-reserved word or a backtick identifier, as a Peggy name part. The word or quoted
// value keeps the text as typed.
function namePart(p: ParseContext, token: ReturnType<ParseContext['current']>): NamePart | NoMatch {
  const value = identAt(p, token)
  if (value === NO_MATCH) return NO_MATCH
  return { type: token?.kind === 'qident' ? 'backticks_quote_string' : 'default', value }
}

// True when the current token can start a create_option_character_set (grammar :2524/2525): the
// keyword itself, or DEFAULT followed by one. Used to keep unknown trailing tokens on the old
// `create-database-trailing` decline.
function startsCreateDbOption(p: ParseContext): boolean {
  const token = p.current()
  if (isWord(token, 'CHARACTER') || isWord(token, 'CHARSET') || isWord(token, 'COLLATE')) return true
  if (isWord(token, 'DEFAULT')) {
    const next = p.peekAt(1)
    return isWord(next, 'CHARACTER') || isWord(next, 'CHARSET') || isWord(next, 'COLLATE')
  }
  return false
}

// The bare text of a mysql_charset_value (grammar :2517): a non-reserved word, with BINARY, GO and
// MINUS as the grammar's stated exceptions. Quoted values are unmodeled and decline. The caller's
// reason label names the site. Shared with the ALTER CONVERT reader.
export function charsetValueText(p: ParseContext, reason: string): string | NoMatch {
  const token = p.current()
  if (token?.kind !== 'word') return p.fail(reason, token)
  if (RESERVED_WORDS.has(token.upper) && token.upper !== 'BINARY' && token.upper !== 'GO' && token.upper !== 'MINUS') {
    return p.fail(reason, token)
  }
  p.index += 1
  return token.text
}

// One create_db_definition option. The two-word `CHARACTER SET` keyword requires its second word, so
// any other use of CHARACTER declines. The optional `=` sets symbol.
function parseCreateDbOption(p: ParseContext): CreateDbOption | NoMatch {
  let keyword = ''
  if (isWord(p.current(), 'DEFAULT')) {
    keyword = 'default '
    p.index += 1
  }
  const kw = p.current()
  if (isWord(kw, 'CHARACTER')) {
    if (!isWord(p.peekAt(1), 'SET')) return p.fail('create-db-option', p.peekAt(1))
    keyword += 'character set'
    p.index += 2
  } else if (isWord(kw, 'CHARSET')) {
    keyword += 'charset'
    p.index += 1
  } else if (isWord(kw, 'COLLATE')) {
    keyword += 'collate'
    p.index += 1
  } else {
    return p.fail('create-db-option', kw)
  }
  let symbol: CreateDbOption['symbol'] = null
  if (isOp(p.current(), '=')) {
    symbol = '='
    p.index += 1
  }
  const text = charsetValueText(p, 'create-db-option')
  if (text === NO_MATCH) return NO_MATCH
  return { keyword, symbol, value: { type: 'default', value: text } }
}

// CREATE DATABASE or CREATE SCHEMA. The current token is DATABASE or SCHEMA.
export function parseCreateDatabase(p: ParseContext): CreateDatabaseParse | NoMatch {
  const isSchema = isWord(p.current(), 'SCHEMA')
  p.index += 1
  let ifNotExists: CreateDatabaseAst['if_not_exists'] = null
  if (isWord(p.current(), 'IF') && isWord(p.peekAt(1), 'NOT') && isWord(p.peekAt(2), 'EXISTS')) {
    ifNotExists = 'IF NOT EXISTS'
    p.index += 3
  }
  const first = namePart(p, p.current())
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  let db: NamePart | undefined
  let last = first
  if (isOp(p.current(), '.')) {
    p.index += 1
    const second = namePart(p, p.current())
    if (second === NO_MATCH) return NO_MATCH
    p.index += 1
    db = first
    last = second
  }
  // create_db_definition (grammar :802): a whitespace-separated run of charset options after the
  // name. The list is only present when it parses to the end; any other token keeps the original
  // `create-database-trailing` decline.
  let definitions: CreateDbOption[] | null = null
  while (!p.atEnd()) {
    if (!startsCreateDbOption(p)) return p.fail('create-database-trailing', p.current())
    const option = parseCreateDbOption(p)
    if (option === NO_MATCH) return NO_MATCH
    if (definitions === null) definitions = []
    definitions.push(option)
  }
  const name: CreateNameNode = { db, schema: [last] }
  const ast: CreateDatabaseAst | CreateSchemaAst = isSchema
    ? { type: 'create', keyword: 'schema', if_not_exists: ifNotExists, schema: name, create_definitions: definitions }
    : { type: 'create', keyword: 'database', if_not_exists: ifNotExists, database: name, create_definitions: definitions }
  return { tableList: [], columnList: [], ast }
}

// USING BTREE or USING HASH. The current token is USING.
function parseIndexUsing(p: ParseContext): CreateIndexUsing | NoMatch {
  p.index += 1
  const token = p.current()
  if (isWord(token, 'BTREE')) {
    p.index += 1
    return { keyword: 'using', type: 'btree' }
  }
  if (isWord(token, 'HASH')) {
    p.index += 1
    return { keyword: 'using', type: 'hash' }
  }
  return p.fail('index-using', token)
}

// One key part: a plain column with an optional ASC or DESC. Each name is recorded in the column
// list, as a column reference in the baseline.
function parseIndexColumn(p: ParseContext): CreateIndexColumn | NoMatch {
  const column = identAt(p, p.current())
  if (column === NO_MATCH) return NO_MATCH
  p.index += 1
  if (isOp(p.current(), '.')) return p.fail('index-column-qualified', p.current())
  if (isOp(p.current(), '(')) return p.fail('index-prefix-length', p.current())
  let orderBy: CreateIndexColumn['order_by'] = null
  if (isWord(p.current(), 'ASC')) {
    orderBy = 'asc'
    p.index += 1
  } else if (isWord(p.current(), 'DESC')) {
    orderBy = 'desc'
    p.index += 1
  }
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(column)}`)
  return { type: 'column_ref', table: null, column, collate: null, order_by: orderBy }
}

// CREATE [UNIQUE] INDEX. The current token is UNIQUE or INDEX.
export function parseCreateIndex(p: ParseContext): CreateIndexParse | NoMatch {
  let indexType: CreateIndexAst['index_type'] = null
  if (isWord(p.current(), 'UNIQUE')) {
    indexType = 'unique'
    p.index += 1
  }
  if (!isWord(p.current(), 'INDEX')) return p.fail('create-index-kind', p.current())
  p.index += 1
  const index = identAt(p, p.current())
  if (index === NO_MATCH) return NO_MATCH
  p.index += 1
  let indexUsing: CreateIndexUsing | null = null
  if (isWord(p.current(), 'USING')) {
    const using = parseIndexUsing(p)
    if (using === NO_MATCH) return NO_MATCH
    indexUsing = using
  }
  if (!isWord(p.current(), 'ON')) return p.fail('create-index-on', p.current())
  p.index += 1
  const table = parseTableName(p)
  if (table === NO_MATCH) return NO_MATCH
  if (!isOp(p.current(), '(')) return p.fail('create-index-paren', p.current())
  p.index += 1
  const columns: CreateIndexColumn[] = []
  for (;;) {
    const column = parseIndexColumn(p)
    if (column === NO_MATCH) return NO_MATCH
    columns.push(column)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('create-index-paren', p.current())
  p.index += 1
  const options: CreateIndexUsing[] = []
  while (isWord(p.current(), 'USING')) {
    const using = parseIndexUsing(p)
    if (using === NO_MATCH) return NO_MATCH
    options.push(using)
  }
  if (!p.atEnd()) return p.fail('create-index-trailing', p.current())
  // A trailing USING promotes to index_using when no leading USING was present.
  let finalUsing = indexUsing
  let finalOptions = options
  if (!finalUsing && finalOptions.length > 0) {
    finalUsing = finalOptions[0]
    finalOptions = finalOptions.slice(1)
  }
  return {
    tableList: [],
    columnList: p.columnList,
    ast: {
      type: 'create',
      index_type: indexType,
      keyword: 'index',
      index,
      on_kw: 'on',
      table,
      index_columns: columns,
      index_using: finalUsing,
      index_options: finalOptions.length > 0 ? finalOptions : null,
      algorithm_option: null,
      lock_option: null,
    },
  }
}
