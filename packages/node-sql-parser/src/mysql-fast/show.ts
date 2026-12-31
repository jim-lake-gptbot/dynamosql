import { QSEP, unescData } from './ast'
import { NO_MATCH } from './ast'
import type { ColumnListEntry, Expr, ExprResult, FromNode, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream } from './tokens'
import {
  C_CHARACTER, C_COLUMNS, C_CREATE, C_DATABASE, C_DQ, C_DUAL, C_EOF, C_EXISTS, C_FAIL, C_FIELDS,
  C_FROM, C_FULL, C_GLOBAL, C_IF, C_IN, C_INDEX, C_KEYS, C_CHARSET, C_LIKE, C_LIMIT, C_NOT,
  C_SCHEMA, C_SESSION, C_SET, C_STR, C_TABLE, C_WHERE, C_WORD, CODE_IS_WORD,
} from './codes'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { parseTableName } from './insert'
import type { DeclineInfo } from './scanner'

// Supported forms, each read to the end of input:
//   SHOW [FULL] {COLUMNS | FIELDS} FROM [db.]tbl [{FROM | IN} db] [LIKE | NOT LIKE 'p' | WHERE expr]
//   SHOW [FULL] TABLES [{FROM | IN} db] [LIKE | NOT LIKE 'p' | WHERE expr]
//   SHOW CREATE TABLE [db.]tbl
//   SHOW {INDEX | INDEXES | KEYS} FROM [db.]tbl [{FROM | IN} db]
//   SHOW CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] name
//   SHOW {WARNINGS | ERRORS}
//   SHOW {COLLATION | CHARACTER SET | CHARSET | DATABASES | SCHEMAS} [LIKE | NOT LIKE 'p' | WHERE expr]
//   SHOW [GLOBAL | SESSION] VARIABLES [LIKE | NOT LIKE 'p' | WHERE expr]
// Any other form declines. A table alias, a db name that is not a plain word, ESCAPE, a non-string
// LIKE pattern, adjacent strings, a LIMIT after WARNINGS or ERRORS, a quoted or qualified SHOW CREATE
// DATABASE name and a trailing `;` all decline. Each form builds its AST literal in the key order the
// baseline parser uses, and an absent value is an explicit undefined.

// v2 stream reads (port-ddl, patterns per bench-results/port-ef): predicate reads via
// p.codeAt/code/peekCode, declines via p.failAt, string payloads via textAt/valueAt. SHOW, TABLES,
// INDEXES, WARNINGS, ERRORS, VARIABLES, COLLATION, DATABASES and SCHEMAS overflow the codebook
// (wordmap.mts) — generic C_WORD + upperAt compares, intended; the rest of the verbs carry
// dedicated codes.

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

// SHOW {INDEX | INDEXES | KEYS}. The grammar has no LIKE or WHERE tail on this branch, and the AST
// carries no `expr` key. KEYS maps to keyword 'indexes', as the grammar's action does.
export interface ShowIndexesAst {
  type: 'show'
  keyword: 'index' | 'indexes'
  from: FromNode[]
}

// SHOW CREATE {DATABASE | SCHEMA}. The name is a bare word (a quoted name declines); the optional
// IF NOT EXISTS keeps its grammar text.
export interface ShowCreateDatabaseAst {
  type: 'show'
  keyword: 'create'
  suffix: 'database' | 'schema'
  if_not_exists: 'IF NOT EXISTS' | undefined
  database: string
}

// SHOW {WARNINGS | ERRORS} with no LIMIT. A LIMIT clause declines, so `limit` is always null here.
export interface ShowWarningsErrorsAst {
  type: 'show'
  keyword: 'warnings' | 'errors'
  limit: null
}

export type ShowAst = ShowColumnsAst | ShowTablesAst | ShowCreateTableAst | ShowIndexesAst | ShowCreateDatabaseAst | ShowCharacterSetAst | ShowNamedAst | ShowVariablesAst | ShowWarningsErrorsAst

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
  const negated = p.code() === C_NOT
  p.index += negated ? 2 : 1
  const patternCode = p.code()
  if (patternCode !== C_STR && patternCode !== C_DQ) {
    return p.failAt('like-operand', p.index)
  }
  const afterCode = p.peekCode(1)
  if (afterCode === C_STR || afterCode === C_DQ) return p.failAt('like-operand', p.index + 1)
  const patternValue = p.stream.valueAt(p.index)
  p.index += 1
  const right = (patternCode === C_STR
    ? { type: 'single_quote_string', value: patternValue }
    : { type: 'double_quote_string', value: patternValue }) as unknown as Expr
  return { op: negated ? 'NOT LIKE' : 'LIKE', right }
}

// The optional LIKE or WHERE tail. Returns null when neither is present.
function parseTail(p: ParseContext): ShowExpr | NoMatch {
  const code = p.code()
  if (code === C_LIKE || (code === C_NOT && p.peekCode(1) === C_LIKE)) {
    return parseLike(p)
  }
  if (code === C_WHERE) {
    p.index += 1
    return p.parseExpr()
  }
  return null
}

// Ends the statement. The token stream must be at its end, the table name (if any) must not be an
// Object.prototype member, and no column qualifier may be one either. Those names would otherwise be
// read from a plain object.
function finishStatement(p: ParseContext, ast: ShowAst, tableName: string | null, tableList: string[]): ShowParse | NoMatch {
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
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
  const code = p.code()
  if (code !== C_FROM && code !== C_IN) return undefined
  p.index += 1
  const dbCode = p.code()
  if (CODE_IS_WORD[dbCode] !== 1) return p.failAt('show-db', p.index)
  const dbText = p.stream.textAt(p.index)
  p.index += 1
  return dbText
}

// Current token is COLUMNS or FIELDS.
function parseShowColumnsForm(p: ParseContext, full: 'full' | undefined): ShowParse | NoMatch {
  p.index += 1
  if (p.code() !== C_FROM) return p.failAt('show-form', p.index)
  p.index += 1
  if (isDualPrefixAt(p, p.index)) return p.failAt('dual-prefix', p.index)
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

// Current token is the first word after CREATE. TABLE and DATABASE/SCHEMA are read here; the
// VIEW, EVENT, TRIGGER and PROCEDURE forms decline, as they are not modeled.
function parseShowCreateTarget(p: ParseContext): ShowParse | NoMatch {
  const code = p.code()
  if (code === C_DATABASE || code === C_SCHEMA) return parseShowCreateDatabase(p)
  if (code !== C_TABLE) return p.failAt('show-form', p.index)
  p.index += 1
  if (isDualPrefixAt(p, p.index)) return p.failAt('dual-prefix', p.index)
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

// Current token is DATABASE or SCHEMA after SHOW CREATE. Peggy reads the name as `ident /
// ident_name`, so a bare word — reserved or not — becomes the name, and a quoted name is also
// accepted. Only the bare word is modeled here; a backtick, double-quoted or single-quoted name
// declines (MySQL 8.4 rejects the quoted forms anyway). The IF NOT EXISTS phrase is the grammar's
// `'IF'i __ KW_NOT __ KW_EXISTS`, returning the text 'IF NOT EXISTS'.
function parseShowCreateDatabase(p: ParseContext): ShowParse | NoMatch {
  const keyword: 'database' | 'schema' = p.code() === C_DATABASE ? 'database' : 'schema'
  p.index += 1
  let ifNotExists: 'IF NOT EXISTS' | undefined
  if (p.code() === C_IF) {
    if (p.peekCode(1) !== C_NOT || p.peekCode(2) !== C_EXISTS) {
      // The old target was `p.peekAt(1) ?? p.current()`: a real NOT ordinal, else the IF one
      // (peek is EOF/FAIL). A defined token must not fall to stream.failed (two-branch rule).
      const peekCode = p.peekCode(1)
      return p.failAt('show-if-not-exists', peekCode === C_EOF || peekCode === C_FAIL ? p.index : p.index + 1)
    }
    ifNotExists = 'IF NOT EXISTS'
    p.index += 3
  }
  const dbCode = p.code()
  if (CODE_IS_WORD[dbCode] !== 1) return p.failAt('show-db-name', p.index)
  const dbText = p.stream.textAt(p.index)
  p.index += 1
  const ast: ShowCreateDatabaseAst = {
    type: 'show',
    keyword: 'create',
    suffix: keyword,
    if_not_exists: ifNotExists,
    database: dbText,
  }
  return finishStatement(p, ast, null, [])
}

// Current token is INDEX, INDEXES or KEYS. The grammar reads the table through from_clause (a
// table_ref_list), so a second table, a join or an alias declines with the trailing check; only one
// plain `[db.]tbl` is modeled. The optional `FROM db` / `IN db` after it replaces the table's db,
// as the grammar's action does. There is no LIKE or WHERE tail on this branch: one declines.
function parseShowIndexesForm(p: ParseContext, kw: string): ShowParse | NoMatch {
  p.index += 1
  if (p.code() !== C_FROM) return p.failAt('show-form', p.index)
  p.index += 1
  if (isDualPrefixAt(p, p.index)) return p.failAt('dual-prefix', p.index)
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  const from: FromNode[] = [{ db: name.db, table: name.table, as: null }]
  const db = parseDbAfter(p)
  if (db === NO_MATCH) return NO_MATCH
  if (db !== undefined) from[0].db = db
  // The grammar lowercases the keyword and maps KEYS onto indexes; INDEX and INDEXES keep their
  // own text lowercased.
  const keyword = kw === 'KEYS' ? 'indexes' : kw.toLowerCase()
  const ast: ShowIndexesAst = { type: 'show', keyword: keyword as 'index' | 'indexes', from }
  return finishStatement(p, ast, name.table, [])
}

// Current token is WARNINGS or ERRORS. A LIMIT clause is unmodeled and declines.
function parseShowWarningsErrors(p: ParseContext, kw: string): ShowParse | NoMatch {
  p.index += 1
  if (p.code() === C_LIMIT) return p.failAt('show-limit', p.index)
  const ast: ShowWarningsErrorsAst = { type: 'show', keyword: kw.toLowerCase() as 'warnings' | 'errors', limit: null }
  return finishStatement(p, ast, null, [])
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
  // SHOW overflows the codebook (g2).
  if (p.code() !== C_WORD || p.stream.upperAt(p.index) !== 'SHOW') return p.failAt('not-show', p.index)
  p.index += 1
  if (p.code() === C_CREATE) {
    p.index += 1
    return parseShowCreateTarget(p)
  }
  const full = p.code() === C_FULL
  if (full) p.index += 1
  const code = p.code()
  const kw = CODE_IS_WORD[code] === 1 ? p.stream.upperAt(p.index) : null
  if (code === C_COLUMNS || code === C_FIELDS) return parseShowColumnsForm(p, full ? 'full' : undefined)
  if (kw === 'TABLES') return parseShowTablesForm(p, full ? 'full' : undefined)
  // FULL is only part of the COLUMNS and TABLES forms in this subset.
  if (full) return p.failAt('show-form', p.index)
  if (code === C_INDEX || kw === 'INDEXES' || code === C_KEYS) return parseShowIndexesForm(p, kw as string)
  if (kw === 'WARNINGS' || kw === 'ERRORS') return parseShowWarningsErrors(p, kw as string)
  if (kw === 'VARIABLES') return parseShowVariables(p, undefined)
  if (code === C_GLOBAL || code === C_SESSION) {
    const scope: 'global' | 'session' = code === C_GLOBAL ? 'global' : 'session'
    p.index += 1
    // VARIABLES overflows the codebook (g2).
    if (p.code() !== C_WORD || p.stream.upperAt(p.index) !== 'VARIABLES') return p.failAt('show-form', p.index)
    return parseShowVariables(p, scope)
  }
  if (code === C_CHARACTER) {
    p.index += 1
    if (p.code() !== C_SET) return p.failAt('show-form', p.index)
    p.index += 1
    const expr = parseTail(p)
    if (expr === NO_MATCH) return NO_MATCH
    const ast: ShowCharacterSetAst = { type: 'show', suffix: 'set', keyword: 'character', expr }
    return finishStatement(p, ast, null, [])
  }
  if (kw === 'COLLATION' || code === C_CHARSET || kw === 'DATABASES' || kw === 'SCHEMAS') {
    p.index += 1
    const keyword = code === C_CHARSET ? 'charset'
      : kw === 'COLLATION' ? 'collation' : kw === 'DATABASES' ? 'databases' : 'schemas'
    const expr = parseTail(p)
    if (expr === NO_MATCH) return NO_MATCH
    const ast: ShowNamedAst = { type: 'show', suffix: undefined, keyword, expr }
    return finishStatement(p, ast, null, [])
  }
  return p.failAt('show-form', p.index)
}

// Parses one whole SHOW statement. The token stream is read to the end, so a scan failure
// declines the input, as in parseInsertTable.
export function parseShow(input: string): ShowParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new ShowParser(stream)
  const result = parseShowStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}
