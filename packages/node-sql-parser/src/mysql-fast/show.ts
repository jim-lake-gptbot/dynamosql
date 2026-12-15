import { NO_MATCH } from './ast'
import type { ColumnListEntry, Expr, ExprResult, FromNode, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream, isWord } from './tokens'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { isDualPrefix, parseTableName } from './insert'
import type { DeclineInfo } from './scanner'

// SHOW [FULL] {COLUMNS | FIELDS} FROM [db.]tbl [{FROM | IN} db] [LIKE 'pattern' | NOT LIKE 'pattern' | WHERE expr]
// and then the end of input. Any other SHOW form declines. A table alias, IN directly after
// COLUMNS, ESCAPE, a non-string LIKE pattern, adjacent strings and a trailing `;` all decline.

export type ShowExpr = { op: 'LIKE' | 'NOT LIKE', right: Expr } | Expr | null

export interface ShowColumnsAst {
  type: 'show'
  keyword: 'columns'
  full: 'full' | undefined
  from: FromNode[]
  expr: ShowExpr
}

export interface ShowParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: ShowColumnsAst
}

class ShowParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }
}

// The LIKE form: `[NOT] LIKE 'pattern'`. Only a single string literal is in the subset.
function parseLike(p: ParseContext): ShowExpr | NoMatch {
  const token = p.current()
  const negated = isWord(token, 'NOT')
  p.index += negated ? 2 : 1
  const pattern = p.current()
  if (!pattern || pattern.kind !== 'string') return p.fail('like-operand', pattern)
  const after = p.peekAt(1)
  if (after && after.kind === 'string') return p.fail('like-operand', after)
  p.index += 1
  const right = { type: 'single_quote_string', value: pattern.value } as unknown as Expr
  return { op: negated ? 'NOT LIKE' : 'LIKE', right }
}

// Reads the whole SHOW COLUMNS statement. Returns NO_MATCH with the first decline recorded on p.
function parseShowStatement(p: ParseContext): ShowParse | NoMatch {
  if (!isWord(p.current(), 'SHOW')) return p.fail('not-show', p.current())
  p.index += 1
  const full = isWord(p.current(), 'FULL') ? 'full' : undefined
  if (full) p.index += 1
  const keyword = p.current()
  if (!isWord(keyword, 'COLUMNS') && !isWord(keyword, 'FIELDS')) return p.fail('show-form', keyword)
  p.index += 1
  if (!isWord(p.current(), 'FROM')) return p.fail('show-form', p.current())
  p.index += 1
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  const from: FromNode[] = [{ db: name.db, table: name.table, as: null }]
  // An optional second `FROM db` or `IN db` replaces the database of the table, as the grammar does.
  // Peggy reads this name with ident_name, which takes a bare word (reserved words included) and
  // no backtick form. Only a plain word is handled here. A backtick or other token declines.
  if (isWord(p.current(), 'FROM') || isWord(p.current(), 'IN')) {
    p.index += 1
    const db = p.current()
    if (db?.kind !== 'word') return p.fail('show-db', db)
    p.index += 1
    from[0].db = db.text
  }
  let expr: ShowExpr = null
  const token = p.current()
  if (isWord(token, 'LIKE') || (isWord(token, 'NOT') && isWord(p.peekAt(1), 'LIKE'))) {
    const like = parseLike(p)
    if (like === NO_MATCH) return NO_MATCH
    expr = like
  } else if (isWord(token, 'WHERE')) {
    p.index += 1
    const where = p.parseExpr()
    if (where === NO_MATCH) return NO_MATCH
    expr = where
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
  // The column list is rewritten by table alias, and this statement has no alias. A qualifier
  // that names an Object.prototype member would be read from a plain object there, so it declines.
  for (const entry of p.columnList) {
    const qualifier = entry.split('::')[1]
    if (qualifier && OBJECT_PROTOTYPE_NAMES.has(qualifier)) return p.fail('prototype-name', null)
  }
  const ast: ShowColumnsAst = {
    type: 'show',
    keyword: 'columns',
    full,
    from,
    expr,
  }
  return { tableList: [], columnList: p.columnList, ast }
}

// Parses one whole SHOW COLUMNS statement. The token stream is read to the end, so a scan failure
// declines the input, as in parseInsertTable.
export function parseShowColumns(input: string): ShowParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new ShowParser(stream)
  const result = parseShowStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
