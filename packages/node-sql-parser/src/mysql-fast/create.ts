import { NO_MATCH, selectAst } from './ast'
import type { ExprResult, NoMatch, SelectAst, SelectParse } from './ast'
import { ParseContext } from './context'
import { TokenStream } from './tokens'
import {
  C_AS, C_AUTO_INCREMENT, C_COMMENT, C_CREATE, C_DATABASE, C_EOF, C_ENGINE, C_EXISTS, C_FAIL,
  C_IF, C_IGNORE, C_INDEX, C_LP, C_NOT, C_REPLACE, C_SCHEMA, C_SELECT, C_TABLE, C_TEMPORARY,
  C_UNIQUE,
} from './codes'
import { parseSelectAt, parseSelectChainAt, parseSetOpChainAt } from './select'
import { parseTableName } from './insert'
import { parseCreateBody, parseTableOptions } from './create-table'
import type { CreateNode } from './create-table'
import { parseExpression } from './expressions'
import { parseCreateDatabase, parseCreateIndex } from './create-db-index'
import type { CreateDatabaseParse, CreateIndexParse } from './create-db-index'
import type { DeclineInfo } from './scanner'

// CREATE TABLE ... AS SELECT for the subset:
//   CREATE [TEMPORARY] TABLE [IF NOT EXISTS] [db.]tbl [AS] SELECT ...
//   CREATE [TEMPORARY] TABLE [IF NOT EXISTS] [db.]tbl [AS] (SELECT ...)
// The select is the plain select the select parser accepts, and it must end the statement. In the
// parenthesized form, one pair of parentheses wraps the plain select and ends the statement.
// The column-definition form also takes an optional IGNORE or REPLACE, an optional AS, and then a
// plain SELECT, read by parseColumnSelectTail. Peggy also accepts a bare `CREATE TABLE t`, table
// options before a select, LIKE, unions, and nested parentheses. Those decline here, so Peggy
// handles them.
//
// Peggy's shape for this form: temporary, if_not_exists, ignore_replace, as, create_definitions
// and table_options are null when absent. The `as` value is the lowercase keyword. tableList is
// the select's tables followed by `create::<db>::<table>`. columnList is the select's list, since
// the CREATE action adds no entries of its own.

// v2 stream reads (port-ddl): every keyword tested here (CREATE/DATABASE/SCHEMA/UNIQUE/INDEX/
// TEMPORARY/TABLE/IF/NOT/EXISTS/AS/SELECT/IGNORE/REPLACE/ENGINE/AUTO_INCREMENT/COMMENT) carries a
// dedicated code, so C_WORD/C_EOF/C_FAIL ordinals can never match them; the `( SELECT` tail scans
// read codes only and no longer materialize the rest of the stream.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

export interface CreateAst {
  type: 'create'
  keyword: 'table'
  temporary: 'temporary' | null
  if_not_exists: 'IF NOT EXISTS' | null
  table: Array<{ db: string | null, table: string }>
  ignore_replace: 'ignore' | 'replace' | null
  as: 'as' | null
  query_expr: SelectAst | null
  create_definitions: CreateNode[] | null
  table_options: CreateNode[] | null
}

export type CreateParse = CreateTableParse | CreateDatabaseParse | CreateIndexParse

export interface CreateTableParse {
  tableList: string[]
  columnList: string[]
  ast: CreateAst
}

class CreateParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }
}

// Reads the whole CREATE statement. Returns NO_MATCH with the first decline recorded on p.
function parseCreateStatement(p: ParseContext): CreateParse | NoMatch {
  if (p.code() !== C_CREATE) return p.failAt('not-create', p.index)
  p.index += 1
  if (p.code() === C_DATABASE || p.code() === C_SCHEMA) return parseCreateDatabase(p)
  if (p.code() === C_UNIQUE || p.code() === C_INDEX) return parseCreateIndex(p)
  let temporary: CreateAst['temporary'] = null
  if (p.code() === C_TEMPORARY) {
    temporary = 'temporary'
    p.index += 1
  }
  if (p.code() !== C_TABLE) return p.failAt('create-kind', p.index)
  p.index += 1
  let ifNotExists: CreateAst['if_not_exists'] = null
  if (p.code() === C_IF && p.peekCode(1) === C_NOT && p.peekCode(2) === C_EXISTS) {
    ifNotExists = 'IF NOT EXISTS'
    p.index += 3
  }
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  if (isCtasOptionStartCode(p.code())) return parseOptionsSelect(p, name, temporary, ifNotExists)
  let asKeyword: CreateAst['as'] = null
  if (p.code() === C_AS) {
    asKeyword = 'as'
    p.index += 1
  }
  if (p.code() === C_LP) return parseParenthesizedSelect(p, name, temporary, ifNotExists, asKeyword)
  if (p.code() !== C_SELECT) return p.failAt('create-select', p.index)
  // The select reads to the end of the input, so the statement must end after it.
  const body = parseSelectChainAt(p.stream, p.index)
  if ('decline' in body) {
    if (!p.decline) p.decline = body.decline
    return NO_MATCH
  }
  return buildCreate(body, name, temporary, ifNotExists, asKeyword, selectAst(body))
}

// A table option (ENGINE, AUTO_INCREMENT, COMMENT), IGNORE or REPLACE straight after the name starts
// the no-column-list form: CREATE TABLE t [options] [IGNORE | REPLACE] [AS] SELECT ... Peggy keeps
// the options as table_options and leaves create_definitions null. AS is read after the options.
function isCtasOptionStartCode(code: number): boolean {
  return code === C_ENGINE || code === C_AUTO_INCREMENT || code === C_COMMENT ||
    code === C_IGNORE || code === C_REPLACE
}

function parseOptionsSelect(
  p: ParseContext,
  name: { db: string | null, table: string },
  temporary: CreateAst['temporary'],
  ifNotExists: CreateAst['if_not_exists'],
): CreateParse | NoMatch {
  let tableOptions: CreateAst['table_options'] = null
  if (p.code() !== C_IGNORE && p.code() !== C_REPLACE) {
    const options = parseTableOptions(p)
    if (options === NO_MATCH) return NO_MATCH
    tableOptions = options
  }
  if (streamEnded(p)) return p.failAt('create-tail', p.index)
  let ignoreReplace: CreateAst['ignore_replace'] = null
  if (p.code() === C_IGNORE) {
    ignoreReplace = 'ignore'
    p.index += 1
  } else if (p.code() === C_REPLACE) {
    ignoreReplace = 'replace'
    p.index += 1
  }
  let asKeyword: CreateAst['as'] = null
  if (p.code() === C_AS) {
    asKeyword = 'as'
    p.index += 1
  }
  if (p.code() !== C_SELECT) return p.failAt('create-tail', p.index)
  // Peggy's nested select differs from this path when the select has a subquery or derived table,
  // so any `( SELECT` in the tail declines, as in parseColumnSelectTail.
  for (let i = p.index; ; i += 1) {
    const code = p.stream.codeAt(i)
    if (code === C_EOF || code === C_FAIL) break
    if (code === C_LP && p.stream.codeAt(i + 1) === C_SELECT) return p.failAt('create-tail-subquery', i)
  }
  // The select reads to the end of the input, so the statement must end after it.
  const body = parseSelectChainAt(p.stream, p.index)
  if ('decline' in body) {
    if (!p.decline) p.decline = body.decline
    return NO_MATCH
  }
  return {
    tableList: [...body.tableList, `create::${name.db}::${name.table}`],
    columnList: body.columnList,
    ast: {
      type: 'create',
      keyword: 'table',
      temporary,
      if_not_exists: ifNotExists,
      table: [{ db: name.db, table: name.table }],
      ignore_replace: ignoreReplace,
      as: asKeyword,
      query_expr: selectAst(body),
      create_definitions: null,
      table_options: tableOptions,
    },
  }
}

// CREATE TABLE t [AS] (query). The query tail of a CTAS is the grammar's set_op_stmt
// (mysql.pegjs:1133 `qe:set_op_stmt?`), whose AST is byte-equal to the standalone statement of the
// same text (oracle-verified for the corpus CTAS chain ids), including the `parentheses_symbol` /
// `_open_parens` markers the chain engine already places at top level. So the parenthesized form runs
// through the same chain reader as the plain `AS SELECT ...` tail: one leading `(` is a chain head
// operand, and a UNION tail after the `)` is the rest of the chain. A `(` that does not start a
// SELECT is the column-definition form, which has no AS.
function parseParenthesizedSelect(
  p: ParseContext,
  name: { db: string | null, table: string },
  temporary: CreateAst['temporary'],
  ifNotExists: CreateAst['if_not_exists'],
  asKeyword: CreateAst['as'],
): CreateParse | NoMatch {
  if (p.peekCode(1) !== C_SELECT) {
    if (asKeyword !== null) return p.failAt('create-paren-not-select', p.index + 1)
    return parseColumnDefinitions(p, name, temporary, ifNotExists)
  }
  const chain = parseSetOpChainAt(p.stream, p.index)
  if ('decline' in chain) {
    if (!p.decline) p.decline = chain.decline
    return NO_MATCH
  }
  return buildCreate(chain.body, name, temporary, ifNotExists, asKeyword, chain.ast)
}

// CREATE TABLE t (column definitions) [ENGINE=name], or CREATE TABLE t (column definitions)
// [IGNORE | REPLACE] [AS] SELECT. The column and constraint entries are read by create-table.ts,
// which also declines any form it does not verify.
function parseColumnDefinitions(
  p: ParseContext,
  name: { db: string | null, table: string },
  temporary: CreateAst['temporary'],
  ifNotExists: CreateAst['if_not_exists'],
): CreateParse | NoMatch {
  const body = parseCreateBody(p)
  if (body === NO_MATCH) return NO_MATCH
  if (!streamEnded(p)) return parseColumnSelectTail(p, name, temporary, ifNotExists, body.definitions, body.tableOptions)
  return {
    tableList: [`create::${name.db}::${name.table}`],
    columnList: p.columnList,
    ast: {
      type: 'create',
      keyword: 'table',
      temporary,
      if_not_exists: ifNotExists,
      table: [{ db: name.db, table: name.table }],
      ignore_replace: null,
      as: null,
      query_expr: null,
      create_definitions: body.definitions,
      table_options: body.tableOptions,
    },
  }
}

// The select tail after a column list: [IGNORE | REPLACE] [AS] SELECT ... The select reads to the
// end of the input. Peggy lists the column entries of the definitions first, then the select's
// entries, each kept once at its first position. tableList is the select's tables, then create.
function parseColumnSelectTail(
  p: ParseContext,
  name: { db: string | null, table: string },
  temporary: CreateAst['temporary'],
  ifNotExists: CreateAst['if_not_exists'],
  definitions: CreateNode[],
  tableOptions: CreateAst['table_options'],
): CreateParse | NoMatch {
  let ignoreReplace: CreateAst['ignore_replace'] = null
  if (p.code() === C_IGNORE) {
    ignoreReplace = 'ignore'
    p.index += 1
  } else if (p.code() === C_REPLACE) {
    ignoreReplace = 'replace'
    p.index += 1
  }
  let asKeyword: CreateAst['as'] = null
  if (p.code() === C_AS) {
    asKeyword = 'as'
    p.index += 1
  }
  if (p.code() !== C_SELECT) return p.failAt('create-tail', p.index)
  // Peggy's nested select sees the CREATE column entries, which this path does not reproduce. A
  // subquery anywhere in the tail declines.
  for (let i = p.index; ; i += 1) {
    const code = p.stream.codeAt(i)
    if (code === C_EOF || code === C_FAIL) break
    if (code === C_LP && p.stream.codeAt(i + 1) === C_SELECT) return p.failAt('create-tail-subquery', i)
  }
  const body = parseSelectAt(p.stream, p.index)
  if ('decline' in body) {
    if (!p.decline) p.decline = body.decline
    return NO_MATCH
  }
  const columnList = [...p.columnList]
  for (const entry of body.columnList) {
    if (!columnList.includes(entry)) columnList.push(entry)
  }
  return {
    tableList: [...body.tableList, `create::${name.db}::${name.table}`],
    columnList,
    ast: {
      type: 'create',
      keyword: 'table',
      temporary,
      if_not_exists: ifNotExists,
      table: [{ db: name.db, table: name.table }],
      ignore_replace: ignoreReplace,
      as: asKeyword,
      query_expr: selectAst(body),
      create_definitions: definitions,
      table_options: tableOptions,
    },
  }
}

// Builds the CREATE node. Peggy adds the create entry after the select has added its own tables.
function buildCreate(
  body: SelectParse,
  name: { db: string | null, table: string },
  temporary: CreateAst['temporary'],
  ifNotExists: CreateAst['if_not_exists'],
  asKeyword: CreateAst['as'],
  queryExpr: CreateAst['query_expr'],
): CreateParse {
  const tableList = [...body.tableList, `create::${name.db}::${name.table}`]
  return {
    tableList,
    columnList: body.columnList,
    ast: {
      type: 'create',
      keyword: 'table',
      temporary,
      if_not_exists: ifNotExists,
      table: [{ db: name.db, table: name.table }],
      ignore_replace: null,
      as: asKeyword,
      query_expr: queryExpr,
      create_definitions: null,
      table_options: null,
    },
  }
}

// Parses one whole CREATE TABLE ... AS SELECT statement. The token stream is read to the end, so
// a scan failure after the parser reached the end still declines, as in parseSelectWithoutFrom.
export function parseCreateTable(input: string): CreateParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new CreateParser(stream)
  const result = parseCreateStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}
