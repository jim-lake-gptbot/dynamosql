import { NO_MATCH } from './ast'
import type { ColumnListEntry, Expr, ExprResult, LimitNode, NoMatch, OrderByItem } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { identAt, isDualPrefix, parseTableName } from './insert'
import { parseLimitClause, parseOrderByClause, parseWhere } from './select'
import type { DeclineInfo } from './scanner'

// UPDATE for the subset:
//   UPDATE tbl SET col = expr [, col = expr]* [WHERE expr] [ORDER BY ...] [LIMIT ...]
// tbl is `name` or `db.name`, each a bare non-reserved word or a backtick identifier. Each SET
// column is an unqualified name. Qualified column references decline, except a reference whose
// qualifier is the table name itself.
//
// Declines: LOW_PRIORITY and IGNORE, a table alias, multi-table forms, a qualified SET column,
// a qualifier other than the table name, a table named by an Object.prototype member, a
// trailing `;`, and anything the expression grammar declines.

export interface SetItem {
  column: string
  value: Expr
  table: null
}

export interface UpdateAst {
  with: null
  type: 'update'
  priority: never[]
  ignore: null
  table: Array<{ db: string | null, table: string, as: null }>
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

// `col = expr`. A qualified name declines, because Peggy's set item and its tableList entry
// would need the alias replay that this module does not do.
function parseSetItem(p: ParseContext): SetItem | NoMatch {
  const column = identAt(p, p.current())
  if (column === NO_MATCH) return NO_MATCH
  p.index += 1
  if (isOp(p.current(), '.')) return p.fail('set-qualifier', p.current())
  if (!isOp(p.current(), '=')) return p.fail('set-form', p.current())
  p.index += 1
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  return { column, value, table: null }
}

// Column entries from expressions are `select::<qualifier>::<column>`. An unqualified reference
// has the qualifier `null`. A qualified reference must name the table itself, which needs no
// alias rewrite. Any other shape declines.
function checkQualifiers(p: ParseContext, table: string): NoMatch | null {
  for (const entry of p.columnList) {
    const parts = entry.split('::')
    if (parts.length !== 3) return p.fail('column-shape', null)
    if (parts[1] !== 'null' && parts[1] !== table) return p.fail('qualified-column', null)
  }
  return null
}

// Reads the whole UPDATE statement. Returns NO_MATCH with the first decline recorded on p.
function parseUpdateStatement(p: ParseContext): UpdateParse | NoMatch {
  if (!isWord(p.current(), 'UPDATE')) return p.fail('not-update', p.current())
  p.index += 1
  // LOW_PRIORITY and IGNORE are not modelled. They decline before the table name.
  const modifier = p.current()
  if (isWord(modifier, 'LOW_PRIORITY') || isWord(modifier, 'IGNORE')) return p.fail('modifier', modifier)
  // Peggy's grammar reads QUICK as a keyword here and throws, but QUICK is not in RESERVED_WORDS.
  if (isWord(modifier, 'QUICK')) return p.fail('modifier', modifier)
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
  if (!isWord(p.current(), 'SET')) return p.fail('update-form', p.current())
  p.index += 1
  const set: SetItem[] = []
  for (;;) {
    const item = parseSetItem(p)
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
  if (checkQualifiers(p, name.table) === NO_MATCH) return NO_MATCH
  for (const item of set) p.addColumnEntry(`update::null::${item.column}`)
  const ast: UpdateAst = {
    with: null,
    type: 'update',
    priority: [],
    ignore: null,
    table: [{ db: name.db, table: name.table, as: null }],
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
