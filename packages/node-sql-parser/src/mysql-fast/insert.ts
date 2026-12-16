import { NO_MATCH } from './ast'
import type { ColumnListEntry, Expr, ExprResult, FromNode, NoMatch, SelectAst } from './ast'
import { selectAst } from './ast'
import { ParseContext } from './context'
import { parseSelectAt } from './select'
import { TokenStream, isOp, isWord } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import type { DeclineInfo, Token } from './scanner'

// INSERT and REPLACE for the subset:
//   INSERT [LOW_PRIORITY | HIGH_PRIORITY | DELAYED | QUICK]* [IGNORE] [INTO] tbl
//     [(col [, col]*)] VALUES row [, row]*  [ON DUPLICATE KEY UPDATE assignment [, assignment]*]
//   INSERT [modifiers] [INTO] tbl SET assignment [, assignment]* [ON DUPLICATE KEY UPDATE ...]
//   REPLACE [LOW_PRIORITY | DELAYED] [INTO] tbl [(col [, col]*)] VALUES row [, row]*
//   REPLACE [LOW_PRIORITY | DELAYED] [INTO] tbl SET assignment [, assignment]*
// A row is `(expr [, expr]*)` or `()`. Every name is a bare non-reserved word or a backtick
// identifier. An assignment is `col = expr`. VALUES(col) is a function call only in an ODKU or
// SET value. The statement must end after the last row or assignment.
//
// Declines: INSERT ... SELECT, PARTITION, VALUE (singular), ROW(...) rows, a table alias, an
// AS row alias, a qualified column in an assignment or a value, a trailing `;`, a modifier
// combination outside the allowed prefixes, and ON DUPLICATE KEY UPDATE on REPLACE. Peggy throws
// on a width mismatch, so the error must come from Peggy.

const PRIORITY_WORDS: ReadonlySet<string> = new Set(['LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED', 'QUICK'])

// The prefixes the Insert_Replace type in types/mysql.d.ts allows for INSERT. Any other
// modifier combination declines, because its output would fail the type guard.
const ALLOWED_PREFIXES: ReadonlySet<string> = new Set([
  '', 'ignore', 'into', 'ignore into', 'low_priority into', 'delayed into', 'low_priority', 'delayed',
])

// REPLACE takes only LOW_PRIORITY or DELAYED, with or without INTO. Peggy throws on IGNORE,
// HIGH_PRIORITY and QUICK.
const REPLACE_PREFIXES: ReadonlySet<string> = new Set([
  '', 'into', 'low_priority into', 'delayed into', 'low_priority', 'delayed',
])

export interface ExprListNode {
  type: 'expr_list'
  value: Expr[]
  prefix: null
}

export interface InsertSetItem {
  column: string
  value: Expr
  table: null
}

export interface OnDuplicateUpdate {
  keyword: 'on duplicate key update'
  row_alias: null
  set: InsertSetItem[]
}

// Each form has its own key order, as Peggy's rule for that form builds it.
export interface InsertValuesAst {
  type: 'insert'
  table: FromNode[]
  columns: string[] | null
  values: { type: 'values', values: ExprListNode[] }
  partition: null
  prefix: string
  on_duplicate_update: OnDuplicateUpdate | null
}

export interface InsertSetAst {
  type: 'insert'
  table: FromNode[]
  columns: null
  partition: null
  prefix: string
  set: InsertSetItem[]
  on_duplicate_update: OnDuplicateUpdate | null
}

export interface ReplaceValuesAst {
  type: 'replace'
  table: FromNode[]
  columns: string[] | null
  partition: null
  prefix: string
  on_duplicate_update: null
  values: { type: 'values', values: ExprListNode[] }
}

export interface ReplaceSetAst {
  type: 'replace'
  table: FromNode[]
  columns: null
  partition: null
  prefix: string
  on_duplicate_update: null
  set: InsertSetItem[]
}

// INSERT ... SELECT. `values` holds the select node as the SELECT parser builds it.
export interface InsertSelectAst {
  type: 'insert'
  table: FromNode[]
  columns: string[] | null
  values: SelectAst
  partition: null
  prefix: string
  on_duplicate_update: null
}

export interface ReplaceSelectAst {
  type: 'replace'
  table: FromNode[]
  columns: string[] | null
  partition: null
  prefix: string
  on_duplicate_update: null
  values: SelectAst
}

export type InsertAst =
  | InsertValuesAst
  | InsertSetAst
  | ReplaceValuesAst
  | ReplaceSetAst
  | InsertSelectAst
  | ReplaceSelectAst

export interface InsertParse {
  tableList: string[]
  columnList: ColumnListEntry[]
  ast: InsertAst
}

// Bare non-reserved word, or backtick identifier. A name containing ':' declines, because the
// column-list rewrite splits entries on '::'.
export function identAt(p: ParseContext, token: Token | undefined): string | NoMatch {
  if (token?.kind === 'word') {
    if (RESERVED_WORDS.has(token.upper)) return p.fail('reserved-word', token)
    return token.text
  }
  if (token?.kind === 'qident') {
    if (token.value.includes(':')) return p.fail('ident-colon', token)
    return token.value
  }
  return p.fail('identifier', token)
}

// Peggy's table_base starts with KW_DUAL with no word-boundary check, so a bare table name
// whose text starts with DUAL (dualas, dualx, DUAL_t) makes the reference fail wherever a
// table_ref is parsed: SELECT/JOIN, UPDATE, DELETE, SHOW, DROP and CTAS FROM. INSERT and
// CREATE TABLE names do not reach table_base, and the baseline accepts them. Backtick names
// are not affected. Callers check the first name part with this before reading the name.
export function isDualPrefix(token: Token | undefined): boolean {
  return token?.kind === 'word' && token.upper.startsWith('DUAL')
}

// `tbl` or `db.tbl`. Peggy also accepts a variable here, which declines.
export function parseTableName(p: ParseContext): { db: string | null, table: string } | NoMatch {
  const first = identAt(p, p.current())
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  if (!isOp(p.current(), '.')) return { db: null, table: first }
  p.index += 1
  const second = identAt(p, p.current())
  if (second === NO_MATCH) return NO_MATCH
  p.index += 1
  if (isOp(p.current(), '.')) return p.fail('table-ref', p.current())
  return { db: first, table: second }
}

// `( [col [, col]*] )`. The current token must be '('. An empty list returns [].
function parseColumnList(p: ParseContext): string[] | NoMatch {
  p.index += 1
  const columns: string[] = []
  if (isOp(p.current(), ')')) {
    p.index += 1
    return columns
  }
  for (;;) {
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    columns.push(name)
    p.index += 1
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!isOp(p.current(), ')')) return p.fail('column-list', p.current())
  p.index += 1
  return columns
}

// One row: `( expr [, expr]* )` or `()`. A leading ROW keyword declines.
function parseRow(p: ParseContext): ExprListNode | NoMatch {
  if (!isOp(p.current(), '(')) return p.fail('row', p.current())
  p.index += 1
  const values: Expr[] = []
  if (!isOp(p.current(), ')')) {
    for (;;) {
      // A bare DEFAULT item is the baseline's origin node. Other DEFAULT uses decline in parseExpr.
      const next = p.peekAt(1)
      if (isWord(p.current(), 'DEFAULT') && (isOp(next, ',') || isOp(next, ')'))) {
        values.push({ type: 'origin', value: 'default' } as unknown as Expr)
        p.index += 1
      } else {
        const value = p.parseExpr()
        if (value === NO_MATCH) return NO_MATCH
        values.push(value)
      }
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
  }
  if (!isOp(p.current(), ')')) return p.fail('row', p.current())
  p.index += 1
  return { type: 'expr_list', value: values, prefix: null }
}

// A value in an assignment or ODKU list. VALUES(col) is allowed here only, so the flag is set for
// this one expression and restored after it. A qualified column reference declines, because
// Peggy's rewrite of it is not replayed here.
function parseAssignedValue(p: ParseContext): ExprResult {
  const saved = p.allowValuesCall
  p.allowValuesCall = true
  const value = p.parseExpr()
  p.allowValuesCall = saved
  if (value === NO_MATCH) return NO_MATCH
  for (const entry of p.columnList) {
    if (entry.split('::')[1] !== 'null') return p.fail('qualified-column', null)
  }
  return value
}

// `col = expr`. A qualified column declines, as in update.ts.
function parseAssignment(p: ParseContext): InsertSetItem | NoMatch {
  const column = identAt(p, p.current())
  if (column === NO_MATCH) return NO_MATCH
  p.index += 1
  if (isOp(p.current(), '.')) return p.fail('set-qualifier', p.current())
  if (!isOp(p.current(), '=')) return p.fail('set-form', p.current())
  p.index += 1
  const value = parseAssignedValue(p)
  if (value === NO_MATCH) return NO_MATCH
  return { column, value, table: null }
}

// `assignment [, assignment]*`. Stops before a token that is not a comma.
function parseAssignmentList(p: ParseContext): InsertSetItem[] | NoMatch {
  const items: InsertSetItem[] = []
  for (;;) {
    const item = parseAssignment(p)
    if (item === NO_MATCH) return NO_MATCH
    items.push(item)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  return items
}

// `ON DUPLICATE KEY UPDATE assignment-list`. The current token must be ON. Any other form
// after ON declines. REPLACE takes no ODKU, and Peggy throws on it.
function parseOnDuplicate(p: ParseContext, isReplace: boolean): OnDuplicateUpdate | NoMatch {
  if (isReplace) return p.fail('replace-on-duplicate', p.current())
  p.index += 1
  if (!isWord(p.current(), 'DUPLICATE')) return p.fail('on-duplicate', p.current())
  p.index += 1
  if (!isWord(p.current(), 'KEY')) return p.fail('on-duplicate', p.current())
  p.index += 1
  if (!isWord(p.current(), 'UPDATE')) return p.fail('on-duplicate', p.current())
  p.index += 1
  const set = parseAssignmentList(p)
  if (set === NO_MATCH) return NO_MATCH
  return { keyword: 'on duplicate key update', row_alias: null, set }
}

// Reads the whole INSERT or REPLACE statement. Returns NO_MATCH with the first decline recorded on p.
function parseInsertStatement(p: ParseContext): InsertParse | NoMatch {
  const verb = p.current()
  const isReplace = isWord(verb, 'REPLACE')
  if (!isReplace && !isWord(verb, 'INSERT')) return p.fail('not-insert', verb)
  p.index += 1
  const modifiers: string[] = []
  for (;;) {
    const token = p.current()
    if (token?.kind !== 'word' || !PRIORITY_WORDS.has(token.upper)) break
    modifiers.push(token.upper.toLowerCase())
    p.index += 1
  }
  if (!isReplace && isWord(p.current(), 'IGNORE')) {
    modifiers.push('ignore')
    p.index += 1
  }
  if (isWord(p.current(), 'INTO')) {
    modifiers.push('into')
    p.index += 1
  }
  const prefix = modifiers.join(' ')
  if (!(isReplace ? REPLACE_PREFIXES : ALLOWED_PREFIXES).has(prefix)) return p.fail('modifier-form', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  let columns: string[] | null = null
  if (isOp(p.current(), '(')) {
    const list = parseColumnList(p)
    if (list === NO_MATCH) return NO_MATCH
    columns = list
  }
  const table = name.table
  if (isWord(p.current(), 'SET')) {
    if (columns !== null) return p.fail('insert-form', p.current())
    p.index += 1
    const set = parseAssignmentList(p)
    if (set === NO_MATCH) return NO_MATCH
    let onDuplicate: OnDuplicateUpdate | null = null
    if (isWord(p.current(), 'ON')) {
      const tail = parseOnDuplicate(p, isReplace)
      if (tail === NO_MATCH) return NO_MATCH
      onDuplicate = tail
    }
    if (!p.atEnd()) return p.fail('trailing-token', p.current())
    if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
    p.addColumnEntry(`insert::${table}::(.*)`)
    const from: FromNode[] = [{ db: name.db, table, as: null }]
    const ast: InsertSetAst | ReplaceSetAst = isReplace
      ? { type: 'replace', table: from, columns: null, partition: null, prefix, on_duplicate_update: null, set }
      : { type: 'insert', table: from, columns: null, partition: null, prefix, set, on_duplicate_update: onDuplicate }
    return {
      tableList: [`insert::${name.db}::${table}`],
      columnList: p.columnList,
      ast,
    }
  }
  if (isWord(p.current(), 'SELECT')) {
    // The select reads to the end of the input, so the statement must end after it. A trailing
    // ON DUPLICATE KEY UPDATE is not modeled here and declines, because parseSelectAt declines
    // any unread tail.
    const aliases: string[] = []
    const body = parseSelectAt(p.stream, p.index, aliases)
    if ('decline' in body) {
      if (!p.decline) p.decline = body.decline
      return NO_MATCH
    }
    if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
    // The baseline rewrites an insert entry's qualifier to the table of any select alias with the
    // target's exact text (database ignored). The fast path does not model that rewrite, so it declines.
    if (aliases.includes(table)) return p.fail('insert-select-alias-target', null)
    // The select's entries come first in the baseline lists, then the insert's entries.
    for (const entry of body.columnList) p.addColumnEntry(entry)
    if (columns === null || columns.length === 0) {
      p.addColumnEntry(`insert::${table}::(.*)`)
    } else {
      for (const column of columns) p.addColumnEntry(`insert::${table}::${column}`)
    }
    const values: SelectAst = selectAst(body)
    const ast: InsertSelectAst | ReplaceSelectAst = isReplace
      ? { type: 'replace', table: [{ db: name.db, table, as: null }], columns, partition: null, prefix, on_duplicate_update: null, values }
      : { type: 'insert', table: [{ db: name.db, table, as: null }], columns, values, partition: null, prefix, on_duplicate_update: null }
    return {
      tableList: [...body.tableList, `insert::${name.db}::${table}`],
      columnList: p.columnList,
      ast,
    }
  }
  if (!isWord(p.current(), 'VALUES')) return p.fail('insert-form', p.current())
  p.index += 1
  const rows: ExprListNode[] = []
  for (;;) {
    const row = parseRow(p)
    if (row === NO_MATCH) return NO_MATCH
    rows.push(row)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  const hasTail = isWord(p.current(), 'ON')
  if (!hasTail && !p.atEnd()) return p.fail('trailing-token', p.current())
  // Peggy checks each row's width against the column count and throws on a mismatch.
  if (columns !== null) {
    for (const row of rows) {
      if (row.value.length !== columns.length) return p.fail('value-count', p.current())
    }
  }
  if (OBJECT_PROTOTYPE_NAMES.has(table)) return p.fail('prototype-name', null)
  // A column reference inside VALUES adds a select:: entry that Peggy rewrites by table alias.
  // That rewrite is not replayed here, so any such entry declines. This check runs before the
  // ODKU tail, so the tail's select entries never reach it.
  if (p.columnList.length > 0) return p.fail('value-column-ref', p.current())
  let onDuplicate: OnDuplicateUpdate | null = null
  if (hasTail) {
    const tail = parseOnDuplicate(p, isReplace)
    if (tail === NO_MATCH) return NO_MATCH
    onDuplicate = tail
    if (!p.atEnd()) return p.fail('trailing-token', p.current())
  }
  if (columns === null || columns.length === 0) {
    p.addColumnEntry(`insert::${table}::(.*)`)
  } else {
    for (const column of columns) p.addColumnEntry(`insert::${table}::${column}`)
  }
  const values = { type: 'values' as const, values: rows }
  const ast: InsertValuesAst | ReplaceValuesAst = isReplace
    ? { type: 'replace', table: [{ db: name.db, table, as: null }], columns, partition: null, prefix, on_duplicate_update: null, values }
    : { type: 'insert', table: [{ db: name.db, table, as: null }], columns, values, partition: null, prefix, on_duplicate_update: onDuplicate }
  return {
    tableList: [`insert::${name.db}::${table}`],
    columnList: p.columnList,
    ast,
  }
}

class InsertParser extends ParseContext {
  parseExpr(): ExprResult {
    return parseExpression(this)
  }
}

// Parses one whole INSERT or REPLACE statement. The token stream is read to the end, so a scan
// failure after the parser reached the end still declines, as in parseSelectWithoutFrom.
export function parseInsertTable(input: string): InsertParse | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new InsertParser(stream)
  const result = parseInsertStatement(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}
