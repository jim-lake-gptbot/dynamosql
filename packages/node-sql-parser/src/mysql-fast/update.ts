import { QSEP } from './ast'
import { NO_MATCH, escData } from './ast'
import type { ColumnListEntry, Expr, ExprResult, LimitNode, NoMatch, OrderByItem, UsingColumn } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { identAt, isDualPrefix, parseTableName } from './insert'
import { parseAlias, parseDmlSubquery, parseLimitClause, parseOrderByClause, parseWhere } from './select'
import type { DeclineInfo } from './scanner'
import { isHintVerbToken } from './hints'
import type { OptimizerHintItem } from './hints'

// UPDATE for the subset:
//   UPDATE tbl SET col = expr [, col = expr]* [WHERE expr] [ORDER BY ...] [LIMIT ...]
//   UPDATE t1, t2 [, tn]* SET col = expr [, col = expr]* [WHERE expr]
//   UPDATE t1 [alias] [join_op t2 [alias] [ON expr | USING (cols)]]+ SET col = expr [, col = expr]* [WHERE expr]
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
// A join takes INNER, CROSS, LEFT [OUTER] or RIGHT [OUTER] JOIN. LEFT and RIGHT need ON or USING.
// Joined tables may have an alias. ORDER BY and LIMIT decline on a join.
//
// Declines: LOW_PRIORITY and IGNORE, a table list with an alias, a repeated table, ORDER BY or
// LIMIT on a table list, a qualified SET column unless its qualifier is a table or the alias, a
// qualifier other than those names, a table named by an Object.prototype member, a trailing `;`,
// and anything the expression grammar declines. A derived table, NATURAL or STRAIGHT_JOIN, and a
// comma after a join decline.

export interface SetItem {
  column: string
  value: Expr
  // The alias when the SET column is qualified by it, otherwise null.
  table: string | null
}

export type UpdateJoin = 'INNER JOIN' | 'LEFT JOIN' | 'RIGHT JOIN' | 'CROSS JOIN'

// One table of an UPDATE. `join`, `on` and `using` are present only on a joined table. A bare
// INNER or CROSS join has `on: null`.
export interface UpdateTableRef {
  db: string | null
  table: string
  as: string | null
  join?: UpdateJoin
  on?: Expr | null
  using?: UsingColumn[]
}

export interface UpdateAst {
  with: null
  type: 'update'
  priority: Array<'low_priority'>
  ignore: 'ignore' | null
  table: UpdateTableRef[]
  set: SetItem[]
  where: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
  // Set only when the statement has optimizer hints. Absent otherwise.
  optimizer_hints?: OptimizerHintItem[]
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

// Renames column entry qualifiers. Keys and values are escaped names. Entries that become equal are
// kept once, at the first position.
function renameQualifiers(p: ParseContext, renames: Map<string, string>): void {
  const rewritten: string[] = []
  for (const entry of p.columnList) {
    const parts = entry.split(QSEP)
    const target = renames.get(parts[1])
    const next = target === undefined ? entry : `${parts[0]}${QSEP}${target}${QSEP}${parts[2]}`
    if (!rewritten.includes(next)) rewritten.push(next)
  }
  p.columnList.length = 0
  p.columnList.push(...rewritten)
}

// Reads the rest of a comma-separated table list with no aliases. `first` is the table name already
// read, and the current token is the `,` after it. Modifiers decline here, because their output in
// this form is not checked.
function parseMultiTable(p: ParseContext, first: { db: string | null, table: string }, modifiers: boolean, hints: OptimizerHintItem[] | null): UpdateParse | NoMatch {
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
  // The table list of a table list UPDATE is built without subquery tables, so a subquery declines.
  if (p.dmlSawSubquery) return p.fail('subquery-multi-table', null)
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
      ...(hints ? { optimizer_hints: hints } : {}),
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

// The join operator at the current position. `'unsupported'` marks NATURAL, STRAIGHT_JOIN, and a
// LEFT or RIGHT word that does not start a join, so the caller declines. Returns null when no join
// starts here.
type JoinStart = { join: UpdateJoin, width: number } | 'unsupported'

function joinStartAt(p: ParseContext): JoinStart | null {
  const token = p.current()
  if (!token || token.kind !== 'word') return null
  if (token.upper === 'JOIN') return { join: 'INNER JOIN', width: 1 }
  if (token.upper === 'INNER' && isWord(p.peekAt(1), 'JOIN')) return { join: 'INNER JOIN', width: 2 }
  if (token.upper === 'CROSS' && isWord(p.peekAt(1), 'JOIN')) return { join: 'CROSS JOIN', width: 2 }
  if (token.upper === 'LEFT' || token.upper === 'RIGHT') {
    const join: UpdateJoin = token.upper === 'LEFT' ? 'LEFT JOIN' : 'RIGHT JOIN'
    if (isWord(p.peekAt(1), 'JOIN')) return { join, width: 2 }
    if (isWord(p.peekAt(1), 'OUTER') && isWord(p.peekAt(2), 'JOIN')) return { join, width: 3 }
    return 'unsupported'
  }
  if (token.upper === 'NATURAL' || token.upper === 'STRAIGHT_JOIN') return 'unsupported'
  return null
}

// One joined table: `table [alias] ON expr` or `table [alias] USING (cols)`. A LEFT or RIGHT join
// needs one of them. An INNER or CROSS join may have neither, and then `on` is null.
function parseJoinedTable(p: ParseContext, join: UpdateJoin): UpdateTableRef | NoMatch {
  const token = p.current()
  if (isWord(token, 'LATERAL') || isOp(token, '(') || isOp(token, '{')) return p.fail('join-derived', token)
  if (isDualPrefix(token)) return p.fail('dual-prefix', token)
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
  const as = parseAlias(p)
  if (as === NO_MATCH) return NO_MATCH
  const ref: UpdateTableRef = { db: name.db, table: name.table, as, join }
  if (isWord(p.current(), 'ON')) {
    p.index += 1
    const on = p.parseExpr()
    if (on === NO_MATCH) return NO_MATCH
    ref.on = on
    return ref
  }
  if (isWord(p.current(), 'USING')) {
    p.index += 1
    if (!isOp(p.current(), '(')) return p.fail('using', p.current())
    p.index += 1
    const columns: UsingColumn[] = []
    for (;;) {
      const column = p.current()
      if (column?.kind === 'word') {
        columns.push({ type: 'default', value: column.text })
      } else if (column?.kind === 'qident') {
        columns.push({ type: 'backticks_quote_string', value: column.value })
      } else {
        return p.fail('using', column)
      }
      p.index += 1
      if (isOp(p.current(), ')')) break
      if (!isOp(p.current(), ',')) return p.fail('using', p.current())
      p.index += 1
    }
    p.index += 1
    ref.using = columns
    return ref
  }
  if (join === 'LEFT JOIN' || join === 'RIGHT JOIN') return p.fail('join-needs-on', p.current())
  ref.on = null
  return ref
}

// Reads a join chain and the SET clause after the first table. `firstAs` is the first table's
// alias, or null. The caller has already read the first table name and its alias.
function parseJoinUpdate(p: ParseContext, first: { db: string | null, table: string }, firstAs: string | null, modifiers: boolean, hints: OptimizerHintItem[] | null): UpdateParse | NoMatch {
  if (modifiers) return p.fail('modifier', p.current())
  const tables: UpdateTableRef[] = [{ db: first.db, table: first.table, as: firstAs }]
  for (;;) {
    const start = joinStartAt(p)
    if (start === null) break
    if (start === 'unsupported') return p.fail('join-kind', p.current())
    p.index += start.width
    const ref = parseJoinedTable(p, start.join)
    if (ref === NO_MATCH) return NO_MATCH
    tables.push(ref)
  }
  if (isOp(p.current(), ',')) return p.fail('join-comma', p.current())
  if (!isWord(p.current(), 'SET')) return p.fail('update-form', p.current())
  // A table name may appear once, and a name or alias may not repeat. Otherwise declines.
  const tableNames = new Set<string>()
  const allowed = new Set<string>()
  for (const ref of tables) {
    if (tableNames.has(ref.table)) return p.fail('repeated-table', null)
    tableNames.add(ref.table)
    const name = ref.as ?? ref.table
    if (allowed.has(name)) return p.fail('repeated-table', null)
    allowed.add(name)
  }
  const qualifiers = [...allowed]
  p.index += 1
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
  if (p.dmlSawSubquery) return p.fail('subquery-join', null)
  // Peggy's columnList lists the ON references first, then the value and WHERE references, then one
  // update entry per SET column. The qualifier check runs before the aliases are renamed.
  if (checkQualifiers(p, qualifiers) === NO_MATCH) return NO_MATCH
  const renames = new Map<string, string>()
  const byName = new Map<string, UpdateTableRef>()
  for (const ref of tables) {
    byName.set(ref.as ?? ref.table, ref)
    if (ref.as !== null) renames.set(escData(ref.as), escData(ref.table))
  }
  if (renames.size > 0) renameQualifiers(p, renames)
  for (const item of set) {
    const owner = item.table === null ? undefined : byName.get(item.table)
    const qualifier = owner === undefined ? 'null' : escData(owner.table)
    p.addColumnEntry(`update${QSEP}${qualifier}${QSEP}${escData(item.column)}`)
  }
  // Peggy's tableList: the first table as update, each joined table as select, then one update
  // entry per table named by a SET qualifier, in SET order, skipping entries already present.
  const tableList = tables.map((ref, index) => (index === 0 ? 'update' : 'select') + `::${ref.db}::${ref.table}`)
  for (const item of set) {
    const owner = item.table === null ? undefined : byName.get(item.table)
    if (owner === undefined) continue
    const entry = `update::${owner.db}::${owner.table}`
    if (!tableList.includes(entry)) tableList.push(entry)
  }
  return {
    tableList,
    columnList: p.columnList,
    ast: {
      with: null,
      type: 'update',
      ...(hints ? { optimizer_hints: hints } : {}),
      priority: [],
      ignore: null,
      table: tables,
      set,
      where,
      orderby: null,
      limit: null,
    },
  }
}

// Reads the whole UPDATE statement. Returns NO_MATCH with the first decline recorded on p.
function parseUpdateStatement(p: ParseContext): UpdateParse | NoMatch {
  // The hint comment right after the verb. It is read before any modifier, as in Peggy.
  const hints = isHintVerbToken(p.current()) ? p.stream.readHints(p.index) : null
  return parseUpdateStatementBody(p, hints)
}

function parseUpdateStatementBody(p: ParseContext, hints: OptimizerHintItem[] | null): UpdateParse | NoMatch {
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
  if (isOp(p.current(), ',')) return parseMultiTable(p, name, priority.length > 0 || ignore !== null, hints)
  const alias = parseAlias(p)
  if (alias === NO_MATCH) return NO_MATCH
  if (joinStartAt(p) !== null) return parseJoinUpdate(p, name, alias, priority.length > 0 || ignore !== null, hints)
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
  // The alias rename would also rewrite subquery entries, whose exact Peggy output is not modeled.
  if (alias !== null && p.dmlSawSubquery) return p.fail('subquery-alias', null)
  if (alias !== null) renameQualifiers(p, new Map([[escData(alias), escData(name.table)]]))
  for (const item of set) {
    const qualifier = item.table === null ? 'null' : escData(name.table)
    p.addColumnEntry(`update${QSEP}${qualifier}${QSEP}${escData(item.column)}`)
  }
  const ast: UpdateAst = {
    with: null,
    type: 'update',
    ...(hints ? { optimizer_hints: hints } : {}),
    priority,
    ignore,
    table: [{ db: name.db, table: name.table, as: alias }],
    set,
    where,
    orderby,
    limit,
  }
  return {
    tableList: [...p.dmlSubqueryTables, `update::${name.db}::${name.table}`],
    columnList: p.columnList,
    ast,
  }
}

class UpdateParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSubquery(): ExprResult {
    return parseDmlSubquery(this)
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
