import { NO_MATCH, QSEP, escData } from './ast'
import type { ColumnListEntry, ColumnRefNode, ExprResult, FromNode, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream } from './tokens'
import {
  C_CASCADE, C_COMMA, C_DATABASE, C_DOT, C_DROP, C_DUAL, C_EOF, C_EXISTS, C_FAIL, C_IF,
  C_INDEX, C_ON, C_QIDENT, C_RESTRICT, C_SCHEMA, C_TABLE, C_TEMPORARY, C_WORD, CODE_IS_WORD,
} from './codes'
import { identAtIndex, parseTableName } from './insert'
import { parseAlias } from './select'
import type { DeclineInfo } from './scanner'

// DROP TABLE for the subset: `DROP [TEMPORARY] TABLE [IF EXISTS] name [alias] [, name [alias]]*
// [RESTRICT | CASCADE]` and then end of input, plus `DROP INDEX name ON [db.]table` (see
// parseDropIndex) and the DROP DATABASE/SCHEMA form below. Other DROP kinds, and a trailing `;`,
// decline. Peggy returns an array when a `;` ends the statement, so that form is left to Peggy.

// v2 stream reads (port-ddl, patterns per bench-results/port-ef): predicate reads via
// p.codeAt/code/peekCode, declines via p.failAt, name payloads via insert.ts identAtIndex. Every
// DROP keyword here (DROP/TEMPORARY/DATABASE/SCHEMA/INDEX/TABLE/IF/EXISTS/RESTRICT/CASCADE/ON)
// carries a dedicated code, so C_WORD/C_EOF/C_FAIL ordinals can never match them.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

// insert.ts isDualPrefix over an ordinal (identical rule to select.ts/delete.ts): DUAL carries a
// dedicated code, so only a generic C_WORD ordinal can be a longer DUAL-prefixed word.
function isDualPrefixAt(p: ParseContext, index: number): boolean {
  const code = p.stream.codeAt(index)
  return code === C_DUAL || (code === C_WORD && p.stream.upperAt(index).startsWith('DUAL'))
}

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
  const firstCode = p.code()
  if (CODE_IS_WORD[firstCode] !== 1 && firstCode !== C_QIDENT) return p.failAt('drop-name', p.index)
  if (isDualPrefixAt(p, p.index)) return p.failAt('dual-prefix', p.index)
  const names: Array<{ text: string }> = []
  let index = p.index
  for (;;) {
    const partCode = p.stream.codeAt(index)
    if (partCode === C_EOF || partCode === C_FAIL) return p.fail('unexpected-end', null)
    if (CODE_IS_WORD[partCode] === 1) {
      if (p.stream.isReservedAt(index)) return p.failAt('reserved-word', index)
      names.push({ text: p.stream.textAt(index) })
    } else if (partCode === C_QIDENT) {
      names.push({ text: p.stream.valueAt(index) })
    } else {
      return p.failAt('drop-name', index)
    }
    index += 1
    if (p.stream.codeAt(index) !== C_DOT) break
    index += 1
    if (names.length === 2) return p.failAt('drop-name', index)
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
  if (temporary !== null) return p.failAt('drop-kind', p.index)
  const keyword = p.code() === C_DATABASE ? 'database' : 'schema'
  p.index += 1
  let prefix: DropDatabaseParse['prefix'] = null
  if (p.code() === C_IF && p.peekCode(1) === C_EXISTS) {
    prefix = 'if exists'
    p.index += 2
  }
  const gluedCode = p.code()
  if (prefix === null && gluedCode === C_WORD && p.stream.upperAt(p.index).startsWith('IFEXISTS')) {
    return p.failAt('drop-if-glued', p.index)
  }
  const nameCode = p.code()
  if (CODE_IS_WORD[nameCode] !== 1) return p.failAt('drop-name', p.index)
  const nameText = p.stream.textAt(p.index)
  p.index += 1
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return { type: 'drop', keyword, name: nameText, prefix, tableList: [], columnList: [] }
}

// The DROP INDEX form. The name is a column_ref, but only the bare (or backtick) alternative is
// modeled: a qualified name (`db.col`) is unmodeled and declines, so Peggy decides it. ON takes a
// table_name. A trailing ALGORITHM/LOCK list, a `;` and any other tail decline after the table name.
function parseDropIndex(p: ParseContext, temporary: DropParse['temporary']): DropIndexParse | NoMatch {
  // The grammar's DROP INDEX branch has no TEMPORARY slot; `DROP TEMPORARY INDEX x ON t` errors.
  if (temporary !== null) return p.failAt('drop-kind', p.index)
  p.index += 1
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('drop-index-qualified', p.index + 1)
  p.index += 1
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
  if (p.code() !== C_ON) return p.failAt('drop-index-form', p.index)
  p.index += 1
  const table = parseTableName(p)
  if (table === NO_MATCH) return NO_MATCH
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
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
  if (p.code() !== C_DROP) return p.failAt('not-drop', p.index)
  p.index += 1
  let temporary: DropParse['temporary'] = null
  if (p.code() === C_TEMPORARY) {
    temporary = 'temporary'
    p.index += 1
  }
  if (p.code() === C_DATABASE || p.code() === C_SCHEMA) {
    return parseDropDatabase(p, temporary)
  }
  if (p.code() === C_INDEX) {
    return parseDropIndex(p, temporary)
  }
  if (p.code() !== C_TABLE) return p.failAt('drop-kind', p.index)
  p.index += 1
  let prefix: DropParse['prefix'] = null
  if (p.code() === C_IF && p.peekCode(1) === C_EXISTS) {
    prefix = 'if exists'
    p.index += 2
  }
  // Peggy's if_exists rule has no word boundary, so `ifexists t` reads as IF EXISTS. The fast
  // path reads it as one word, so it declines here instead of returning a different name.
  const gluedCode = p.code()
  if (prefix === null && gluedCode === C_WORD && p.stream.upperAt(p.index).startsWith('IFEXISTS')) {
    return p.failAt('drop-if-glued', p.index)
  }
  const name: FromNode[] = []
  for (;;) {
    const item = parseDropName(p)
    if (item === NO_MATCH) return NO_MATCH
    name.push(item)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  let suffix: DropParse['suffix'] = null
  if (p.code() === C_RESTRICT) {
    suffix = 'restrict'
    p.index += 1
  } else if (p.code() === C_CASCADE) {
    suffix = 'cascade'
    p.index += 1
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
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
  if (stream.streamFailedAfterDrain() !== null) {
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
