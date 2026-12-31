import { NO_MATCH } from './ast'
import type { NoMatch, OrderByItem } from './ast'
import type { ParseContext } from './context'
import { CODE_UPPER, C_ASC, C_BY, C_COMMA, C_DESC, C_ORDER } from './codes'

// ORDER BY items: expr [ASC | DESC], comma-separated. Returns null when the clause is absent.
// The caller has not consumed ORDER BY yet. Shared by SELECT, UPDATE, DELETE and OVER (...).
// v2 port: ORDER/BY/ASC/DESC/comma all carry dedicated codes, so the direction keyword's `upper`
// payload is the CODE_UPPER fixed spelling (identical to the old token.upper for both).
export function parseOrderByClause(p: ParseContext): OrderByItem[] | null | NoMatch {
  if (p.code() !== C_ORDER || p.peekCode(1) !== C_BY) return null
  p.index += 2
  const orderby: OrderByItem[] = []
  for (;;) {
    const expr = p.parseExpr()
    if (expr === NO_MATCH) return NO_MATCH
    let direction: 'ASC' | 'DESC' | null = null
    const code = p.code()
    if (code === C_ASC || code === C_DESC) {
      direction = CODE_UPPER[code] as 'ASC' | 'DESC'
      p.index += 1
    }
    orderby.push({ expr, type: direction })
    if (p.code() !== C_COMMA) break
    p.index += 1
  }
  return orderby
}
