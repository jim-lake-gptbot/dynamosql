import type { NoMatch } from './ast'
import { ParseContext } from './context'
import { CODE_IS_WORD, C_COMMA, C_LP, C_PARTITION, C_QIDENT, C_RP } from './codes'

// `PARTITION (name [, name]...)` after a table name, or null when the clause is absent. A name is a
// bare word or a quoted identifier. Anything else in the list declines.
//
// Shared by the SELECT FROM table reference (select.ts parseTableRef) and the INSERT/REPLACE
// `insert_partition` clause, which Peggy defines as exactly `table_partition`. The names are kept
// as written; a backtick name keeps its doubled backticks, matching the grammar's
// `backticks_quoted_ident_value`. Reserved-word and digit-initial names decline here even though
// the grammar's `table_ident_without_dq` accepts them; the decline falls back to Peggy.
//
// v2 stream reads (port-ddl, patterns per bench-results/port-ef): PARTITION carries a dedicated
// code, so a C_WORD / C_EOF / C_FAIL ordinal can never match — the old word-kind check is implied.
export function parsePartitionList(p: ParseContext): string[] | null | NoMatch {
  if (p.code() !== C_PARTITION) return null
  if (p.peekCode(1) !== C_LP) return p.failAt('partition-syntax', p.index + 1)
  p.index += 2
  const names: string[] = []
  for (;;) {
    const code = p.code()
    if (CODE_IS_WORD[code] === 1 && !p.stream.isReservedAt(p.index)) names.push(p.stream.textAt(p.index))
    else if (code === C_QIDENT) names.push(p.stream.valueAt(p.index))
    else return p.failAt('partition-name', p.index)
    p.index += 1
    if (p.code() === C_RP) {
      p.index += 1
      return names
    }
    if (p.code() !== C_COMMA) return p.failAt('partition-name', p.index)
    p.index += 1
  }
}
