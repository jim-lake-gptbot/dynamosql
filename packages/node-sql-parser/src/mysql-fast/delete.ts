import { QSEP } from './ast'
import { NO_MATCH, escData } from './ast'
import type { ColumnListEntry, Expr, ExprResult, LimitNode, NoMatch, OrderByItem } from './ast'
import { ParseContext } from './context'
import { TokenStream, isWord } from './tokens'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { isDualPrefix, parseTableName } from './insert'
import { parseAlias, parseDmlSubquery, parseLimitClause, parseOrderByClause, parseWhere } from './select'
import type { DeclineInfo } from './scanner'
import { isHintVerbToken } from './hints'
import type { OptimizerHintItem } from './hints'

// DELETE for the subset:
//   DELETE FROM tbl [WHERE expr] [ORDER BY ...] [LIMIT ...]
// tbl is `name` or `db.name`, each a bare non-reserved word or a backtick identifier, with an
// optional alias (with or without AS). Column references in WHERE and ORDER BY must be unqualified,
// or qualified by the table name or the alias.
//
// Declines: QUICK, LOW_PRIORITY, IGNORE, PARTITION, USING, the target-list form,
// a table named by an Object.prototype member, a trailing `;`, and anything the expression
// grammar declines.

export interface DeleteAst {
  with: null
  type: 'delete'
  priority: never[]
  quick: null
  ignore: null
  table: Array<{ db: string | null, table: string, as: string | null, addition: true }>
  from: Array<{ db: string | null, table: string, as: string | null }>
  using: null
  where: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
}

export interface DeleteParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: DeleteAst
}

// Column entries from expressions are `select` QSEP `<qualifier>` QSEP `<column>`. An unqualified reference
// has the qualifier `null`. A qualifier must be the table name or the alias. Any other shape declines.
function checkQualifiers(p: ParseContext, table: string, alias: string | null): NoMatch | null {
  for (const entry of p.columnList) {
    const parts = entry.split(QSEP)
    if (parts.length !== 3) return p.fail('column-shape', null)
    if (parts[1] === 'null' || parts[1] === escData(table) || (alias !== null && parts[1] === escData(alias))) continue
    return p.fail('qualified-column', null)
  }
  return null
}

// Peggy's columnList names an alias qualifier by the table name. Entries that become equal are
// kept once, at the first position.
function rewriteAliasQualifiers(p: ParseContext, table: string, alias: string): void {
  const rewritten: string[] = []
  for (const entry of p.columnList) {
    const parts = entry.split(QSEP)
    const next = parts[1] === escData(alias) ? `${parts[0]}${QSEP}${escData(table)}${QSEP}${parts[2]}` : entry
    if (!rewritten.includes(next)) rewritten.push(next)
  }
  p.columnList.length = 0
  p.columnList.push(...rewritten)
}

// Reads the whole DELETE statement. Returns NO_MATCH with the first decline recorded on p.
function parseDeleteStatement(p: ParseContext): DeleteParse | NoMatch {
  // The hint comment right after the verb. It is read before any modifier, as in Peggy.
  const hints = isHintVerbToken(p.current()) ? p.stream.readHints(p.index) : null
  const result = parseDeleteStatementBody(p)
  if (hints !== null && result !== NO_MATCH) result.ast.optimizer_hints = hints
  return result
}

function parseDeleteStatementBody(p: ParseContext): DeleteParse | NoMatch {
  if (!isWord(p.current(), 'DELETE')) return p.fail('not-delete', p.current())
  p.index += 1
  // Modifiers are not modelled. QUICK is checked here because Peggy's grammar reads it as a
  // keyword, and it is not in RESERVED_WORDS.
  const modifier = p.current()
  if (isWord(modifier, 'LOW_PRIORITY') || isWord(modifier, 'IGNORE') || isWord(modifier, 'QUICK')) {
    return p.fail('modifier', modifier)
  }
  if (!isWord(p.current(), 'FROM')) return p.fail('delete-form', p.current())
  p.index += 1
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
  // PARTITION, USING or a comma list all decline here, because the next token must be WHERE, ORDER,
  // LIMIT or the end of input.
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  let where: Expr | null = null
  if (isWord(p.current(), 'WHERE')) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    where = parsed
  }
  const orderby = parseOrderByClause(p)
  if (orderby === NO_MATCH) return NO_MATCH
  const limit = parseLimitClause(p)
  if (limit === NO_MATCH) return NO_MATCH
  // DELETE takes one row count. A comma or OFFSET form declines, so the Peggy path reports the error.
  if (limit !== null && limit.seperator !== '') return p.fail('limit-offset', null)
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  if (checkQualifiers(p, name.table, alias) === NO_MATCH) return NO_MATCH
  // The alias rewrite would also touch subquery entries, whose exact Peggy output is not modeled.
  if (alias !== null && p.dmlSawSubquery) return p.fail('subquery-alias', null)
  if (alias !== null) rewriteAliasQualifiers(p, name.table, alias)
  const ast: DeleteAst = {
    with: null,
    type: 'delete',
    priority: [],
    quick: null,
    ignore: null,
    table: [{ db: name.db, table: name.table, as: alias, addition: true }],
    from: [{ db: name.db, table: name.table, as: alias }],
    using: null,
    where,
    orderby,
    limit,
  }
  // Peggy's columnList for DELETE lists the WHERE and ORDER BY references, then the table name.
  p.addColumnEntry(`delete${QSEP}${escData(name.table)}${QSEP}(.*)`)
  // Peggy leaves out a subquery's plain table when it has the same db and name as the DELETE target.
  const selfEntry = `select::${name.db}::${name.table}`
  return {
    tableList: [...p.dmlSubqueryTables.filter((entry) => entry !== selfEntry), `delete::${name.db}::${name.table}`],
    columnList: p.columnList,
    ast,
  }
}

class DeleteParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSubquery(): ExprResult {
    return parseDmlSubquery(this)
  }
}

// Parses one whole DELETE statement. The token stream is read to the end, so a scan failure
// after the parser reached the end still declines, as in parseInsertTable.
export function parseDeleteTable(input: string): DeleteParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new DeleteParser(stream)
  const result = parseDeleteStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
