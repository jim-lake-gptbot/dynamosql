import { QSEP, escData } from './ast'
import { NO_MATCH } from './ast'
import type { ExprResult, NoMatch } from './ast'
import { ParseContext } from './context'
import { parseExpression } from './expressions'
import { isExtraTableOptionStart, isSharedTableOptionStart, parseColumn, parseIndexColumns, parseSharedTableOption, parseTableOption, parseTablePrimaryKey } from './create-table'
import type { CreateNode } from './create-table'
import { charsetValueText } from './create-db-index'
import { identAtIndex, parseTableName } from './insert'
import { TokenStream } from './tokens'
import type { StreamMode } from './tokens'
import {
  C_ADD, C_AFTER, C_ALGORITHM, C_ALL, C_ANALYZE, C_AS, C_ALTER, C_BTREE, C_CHANGE, C_CHECK,
  C_CHARACTER, C_CHARSET, C_COLLATE, C_COLUMN, C_COMMA, C_CONSTRAINT, C_CONVERT, C_DEFAULT,
  C_DESC, C_DESCRIBE, C_DOT, C_DROP, C_ENFORCED, C_EOF, C_EQ, C_FAIL, C_FIRST, C_FORCE, C_HASH,
  C_INDEX, C_INVISIBLE, C_KEY, C_KEYS, C_LOCAL, C_LOCK, C_LP, C_MODIFY, C_NOT,
  C_NO_WRITE_TO_BINLOG, C_OPTIMIZE, C_PARTITION, C_PRIMARY, C_RENAME, C_SELECT, C_SET, C_STR,
  C_TABLE, C_TO, C_UNIQUE, C_USING, C_WORD, CODE_IS_WORD, CODE_UPPER,
} from './codes'
import type { DeclineInfo } from './scanner'

// ALTER TABLE, OPTIMIZE TABLE and DESC/DESCRIBE for the subset:
//   ALTER TABLE tbl item [, item]*                          (end of input)
//     item = ADD [COLUMN] column_definition [FIRST | AFTER col]
//          | DROP COLUMN col
//   OPTIMIZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl [, tbl]*  (end of input)
//   DESC | DESCRIBE tbl [col]                                  (end of input)
// The column definition is the one CREATE TABLE uses. Every other ALTER action, and a qualified
// name, a double-quoted or escaped string, a reserved word as a column, and a trailing `;`, decline.

// v2 stream reads (port-ddl, patterns per bench-results/port-ef): predicate reads via
// p.codeAt/code/peekCode, declines via p.failAt, name payloads via insert.ts identAtIndex. This
// stream runs mode 'alter-table': the resolver's MODIFY split exemption stays resolver-side and
// is NEVER re-implemented here — the MODIFY action test below compares the published dedicated
// code, which only exists when the exemption kept the word alive, so the behavior is unchanged.
// TRUNCATE, ENABLE, DISABLE, VISIBLE, WITHOUT and VALIDATION overflow the codebook (wordmap.mts):
// C_WORD + upperAt compares, intended.

// The EOF-or-scan-failure end of the stream — what the old `p.atEnd()` / `token === undefined`
// tests meant.
function streamEnded(p: ParseContext): boolean {
  const code = p.code()
  return code === C_EOF || code === C_FAIL
}

// insert.ts isDualPrefix over an ordinal — not needed here (ALTER names go through parseTableName
// /identAtIndex, which carry their own rules), kept out to avoid a dead helper.

export interface AlterTableParse {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'alter'
    keyword: 'table'
    table: Array<{ db: string | null, table: string }>
    expr: CreateNode[]
  }
}

export interface OptimizeParse {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'optimize'
    modifier: 'local' | 'no_write_to_binlog' | null
    tables: Array<{ db: string | null, table: string }>
  }
}

export interface DescParse {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'desc'
    table: string
    column: CreateNode | string | null
  }
}

class AlterParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }
}

// Reads a table name, then the ADD or DROP items, which the caller checks for end of input.
function parseAlterStatement(p: ParseContext): AlterTableParse | NoMatch {
  if (p.code() !== C_ALTER) return p.failAt('not-alter', p.index)
  p.index += 1
  if (p.code() !== C_TABLE) return p.failAt('alter-kind', p.index)
  p.index += 1
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  const expr: CreateNode[] = []
  // Peggy reads a leading run of table options separated by whitespace only. Once an action that is
  // not an option appears, every later item needs a comma.
  let leadingOptions = true
  for (;;) {
    const startsOption = isSharedTableOptionStart(p)
    const item = parseAlterItem(p)
    if (item === NO_MATCH) return NO_MATCH
    expr.push(item)
    if (!startsOption) leadingOptions = false
    if (leadingOptions && isSharedTableOptionStart(p)) continue
    if (p.code() !== C_COMMA) break
    // Peggy allows a space-separated option run only before the first comma.
    leadingOptions = false
    p.index += 1
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  // MySQL 8.4 accepts a partition action only as the sole action of the statement.
  if (expr.length > 1 && expr.some(item => item.resource === 'partition')) {
    return p.failAt('alter-partition-with-other-action', p.index)
  }
  return {
    tableList: [`alter::${name.db}::${name.table}`],
    columnList: [...p.columnList],
    ast: { type: 'alter', keyword: 'table', table: [name], expr },
  }
}

function parseAlterItem(p: ParseContext): CreateNode | NoMatch {
  const code = p.code()
  const word = CODE_IS_WORD[code] === 1 ? p.stream.upperAt(p.index) : ''
  if (code === C_ADD) {
    p.index += 1
    return parseAddItem(p)
  }
  if (code === C_DROP) {
    p.index += 1
    return parseDropItem(p)
  }
  if (code === C_ALTER) {
    p.index += 1
    return parseAlterColumnDefault(p)
  }
  if (code === C_ALGORITHM || code === C_LOCK) return parseAlterOption(p)
  if (code === C_RENAME) {
    p.index += 1
    if (p.code() === C_COLUMN) return parseRenameColumn(p)
    if (p.code() === C_INDEX || p.code() === C_KEY) return parseRenameIndex(p)
    return parseRenameTo(p)
  }
  if (code === C_CONVERT) {
    p.index += 1
    return parseAlterConvertCharset(p)
  }
  if (code === C_CHANGE) {
    p.index += 1
    return parseChangeItem(p)
  }
  // The dedicated C_MODIFY code is published only where the resolver's alter-table split
  // exemption kept the word alive (see the file note) — the old isWord('MODIFY') test ported 1:1.
  if (code === C_MODIFY) {
    p.index += 1
    return parseModifyItem(p)
  }
  if (isSharedTableOptionStart(p)) return parseAlterTableOption(p)
  if (isExtraTableOptionStart(p, p.index)) return parseAlterExtraOption(p)
  if (code === C_ANALYZE || code === C_CHECK || (code === C_WORD && word === 'TRUNCATE')) {
    return parsePartitionAction(p, word.toLowerCase())
  }
  if (word === 'ENABLE' || word === 'DISABLE') return parseSimpleAlterAction(p, word)
  if (code === C_FORCE) return parseSimpleAlterAction(p, 'FORCE')
  return p.failAt('alter-action', p.index)
}

// An option only ALTER TABLE reads from parseTableOption: COMMENT, COMPRESSION, AUTO_INCREMENT and the
// numeric and boolean-style options. The output has the ALTER shape, with the value stored under its
// keyword and `resource` repeating the keyword, as Peggy's alter_table_option does.
function parseAlterExtraOption(p: ParseContext): CreateNode | NoMatch {
  const option = parseTableOption(p)
  if (option === NO_MATCH) return NO_MATCH
  const keyword = option.keyword as string
  return {
    type: 'alter',
    keyword,
    symbol: option.symbol,
    resource: keyword,
    [keyword]: option.value,
  }
}

// A table option shared with CREATE TABLE, in ALTER's shape: the value is stored under its keyword,
// and `resource` repeats the keyword, as Peggy's alter_table_option does.
function parseAlterTableOption(p: ParseContext): CreateNode | NoMatch {
  const option = parseSharedTableOption(p)
  if (option === NO_MATCH) return NO_MATCH
  return {
    type: 'alter',
    keyword: option.keyword,
    symbol: option.symbol,
    resource: option.keyword,
    [option.keyword]: option.value,
  }
}

// RENAME TO name or RENAME AS name, where name is `name` or `db.name`. The bare RENAME name form
// declines (Peggy reads it as ALTER_RENAME_TABLE). The new name is not a column, so it adds no
// column entry. The output key `database` comes after `table` only when the target is qualified, as
// Peggy does.
function parseRenameTo(p: ParseContext): CreateNode | NoMatch {
  const kwCode = p.code()
  if (kwCode !== C_TO && kwCode !== C_AS) return p.failAt('alter-rename-form', p.index)
  const keyword = kwCode === C_TO ? 'to' : 'as'
  p.index += 1
  const first = identAtIndex(p, p.index)
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  const action: CreateNode = {
    action: 'rename',
    type: 'alter',
    resource: 'table',
    keyword,
  }
  if (p.code() === C_DOT) {
    p.index += 1
    const second = identAtIndex(p, p.index)
    if (second === NO_MATCH) return NO_MATCH
    p.index += 1
    action.table = second
    action.database = first
  } else {
    action.table = first
  }
  return action
}

// RENAME COLUMN old TO new (grammar ALTER_RENAME_COLUMN). Both names are bare or backtick names:
// the grammar reads them as column_ref, whose qualified and COLLATE forms decline here (MySQL 8.4
// rejects both). Each side records a select column entry in text order, old first, as column_ref's
// actions do. The TO keyword is fixed to the lowercase 'to' in `prefix`, as Peggy's action does.
function parseRenameColumn(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  const oldName = identAtIndex(p, p.index)
  if (oldName === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('rename-column-qualified', p.index + 1)
  p.index += 1
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(oldName)}`)
  if (p.code() !== C_TO) return p.failAt('alter-rename-form', p.index)
  p.index += 1
  const newName = identAtIndex(p, p.index)
  if (newName === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('rename-column-qualified', p.index + 1)
  p.index += 1
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(newName)}`)
  return {
    action: 'rename',
    type: 'alter',
    resource: 'column',
    keyword: 'column',
    old_column: { type: 'column_ref', table: null, column: oldName, collate: null },
    prefix: 'to',
    column: { type: 'column_ref', table: null, column: newName, collate: null },
  }
}

// RENAME INDEX|KEY old TO new (grammar ALTER_RENAME_INDEX). Both names are `ident`: a bare
// non-reserved word or a quoted name, kept as strings, so no column entry is recorded. A double- or
// single-quoted name declines (identAt reads bare and backtick only). `resource` stays 'index' for
// the KEY synonym, as Peggy's action hardcodes it.
function parseRenameIndex(p: ParseContext): CreateNode | NoMatch {
  const keyword = p.code() === C_INDEX ? 'index' : 'key'
  p.index += 1
  const oldName = identAtIndex(p, p.index)
  if (oldName === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('rename-index-qualified', p.index + 1)
  p.index += 1
  if (p.code() !== C_TO) return p.failAt('alter-rename-form', p.index)
  p.index += 1
  const newName = identAtIndex(p, p.index)
  if (newName === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('rename-index-qualified', p.index + 1)
  p.index += 1
  return {
    action: 'rename',
    type: 'alter',
    resource: 'index',
    keyword,
    old_index: oldName,
    prefix: 'to',
    index: newName,
  }
}

// ALGORITHM [=] value or LOCK [=] value. The value is a bare word from Peggy's list and keeps its
// input casing, as Peggy does. `symbol` is '=' when present, otherwise null. Quoted values decline.
const ALGORITHM_VALUES = new Set(['DEFAULT', 'INSTANT', 'INPLACE', 'COPY'])
const LOCK_VALUES = new Set(['DEFAULT', 'NONE', 'SHARED', 'EXCLUSIVE'])
function parseAlterOption(p: ParseContext): CreateNode | NoMatch {
  const isAlgorithm = p.code() === C_ALGORITHM
  p.index += 1
  let symbol: string | null = null
  if (p.code() === C_EQ) {
    symbol = '='
    p.index += 1
  }
  const valueCode = p.code()
  if (CODE_IS_WORD[valueCode] !== 1) return p.failAt('alter-option-value', p.index)
  const allowed = isAlgorithm ? ALGORITHM_VALUES : LOCK_VALUES
  if (!allowed.has(p.stream.upperAt(p.index))) return p.failAt('alter-option-value', p.index)
  const valueText = p.stream.textAt(p.index)
  p.index += 1
  if (isAlgorithm) {
    return { type: 'alter', keyword: 'algorithm', resource: 'algorithm', symbol, algorithm: valueText }
  }
  return { type: 'alter', keyword: 'lock', resource: 'lock', symbol, lock: valueText }
}

// ALTER [COLUMN] col SET DEFAULT expr / DROP DEFAULT (ALTER_COLUMN_DEFAULT, pegjs/mysql.pegjs:1967).
// The COLUMN word is optional in the grammar, and `keyword` is 'column' either way; the SET
// VISIBLE/INVISIBLE rule (ALTER_COLUMN_VISIBILITY) requires it, so a missing COLUMN declines that
// shape. The default value is the grammar's full `expr`, read through the expression parser: bare
// literals, calls and parenthesized values all reach it; a bare SELECT and a row constructor decline.
// The column entry is recorded before the value, as the text order.
function parseAlterColumnDefault(p: ParseContext): CreateNode | NoMatch {
  if (p.code() === C_CHECK || p.code() === C_CONSTRAINT) return parseAlterEnforced(p)
  const hadColumn = p.code() === C_COLUMN
  if (hadColumn) p.index += 1
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('alter-column-qualified', p.index + 1)
  p.index += 1
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
  const column = { type: 'column_ref', table: null, column: name, collate: null }
  if (p.code() === C_DROP) {
    p.index += 1
    if (p.code() !== C_DEFAULT) return p.failAt('alter-action', p.index)
    p.index += 1
    return { action: 'drop default', column, keyword: 'column', resource: 'column', type: 'alter' }
  }
  if (p.code() !== C_SET) return p.failAt('alter-action', p.index)
  p.index += 1
  // VISIBLE overflows the codebook (g2); INVISIBLE is dedicated.
  const visCode = p.code()
  if ((visCode === C_WORD && p.stream.upperAt(p.index) === 'VISIBLE') || visCode === C_INVISIBLE) {
    if (!hadColumn) return p.failAt('alter-default-form', p.index)
    const visibility = p.stream.upperAt(p.index)
    p.index += 1
    return { action: 'set visibility', column, keyword: 'column', resource: 'column', type: 'alter', visibility }
  }
  if (p.code() !== C_DEFAULT) return p.failAt('alter-action', p.index)
  p.index += 1
  if (p.code() === C_SELECT) return p.failAt('alter-default-form', p.index)
  const value = p.parseExpr()
  if (value === NO_MATCH) return NO_MATCH
  if ((value as unknown as { type: string }).type === 'expr_list') return p.failAt('alter-default-form', p.index)
  return {
    action: 'set default',
    column,
    keyword: 'column',
    resource: 'column',
    type: 'alter',
    default: value as unknown as CreateNode,
  }
}

// CONVERT TO {CHARACTER SET | CHARSET} value [COLLATE value] (ALTER_CONVERT_CHARSET, grammar :2003).
// The node keys are fixed: action, keyword 'charset', resource 'charset', type 'alter', then charset
// as a plain string. convert_charset_value additionally allows the bare DEFAULT. A COLLATE value is
// a mysql_charset_value stored under `collate`, and the key only exists when COLLATE is present.
function parseAlterConvertCharset(p: ParseContext): CreateNode | NoMatch {
  if (p.code() !== C_TO) return p.failAt('alter-convert-form', p.index)
  p.index += 1
  const kwCode = p.code()
  if (kwCode === C_CHARACTER) {
    if (p.peekCode(1) !== C_SET) return p.failAt('alter-convert-form', p.index + 1)
    p.index += 2
  } else if (kwCode === C_CHARSET) {
    p.index += 1
  } else {
    return p.failAt('alter-convert-form', p.index)
  }
  let charset: string
  if (p.code() === C_DEFAULT) {
    charset = 'DEFAULT'
    p.index += 1
  } else {
    const text = charsetValueText(p, 'convert-charset')
    if (text === NO_MATCH) return NO_MATCH
    charset = text
  }
  const node: CreateNode = { action: 'convert', keyword: 'charset', resource: 'charset', type: 'alter', charset }
  if (p.code() === C_COLLATE) {
    p.index += 1
    const collate = charsetValueText(p, 'convert-collate')
    if (collate === NO_MATCH) return NO_MATCH
    node.collate = collate
  }
  return node
}

// ALTER CHECK name [NOT] ENFORCED or ALTER CONSTRAINT name [NOT] ENFORCED. Peggy keeps the keyword
// and the enforced phrase in lowercase, whatever the input casing.
function parseAlterEnforced(p: ParseContext): CreateNode | NoMatch {
  const kwCode = p.code()
  const keyword = CODE_IS_WORD[kwCode] === 1 ? p.stream.upperAt(p.index).toLowerCase() : ''
  p.index += 1
  const constraint = identAtIndex(p, p.index)
  if (constraint === NO_MATCH) return NO_MATCH
  p.index += 1
  let enforced: string
  if (p.code() === C_NOT) {
    if (p.peekCode(1) !== C_ENFORCED) return p.failAt('alter-action', p.index + 1)
    enforced = 'not enforced'
    p.index += 2
  } else {
    if (p.code() !== C_ENFORCED) return p.failAt('alter-action', p.index)
    enforced = 'enforced'
    p.index += 1
  }
  return { action: 'alter', constraint, keyword, enforced, resource: 'constraint', type: 'alter' }
}

// ANALYZE, CHECK or TRUNCATE PARTITION name [, name]*. The keyword is uppercase in Peggy's output.
// ALL and a numeric partition list decline.
function parsePartitionAction(p: ParseContext, action: string): CreateNode | NoMatch {
  p.index += 1
  if (p.code() !== C_PARTITION) return p.failAt('alter-action', p.index)
  p.index += 1
  // ALL means every partition, which Peggy emits as a `*` column. That form declines here.
  if (p.code() === C_ALL) return p.failAt('alter-partition-all', p.index)
  const partitions: CreateNode[] = []
  for (;;) {
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    partitions.push({ type: 'default', value: name })
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return { type: 'alter', resource: 'partition', action, keyword: 'PARTITION', partitions }
}

// ENABLE KEYS, DISABLE KEYS, or FORCE, which have no operands.
function parseSimpleAlterAction(p: ParseContext, word: 'ENABLE' | 'DISABLE' | 'FORCE'): CreateNode | NoMatch {
  p.index += 1
  if (word === 'FORCE') return { action: 'force', resource: 'force', type: 'alter' }
  if (p.code() !== C_KEYS) return p.failAt('alter-action', p.index)
  p.index += 1
  return { action: word.toLowerCase(), resource: 'keys', type: 'alter' }
}

// ADD [COLUMN] col type [options] [FIRST | AFTER col]. Column entries come from parseColumn. The
// AFTER column is recorded after them, and the COLUMN keyword last, as Peggy orders them.
// The optional name before an index's column list. Returns null when the list follows at once.
function optionalIndexName(p: ParseContext): string | null | NoMatch {
  if (p.code() === C_LP) return null
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  return name
}

// USING BTREE or USING HASH after the column list, kept as a one-item list as Peggy does. Absent is null.
function parseIndexOptions(p: ParseContext): CreateNode[] | null | NoMatch {
  if (p.code() !== C_USING) return null
  p.index += 1
  const code = p.code()
  if (code === C_BTREE || code === C_HASH) {
    p.index += 1
    return [{ keyword: 'using', type: (CODE_UPPER[code] as string).toLowerCase() }]
  }
  return p.failAt('index-using', p.index)
}

// ADD INDEX | KEY [name] (col [, col]*) [USING BTREE | HASH]. Index columns record no column entries.
function parseAddIndexItem(p: ParseContext): CreateNode | NoMatch {
  const keyword = p.code() === C_KEY ? 'key' : 'index'
  p.index += 1
  const name = optionalIndexName(p)
  if (name === NO_MATCH) return NO_MATCH
  const definition = parseIndexColumns(p)
  if (definition === NO_MATCH) return NO_MATCH
  const options = parseIndexOptions(p)
  if (options === NO_MATCH) return NO_MATCH
  return {
    action: 'add',
    type: 'alter',
    index: name,
    definition,
    keyword,
    index_type: null,
    resource: 'index',
    index_options: options,
  }
}

// UNIQUE [INDEX | KEY] [name] (col [, col]*) as a constraint. `constraint` and `keyword` are set only
// for the CONSTRAINT name UNIQUE form. The constraint type is 'unique', 'unique index' or 'unique key'.
function parseAddUniqueItem(p: ParseContext, constraint: string | null, keyword: 'constraint' | null): CreateNode | NoMatch {
  p.index += 1
  let constraintType = 'unique'
  if (p.code() === C_INDEX) {
    constraintType = 'unique index'
    p.index += 1
  } else if (p.code() === C_KEY) {
    constraintType = 'unique key'
    p.index += 1
  }
  const name = optionalIndexName(p)
  if (name === NO_MATCH) return NO_MATCH
  const definition = parseIndexColumns(p)
  if (definition === NO_MATCH) return NO_MATCH
  return {
    action: 'add',
    create_definitions: {
      constraint,
      definition,
      constraint_type: constraintType,
      keyword,
      index_type: null,
      index: name,
      resource: 'constraint',
      index_options: null,
    },
    resource: 'constraint',
    type: 'alter',
  }
}

// CONSTRAINT [name] UNIQUE ... Only the UNIQUE form is read. Other constraints decline.
function parseAddConstraintItem(p: ParseContext): CreateNode | NoMatch {
  p.index += 1
  let constraint: string | null = null
  if (p.code() !== C_UNIQUE) {
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    p.index += 1
    constraint = name
  }
  if (p.code() !== C_UNIQUE) return p.failAt('alter-constraint-form', p.index)
  return parseAddUniqueItem(p, constraint, 'constraint')
}

// ADD PRIMARY KEY (col [, col]*) as a table-level constraint, the same shape CREATE TABLE uses.
function parseAddPrimaryItem(p: ParseContext): CreateNode | NoMatch {
  const pk = parseTablePrimaryKey(p)
  if (pk === NO_MATCH) return NO_MATCH
  return { action: 'add', create_definitions: pk, resource: 'constraint', type: 'alter' }
}

function parseAddItem(p: ParseContext): CreateNode | NoMatch {
  const first = p.code()
  if (first === C_INDEX || first === C_KEY) return parseAddIndexItem(p)
  if (first === C_UNIQUE) return parseAddUniqueItem(p, null, null)
  if (first === C_CONSTRAINT) return parseAddConstraintItem(p)
  if (first === C_PRIMARY && p.peekCode(1) === C_KEY) return parseAddPrimaryItem(p)
  let keywordText: string | null = null
  if (first === C_COLUMN) {
    keywordText = p.stream.textAt(p.index)
    p.index += 1
  }
  const cd = parseColumn(p, true)
  if (cd === NO_MATCH) return NO_MATCH
  const { column, definition, resource, ...opts } = cd
  const suffix = parseColumnSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  // The alter_validation suffix (grammar :2113): a comma and WITH | WITHOUT VALIDATION joined to
  // one ADD item. The text is uppercase like the action's k.toUpperCase() + ' VALIDATION'.
  // WITHOUT and VALIDATION overflow the codebook (g2); WITH is dedicated.
  let validation: string | null = null
  if (p.code() === C_COMMA) {
    const kwCode = p.peekCode(1)
    const vlCode = p.peekCode(2)
    const kwWord = CODE_IS_WORD[kwCode] === 1
    const kwUpper = kwWord ? p.stream.upperAt(p.index + 1) : ''
    if (kwWord && (kwUpper === 'WITH' || kwUpper === 'WITHOUT') && CODE_IS_WORD[vlCode] === 1 &&
      p.stream.upperAt(p.index + 2) === 'VALIDATION') {
      validation = kwUpper + ' VALIDATION'
      p.index += 3
    }
  }
  // A plain ADD COLUMN adds a `select::null::COLUMN` entry AFTER the column's own entries. That
  // entry is a PEG backtracking side effect: the grammar tries the two `COMMA alter_validation`
  // alternatives first, and their cd:create_column_definition run parses the literal word `column`
  // as the column name, adding the entry before the failed attempt is abandoned (mysql.pegjs:2085).
  // An item that MATCHED a validation alternative never reaches those failing branches, so it adds
  // no COLUMN entry (memory/memory_alter_add.sql#38 vs #40's neighbor at #17).
  if (keywordText !== null && validation === null) p.addColumnEntry(`select${QSEP}null${QSEP}${escData(keywordText)}`)
  const action: CreateNode = { action: 'add', column, definition, resource, ...opts }
  if (keywordText !== null) action.keyword = 'COLUMN'
  action.suffix = suffix
  if (validation !== null) action.validation = validation
  action.type = 'alter'
  return action
}

// FIRST, or AFTER col (an unqualified column, recorded after the column definition's entries), or
// nothing. Returns null when neither word is next. The keyword keeps its input casing, as Peggy does.
function parseColumnSuffix(p: ParseContext): CreateNode | null | NoMatch {
  const code = p.code()
  const word = CODE_IS_WORD[code] === 1 ? p.stream.textAt(p.index) : null
  if (code === C_FIRST) {
    p.index += 1
    return { keyword: word }
  }
  if (code === C_AFTER) {
    p.index += 1
    const name = identAtIndex(p, p.index)
    if (name === NO_MATCH) return NO_MATCH
    if (p.peekCode(1) === C_DOT) return p.failAt('alter-after-qualified', p.index + 1)
    p.index += 1
    p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
    return {
      keyword: word,
      expr: { type: 'column_ref', table: null, column: name, collate: null },
    }
  }
  return null
}

// CHANGE [COLUMN] old new definition [FIRST | AFTER col]. Peggy's order: the old column's select
// entry, then the new column's entries from parseColumn, then the AFTER column. The COLUMN keyword
// adds no column entry here, unlike ADD. `keyword` is 'COLUMN' or null, and is always a key.
function parseChangeItem(p: ParseContext): CreateNode | NoMatch {
  const keyword = p.code() === C_COLUMN ? 'COLUMN' : null
  if (keyword !== null) p.index += 1
  const oldName = identAtIndex(p, p.index)
  if (oldName === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('change-qualified', p.index + 1)
  p.index += 1
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(oldName)}`)
  const cd = parseColumn(p, true)
  if (cd === NO_MATCH) return NO_MATCH
  const { column, definition, resource, ...opts } = cd
  const suffix = parseColumnSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  // The old name no longer exists after the rename, so MySQL 8.4 returns 1054 for AFTER <old name>
  // (`CHANGE column1 y INT AFTER column1`, `CHANGE x y INT AFTER X`). Peggy rejects the first and
  // accepts the second. Decline, so Peggy decides both.
  const after = suffix === null ? null : (suffix as { expr?: { column?: unknown } }).expr?.column
  if (typeof after === 'string' && after.toLowerCase() === oldName.toLowerCase()) {
    return p.failAt('change-after-old-name', p.index)
  }
  return {
    action: 'change',
    old_column: { type: 'column_ref', table: null, column: oldName, collate: null },
    column,
    definition,
    resource,
    ...opts,
    keyword,
    type: 'alter',
    suffix,
  }
}

// DROP COLUMN col. The bare DROP name form declines, because Peggy's rule for it differs.
// MODIFY [COLUMN] col type [options] [FIRST | AFTER col]. Column entries come from parseColumn, as for
// ADD. `keyword` is 'COLUMN' when the word is present and null otherwise, as Peggy sets it.
function parseModifyItem(p: ParseContext): CreateNode | NoMatch {
  let keyword: string | null = null
  if (p.code() === C_COLUMN) {
    keyword = 'COLUMN'
    p.index += 1
  }
  const cd = parseColumn(p, true)
  if (cd === NO_MATCH) return NO_MATCH
  const { column, definition, resource, ...opts } = cd
  const suffix = parseColumnSuffix(p)
  if (suffix === NO_MATCH) return NO_MATCH
  return { action: 'modify', keyword, column, definition, resource, ...opts, suffix, type: 'alter' }
}

// DROP INDEX | KEY name, or DROP PRIMARY KEY. Other DROP forms decline here. DROP COLUMN follows.
function parseDropIndexItem(p: ParseContext): CreateNode | NoMatch {
  const code = p.code()
  if (code === C_PRIMARY && p.peekCode(1) === C_KEY) {
    p.index += 2
    return { action: 'drop', key: '', keyword: 'primary key', resource: 'key', type: 'alter' }
  }
  const isKey = code === C_KEY
  p.index += 1
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  p.index += 1
  const resource = isKey ? 'key' : 'index'
  return { action: 'drop', [resource]: name, keyword: isKey ? 'key' : 'index', resource, type: 'alter' }
}

function parseDropItem(p: ParseContext): CreateNode | NoMatch {
  const kwCode = p.code()
  if (kwCode === C_INDEX || kwCode === C_KEY || (kwCode === C_PRIMARY && p.peekCode(1) === C_KEY)) {
    return parseDropIndexItem(p)
  }
  if (kwCode !== C_COLUMN) return p.failAt('alter-drop', p.index)
  p.index += 1
  const name = identAtIndex(p, p.index)
  if (name === NO_MATCH) return NO_MATCH
  if (p.peekCode(1) === C_DOT) return p.failAt('alter-drop-qualified', p.index + 1)
  p.index += 1
  p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
  return {
    action: 'drop',
    column: { type: 'column_ref', table: null, column: name, collate: null },
    keyword: 'COLUMN',
    resource: 'column',
    type: 'alter',
  }
}

// OPTIMIZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl [, tbl]*. Each table is recorded once.
function parseOptimizeStatement(p: ParseContext): OptimizeParse | NoMatch {
  if (p.code() !== C_OPTIMIZE) return p.failAt('not-optimize', p.index)
  p.index += 1
  let modifier: OptimizeParse['ast']['modifier'] = null
  const modCode = p.code()
  if (modCode === C_NO_WRITE_TO_BINLOG) {
    modifier = 'no_write_to_binlog'
    p.index += 1
  } else if (modCode === C_LOCAL) {
    modifier = 'local'
    p.index += 1
  }
  if (p.code() !== C_TABLE) return p.failAt('optimize-kind', p.index)
  p.index += 1
  const tables: Array<{ db: string | null, table: string }> = []
  for (;;) {
    const name = parseTableName(p)
    if (name === NO_MATCH) return NO_MATCH
    tables.push(name)
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  const tableList: string[] = []
  for (const name of tables) {
    const entry = `optimize::${name.db}::${name.table}`
    if (!tableList.includes(entry)) tableList.push(entry)
  }
  return { tableList, columnList: [], ast: { type: 'optimize', modifier, tables } }
}

// Words that Peggy reads as literals, which DESC returns as plain strings. Declined here.
const DESC_LITERAL_WORDS = new Set(['NULL', 'TRUE', 'FALSE', 'UNKNOWN'])

// DESC or DESCRIBE tbl [col]. The table is `name` or `db.name`, as a single string. The optional
// column is a bare or backtick name (a column reference), or a single-quoted string whose text has
// no backslash or quote. Peggy's other forms decline here.
function parseDescStatement(p: ParseContext): DescParse | NoMatch {
  const verbCode = p.code()
  if (verbCode !== C_DESC && verbCode !== C_DESCRIBE) return p.failAt('not-desc', p.index)
  p.index += 1
  const first = identAtIndex(p, p.index)
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  let table = first
  if (p.code() === C_DOT) {
    p.index += 1
    const second = identAtIndex(p, p.index)
    if (second === NO_MATCH) return NO_MATCH
    p.index += 1
    table = `${first}.${second}`
  }
  let column: DescParse['ast']['column'] = null
  const token = p.code()
  if (token !== C_EOF && token !== C_FAIL) {
    if (token === C_STR) {
      const value = p.stream.textAt(p.index).slice(1, -1)
      if (value.includes('\\') || value.includes("'")) return p.failAt('desc-string', p.index)
      p.index += 1
      column = { type: 'single_quote_string', value }
    } else {
      // UNKNOWN overflows the codebook (g2); NULL/TRUE/FALSE are dedicated — the set membership
      // reads the memoized upper, identical to the old bridge token.upper.
      if (CODE_IS_WORD[token] === 1 && DESC_LITERAL_WORDS.has(p.stream.upperAt(p.index))) return p.failAt('desc-literal', p.index)
      const name = identAtIndex(p, p.index)
      if (name === NO_MATCH) return NO_MATCH
      if (p.peekCode(1) === C_DOT) return p.failAt('desc-column-qualified', p.index + 1)
      p.index += 1
      p.addColumnEntry(`select${QSEP}null${QSEP}${escData(name)}`)
      column = { type: 'column_ref', table: null, column: name, collate: null }
    }
  }
  if (!streamEnded(p)) return p.failAt('trailing-token', p.index)
  return { tableList: [], columnList: [...p.columnList], ast: { type: 'desc', table, column } }
}

function runStatement<T>(
  input: string,
  parse: (p: ParseContext) => T | NoMatch,
  mode: StreamMode = null,
): T | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input, mode)
  const parser = new AlterParser(stream)
  const result = parse(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.streamFailedAfterDrain() !== null) {
    return { decline: stream.failed }
  }
  return result
}

export function parseAlterTable(input: string): AlterTableParse | { decline: DeclineInfo | null } {
  return runStatement(input, parseAlterStatement, 'alter-table')
}

export function parseOptimizeTable(input: string): OptimizeParse | { decline: DeclineInfo | null } {
  return runStatement(input, parseOptimizeStatement)
}

export function parseDescTable(input: string): DescParse | { decline: DeclineInfo | null } {
  return runStatement(input, parseDescStatement)
}
