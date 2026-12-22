import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { NoMatch } from './ast'
import type { ParseContext } from './context'
import { identAt, parseTableName } from './insert'
import { isOp, isWord } from './tokens'

// CREATE DATABASE / CREATE SCHEMA and CREATE [UNIQUE] INDEX for the subset:
//   CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] [db.]name
//   CREATE [UNIQUE] INDEX name [USING {BTREE | HASH}] ON [db.]tbl (col [ASC | DESC] [, ...]*)
//     [USING {BTREE | HASH}]*
// A name is a bare non-reserved word or a backtick identifier. The statement must end after the
// last part, so a trailing `;` or any option declines.
//
// Declines: charset and collate options, a prefix length `col(10)`, FULLTEXT and SPATIAL,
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

export interface CreateDatabaseAst {
  type: 'create'
  keyword: 'database'
  if_not_exists: 'IF NOT EXISTS' | null
  database: CreateNameNode
  create_definitions: null
}

export interface CreateSchemaAst {
  type: 'create'
  keyword: 'schema'
  if_not_exists: 'IF NOT EXISTS' | null
  schema: CreateNameNode
  create_definitions: null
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
  if (!p.atEnd()) return p.fail('create-database-trailing', p.current())
  const name: CreateNameNode = { db, schema: [last] }
  const ast: CreateDatabaseAst | CreateSchemaAst = isSchema
    ? { type: 'create', keyword: 'schema', if_not_exists: ifNotExists, schema: name, create_definitions: null }
    : { type: 'create', keyword: 'database', if_not_exists: ifNotExists, database: name, create_definitions: null }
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
