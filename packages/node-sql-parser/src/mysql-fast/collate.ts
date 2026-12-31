import type { CollateNode, NoMatch } from './ast'
import type { ParseContext } from './context'
import { CODE_IS_WORD, C_COLLATE, C_DOT, C_DQ, C_EOF, C_FAIL, C_LP, C_NUM, C_QIDENT, C_STR, C_VAR } from './codes'

// The COLLATE suffix after a string literal, column reference or LIKE pattern. Peggy's collate_expr
// is `COLLATE [=] ident`. This takes only `COLLATE name`, where name is a bare word that is not a
// reserved word (Peggy rejects `binary`, `select` and `key` there). It declines `COLLATE =`, a
// quoted, dotted or numeric name, and a missing name. A second COLLATE declines as well unless
// `allowChain` is set: `column_ref` and the string literals carry their own `ce` part, so a
// second COLLATE (the jsonb_expr one) is legal there and the caller attaches it. Returns null
// when there is no COLLATE, the node when there is one, and NO_MATCH when the form declines.
//
// v2 port: this runs after nearly every primary and operand tail (the hottest bridge site per the
// port-ef notes), so the head test is one code compare and the name/after payload reads happen only
// on a COLLATE hit. Decline targets keep the old fail(...) token: an existing ordinal at
// failAt(ordinal), the `name ?? token` case by testing the EOF/fail code first.
export function parseCollateSuffix(p: ParseContext, allowChain = false): CollateNode | null | NoMatch {
  const collateIndex = p.index
  if (p.code() !== C_COLLATE) return null
  const stream = p.stream
  const nameIndex = collateIndex + 1
  const nameCode = stream.codeAt(nameIndex)
  if (CODE_IS_WORD[nameCode] !== 1 || stream.isReservedAt(nameIndex)) {
    // The old fail target was `name ?? token`: a real ordinal (any kind) declines at the name, a
    // missing one (EOF or scan failure) at the COLLATE token.
    return p.failAt('collate', nameCode === C_EOF || nameCode === C_FAIL ? collateIndex : nameIndex)
  }
  const afterIndex = collateIndex + 2
  const afterCode = stream.codeAt(afterIndex)
  if (afterCode !== C_EOF && afterCode !== C_FAIL) {
    if (afterCode === C_COLLATE && !allowChain) return p.failAt('collate', afterIndex)
    if (afterCode === C_STR || afterCode === C_DQ || afterCode === C_QIDENT || afterCode === C_NUM ||
      afterCode === C_VAR || afterCode === C_DOT || afterCode === C_LP) {
      return p.failAt('collate', afterIndex)
    }
  }
  p.index += 2
  return { type: 'collate', keyword: 'collate', collate: { name: stream.textAt(nameIndex), symbol: null } }
}
