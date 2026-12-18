import { QSEP } from './ast'
import { NO_MATCH, escData } from './ast'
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
//   UPDATE t1, t2 [, tn]* SET col = expr [, col = expr]* [WHERE expr]
// tbl is `name` or `db.name`, each a bare non-reserved word or a backtick identifier. Each SET
// column is an unqualified name. Qualified column references decline, except a reference whose
// qualifier is the table name itself.
//
// A single table may have an alias, with or without AS. The alias may qualify a SET column and
// the references in the value and WHERE. Those qualifiers become the table name in columnList.
//
// A comma-separated table list has no aliases, and it declines ORDER BY and LIMIT. Each table
// may qualify a SET column and the references in the value and WHERE, by its own name.
//
// Declines: LOW_PRIORITY and IGNORE, a table list with an alias, a repeated table, ORDER BY or
// LIMIT on a table list, a qualified SET column unless its qualifier is a table or the alias, a
// qualifier other than those names, a table named by an Object.prototype member, a trailing `;`,
// and anything the expression grammar declines. A join or a derived table declines.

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

// `col = expr` or `qual.col = expr`. A qualifier is accepted only when it is one of `qualifiers`:
// the alias of a single table, or each table name of a table list. Any other qualifier declines,
// and so does a third name part.
function parseSetItem(p: ParseContext, qualifiers: string[]): SetItem | NoMatch {
  const first = identAt(p, p.current())
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  let column = first
  let table: string | null = null
  if (isOp(p.current(), '.')) {
    if (!qualifiers.includes(first)) return p.fail('set-qualifier', p.current())
    p.index += 1
    const second = identAt(p, p.current())
    if (second === NO_MATCH) return NO_MATCH
    p.index += 1
    column = second
    table = first
    if (isOp(p.current(), '.')) return p.fail('set-qualifier', p.current())
  }
  if (!isOp(p.current(), '=')) return p.fail('set-form', p.current())
  p.index += 1
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  return { column, value, table }
}

// Column entries from expressions are `select` QSEP `<qualifier>` QSEP `<column>`. An unqualified reference
// has the qualifier `null`. A qualifier must be the table name or the alias. Any other shape declines.
function checkQualifiers(p: ParseContext, allowed: string[]): NoMatch | null {
  for (const entry of p.columnList) {
    const parts = entry.split(QSEP)
    if (parts.length !== 3) return p.fail('column-shape', null)
    if (parts[1] === 'null' || allowed.map(escData).includes(parts[1])) continue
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

// Reads the rest of a comma-separated table list with no aliases. `first` is the table name already
// read, and the current token is the `,` after it. Modifiers decline here, because their output in
// this form is not checked.
function parseMultiTable(p: ParseContext, first: { db: string | null, table: string }, modifiers: boolean): UpdateParse | NoMatch {
  if (modifiers) return p.fail('modifier', p.current())
  const names = [first]
  while (isOp(p.current(), ',')) {
    p.index += 1
    if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
    const name = parseTableName(p)
    if (name === NO_MATCH) return NO_MATCH
    if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
    names.push(name)
  }
  // An alias after a table name leaves a word before SET, so it declines here.
  if (!isWord(p.current(), 'SET')) return p.fail('update-form', p.current())
  const seen = new Set<string>()
  for (const name of names) {
    if (seen.has(name.table)) return p.fail('repeated-table', null)
    seen.add(name.table)
  }
  p.index += 1
  const qualifiers = names.map((name) => name.table)
  const set: SetItem[] = []
  for (;;) {
    const item = parseSetItem(p, qualifiers)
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
  if (isWord(p.current(), 'ORDER') || isWord(p.current(), 'LIMIT')) {
    return p.fail('multi-table-clause', p.current())
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  if (checkQualifiers(p, qualifiers) === NO_MATCH) return NO_MATCH
  for (const item of set) {
    const qualifier = item.table === null ? 'null' : escData(item.table)
    p.addColumnEntry(`update${QSEP}${qualifier}${QSEP}${escData(item.column)}`)
  }
  return {
    tableList: names.map((name) => `update::${name.db}::${name.table}`),
    columnList: p.columnList,
    ast: {
      with: null,
      type: 'update',
      priority: [],
      ignore: null,
      table: names.map((name) => ({ db: name.db, table: name.table, as: null })),
      set,
      where,
      orderby: null,
      limit: null,
    },
  }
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
  if (isOp(p.current(), ',')) return parseMultiTable(p, name, priority.length > 0 || ignore !== null)
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (!isWord(p.current(), 'SET')) return p.fail('update-form', p.current())
  p.index += 1
  const set: SetItem[] = []
  for (;;) {
    const item = parseSetItem(p, alias === null ? [] : [alias])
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
  if (checkQualifiers(p, alias === null ? [name.table] : [name.table, alias]) === NO_MATCH) return NO_MATCH
  if (alias !== null) rewriteAliasQualifiers(p, name.table, alias)
  for (const item of set) {
    const qualifier = item.table === null ? 'null' : escData(name.table)
    p.addColumnEntry(`update${QSEP}${qualifier}${QSEP}${escData(item.column)}`)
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
