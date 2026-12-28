import { QSEP } from './ast'
import { NO_MATCH, entryQualSegment, entryIsThreeParts, escData, isGroup } from './ast'
import type { ColumnListEntry, CteNode, Expr, ExprResult, FromItem, FromNode, GroupNode, LimitNode, NoMatch, OrderByItem } from './ast'
import { TokenStream, isWord, isOp } from './tokens'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import { identAt, isDualPrefix, parseTableName } from './insert'
import { buildAliasMap, FastSelectParser, groupTables, parseAlias, parseDmlFromList, parseDmlSubquery, parseLimitClause, parseOrderByClause, parseWhere } from './select'
import type { CteSeed } from './select'
import { parsePartitionList } from './partition'
import type { DeclineInfo } from './scanner'
import { isHintVerbToken } from './hints'
import type { OptimizerHintItem } from './hints'

// DELETE for the fast path, following Peggy's delete_stmt:
//   DELETE [LOW_PRIORITY] [QUICK] [IGNORE] [FROM] ...
// The three delete_body branches are:
//   targets FROM table_ref_list [WHERE]                      (explicit target list)
//   FROM targets USING table_ref_list [WHERE]                (the USING form)
//   FROM t [[AS] alias] [PARTITION (...)] [WHERE] [ORDER BY] [LIMIT]  (single table)
// The LOW_PRIORITY / QUICK / IGNORE modifier words may repeat in any order before the body; QUICK
// lands in `priority` and the `quick` field stays null, exactly as the delete_stmt action writes.
// With a WITH clause the reader runs after the CTE list (parseDeleteWithSeed), and the CTE nodes
// fill ast.with.
//
// The target list holds bare names, `tbl.*`, `db.tbl.*` and backticked names. The FROM and USING
// sides use the table_ref_list reader (parseDmlFromList in select.ts): plain references with
// PARTITION, aliases and index hints, joins with ON or USING (cols), parenthesized single tables,
// join groups, and derived tables.
//
// The tableList follows the delete_stmt action: the subquery and derived names parsed so far, then
// the FROM side (a joined reference is select, everything else delete), then one delete entry per
// explicit target, then the USING side as select, and a final pass that drops a select:: entry
// when the same key is also a delete:: entry.
//
// The columnList follows the same order: expression entries in parse order, then one
// `delete::<table>::(.*)` per FROM-side table that is plain and unjoined, then the alias rewrite
// (a name that maps to two tables declines, and an alias rewrite with subquery entries declines).
//
// Declines: anything outside the subset above, a table named by an Object.prototype member, a
// trailing `;`, a target-list/USING form with ORDER BY or LIMIT (the grammar gives those clauses
// only to the single-table branch), a multi-row DELETE, and anything the expression grammar
// declines.

export interface DeleteTargetEntry {
  db: string | null
  table: string
  as: string | null
  addition?: true
}

export interface DeleteAst {
  with: CteNode[] | null
  type: 'delete'
  priority: string[]
  quick: null
  ignore: 'ignore' | null
  table: DeleteTargetEntry[] | null
  from: DeleteTargetEntry[] | FromItem[] | GroupNode
  using: null | FromItem[] | GroupNode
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

// The pieces the delete_stmt action merges. `explicitTargets` is the `t` of the action (the
// target list of branch 1, null otherwise); `side` is the FROM side `f` (a table_ref_list value,
// or the single reference, or the target list of the USING form); `usingSide` is the USING value.
interface DeleteCore {
  explicitTargets: DeleteTargetEntry[] | null
  side: DeleteTargetEntry[] | FromItem[] | GroupNode
  sideIsRefs: boolean
  usingSide: FromItem[] | GroupNode | null
  hasDerived: boolean
  table: DeleteTargetEntry[] | null
  from: DeleteTargetEntry[] | FromItem[] | GroupNode
  using: null | FromItem[] | GroupNode
  where: Expr | null
  orderby: OrderByItem[] | null
  limit: LimitNode | null
}

function isPlainLike(item: FromItem | DeleteTargetEntry): item is FromNode | DeleteTargetEntry {
  return 'table' in item && typeof item.table === 'string'
}

// collectFromTables: every plain table name of a list, in source order with groups flattened.
// A joined item is always `select`; an unjoined item takes the caller's action.
function collectSideTables(side: FromItem[] | GroupNode | DeleteTargetEntry[], action: 'delete' | 'select', add: (entry: string) => void): void {
  const items = Array.isArray(side) ? side : [side as GroupNode]
  const walk = (list: FromItem[] | DeleteTargetEntry[], act: 'delete' | 'select'): void => {
    for (const info of list) {
      const cur = 'join' in info && info.join !== undefined ? 'select' : act
      if (isGroup(info)) {
        walk(info.expr, cur)
        if (info.joins !== undefined) walk(info.joins, cur)
        continue
      }
      if (isPlainLike(info)) add(`${cur}::${info.db}::${info.table}`)
    }
  }
  walk(items, action)
}

// flattenFromItems + the `delete::<table>::(.*)` entries of the unjoined plain FROM tables.
function addStarEntries(side: FromItem[] | GroupNode | DeleteTargetEntry[], p: FastSelectParser): void {
  const items = Array.isArray(side) ? side : [side as GroupNode]
  const walk = (list: FromItem[] | DeleteTargetEntry[]): void => {
    for (const info of list) {
      if (isGroup(info)) {
        walk(info.expr)
        if (info.joins !== undefined) walk(info.joins)
        continue
      }
      if (isPlainLike(info) && !('join' in info && info.join !== undefined)) {
        p.addColumnEntry(`delete${QSEP}${escData(info.table)}${QSEP}(.*)`)
      }
    }
  }
  walk(items)
}

// Column entries from expressions are `select` QSEP `<qualifier>` QSEP `<column>`. An unqualified
// reference has the qualifier `null`. A qualified reference must name a table of the statement
// (a table name, an alias, or a target name). Any other shape declines.
function checkQualifiers(p: FastSelectParser, allowed: Set<string>): NoMatch | null {
  for (const entry of p.columnList) {
    if (!entryIsThreeParts(entry)) return p.fail('column-shape', null)
    const segment = entryQualSegment(entry)
    if (segment === 'null' || allowed.has(segment ?? '')) continue
    return p.fail('qualified-column', null)
  }
  return null
}

// Peggy's columnList names an alias qualifier by the table name. Entries that become equal are
// kept once, at the first position.
function rewriteAliasQualifiers(p: FastSelectParser, renames: Map<string, string>): void {
  const rewritten: string[] = []
  const seen = new Set<string>()
  for (const entry of p.columnList) {
    const segment = entryQualSegment(entry)
    const target = segment === null || !renames.has(segment) ? undefined : renames.get(segment)
    let next = entry
    if (target !== undefined) {
      const a = entry.indexOf(QSEP)
      const b = entry.indexOf(QSEP, a + 2)
      next = entry.slice(0, a + 2) + target + entry.slice(b)
    }
    if (!seen.has(next)) {
      seen.add(next)
      rewritten.push(next)
    }
  }
  p.replaceColumnList(rewritten)
}

// The shared tail: run the checks, merge the lists in the delete_stmt action's order, and build
// the AST. `seed` is the WITH clause's CTE result when the statement has one.
function finishDelete(p: FastSelectParser, hints: OptimizerHintItem[] | null, priority: string[], ignore: 'ignore' | null, core: DeleteCore, seed: CteSeed | null): DeleteParse | NoMatch {
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  // The alias map of every registered table_ref_list side. A name that maps to two tables
  // declines, as the shared rewrite cannot reproduce the per-ref refresh order then.
  const sides: Array<FromItem[] | GroupNode | null> = []
  if (core.sideIsRefs) sides.push(core.side as FromItem[] | GroupNode)
  if (core.usingSide !== null) sides.push(core.usingSide)
  const renames = new Map<string, string>()
  const allowed = new Set<string>(['null'])
  for (const side of sides) {
    if (side === null) continue
    const flat = Array.isArray(side) ? side : groupTables(side)
    const map = buildAliasMap(p, flat)
    if (map === NO_MATCH) return NO_MATCH
    for (const [key, table] of map) {
      allowed.add(escData(key))
      allowed.add(escData(table))
      if (key !== table) renames.set(escData(key), escData(table))
    }
  }
  for (const target of core.explicitTargets ?? []) allowed.add(escData(target.table))
  if (core.sideIsRefs === false) {
    // The USING form registers nothing from its target list, but a WHERE reference may use a
    // target name, and the target list is what the (.*) entries and delete:: keys follow.
    for (const target of core.side as DeleteTargetEntry[]) allowed.add(escData(target.table))
  }
  // A correlated predicate may qualify a column with a table that a subquery or derived table
  // reads. The reader merges such an entry with the real name of its table (the inner select
  // applies its own alias rewrite before merging), and Peggy's one global alias map registers
  // those names for the whole statement. A rewrite below is skipped whenever a subquery is
  // present, so the merged inner entries are not renamed here.
  for (const entry of p.dmlSubqueryTables) {
    if (!entry.startsWith('select::')) continue
    const rest = entry.slice('select::'.length)
    const at = rest.indexOf('::')
    if (at >= 0) allowed.add(escData(rest.slice(at + 2)))
  }
  if (checkQualifiers(p, allowed) === NO_MATCH) return NO_MATCH
  // The alias rewrite would also touch subquery entries, whose exact Peggy output is not modeled.
  if (renames.size !== 0 && p.dmlSawSubquery) return p.fail('subquery-alias', null)
  // Nor an entry that came from a derived table's inner select.
  if (renames.size !== 0 && core.hasDerived) return p.fail('subquery-alias', null)
  // The same holds for a derived table's inner entries combined with an IN/EXISTS subquery.
  if (core.hasDerived && p.dmlSawSubquery) return p.fail('subquery-alias', null)
  addStarEntries(core.side, p)
  if (renames.size !== 0) rewriteAliasQualifiers(p, renames)
  const entries: string[] = []
  const add = (entry: string): void => {
    if (!entries.includes(entry)) entries.push(entry)
  }
  if (seed !== null) for (const entry of seed.tables) add(entry)
  for (const entry of p.dmlSubqueryTables) add(entry)
  collectSideTables(core.side, 'delete', add)
  for (const target of core.explicitTargets ?? []) add(`delete::${target.db}::${target.table}`)
  if (core.usingSide !== null) collectSideTables(core.usingSide, 'select', add)
  // The select/delete dedupe of the delete_stmt action, over the merged set.
  const tableList = entries.filter((entry) => !entry.startsWith('select::') || !entries.includes(`delete::${entry.slice('select::'.length)}`))
  const ast: DeleteAst = {
    with: seed === null ? null : seed.nodes,
    type: 'delete',
    ...(hints ? { optimizer_hints: hints } : {}),
    priority,
    quick: null,
    ignore,
    table: core.table,
    from: core.from,
    using: core.using,
    where: core.where,
    orderby: core.orderby,
    limit: core.limit,
  }
  return { tableList, columnList: p.columnList, ast }
}

// A speculative body attempt restores all the parser state it may touch on failure, so the next
// branch (and its decline) starts from the same position Peggy would.
interface DeleteSnapshot {
  index: number
  decline: DeclineInfo | null
  columnLen: number
  aliasesLen: number
  subqueryLen: number
  sawSubquery: boolean
  derivedJoinCount: number
  leadingDerivedTables: string[] | null
  leadingDerivedAlias: string | null
  sawSubqueryFlag: boolean
  outerEntries: number
  outerQualified: number
}

function takeSnapshot(p: FastSelectParser): DeleteSnapshot {
  return {
    index             : p.index,
    decline           : p.decline,
    columnLen         : p.columnList.length,
    aliasesLen        : p.tableAliases.length,
    subqueryLen       : p.dmlSubqueryTables.length,
    sawSubquery       : p.dmlSawSubquery,
    derivedJoinCount  : p.derivedJoinCount,
    leadingDerivedTables: p.leadingDerivedTables,
    leadingDerivedAlias : p.leadingDerivedAlias,
    sawSubqueryFlag   : p.sawSubquery,
    outerEntries      : p.outerColumnEntries,
    outerQualified    : p.outerQualifiedEntries,
  }
}

function restoreSnapshot(p: FastSelectParser, s: DeleteSnapshot): void {
  p.index = s.index
  p.decline = s.decline
  p.truncateColumnList(s.columnLen)
  p.tableAliases.length = s.aliasesLen
  p.dmlSubqueryTables.length = s.subqueryLen
  p.dmlSawSubquery = s.sawSubquery
  p.derivedJoinCount = s.derivedJoinCount
  p.leadingDerivedTables = s.leadingDerivedTables
  p.leadingDerivedAlias = s.leadingDerivedAlias
  p.sawSubquery = s.sawSubqueryFlag
  p.outerColumnEntries = s.outerEntries
  p.outerQualifiedEntries = s.outerQualified
}

// One name in a DELETE target list: `t`, `tbl.*`, `db.tbl.*`, each a bare word or a backtick
// identifier. The `.*` suffix carries no meaning, so it is kept nowhere, as in the grammar. The
// name reader mirrors table_name exactly — the dot before a star belongs to the suffix, not to
// the name, so a plain parseTableName must not reach it.
function parseDeleteTargetName(p: FastSelectParser): DeleteTargetEntry | NoMatch {
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const first = identAt(p, p.current())
  if (first === NO_MATCH) return NO_MATCH
  if (OBJECT_PROTOTYPE_NAMES.has(first)) return p.fail('prototype-name', null)
  p.index += 1
  if (!isOp(p.current(), '.')) return { db: null, table: first, as: null }
  if (isOp(p.peekAt(1), '*')) {
    p.index += 2
    return { db: null, table: first, as: null }
  }
  const second = identAt(p, p.peekAt(1))
  if (second === NO_MATCH) return NO_MATCH
  p.index += 2
  if (isOp(p.current(), '.')) {
    if (!isOp(p.peekAt(1), '*')) return p.fail('delete-target', p.current())
    p.index += 2
  }
  if (OBJECT_PROTOTYPE_NAMES.has(second)) return p.fail('prototype-name', null)
  return { db: first, table: second, as: null }
}

// delete_target_list: one or more names, comma separated.
function parseDeleteTargetList(p: FastSelectParser): DeleteTargetEntry[] | NoMatch {
  const names: DeleteTargetEntry[] = []
  for (;;) {
    const name = parseDeleteTargetName(p)
    if (name === NO_MATCH) return NO_MATCH
    names.push(name)
    if (!isOp(p.current(), ',')) return names
    p.index += 1
  }
}

// The FROM clause of branch 1: `FROM table_ref_list [WHERE]`. ORDER BY and LIMIT belong to the
// single-table branch only, and the WHERE check is the tail of this reader.
function parseDeleteTargetForm(p: FastSelectParser, hints: OptimizerHintItem[] | null, priority: string[], ignore: 'ignore' | null, seed: CteSeed | null): DeleteParse | NoMatch {
  const targets = parseDeleteTargetList(p)
  if (targets === NO_MATCH) return NO_MATCH
  if (!isWord(p.current(), 'FROM')) return p.fail('delete-form', p.current())
  p.index += 1
  const list = parseDmlFromList(p)
  if (list === NO_MATCH) return NO_MATCH
  let where: Expr | null = null
  if (isWord(p.current(), 'WHERE')) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    where = parsed
  }
  return finishDelete(p, hints, priority, ignore, {
    explicitTargets: targets,
    side           : list.value,
    sideIsRefs     : true,
    usingSide      : null,
    hasDerived     : list.hasDerived,
    table          : targets.map((target) => ({ db: target.db, table: target.table, as: null })),
    from           : list.value,
    using          : null,
    where,
    orderby        : null,
    limit          : null,
  }, seed)
}

// The USING form of branch 2: `FROM <target list> USING table_ref_list [WHERE]`.
function parseDeleteUsingForm(p: FastSelectParser, hints: OptimizerHintItem[] | null, priority: string[], ignore: 'ignore' | null, seed: CteSeed | null): DeleteParse | NoMatch {
  p.index += 1 // FROM
  const targets = parseDeleteTargetList(p)
  if (targets === NO_MATCH) return NO_MATCH
  if (!isWord(p.current(), 'USING')) return p.fail('delete-form', p.current())
  p.index += 1
  const list = parseDmlFromList(p)
  if (list === NO_MATCH) return NO_MATCH
  let where: Expr | null = null
  if (isWord(p.current(), 'WHERE')) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    where = parsed
  }
  // One implicit target, with or without USING, is marked with addition: true.
  const table = targets.length === 1 ? [{ ...targets[0], addition: true as const }] : null
  return finishDelete(p, hints, priority, ignore, {
    explicitTargets: null,
    side           : targets,
    sideIsRefs     : false,
    usingSide      : list.value,
    hasDerived     : list.hasDerived,
    table,
    from           : targets,
    using          : list.value,
    where,
    orderby        : null,
    limit          : null,
  }, seed)
}

// The single-table branch 3: `FROM t [[AS] alias] [PARTITION (...)] [WHERE] [ORDER BY] [LIMIT]`.
// delete_single_from puts the alias before PARTITION; the plain name with no partition reaches the
// from_clause path of the same branch, so both orders of the grammar land on one reference.
function parseDeleteSingle(p: FastSelectParser, hints: OptimizerHintItem[] | null, priority: string[], ignore: 'ignore' | null, seed: CteSeed | null): DeleteParse | NoMatch {
  p.index += 1 // FROM
  if (isDualPrefix(p.current())) return p.fail('dual-prefix', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  const partition = parsePartitionList(p)
  if (partition === NO_MATCH) return NO_MATCH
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
  const ref: FromNode = { db: name.db, table: name.table, as: alias }
  if (partition !== null) ref.partition = partition
  return finishDelete(p, hints, priority, ignore, {
    explicitTargets: null,
    side           : [ref],
    sideIsRefs     : true,
    usingSide      : null,
    hasDerived     : false,
    table          : [{ db: name.db, table: name.table, as: alias, addition: true }],
    from           : [ref],
    using          : null,
    where,
    orderby,
    limit,
  }, seed)
}

// Reads the whole DELETE statement body, after the optional WITH clause and the verb hint.
function parseDeleteStatementBody(p: FastSelectParser, hints: OptimizerHintItem[] | null, seed: CteSeed | null): DeleteParse | NoMatch {
  if (!isWord(p.current(), 'DELETE')) return p.fail('not-delete', p.current())
  p.index += 1
  // The delete_modifier_word loop: LOW_PRIORITY, QUICK and IGNORE in any order, with repeats.
  // The delete_stmt action keeps LOW_PRIORITY and QUICK once each, in first-seen order, and IGNORE
  // sets the `ignore` field. QUICK never fills `quick`.
  const priority: string[] = []
  let ignore: 'ignore' | null = null
  for (;;) {
    const modifier = p.current()
    if (isWord(modifier, 'IGNORE')) ignore = 'ignore'
    else if (isWord(modifier, 'QUICK')) {
      if (!priority.includes('quick')) priority.push('quick')
    } else if (isWord(modifier, 'LOW_PRIORITY')) {
      if (!priority.includes('low_priority')) priority.push('low_priority')
    } else {
      break
    }
    p.index += 1
  }
  if (isWord(p.current(), 'FROM')) {
    // Peggy tries the USING form (branch 2) before the single-table branch 3, and falls through
    // to it when the USING clause does not follow the target list.
    const snapshot = takeSnapshot(p)
    const using = parseDeleteUsingForm(p, hints, priority, ignore, seed)
    if (using !== NO_MATCH) return using
    restoreSnapshot(p, snapshot)
    return parseDeleteSingle(p, hints, priority, ignore, seed)
  }
  return parseDeleteTargetForm(p, hints, priority, ignore, seed)
}

// Reads the whole DELETE statement. Returns NO_MATCH with the first decline recorded on p.
function parseDeleteStatement(p: FastSelectParser): DeleteParse | NoMatch {
  // The hint comment right after the verb. It is read before any modifier, as in Peggy.
  const hints = isHintVerbToken(p.current()) ? p.stream.readHints(p.index) : null
  return parseDeleteStatementBody(p, hints, null)
}

class DeleteParser extends FastSelectParser {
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

// `WITH ... DELETE ...`. The CTE list is already read; the seed entries start this statement's
// columnList and its tables lead the tableList, as Peggy's one shared Set keeps them. The verb
// slot hint after DELETE is read here too, exactly as parseDeleteStatement reads it.
export function parseDeleteWithSeed(stream: TokenStream, seed: CteSeed, index: number): DeleteParse | { decline: DeclineInfo | null } {
  const parser = new DeleteParser(stream)
  parser.index = index
  for (const entry of seed.entries) parser.addColumnEntry(entry)
  const hints = isHintVerbToken(parser.current()) ? stream.readHints(index) : null
  const result = parseDeleteStatementBody(parser, hints, seed)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
