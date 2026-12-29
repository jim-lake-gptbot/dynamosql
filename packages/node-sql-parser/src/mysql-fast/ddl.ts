import { NO_MATCH, QSEP, escData } from './ast'
import type { ColumnListEntry, ColumnRefNode, ExprResult, FromNode, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { identAt, isDualPrefix, parseTableName } from './insert'
import { parseAlias } from './select'
import type { DeclineInfo } from './scanner'

// DROP TABLE for the subset: `DROP [TEMPORARY] TABLE [IF EXISTS] name [alias] [, name [alias]]*
// [RESTRICT | CASCADE]` and then end of input, plus `DROP INDEX name ON [db.]table` (see
// parseDropIndex) and the DROP DATABASE/SCHEMA form below. Other DROP kinds, and a trailing `;`,
// decline. Peggy returns an array when a `;` ends the statement, so that form is left to Peggy.

// DROP DATABASE or DROP SCHEMA: `[IF EXISTS] name`, a bare word. Peggy reads the name as ident_name,
// so reserved words are accepted and the DUAL-prefix rule does not apply. Backtick names decline,
// because Peggy rejects them here.
export interface DropDatabaseParse {
  type: 'drop'
  keyword: 'database' | 'schema'
  name: string
  prefix: 'if exists' | null
  tableList: string[]
  columnList: ColumnListEntry[]
}

export interface DropParse {
  temporary: 'temporary' | null
  prefix: 'if exists' | null
  name: FromNode[]
  suffix: 'restrict' | 'cascade' | null
  tableList: string[]
  columnList: ColumnListEntry[]
}

// DROP INDEX name ON [db.]table. The grammar adds nothing to tableList for this branch, and the
// index name is a column_ref, so it records one select column entry. The trailing ALGORITHM/LOCK
// option list (drop_index_opt) is unmodeled and declines.
export interface DropIndexParse {
  type: 'drop'
  keyword: 'index'
  name: ColumnRefNode
  table: { db: string | null, table: string }
  options: null
  tableList: string[]
  columnList: ColumnListEntry[]
}

// One DROP target name: `[db.]table` with each part a bare word or a backtick identifier.
// Peggy also accepts an alias after the name, which is recorded in the same node.
function parseDropName(p: ParseContext): FromNode | NoMatch {
  const first = p.current()
  if (!first || (first.kind !== 'word' && first.kind !== 'qident')) return p.fail('drop-name', first)
  if (isDualPrefix(first)) return p.fail('dual-prefix', first)
  const names: Array<{ text: string }> = []
  let index = p.index
  for (;;) {
    const part = p.tokenAt(index)
    if (!part) return p.fail('unexpected-end', null)
    if (part.kind === 'word') {
      if (RESERVED_WORDS.has(part.upper)) return p.fail('reserved-word', part)
      names.push({ text: part.text })
    } else if (part.kind === 'qident') {
      names.push({ text: part.value })
    } else {
      return p.fail('drop-name', part)
    }
    index += 1
    if (!isOp(p.tokenAt(index), '.')) break
    index += 1
    if (names.length === 2) return p.fail('drop-name', p.tokenAt(index))
  }
  p.index = index
  const table = names[names.length - 1].text
  const db = names.length === 2 ? names[0].text : null
  const alias = parseAlias(p, { allowGo: true })
  if (alias === NO_MATCH) return NO_MATCH
  return { db, table, as: alias }
}

// The DROP DATABASE or DROP SCHEMA form. TEMPORARY declines. IF EXISTS is read as in DROP TABLE, and
// a glued IFEXISTS declines for the same reason. The name is one bare word.
function parseDropDatabase(p: ParseContext, temporary: DropParse['temporary']): DropDatabaseParse | NoMatch {
  if (temporary !== null) return p.fail('drop-kind', p.current())
  const keyword = isWord(p.current(), 'DATABASE') ? 'database' : 'schema'
  p.index += 1
  let prefix: DropDatabaseParse['prefix'] = null
  if (isWord(p.current(), 'IF') && isWord(p.peekAt(1), 'EXISTS')) {
    prefix = 'if exists'
    p.index += 2
  }
  const glued = p.current()
  if (prefix === null && glued?.kind === 'word' && glued.upper.startsWith('IFEXISTS')) {
    return p.fail('drop-if-glued', glued)
  }
  const nameToken = p.current()
  if (nameToken?.kind !== 'word') return p.fail('drop-name', nameToken ?? null)
  p.index += 1
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return { type: 'drop', keyword, name: nameToken.text, prefix, tableList: [], columnList: [] }
}

// The DROP INDEX form. The name is a column_ref, but only the bare (or backtick) alternative is
// modeled: a qualified name (`db.col`) is unmodeled and declines, so Peggy decides it. ON takes a
// table_name. A trailing ALGORITHM/LOCK list, a `;` and any other tail decline after the table name.
function parseDropIndex(p: ParseContext, temporary: DropParse['temporary']): DropIndexParse | NoMatch {
  // The grammar's DROP INDEX branch has no TEMPORARY slot; `DROP TEMPORARY INDEX x ON t` errors.
  if (temporary !== null) return p.fail('drop-kind', p.current())
  p.index += 1
  const name = identAt(p, p.current())
  if (name === NO_MATCH) return NO_MATCH
  if (isOp(p.peekAt(1), '.')) return p.fail('drop-index-qualified', p.peekAt(1))
  p.index += 1
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
  if (!isWord(p.current(), 'ON')) return p.fail('drop-index-form', p.current())
  p.index += 1
  const table = parseTableName(p)
  if (table === NO_MATCH) return NO_MATCH
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return {
    type: 'drop',
    keyword: 'index',
    name: { type: 'column_ref', table: null, column: name, collate: null },
    table,
    options: null,
    tableList: [],
    columnList: p.columnList,
  }
}

// Reads the whole DROP statement. Returns NO_MATCH with a reason for each decline.
export function parseDropStatement(p: ParseContext): DropParse | DropDatabaseParse | DropIndexParse | NoMatch {
  if (!isWord(p.current(), 'DROP')) return p.fail('not-drop', p.current())
  p.index += 1
  let temporary: DropParse['temporary'] = null
  if (isWord(p.current(), 'TEMPORARY')) {
    temporary = 'temporary'
    p.index += 1
  }
  if (isWord(p.current(), 'DATABASE') || isWord(p.current(), 'SCHEMA')) {
    return parseDropDatabase(p, temporary)
  }
  if (isWord(p.current(), 'INDEX')) {
    return parseDropIndex(p, temporary)
  }
  if (!isWord(p.current(), 'TABLE')) return p.fail('drop-kind', p.current())
  p.index += 1
  let prefix: DropParse['prefix'] = null
  if (isWord(p.current(), 'IF') && isWord(p.peekAt(1), 'EXISTS')) {
    prefix = 'if exists'
    p.index += 2
  }
  // Peggy's if_exists rule has no word boundary, so `ifexists t` reads as IF EXISTS. The fast
  // path reads it as one word, so it declines here instead of returning a different name.
  const glued = p.current()
  if (prefix === null && glued?.kind === 'word' && glued.upper.startsWith('IFEXISTS')) {
    return p.fail('drop-if-glued', glued)
  }
  const name: FromNode[] = []
  for (;;) {
    const item = parseDropName(p)
    if (item === NO_MATCH) return NO_MATCH
    name.push(item)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  let suffix: DropParse['suffix'] = null
  if (isWord(p.current(), 'RESTRICT')) {
    suffix = 'restrict'
    p.index += 1
  } else if (isWord(p.current(), 'CASCADE')) {
    suffix = 'cascade'
    p.index += 1
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  // Peggy's tableList holds `DROP::<db or null>::<table>` in name order, without duplicates.
  const tableList: string[] = []
  for (const item of name) {
    const entry = `DROP::${item.db}::${item.table}`
    if (!tableList.includes(entry)) tableList.push(entry)
  }
  return { temporary, prefix, name, suffix, tableList, columnList: [] }
}

// Parses one whole DROP statement. The token stream is read to the end, so a scan failure after
// the parser reached the end still declines, the same as parseSelectWithoutFrom.
export function parseDropTable(input: string): DropParse | DropDatabaseParse | DropIndexParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new DropParser(stream)
  const result = parser.parseDrop()
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}

class DropParser extends ParseContext {
  parseExpr(): ExprResult {
    return NO_MATCH
  }

  parseDrop(): DropParse | DropDatabaseParse | DropIndexParse | NoMatch {
    return parseDropStatement(this)
  }
}
