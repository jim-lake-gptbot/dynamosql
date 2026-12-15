// Fast path for the MySQL parser. It handles a small subset of statements and
// returns the same AST the Peggy grammar returns. Anything else returns
// UNSUPPORTED and the Peggy grammar parses the input.
//
// Contract:
// - tryFast(input, parseOptions, diag) returns the AST or UNSUPPORTED. It does
//   not throw for input it does not understand. Any exception is a bug.
// - parseOptions must be undefined or exactly { includeLocations: false }.
//   Any other value declines.
// - diag, when given, receives { reason, pos, token } for the first decline.
//   The release path passes undefined.
// - The default export wrapMysql(peggyParse) keeps the public parse signature.

import { parseSelectWithoutFrom, parseDropTable, parseInsertTable } from './mysql-fast/parser'
import type { DropParse, InsertParse } from './mysql-fast/parser'
import type { GroupByNode, LimitNode, OrderByItem } from './mysql-fast/parser'
import type { Expr, ColumnNode, FromNode, SelectDecline, SelectDistinct, SelectParse } from './mysql-fast/parser'

export const UNSUPPORTED: unique symbol = Symbol('mysql-fast:unsupported')
export type Unsupported = typeof UNSUPPORTED

// Peggy's parse entry point as the wrapper sees it. Typed once here, at the boundary.
export interface PeggyParser {
  parse(input: string, parseOptions?: unknown): unknown
}

export interface Diag {
  reason?: string
  pos?: number | null
  token?: string | null
}

export interface ParseOptionsLike {
  includeLocations?: boolean
}

export interface SelectResult {
  tableList: string[]
  columnList: string[]
  ast: {
    with: null
    type: 'select'
    options: null
    distinct: SelectDistinct
    columns: ColumnNode[]
    into: { position: null }
    from: FromNode[] | null
    where: Expr | null
    groupby: GroupByNode | null
    having: Expr | null
    orderby: OrderByItem[] | null
    limit: LimitNode | null
    locking_read: null
    window: null
    collate: null
  }
}

export interface DropResult {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'drop'
    keyword: 'table'
    prefix: 'if exists' | null
    name: FromNode[]
    temporary: 'temporary' | undefined
    suffix: [{ type: 'origin', value: 'restrict' | 'cascade' }] | undefined
  }
}

export interface InsertResult {
  tableList: string[]
  columnList: string[]
  ast: InsertParse['ast']
}

export type { Expr, SelectParse }

function isDefaultOptions(parseOptions: unknown): boolean {
  if (parseOptions == null) return true
  const keys = Object.keys(parseOptions)
  const options = parseOptions as ParseOptionsLike
  return keys.length === 1 && keys[0] === 'includeLocations' && options.includeLocations === false
}

// O(1) statement-kind check. Reads at most the leading whitespace and the first keyword, with
// no allocation and no whole-input work. Returns 'SELECT', 'DROP' or 'INSERT' when the input
// starts with that keyword followed by whitespace, '(' (SELECT only), or the end of input.
// Otherwise null.
type LeadKeyword = 'SELECT' | 'DROP' | 'INSERT'

function leadingKeyword(input: string): LeadKeyword | null {
  let pos = 0
  while (pos < input.length && SPACE_CODES.has(input.charCodeAt(pos))) pos += 1
  const kind: LeadKeyword | null = matchesKeyword(input, pos, 'SELECT') ? 'SELECT'
    : matchesKeyword(input, pos, 'DROP') ? 'DROP'
    : matchesKeyword(input, pos, 'INSERT') ? 'INSERT'
    : null
  if (kind === null) return null
  const after = pos + kind.length
  if (after === input.length) return kind
  const next = input.charCodeAt(after)
  if (SPACE_CODES.has(next)) return kind
  return kind === 'SELECT' && next === 0x28 ? kind : null // '('
}

// Case-insensitive match of an uppercase ASCII word at pos, without building a substring.
function matchesKeyword(input: string, pos: number, word: LeadKeyword): boolean {
  if (input.length - pos < word.length) return false
  for (let index = 0; index < word.length; index += 1) {
    const code = input.charCodeAt(pos + index) & 0xdf
    if (code !== word.charCodeAt(index)) return false
  }
  return true
}

// Declines with the reason the scanner and parser would report for this input.
const SPACE_CODES: ReadonlySet<number> = new Set([0x20, 0x09, 0x0a, 0x0d])

// Records the first decline in diag. Later declines do not overwrite it.
function declineWith(diag: Diag | undefined, reason: string, pos: number | null, token: string | null): Unsupported {
  if (diag && !diag.reason) {
    diag.reason = reason
    diag.pos = pos
    diag.token = token
  }
  return UNSUPPORTED
}

export function tryFast(input: unknown, parseOptions?: unknown, diag?: Diag): SelectResult | DropResult | InsertResult | Unsupported {
  if (typeof input !== 'string') return declineWith(diag, 'not-string', null, null)
  if (!isDefaultOptions(parseOptions)) return declineWith(diag, 'options', null, null)
  const lead = leadingKeyword(input)
  if (lead === 'DROP') return tryDrop(input, diag)
  if (lead === 'INSERT') return tryInsert(input, diag)
  if (lead !== 'SELECT') return declineWith(diag, 'not-select', null, null)
  const parsed: SelectParse | SelectDecline = parseSelectWithoutFrom(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return {
    tableList  : parsed.tableList,
    columnList : parsed.columnList,
    ast        : {
      with         : null,
      type         : 'select',
      options      : null,
      distinct     : parsed.distinct,
      columns      : parsed.columns,
      into         : { position: null },
      from         : parsed.from,
      where        : parsed.where,
      groupby      : parsed.groupby,
      having       : parsed.having,
      orderby      : parsed.orderby,
      limit        : parsed.limit,
      locking_read : null,
      window       : null,
      collate      : null,
    },
  }
}

// DROP TABLE. Peggy returns the statement node itself. Its temporary and suffix keys are always
// present, holding undefined when the clause is absent.
function tryDrop(input: string, diag?: Diag): DropResult | Unsupported {
  const parsed: DropParse | SelectDecline = parseDropTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return {
    tableList  : parsed.tableList,
    columnList : parsed.columnList,
    ast        : {
      type      : 'drop',
      keyword   : 'table',
      prefix    : parsed.prefix,
      name      : parsed.name,
      temporary : parsed.temporary === 'temporary' ? 'temporary' : undefined,
      suffix    : parsed.suffix === null ? undefined : [{ type: 'origin', value: parsed.suffix }],
    },
  }
}

// INSERT ... VALUES. Peggy returns the statement node with the table, columns, values, partition,
// prefix and on_duplicate_update keys, in that order. Declines are handled in insert.ts.
function tryInsert(input: string, diag?: Diag): InsertResult | Unsupported {
  const parsed: InsertParse | SelectDecline = parseInsertTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

export default function wrapMysql(peggyParse: PeggyParser['parse']): PeggyParser['parse'] {
  return function parse(input: string, parseOptions?: unknown): unknown {
    const result = tryFast(input, parseOptions)
    if (result === UNSUPPORTED) return peggyParse(input, parseOptions)
    return result
  }
}
