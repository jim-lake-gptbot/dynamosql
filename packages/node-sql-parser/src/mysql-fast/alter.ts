import { NO_MATCH } from './ast'
import type { ExprResult, NoMatch } from './ast'
import { ParseContext } from './context'
import { parseExpression } from './expressions'
import { parseColumn } from './create-table'
import type { CreateNode } from './create-table'
import { identAt, parseTableName } from './insert'
import { TokenStream, isOp, isWord } from './tokens'
import type { DeclineInfo } from './scanner'

// ALTER TABLE, OPTIMIZE TABLE and DESC/DESCRIBE for the subset:
//   ALTER TABLE tbl item [, item]*                          (end of input)
//     item = ADD [COLUMN] column_definition [FIRST | AFTER col]
//          | DROP COLUMN col
//   OPTIMIZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl [, tbl]*  (end of input)
//   DESC | DESCRIBE tbl [col]                                  (end of input)
// The column definition is the one CREATE TABLE uses. Every other ALTER action, and a qualified
// name, a double-quoted or escaped string, a reserved word as a column, and a trailing `;`, decline.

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
  if (!isWord(p.current(), 'ALTER')) return p.fail('not-alter', p.current())
  p.index += 1
  if (!isWord(p.current(), 'TABLE')) return p.fail('alter-kind', p.current())
  p.index += 1
  const name = parseTableName(p)
  if (name === NO_MATCH) return NO_MATCH
  const expr: CreateNode[] = []
  for (;;) {
    const item = parseAlterItem(p)
    if (item === NO_MATCH) return NO_MATCH
    expr.push(item)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return {
    tableList: [`alter::${name.db}::${name.table}`],
    columnList: [...p.columnList],
    ast: { type: 'alter', keyword: 'table', table: [name], expr },
  }
}

function parseAlterItem(p: ParseContext): CreateNode | NoMatch {
  const token = p.current()
  if (isWord(token, 'ADD')) {
    p.index += 1
    return parseAddItem(p)
  }
  if (isWord(token, 'DROP')) {
    p.index += 1
    return parseDropItem(p)
  }
  return p.fail('alter-action', token)
}

// ADD [COLUMN] col type [options] [FIRST | AFTER col]. Column entries come from parseColumn. The
// AFTER column is recorded after them, and the COLUMN keyword last, as Peggy orders them.
function parseAddItem(p: ParseContext): CreateNode | NoMatch {
  let keywordText: string | null = null
  const kwToken = p.current()
  if (isWord(kwToken, 'COLUMN')) {
    keywordText = kwToken.text
    p.index += 1
  }
  const cd = parseColumn(p, true)
  if (cd === NO_MATCH) return NO_MATCH
  const { column, definition, resource, ...opts } = cd
  let suffix: CreateNode | null = null
  const token = p.current()
  const word = token?.kind === 'word' ? token.text : null
  if (isWord(token, 'FIRST')) {
    suffix = { keyword: word }
    p.index += 1
  } else if (isWord(token, 'AFTER')) {
    p.index += 1
    const name = identAt(p, p.current())
    if (name === NO_MATCH) return NO_MATCH
    if (isOp(p.peekAt(1), '.')) return p.fail('alter-after-qualified', p.peekAt(1))
    p.index += 1
    p.addColumnEntry(`select::null::${name}`)
    suffix = {
      keyword: word,
      expr: { type: 'column_ref', table: null, column: name, collate: null },
    }
  }
  if (keywordText !== null) p.addColumnEntry(`select::null::${keywordText}`)
  const action: CreateNode = { action: 'add', column, definition, resource, ...opts }
  if (keywordText !== null) action.keyword = 'COLUMN'
  action.suffix = suffix
  action.type = 'alter'
  return action
}

// DROP COLUMN col. The bare DROP name form declines, because Peggy's rule for it differs.
function parseDropItem(p: ParseContext): CreateNode | NoMatch {
  const kwToken = p.current()
  if (!isWord(kwToken, 'COLUMN')) return p.fail('alter-drop', kwToken)
  p.index += 1
  const name = identAt(p, p.current())
  if (name === NO_MATCH) return NO_MATCH
  if (isOp(p.peekAt(1), '.')) return p.fail('alter-drop-qualified', p.peekAt(1))
  p.index += 1
  p.addColumnEntry(`select::null::${name}`)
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
  if (!isWord(p.current(), 'OPTIMIZE')) return p.fail('not-optimize', p.current())
  p.index += 1
  let modifier: OptimizeParse['ast']['modifier'] = null
  const modToken = p.current()
  if (isWord(modToken, 'NO_WRITE_TO_BINLOG')) {
    modifier = 'no_write_to_binlog'
    p.index += 1
  } else if (isWord(modToken, 'LOCAL')) {
    modifier = 'local'
    p.index += 1
  }
  if (!isWord(p.current(), 'TABLE')) return p.fail('optimize-kind', p.current())
  p.index += 1
  const tables: Array<{ db: string | null, table: string }> = []
  for (;;) {
    const name = parseTableName(p)
    if (name === NO_MATCH) return NO_MATCH
    tables.push(name)
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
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
  const verb = p.current()
  if (!isWord(verb, 'DESC') && !isWord(verb, 'DESCRIBE')) return p.fail('not-desc', verb)
  p.index += 1
  const first = identAt(p, p.current())
  if (first === NO_MATCH) return NO_MATCH
  p.index += 1
  let table = first
  if (isOp(p.current(), '.')) {
    p.index += 1
    const second = identAt(p, p.current())
    if (second === NO_MATCH) return NO_MATCH
    p.index += 1
    table = `${first}.${second}`
  }
  let column: DescParse['ast']['column'] = null
  const token = p.current()
  if (token !== undefined) {
    if (token.kind === 'string' && token.text.startsWith("'")) {
      const value = token.text.slice(1, -1)
      if (value.includes('\\') || value.includes("'")) return p.fail('desc-string', token)
      p.index += 1
      column = { type: 'single_quote_string', value }
    } else {
      if (token?.kind === 'word' && DESC_LITERAL_WORDS.has(token.upper)) return p.fail('desc-literal', token)
      const name = identAt(p, token)
      if (name === NO_MATCH) return NO_MATCH
      if (isOp(p.peekAt(1), '.')) return p.fail('desc-column-qualified', p.peekAt(1))
      p.index += 1
      p.addColumnEntry(`select::null::${name}`)
      column = { type: 'column_ref', table: null, column: name, collate: null }
    }
  }
  if (!p.atEnd()) return p.fail('trailing-token', p.current())
  return { tableList: [], columnList: [...p.columnList], ast: { type: 'desc', table, column } }
}

function runStatement<T>(
  input: string,
  parse: (p: ParseContext) => T | NoMatch,
): T | { decline: DeclineInfo | null } {
  const stream = new TokenStream(input)
  const parser = new AlterParser(stream)
  const result = parse(parser)
  if (result === NO_MATCH) return { decline: parser.decline ?? stream.failed }
  if (stream.at(Number.MAX_SAFE_INTEGER) === undefined && stream.failed) {
    return { decline: stream.failed }
  }
  return result
}

export function parseAlterTable(input: string): AlterTableParse | { decline: DeclineInfo | null } {
  return runStatement(input, parseAlterStatement)
}

export function parseOptimizeTable(input: string): OptimizeParse | { decline: DeclineInfo | null } {
  return runStatement(input, parseOptimizeStatement)
}

export function parseDescTable(input: string): DescParse | { decline: DeclineInfo | null } {
  return runStatement(input, parseDescStatement)
}
