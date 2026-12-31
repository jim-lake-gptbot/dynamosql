import { QSEP } from './ast'
import { NO_MATCH, entryQualSegment, entryIsFourParts, entryIsThreeParts, escData, isGroup } from './ast'
import type { ColumnListEntry, CteNode, Expr, ExprResult, FromItem, GroupNode, LimitNode, NoMatch, OrderByItem } from './ast'
import { ParseContext } from './context'
import { TokenStream } from './tokens'
import {
  C_COMMA, C_DELETE, C_DELAYED, C_DOT, C_EQ, C_EOF, C_FAIL, C_HIGH_PRIORITY, C_IGNORE, C_INSERT,
  C_LIMIT, C_LOW_PRIORITY, C_ORDER, C_QUICK, C_REPLACE, C_SELECT, C_SET, C_UPDATE, C_WHERE,
} from './codes'
import { parseAdditive, parseExpression } from './expressions'
import { identAtIndex } from './insert'
import { buildAliasMap, FastSelectParser, groupTables, parseDmlFromList, parseDmlSubquery, parseLimitClause, parseOrderByClause, parseWhere } from './select'
import type { CteSeed } from './select'
import type { DeclineInfo } from './scanner'
import type { OptimizerHintItem } from './hints'

// v2 stream reads (port-dml, patterns per bench-results/port-ef): predicate reads via
// p.codeAt/code/peekCode, declines via p.failAt, name payloads via insert.ts identAtIndex. The
// five hint verbs and every modifier/clause keyword used here carry dedicated codes.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

// hints.ts isHintVerbToken over a resolved code: the five hint verbs are all dedicated, so a
// C_WORD / C_EOF / C_FAIL ordinal can never match — the old word-kind check is implied.
function isHintVerbCode(code: number): boolean {
  return code === C_SELECT || code === C_INSERT || code === C_REPLACE || code === C_UPDATE || code === C_DELETE
}

// UPDATE for the fast path, following Peggy's update_stmt:
//   UPDATE [hint] [WITH cte] [LOW_PRIORITY]* [IGNORE?] table_ref_list SET set_list
//     [WHERE] [ORDER BY] [LIMIT]
// The table list is the shared table_ref_list reader (parseDmlFromList in select.ts, the same one
// the multi-table DELETE uses): plain references with PARTITION, aliases and index hints, joins
// (INNER/CROSS/STRAIGHT_JOIN with optional ON/USING, LEFT/RIGHT with ON/USING, NATURAL), derived
// targets `UPDATE (SELECT ...) AS u SET ...`, parenthesized single tables and join groups.
// The whole list may carry a WITH seed (parseUpdateWithSeed), whose CTE nodes fill the `with`
// field and whose entries and tables lead the merged lists, exactly as the DELETE wave models.
//
// The tableList follows the update_stmt action: the seed tables, then the subquery and derived
// names parsed so far, then collectFromTables over the list (a joined reference is `select`,
// everything else `update`; a derived or grouped item contributes nothing by itself), then one
// `update::` entry per SET qualifier name resolved through the alias map, in SET order, skipping
// duplicates. A derived target's alias is not a table, so a SET qualifier on it stays the alias.
//
// The columnList follows the same action: expression entries in parse order, then one
// `update::<resolved-or-null>::<column>` per SET item, with every alias qualifier rewritten to
// the real table name at the end (a derived alias maps to itself and stays as written). A
// multi-table or joined list declines ORDER BY and LIMIT (modeled only for a single item), and
// any subquery combined with an alias rewrite or a derived table declines, the same boundary the
// DELETE wave proves.
//
// SET targets: `col`, `tbl.col` or `db.tbl.col` (the grammar's set_item_qualifier). `tbl` must be
// a table name or alias of the list; a `db.` prefix is kept on the item exactly as written and
// never changes the list entries. SET values allow VALUES(col) as a plain function call, the way
// an INSERT ... ON DUPLICATE KEY UPDATE value does. QUICK, HIGH_PRIORITY and DELAYED decline.

export interface SetItem {
  column: string
  value: Expr
  // The qualifier when the SET column is qualified (`tbl.col` or `db.tbl.col`), otherwise null.
  table: string | null
  // The `db` part of a `db.tbl.col` qualifier. Present only for that form.
  db?: string
}

export interface UpdateAst {
  with: CteNode[] | null
  type: 'update'
  priority: string[]
  ignore: 'ignore' | null
  table: FromItem[] | GroupNode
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

// One SET item: `col = expr`, `tbl.col = expr` or `db.tbl.col = expr`. A two-part qualifier is
// accepted when it is a name of `names` (a table name or an alias). A three-part qualifier keeps
// the `db` part as written and requires the middle name in `tables` (a real table name). Any
// other qualifier declines, and so does a fourth name part. VALUES(col) parses as a function call
// in the value only, while the flag is set here.
export function parseSetItem(p: ParseContext, names: string[], tables: string[]): SetItem | NoMatch {
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  let column = name
  let table: string | null = null
  let db: string | undefined
  if (p.code() === C_DOT) {
    // A dot after the first name starts `tbl.col =` or `db.tbl.col =`; the second dot decides.
    if (p.peekCode(2) === C_DOT) {
      // `db.tbl.col`: the middle part must be a real table name. The `db` part is kept as written.
      const second = identAtIndex(p, p.index + 1)
      if (second === NO_MATCH) return NO_MATCH
      if (!tables.includes(second)) return p.failAt('set-qualifier', p.index + 2)
      // Past the first dot, the middle name and the second dot; the column name is current then.
      p.index += 3
      const third = identAtIndex(p, p.index)
      if (third === NO_MATCH) return NO_MATCH
      p.index += 1
      column = third
      table = second
      db = name
    } else {
      if (!names.includes(name)) return p.failAt('set-qualifier', p.index)
      p.index += 1
      const second = identAtIndex(p, p.index)
      if (second === NO_MATCH) return NO_MATCH
      p.index += 1
      column = second
      table = name
    }
  }
  if (p.code() !== C_EQ) return p.failAt('set-form', p.index)
  p.index += 1
  const saved = p.allowValuesCall
  p.allowValuesCall = true
  const value = p.parseExpr()
  p.allowValuesCall = saved
  if (value === NO_MATCH) return NO_MATCH
  // Key order matches the grammar's set_kw action byte for byte: db before table, and `db`
  // appears only for the three-part target (an absent key, not null).
  return db === undefined ? { column, value, table } : { column, value, db, table }
}


// Column entries from expressions are `select` QSEP `<qualifier>` QSEP `<column>`. An unqualified
// reference has the qualifier `null`. A qualifier must be one of `allowed` (raw names) or the
// plain table name of a subquery or derived table the reader recorded. A four-part entry comes
// from a db-qualified column_ref (`_dynamodb.foo.other`, corpus raw_only/atomic_update_raw_only.sql#55);
// its db segment may not be a from name, because the grammar's rewrite of columnInfo[1] would
// change it and this route models no such rewrite. Any other shape declines.
function checkQualifiers(p: ParseContext, allowed: string[]): NoMatch | null {
  const escaped = new Set(allowed.map(escData))
  for (const entry of p.dmlSubqueryTables) {
    if (!entry.startsWith('select::')) continue
    const rest = entry.slice('select::'.length)
    const at = rest.indexOf('::')
    if (at >= 0) escaped.add(escData(rest.slice(at + 2)))
  }
  for (const entry of p.columnList) {
    if (!entryIsThreeParts(entry)) {
      if (!entryIsFourParts(entry)) return p.fail('column-shape', null)
      const db = entryQualSegment(entry)
      if (db === 'null' || (db !== null && escaped.has(db))) return p.fail('qualified-column', null)
      continue
    }
    const segment = entryQualSegment(entry)
    if (segment === 'null' || escaped.has(segment ?? '')) continue
    return p.fail('qualified-column', null)
  }
  return null
}

// Renames column entry qualifiers. Keys and values are escaped names. Entries that become equal
// are kept once, at the first position.
function renameQualifiers(p: ParseContext, renames: Map<string, string>): void {
  const rewritten: string[] = []
  const seen = new Set<string>()
  for (const entry of p.columnList) {
    const segment = entryQualSegment(entry)
    const target = segment === null ? undefined : renames.get(segment)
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

// collectFromTables of the update_stmt action over the parsed list: a joined item is `select`,
// everything else `update`; groups are walked; derived items add nothing.
function collectUpdateTables(list: FromItem[] | GroupNode, add: (entry: string) => void): void {
  const items = Array.isArray(list) ? list : [list as GroupNode]
  const walk = (entryList: FromItem[], action: 'update' | 'select'): void => {
    for (const info of entryList) {
      const cur = 'join' in info && info.join !== undefined ? 'select' : action
      if (isGroup(info)) {
        walk(info.expr, cur)
        if (info.joins !== undefined) walk(info.joins, cur)
        continue
      }
      if ('table' in info && typeof info.table === 'string') add(`${cur}::${info.db}::${info.table}`)
    }
  }
  walk(items, 'update')
}

// The shared body after the table list is read. The reader runs parseDmlFromList so the whole
// table_ref_list (plain, joined, derived, grouped) lands in one path. A single plain or derived
// item keeps ORDER BY and LIMIT; a comma list, a join chain or a group declines them, as the
// multi-table guards always have.
function parseUpdateAfterList(
  p: FastSelectParser,
  list: FromItem[] | GroupNode,
  hasDerived: boolean,
  hints: OptimizerHintItem[] | null,
  priority: string[],
  ignore: 'ignore' | null,
  seed: CteSeed | null,
): UpdateParse | NoMatch {
  // A single non-joined item (a plain reference, a parenthesized table or a derived target) is
  // the old single-table shape and keeps ORDER BY and LIMIT.
  const single = Array.isArray(list) && list.length === 1 && !('join' in list[0] && list[0].join !== undefined)
  const flat = Array.isArray(list) ? list : groupTables(list)
  const map = buildAliasMap(p, flat)
  if (map === NO_MATCH) return NO_MATCH
  const names = [...map.keys()]
  const tables: string[] = []
  for (const table of map.values()) if (!tables.includes(table)) tables.push(table)
  if (p.code() !== C_SET) return p.failAt('update-form', p.index)
  p.index += 1
  const set: SetItem[] = []
  for (;;) {
    const item = parseSetItem(p, names, tables)
    if (item === NO_MATCH) return NO_MATCH
    set.push(item)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  let where: Expr | null = null
  if (p.code() === C_WHERE) {
    p.index += 1
    const parsed = parseWhere(p)
    if (parsed === NO_MATCH) return NO_MATCH
    where = parsed
  }
  let orderby: OrderByItem[] | null = null
  let limit: LimitNode | null = null
  if (!single) {
    const tailCode = p.code()
    if (tailCode === C_ORDER || tailCode === C_LIMIT) {
      return p.failAt('multi-table-clause', p.index)
    }
  } else {
    const order = parseOrderByClause(p)
    if (order === NO_MATCH) return NO_MATCH
    orderby = order
    const limitClause = parseLimitClause(p)
    if (limitClause === NO_MATCH) return NO_MATCH
    limit = limitClause
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  // The alias rewrite order the reader models is: check the qualifiers, then rename every alias
  // key. A subquery merged inner entries that the grammar's one global map has not gone through
  // the same refresh points, so a rewrite (or a derived table) alongside a subquery declines,
  // the same boundary the DELETE wave proved.
  const renames = new Map<string, string>()
  for (const [key, table] of map) if (key !== table) renames.set(escData(key), escData(table))
  if (checkQualifiers(p, names) === NO_MATCH) return NO_MATCH
  if (renames.size !== 0 && p.dmlSawSubquery) return p.fail('subquery-alias', null)
  if (renames.size !== 0 && hasDerived) return p.fail('subquery-alias', null)
  if (hasDerived && p.dmlSawSubquery) return p.fail('subquery-alias', null)
  if (renames.size !== 0) renameQualifiers(p, renames)
  // The update entries follow the SET order, and the qualifier is the name the final alias map
  // gives: an alias resolves to its table, a derived alias stays as written, null stays null.
  for (const item of set) {
    const resolved = item.table === null ? 'null' : escData(map.get(item.table) ?? item.table)
    p.addColumnEntry(`update${QSEP}${resolved}${QSEP}${escData(item.column)}`)
  }
  const entries: string[] = []
  const add = (entry: string): void => {
    if (!entries.includes(entry)) entries.push(entry)
  }
  if (seed !== null) for (const entry of seed.tables) add(entry)
  for (const entry of p.dmlSubqueryTables) add(entry)
  collectUpdateTables(list, add)
  // dbObj of the action: the db of every plain reference, by table name. A SET qualifier name
  // resolves to an entry with that db (a derived alias has none).
  const dbObj = new Map<string, string>()
  for (const info of flat) {
    if ('db' in info && 'table' in info && typeof info.table === 'string' && info.db) dbObj.set(info.table, info.db as string)
  }
  for (const item of set) {
    if (item.table === null) continue
    const resolved = map.get(item.table) ?? item.table
    add(`update::${dbObj.get(resolved) ?? null}::${resolved}`)
  }
  const ast: UpdateAst = {
    with: seed === null ? null : seed.nodes,
    type: 'update',
    ...(hints ? { optimizer_hints: hints } : {}),
    priority,
    ignore,
    table: list,
    set,
    where,
    orderby,
    limit,
  }
  return { tableList: entries, columnList: p.columnList, ast }
}

// Reads the rest of the statement after the verb, modifiers and hint. The table list always goes
// through the shared table_ref_list reader, so one path models every target shape.
function parseUpdateStatementBody(p: FastSelectParser, hints: OptimizerHintItem[] | null, seed: CteSeed | null): UpdateParse | NoMatch {
  if (p.code() !== C_UPDATE) return p.failAt('not-update', p.index)
  p.index += 1
  // Modifiers before the table list, in Peggy's order: any number of dml_priority words, then at
  // most one IGNORE. LOW_PRIORITY lands in `priority`; QUICK, HIGH_PRIORITY and DELAYED decline
  // (the grammar reads them as priorities too, and the fast path does not reproduce that). IGNORE
  // out of order ends the run and then fails as the table name, because it is a reserved word.
  // All five modifier words carry dedicated codes, so these are the exact old tests.
  const priority: string[] = []
  let ignore: 'ignore' | null = null
  for (;;) {
    const modifier = p.code()
    if (modifier === C_QUICK || modifier === C_HIGH_PRIORITY || modifier === C_DELAYED) return p.failAt('modifier', p.index)
    if (modifier === C_LOW_PRIORITY && ignore === null) {
      priority.push('low_priority')
    } else if (modifier === C_IGNORE && ignore === null) {
      ignore = 'ignore'
    } else {
      break
    }
    p.index += 1
  }
  const list = parseDmlFromList(p)
  if (list === NO_MATCH) return NO_MATCH
  return parseUpdateAfterList(p, list.value, list.hasDerived, hints, priority, ignore, seed)
}

// Reads the whole UPDATE statement. Returns NO_MATCH with the first decline recorded on p.
function parseUpdateStatement(p: FastSelectParser): UpdateParse | NoMatch {
  // The hint comment right after the verb. It is read before any modifier, as in Peggy. The code
  // read fills the verb ordinal first, exactly like the old p.current() did, so readHints sees a
  // count covering p.index.
  const hints = isHintVerbCode(p.code()) ? p.stream.readHints(p.index) : null
  return parseUpdateStatementBody(p, hints, null)
}

class UpdateParser extends FastSelectParser {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }

  parseSubquery(): ExprResult {
    return parseDmlSubquery(this)
  }

  // The real additive reader (shared with the select route), so CONVERT(expr, type) and
  // POSITION(expr IN str) parse in UPDATE expressions exactly as the select route emits them.
  parseAdditiveExpr(): ExprResult {
    return parseAdditive(this)
  }
}

// Parses one whole UPDATE statement. The token stream is read to the end, so a scan failure
// after the parser reached the end still declines, as in parseInsertTable.
export function parseUpdateTable(input: string): UpdateParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new UpdateParser(stream)
  const result = parseUpdateStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}

// `WITH ... UPDATE ...`. The CTE list is already read; the seed entries start this statement's
// columnList and its tables lead the tableList, as Peggy's one shared Set keeps them. The verb
// slot hint after UPDATE is read here too, exactly as parseUpdateStatement reads it.
export function parseUpdateWithSeed(stream: TokenStream, seed: CteSeed, index: number): UpdateParse | { decline: DeclineInfo | null } {
  const parser = new UpdateParser(stream)
  parser.index = index
  for (const entry of seed.entries) parser.addColumnEntry(entry)
  // Same shape as parseUpdateStatement: the code read fills the verb ordinal before readHints.
  const hints = isHintVerbCode(parser.code()) ? stream.readHints(index) : null
  const result = parseUpdateStatementBody(parser, hints, seed)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}
