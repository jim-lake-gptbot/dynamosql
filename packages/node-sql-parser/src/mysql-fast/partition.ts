import type { NoMatch } from './ast'
import { ParseContext } from './context'
import { isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'

// `PARTITION (name [, name]...)` after a table name, or null when the clause is absent. A name is a
// bare word or a quoted identifier. Anything else in the list declines.
//
// Shared by the SELECT FROM table reference (select.ts parseTableRef) and the INSERT/REPLACE
// `insert_partition` clause, which Peggy defines as exactly `table_partition`. The names are kept
// as written; a backtick name keeps its doubled backticks, matching the grammar's
// `backticks_quoted_ident_value`. Reserved-word and digit-initial names decline here even though
// the grammar's `table_ident_without_dq` accepts them; the decline falls back to Peggy.
export function parsePartitionList(p: ParseContext): string[] | null | NoMatch {
  if (!isWord(p.current(), 'PARTITION')) return null
  if (!isOp(p.peekAt(1), '(')) return p.fail('partition-syntax', p.peekAt(1) ?? null)
  p.index += 2
  const names: string[] = []
  for (;;) {
    const token = p.current()
    if (token?.kind === 'word' && !RESERVED_WORDS.has(token.upper)) names.push(token.text)
    else if (token?.kind === 'qident') names.push(token.value)
    else return p.fail('partition-name', token ?? null)
    p.index += 1
    if (isOp(p.current(), ')')) {
      p.index += 1
      return names
    }
    if (!isOp(p.current(), ',')) return p.fail('partition-name', p.current() ?? null)
    p.index += 1
  }
}
