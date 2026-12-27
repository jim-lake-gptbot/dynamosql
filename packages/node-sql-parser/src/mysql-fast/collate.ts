import type { CollateNode, NoMatch } from './ast'
import type { ParseContext } from './context'
import { isWord, isOp } from './tokens'
import RESERVED_WORDS from './reserved-words'

// The COLLATE suffix after a string literal, column reference or LIKE pattern. Peggy's collate_expr
// is `COLLATE [=] ident`. This takes only `COLLATE name`, where name is a bare word that is not a
// reserved word (Peggy rejects `binary`, `select` and `key` there). It declines `COLLATE =`, a
// quoted, dotted or numeric name, and a missing name. A second COLLATE declines as well unless
// `allowChain` is set: `column_ref` and the string literals carry their own `ce` part, so a
// second COLLATE (the jsonb_expr one) is legal there and the caller attaches it. Returns null
// when there is no COLLATE, the node when there is one, and NO_MATCH when the form declines.
export function parseCollateSuffix(p: ParseContext, allowChain = false): CollateNode | null | NoMatch {
  const token = p.current()
  if (!isWord(token, 'COLLATE')) return null
  const name = p.peekAt(1)
  if (!name || name.kind !== 'word' || RESERVED_WORDS.has(name.upper)) return p.fail('collate', name ?? token)
  const after = p.peekAt(2)
  if (after && isWord(after, 'COLLATE') && !allowChain) return p.fail('collate', after)
  if (after && (after.kind === 'string' || after.kind === 'dq' || after.kind === 'qident' || after.kind === 'number' ||
    after.kind === 'var' || isOp(after, '.') || isOp(after, '('))) {
    return p.fail('collate', after)
  }
  p.index += 2
  return { type: 'collate', keyword: 'collate', collate: { name: name.text, symbol: null } }
}

