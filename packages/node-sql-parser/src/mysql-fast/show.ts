import { QSEP, unescData } from './ast'
import { NO_MATCH } from './ast'
import type { ColumnListEntry, Expr, ExprResult, FromNode, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream, isWord } from './tokens'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { isDualPrefix, parseTableName } from './insert'
import type { DeclineInfo } from './scanner'

// Supported forms, each read to the end of input:
//   SHOW [FULL] {COLUMNS | FIELDS} FROM [db.]tbl [{FROM | IN} db] [LIKE | NOT LIKE 'p' | WHERE expr]
//   SHOW [FULL] TABLES [{FROM | IN} db] [LIKE | NOT LIKE 'p' | WHERE expr]
//   SHOW CREATE TABLE [db.]tbl
//   SHOW {COLLATION | CHARACTER SET | CHARSET | DATABASES | SCHEMAS} [LIKE | NOT LIKE 'p' | WHERE expr]
//   SHOW [GLOBAL | SESSION] VARIABLES [LIKE | NOT LIKE 'p' | WHERE expr]
// Any other form declines. A table alias, a db name that is not a plain word, ESCAPE, a non-string
// LIKE pattern, adjacent strings and a trailing `;` all decline. Each form builds its AST literal in
// the key order the baseline parser uses, and an absent value is an explicit undefined.

export type ShowExpr = { op: 'LIKE' | 'NOT LIKE', right: Expr } | Expr | null

export interface ShowColumnsAst {
  type: 'show'
  keyword: 'columns'
  full: 'full' | undefined
  from: FromNode[]
  expr: ShowExpr
}

export interface ShowTablesAst {
  type: 'show'
  keyword: 'tables'
  full: 'full' | undefined
  from: string | undefined
  expr: ShowExpr
}

export interface ShowCreateTableAst {
  type: 'show'
  keyword: 'create'
  suffix: 'table'
  table: { db: string | null, table: string }
}

export interface ShowCharacterSetAst {
  type: 'show'
  suffix: 'set'
  keyword: 'character'
  expr: ShowExpr
}

export interface ShowNamedAst {
  type: 'show'
  suffix: undefined
  keyword: 'collation' | 'charset' | 'databases' | 'schemas'
  expr: ShowExpr
}

export interface ShowVariablesAst {
  type: 'show'
  keyword: 'variables'
  scope: 'global' | 'session' | undefined
  expr: ShowExpr
}

export type ShowAst = ShowColumnsAst | ShowTablesAst | ShowCreateTableAst | ShowCharacterSetAst | ShowNamedAst | ShowVariablesAst

export interface ShowParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: ShowAst
}

class ShowParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }
}

// The LIKE form: `[NOT] LIKE 'pattern'` or `[NOT] LIKE "pattern"`. Only one literal is in the subset.
// A COLLATE suffix after it reaches the end-of-statement check and declines there.
function parseLike(p: ParseContext): ShowExpr | NoMatch {
  const token = p.current()
  const negated = isWord(token, 'NOT')
  p.index += negated ? 2 : 1
  const pattern = p.current()
  if (!pattern || (pattern.kind !== 'string' && pattern.kind !== 'dq')) {
    return p.fail('like-operand', pattern)
  }
  const after = p.peekAt(1)
  if (after && (after.kind === 'string' || after.kind === 'dq')) return p.fail('like-operand', after)
  p.index += 1
  const right = (pattern.kind === 'string'
    ? { type: 'single_quote_string', value: pattern.value }
    : { type: 'double_quote_string', value: pattern.value }) as unknown as Expr
  return { op: negated ? 'NOT LIKE' : 'LIKE', right }
}

// The optional LIKE or WHERE tail. Returns null when neither is present.
function parseTail(p: ParseContext): ShowExpr | NoMatch {
  const token = p.current()
  if (isWord(token, 'LIKE') || (isWord(token, 'NOT') && isWord(p.peekAt(1), 'LIKE'))) {
    return parseLike(p)
  }
  if (isWord(token, 'WHERE')) {
    p.index += 1
    return p.parseExpr()
  }
  return null
}

// Ends the statement. The token stream must be at its end, the table name (if any) must not be an
// Object.prototype member, and no column qualifier may be one either. Those names would otherwise be
// read from a plain object.
function finishStatement(p: ParseContext, ast: ShowAst, tableName: string | null, tableList: string[]): ShowParse | NoMatch {
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  if (tableName !== null && OBJECT_PROTOTYPE_NAMES.has(tableName)) return p.fail('prototype-name', null)
  for (const entry of p.columnList) {
    const qualifier = unescData(entry.split(QSEP)[1])
    if (qualifier && OBJECT_PROTOTYPE_NAMES.has(qualifier)) return p.fail('prototype-name', null)
  }
  return { tableList, columnList: p.columnList, ast }
}

// Reads an optional `{FROM | IN} db` after a table or TABLES. Only a plain word is handled here.
// Peggy reads this name with ident_name, which takes a bare word (reserved words included) and no
// backtick form. A backtick or other token declines.
function parseDbAfter(p: ParseContext): string | undefined | NoMatch {
  if (!isWord(p.current(), 'FROM') && !isWord(p.current(), 'IN')) return undefined
  p.index += 1
  const db = p.current()
  if (db?.kind !== 'word') return p.fail('show-db', db)
  p.index += 1
  return db.text
}

// Current token is COLUMNS or FIELDS.
function parseShowColumnsForm(p: ParseContext, full: 'full' | undefined): ShowParse | NoMatch {
  p.index += 1
  if (!isWord(p.current(), 'FROM')) return p.fail('show-form', p.current())
  p.index += 1
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  const from: FromNode[] = [{ db: name.db, table: name.table, as: null }]
  // An optional second `FROM db` or `IN db` replaces the database of the table, as the grammar does.
  const db = parseDbAfter(p)
  if (db === NO_MATCH) return NO_MATCH
  if (db !== undefined) from[0].db = db
  const expr = parseTail(p)
  if (expr === NO_MATCH) return NO_MATCH
  const ast: ShowColumnsAst = { type: 'show', keyword: 'columns', full, from, expr }
  // The column list is rewritten by table alias, and this statement has no alias, so only the
  // table name and qualifiers need the prototype check.
  return finishStatement(p, ast, name.table, [])
}

// Current token is TABLES.
function parseShowTablesForm(p: ParseContext, full: 'full' | undefined): ShowParse | NoMatch {
  p.index += 1
  const from = parseDbAfter(p)
  if (from === NO_MATCH) return NO_MATCH
  const expr = parseTail(p)
  if (expr === NO_MATCH) return NO_MATCH
  const ast: ShowTablesAst = { type: 'show', keyword: 'tables', full, from, expr }
  return finishStatement(p, ast, null, ['show::null::null'])
}

// Current token is the first word after CREATE, and it must be TABLE.
function parseShowCreateTable(p: ParseContext): ShowParse | NoMatch {
  if (!isWord(p.current(), 'TABLE')) return p.fail('show-form', p.current())
  p.index += 1
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  const ast: ShowCreateTableAst = {
    type: 'show',
    keyword: 'create',
    suffix: 'table',
    table: { db: name.db, table: name.table },
  }
  return finishStatement(p, ast, name.table, [])
}

// Current token is VARIABLES.
function parseShowVariables(p: ParseContext, scope: 'global' | 'session' | undefined): ShowParse | NoMatch {
  p.index += 1
  const expr = parseTail(p)
  if (expr === NO_MATCH) return NO_MATCH
  const ast: ShowVariablesAst = { type: 'show', keyword: 'variables', scope, expr }
  return finishStatement(p, ast, null, [])
}

// Reads the whole SHOW statement. Returns NO_MATCH with the first decline recorded on p.
function parseShowStatement(p: ParseContext): ShowParse | NoMatch {
  if (!isWord(p.current(), 'SHOW')) return p.fail('not-show', p.current())
  p.index += 1
  if (isWord(p.current(), 'CREATE')) {
    p.index += 1
    return parseShowCreateTable(p)
  }
  const full = isWord(p.current(), 'FULL')
  if (full) p.index += 1
  const token = p.current()
  const kw = token?.kind === 'word' ? token.upper : null
  if (kw === 'COLUMNS' || kw === 'FIELDS') return parseShowColumnsForm(p, full ? 'full' : undefined)
  if (kw === 'TABLES') return parseShowTablesForm(p, full ? 'full' : undefined)
  // FULL is only part of the COLUMNS and TABLES forms in this subset.
  if (full) return p.fail('show-form', token)
  if (kw === 'VARIABLES') return parseShowVariables(p, undefined)
  if (kw === 'GLOBAL' || kw === 'SESSION') {
    const scope: 'global' | 'session' = kw === 'GLOBAL' ? 'global' : 'session'
    p.index += 1
    if (!isWord(p.current(), 'VARIABLES')) return p.fail('show-form', p.current())
    return parseShowVariables(p, scope)
  }
  if (kw === 'CHARACTER') {
    p.index += 1
    if (!isWord(p.current(), 'SET')) return p.fail('show-form', p.current())
    p.index += 1
    const expr = parseTail(p)
    if (expr === NO_MATCH) return NO_MATCH
    const ast: ShowCharacterSetAst = { type: 'show', suffix: 'set', keyword: 'character', expr }
    return finishStatement(p, ast, null, [])
  }
  if (kw === 'COLLATION' || kw === 'CHARSET' || kw === 'DATABASES' || kw === 'SCHEMAS') {
    p.index += 1
    const keyword = kw === 'COLLATION'
      ? 'collation'
      : kw === 'CHARSET' ? 'charset' : kw === 'DATABASES' ? 'databases' : 'schemas'
    const expr = parseTail(p)
    if (expr === NO_MATCH) return NO_MATCH
    const ast: ShowNamedAst = { type: 'show', suffix: undefined, keyword, expr }
    return finishStatement(p, ast, null, [])
  }
  return p.fail('show-form', token)
}

// Parses one whole SHOW statement. The token stream is read to the end, so a scan failure
// declines the input, as in parseInsertTable.
export function parseShow(input: string): ShowParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new ShowParser(stream)
  const result = parseShowStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
