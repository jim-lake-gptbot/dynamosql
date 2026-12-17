import { NO_MATCH } from './ast'
import type { ColumnListEntry, Expr, ExprResult, LimitNode, NoMatch, OrderByItem } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { identAt, isDualPrefix, parseTableName } from './insert'
import { parseAlias, parseLimitClause, parseOrderByClause, parseWhere } from './select'
import type { DeclineInfo } from './scanner'

// UPDATE for the subset:
//   UPDATE tbl SET col = expr [, col = expr]* [WHERE expr] [ORDER BY ...] [LIMIT ...]
// tbl is `name` or `db.name`, each a bare non-reserved word or a backtick identifier. Each SET
// column is an unqualified name. Qualified column references decline, except a reference whose
// qualifier is the table name itself.
//
// A single table may have an alias, with or without AS. The alias may qualify a SET column and
// the references in the value and WHERE. Those qualifiers become the table name in columnList.
//
// Declines: LOW_PRIORITY and IGNORE, multi-table forms, a qualified SET column unless its
// qualifier is the alias, a qualifier other than the table name or alias, a table named by an
// Object.prototype member, a trailing `;`, and anything the expression grammar declines.

export interface SetItem {
  column: string
  value: Expr
  // The alias when the SET column is qualified by it, otherwise null.
  table: string | null
}

export interface UpdateAst {
  with: null
  type: 'update'
  priority: Array<'low_priority'>
  ignore: 'ignore' | null
  table: Array<{ db: string | null, table: string, as: string | null }>
  set: SetItem[]
  where: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
}

export interface UpdateParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: UpdateAst
}

// `col = expr` or `alias.col = expr`. A qualifier is accepted only when the statement has an
// alias and the qualifier is that alias. Any other qualifier declines, and so does a third name part.
function parseSetItem(p: ParseContext, alias: string | null): SetItem | NoMatch {
  const first = identAt(p, p.current())
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  let column = first
  let table: string | null = null
  if (isOp(p.current(), '.')) {
    if (alias === null || first !== alias) return p.fail('set-qualifier', p.current())
    p.index += 1
    const second = identAt(p, p.current())
    if (second === NO_MATCH) return NO_MATCH
    p.index += 1
    column = second
    table = alias
    if (isOp(p.current(), '.')) return p.fail('set-qualifier', p.current())
  }
  if (!isOp(p.current(), '=')) return p.fail('set-form', p.current())
  p.index += 1
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  return { column, value, table }
}

// Column entries from expressions are `select::<qualifier>::<column>`. An unqualified reference
// has the qualifier `null`. A qualifier must be the table name or the alias. Any other shape declines.
function checkQualifiers(p: ParseContext, table: string, alias: string | null): NoMatch | null {
  for (const entry of p.columnList) {
    const parts = entry.split('::')
    if (parts.length !== 3) return p.fail('column-shape', null)
    if (parts[1] === 'null' || parts[1] === table || parts[1] === alias) continue
    return p.fail('qualified-column', null)
  }
  return null
}

// Peggy's columnList names an alias qualifier by the table name. Entries that become equal are
// kept once, at the first position.
function rewriteAliasQualifiers(p: ParseContext, table: string, alias: string): void {
  const rewritten: string[] = []
  for (const entry of p.columnList) {
    const parts = entry.split('::')
    const next = parts[1] === alias ? `${parts[0]}::${table}::${parts[2]}` : entry
    if (!rewritten.includes(next)) rewritten.push(next)
  }
  p.columnList.length = 0
  p.columnList.push(...rewritten)
}

// Reads the whole UPDATE statement. Returns NO_MATCH with the first decline recorded on p.
function parseUpdateStatement(p: ParseContext): UpdateParse | NoMatch {
  if (!isWord(p.current(), 'UPDATE')) return p.fail('not-update', p.current())
  p.index += 1
  // Modifiers before the table name, in Peggy's order: any number of LOW_PRIORITY, then at most one
  // IGNORE. Each LOW_PRIORITY is kept in `priority` in lowercase, and IGNORE sets `ignore`. A modifier
  // out of that order ends the run and then fails as the table name, because both words are reserved.
  // QUICK declines: Peggy reads it as a modifier too, and the fast path does not reproduce that.
  const priority: Array<'low_priority'> = []
  let ignore: 'ignore' | null = null
  for (;;) {
    const modifier = p.current()
    if (isWord(modifier, 'QUICK')) return p.fail('modifier', modifier)
    if (isWord(modifier, 'LOW_PRIORITY') && ignore === null) {
      priority.push('low_priority')
    } else if (isWord(modifier, 'IGNORE') && ignore === null) {
      ignore = 'ignore'
    } else {
      break
    }
    p.index += 1
  }
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (!isWord(p.current(), 'SET')) return p.fail('update-form', p.current())
  p.index += 1
  const set: SetItem[] = []
  for (;;) {
    const item = parseSetItem(p, alias)
    if (item === NO_MATCH) return NO_MATCH
    set.push(item)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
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
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  // Peggy's columnList lists the value and WHERE references first, then one update entry per SET
  // column. The qualifier check runs before the update entries are added.
  if (checkQualifiers(p, name.table, alias) === NO_MATCH) return NO_MATCH
  if (alias !== null) rewriteAliasQualifiers(p, name.table, alias)
  for (const item of set) {
    const qualifier = item.table === null ? 'null' : name.table
    p.addColumnEntry(`update::${qualifier}::${item.column}`)
  }
  const ast: UpdateAst = {
    with: null,
    type: 'update',
    priority,
    ignore,
    table: [{ db: name.db, table: name.table, as: alias }],
    set,
    where,
    orderby,
    limit,
  }
  return {
    tableList: [`update::${name.db}::${name.table}`],
    columnList: p.columnList,
    ast,
  }
}

class UpdateParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }
}

// Parses one whole UPDATE statement. The token stream is read to the end, so a scan failure
// after the parser reached the end still declines, as in parseInsertTable.
export function parseUpdateTable(input: string): UpdateParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new UpdateParser(stream)
  const result = parseUpdateStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
