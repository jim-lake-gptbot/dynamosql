import { NO_MATCH } from './ast'
import type { ColumnListEntry, Expr, ExprResult, FromNode, NoMatch } from './ast'
import { ParseContext } from './context'
import { TokenStream, isOp, isWord } from './tokens'
import RESERVED_WORDS from './reserved-words'
import { OBJECT_PROTOTYPE_NAMES } from './constants'
import { parseExpression } from './expressions'
import type { DeclineInfo, Token } from './scanner'

// INSERT for the subset:
//   INSERT [LOW_PRIORITY | HIGH_PRIORITY | DELAYED | QUICK]* [IGNORE] [INTO] tbl
//     [(col [, col]*)] VALUES row [, row]*
// A row is `(expr [, expr]*)` or `()`. Every name is a bare non-reserved word or a backtick
// identifier. The statement must end after the last row.
//
// Declines: ON DUPLICATE KEY UPDATE, INSERT ... SELECT, the SET form, PARTITION, VALUE (singular),
// ROW(...) rows, a table alias, a trailing `;`, a modifier combination outside ALLOWED_PREFIXES,
// and any row whose width differs from the column count. Peggy throws on a width mismatch, so
// the error must come from Peggy.

const PRIORITY_WORDS: ReadonlySet<string> = new Set(['LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED', 'QUICK'])

// The prefixes the Insert_Replace type in types/mysql.d.ts allows for INSERT. Any other
// modifier combination declines, because its output would fail the type guard.
const ALLOWED_PREFIXES: ReadonlySet<string> = new Set([
  '', 'ignore', 'into', 'ignore into', 'low_priority into', 'delayed into', 'low_priority', 'delayed',
])

export interface ExprListNode {
  type: 'expr_list'
  value: Expr[]
  prefix: null
}

export interface InsertAst {
  type: 'insert'
  table: FromNode[]
  columns: string[] | null
  values: { type: 'values', values: ExprListNode[] }
  partition: null
  prefix: string
  on_duplicate_update: null
}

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
      const value = p.parseExpr()
      if (value === NO_MATCH) return NO_MATCH
      values.push(value)
      if (!isOp(p.current(), ',')) break
      p.index += 1
    }
  }
  if (!isOp(p.current(), ')')) return p.fail('row', p.current())
  p.index += 1
  return { type: 'expr_list', value: values, prefix: null }
}

// Reads the whole INSERT statement. Returns NO_MATCH with the first decline recorded on p.
function parseInsertStatement(p: ParseContext): InsertParse | NoMatch {
  if (!isWord(p.current(), 'INSERT')) return p.fail('not-insert', p.current())
  p.index += 1
  const modifiers: string[] = []
  for (;;) {
    const token = p.current()
    if (token?.kind !== 'word' || !PRIORITY_WORDS.has(token.upper)) break
    modifiers.push(token.upper.toLowerCase())
    p.index += 1
  }
  if (isWord(p.current(), 'IGNORE')) {
    modifiers.push('ignore')
    p.index += 1
  }
  if (isWord(p.current(), 'INTO')) {
    modifiers.push('into')
    p.index += 1
  }
  const prefix = modifiers.join(' ')
  if (!ALLOWED_PREFIXES.has(prefix)) return p.fail('modifier-form', p.current())
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  let columns: string[] | null = null
  if (isOp(p.current(), '(')) {
    const list = parseColumnList(p)
    if (list === NO_MATCH) return NO_MATCH
    columns = list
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
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  // Peggy checks each row's width against the column count and throws on a mismatch.
  if (columns !== null) {
    for (const row of rows) {
      if (row.value.length !== columns.length) return p.fail('value-count', p.current())
    }
  }
  if (OBJECT_PROTOTYPE_NAMES.has(name.table)) return p.fail('prototype-name', null)
  // A column reference inside VALUES adds a select:: entry that Peggy rewrites by table alias.
  // That rewrite is not replayed here, so any such entry declines.
  if (p.columnList.length > 0) return p.fail('value-column-ref', p.current())
  const table = name.table
  if (columns === null || columns.length === 0) {
    p.addColumnEntry(`insert::${table}::(.*)`)
  } else {
    for (const column of columns) p.addColumnEntry(`insert::${table}::${column}`)
  }
  const ast: InsertAst = {
    type: 'insert',
    table: [{ db: name.db, table, as: null }],
    columns,
    values: { type: 'values', values: rows },
    partition: null,
    prefix,
    on_duplicate_update: null,
  }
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

// Parses one whole INSERT statement. The token stream is read to the end, so a scan failure
// after the parser reached the end still declines, as in parseSelectWithoutFrom.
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
