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

import { parseSelectWithoutFrom } from './mysql-fast/parser'
import type { GroupByNode, LimitNode, OrderByItem } from './mysql-fast/parser'
import type { Expr, ColumnNode, FromNode, SelectDecline, SelectParse } from './mysql-fast/parser'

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
    distinct: null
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

export type { Expr, SelectParse }

function isDefaultOptions(parseOptions: unknown): boolean {
  if (parseOptions == null) return true
  const keys = Object.keys(parseOptions)
  const options = parseOptions as ParseOptionsLike
  return keys.length === 1 && keys[0] === 'includeLocations' && options.includeLocations === false
}

// Records the first decline in diag. Later declines do not overwrite it.
// O(1) statement-kind check. Reads at most the leading whitespace and six characters,
// with no allocation and no whole-input work. Accepts only a leading SELECT keyword
// that is followed by whitespace or the end of input. Anything else declines.
function firstTokenIsSelect(input: string): boolean {
  let pos = 0
  while (pos < input.length && SPACE_CODES.has(input.charCodeAt(pos))) pos += 1
  if (input.length - pos < 6) return false
  // Case-insensitive match of S E L E C T without building a substring.
  const word = 'SELECT'
  for (let index = 0; index < 6; index += 1) {
    const code = input.charCodeAt(pos + index) & 0xdf
    if (code !== word.charCodeAt(index)) return false
  }
  const after = pos + 6
  if (after === input.length) return true
  const next = input.charCodeAt(after)
  return SPACE_CODES.has(next) || next === 0x28 // '('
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

export function tryFast(input: unknown, parseOptions?: unknown, diag?: Diag): SelectResult | Unsupported {
  if (typeof input !== 'string') return declineWith(diag, 'not-string', null, null)
  if (!isDefaultOptions(parseOptions)) return declineWith(diag, 'options', null, null)
  if (!firstTokenIsSelect(input)) return declineWith(diag, 'not-select', null, null)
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
      distinct     : null,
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

export default function wrapMysql(peggyParse: PeggyParser['parse']): PeggyParser['parse'] {
  return function parse(input: string, parseOptions?: unknown): unknown {
    const result = tryFast(input, parseOptions)
    if (result === UNSUPPORTED) return peggyParse(input, parseOptions)
    return result
  }
}
