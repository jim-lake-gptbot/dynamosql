import { NO_MATCH, selectAst } from './ast'
import type { ExprResult, NoMatch, SelectAst, SelectParse } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import { parseSelectAt, parseSelectChainAt, parseSetOpChainAt } from './select'
import { parseTableName } from './insert'
import { parseCreateBody, parseTableOptions } from './create-table'
import type { CreateNode } from './create-table'
import { parseExpression } from './expressions'
import { parseCreateDatabase, parseCreateIndex } from './create-db-index'
import type { CreateDatabaseParse, CreateIndexParse } from './create-db-index'
import type { DeclineInfo, Token } from './scanner'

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
  if (!isWord(p.current(), 'CREATE')) return p.fail('not-create', p.current())
  p.index += 1
  if (isWord(p.current(), 'DATABASE') || isWord(p.current(), 'SCHEMA')) return parseCreateDatabase(p)
  if (isWord(p.current(), 'UNIQUE') || isWord(p.current(), 'INDEX')) return parseCreateIndex(p)
  let temporary: CreateAst['temporary'] = null
  if (isWord(p.current(), 'TEMPORARY')) {
    temporary = 'temporary'
    p.index += 1
  }
  if (!isWord(p.current(), 'TABLE')) return p.fail('create-kind', p.current())
  p.index += 1
  let ifNotExists: CreateAst['if_not_exists'] = null
  if (isWord(p.current(), 'IF') && isWord(p.peekAt(1), 'NOT') && isWord(p.peekAt(2), 'EXISTS')) {
    ifNotExists = 'IF NOT EXISTS'
    p.index += 3
  }
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  if (isCtasOptionStart(p.current())) return parseOptionsSelect(p, name, temporary, ifNotExists)
  let asKeyword: CreateAst['as'] = null
  if (isWord(p.current(), 'AS')) {
    asKeyword = 'as'
    p.index += 1
  }
  if (isOp(p.current(), '(')) return parseParenthesizedSelect(p, name, temporary, ifNotExists, asKeyword)
  if (!isWord(p.current(), 'SELECT')) return p.fail('create-select', p.current())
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
function isCtasOptionStart(token: Token | undefined): boolean {
  return isWord(token, 'ENGINE') || isWord(token, 'AUTO_INCREMENT') || isWord(token, 'COMMENT') ||
    isWord(token, 'IGNORE') || isWord(token, 'REPLACE')
}

function parseOptionsSelect(
  p: ParseContext,
  name: { db: string | null, table: string },
  temporary: CreateAst['temporary'],
  ifNotExists: CreateAst['if_not_exists'],
): CreateParse | NoMatch {
  let tableOptions: CreateAst['table_options'] = null
  if (!isWord(p.current(), 'IGNORE') && !isWord(p.current(), 'REPLACE')) {
    const options = parseTableOptions(p)
    if (options === NO_MATCH) return NO_MATCH
    tableOptions = options
  }
  if (p.atEnd()) return p.fail('create-tail', p.current())
  let ignoreReplace: CreateAst['ignore_replace'] = null
  if (isWord(p.current(), 'IGNORE')) {
    ignoreReplace = 'ignore'
    p.index += 1
  } else if (isWord(p.current(), 'REPLACE')) {
    ignoreReplace = 'replace'
    p.index += 1
  }
  let asKeyword: CreateAst['as'] = null
  if (isWord(p.current(), 'AS')) {
    asKeyword = 'as'
    p.index += 1
  }
  if (!isWord(p.current(), 'SELECT')) return p.fail('create-tail', p.current())
  // Peggy's nested select differs from this path when the select has a subquery or derived table,
  // so any `( SELECT` in the tail declines, as in parseColumnSelectTail.
  for (let i = p.index; ; i += 1) {
    const token = p.stream.at(i)
    if (token === undefined) break
    if (isOp(token, '(') && isWord(p.stream.at(i + 1), 'SELECT')) return p.fail('create-tail-subquery', token)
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
  if (!isWord(p.peekAt(1), 'SELECT')) {
    if (asKeyword !== null) return p.fail('create-paren-not-select', p.peekAt(1))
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
  if (!p.atEnd()) return parseColumnSelectTail(p, name, temporary, ifNotExists, body.definitions, body.tableOptions)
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
  if (isWord(p.current(), 'IGNORE')) {
    ignoreReplace = 'ignore'
    p.index += 1
  } else if (isWord(p.current(), 'REPLACE')) {
    ignoreReplace = 'replace'
    p.index += 1
  }
  let asKeyword: CreateAst['as'] = null
  if (isWord(p.current(), 'AS')) {
    asKeyword = 'as'
    p.index += 1
  }
  if (!isWord(p.current(), 'SELECT')) return p.fail('create-tail', p.current())
  // Peggy's nested select sees the CREATE column entries, which this path does not reproduce. A
  // subquery anywhere in the tail declines.
  for (let i = p.index; ; i += 1) {
    const token = p.stream.at(i)
    if (token === undefined) break
    if (isOp(token, '(') && isWord(p.stream.at(i + 1), 'SELECT')) return p.fail('create-tail-subquery', token)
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
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
