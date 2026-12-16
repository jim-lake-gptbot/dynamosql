import { NO_MATCH } from './ast'
import type { NoMatch, OrderByItem } from './ast'
import type { ParseContext } from './context'
import { isWord, isOp } from './tokens'

// ORDER BY items: expr [ASC | DESC], comma-separated. Returns null when the clause is absent.
// The caller has not consumed ORDER BY yet. Shared by SELECT, UPDATE, DELETE and OVER (...).
export function parseOrderByClause(p: ParseContext): OrderByItem[] | null | NoMatch {
  if (!isWord(p.current(), 'ORDER') || !isWord(p.peekAt(1), 'BY')) return null
  p.index += 2
  const orderby: OrderByItem[] = []
  for (;;) {
    const expr = p.parseExpr()
    if (expr === NO_MATCH) return NO_MATCH
    let direction: 'ASC' | 'DESC' | null = null
    const keyword = p.current()
    if (isWord(keyword, 'ASC') || isWord(keyword, 'DESC')) {
      direction = keyword.upper as 'ASC' | 'DESC'
      p.index += 1
    }
    orderby.push({ expr, type: direction })
    if (!isOp(p.current(), ',')) break
    p.index += 1
  }
  return orderby
}
