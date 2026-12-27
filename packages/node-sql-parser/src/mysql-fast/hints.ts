// Optimizer hints (`/*+ ... */`) right after a hintable opening keyword. The fast readers call this
// at the verb position only. The body is decoded by the shared reader in src/optimizer-hints.js, the
// same code the Peggy grammar inlines, so both parsers accept the same comments and produce the same
// hints. Every other comment — a version comment (declined by the scanner), an unterminated block
// comment (declined), and `/*+` outside a hint slot or with no decodable body — is an ordinary
// comment: the lexer skips it like whitespace, and the grammar keeps it nowhere, as this path does.
// TokenStream.readHints consumes an eligible comment, so the lexer itself has no hint check.

import type { Token } from './scanner'
import { readHintBody } from '../optimizer-hints.js'
import type { OptimizerHintItem } from '../optimizer-hints'

export type { OptimizerHintItem }

function isHintSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

// Reads the hint comment after a verb that ends at `pos`, after optional [ \t\n\r] only. Returns the
// hints with the comment's start and end, or null when there is no `/*+`, no closing `*/`, or no valid
// first hint. A null result leaves the comment to the ordinary comment path, so the caller adds no field
// and reports no error. Nothing is allocated unless the comment is a hint.
export function readOptimizerHints(input: string, pos: number): { hints: OptimizerHintItem[], start: number, end: number } | null {
  let i = pos
  while (isHintSpace(input.charCodeAt(i))) i += 1
  if (input.charCodeAt(i) !== 0x2f || input.charCodeAt(i + 1) !== 0x2a || input.charCodeAt(i + 2) !== 0x2b) return null
  const close = input.indexOf('*/', i + 3)
  if (close < 0) return null
  const hints = readHintBody(input, i + 3, close)
  return hints === null ? null : { hints, start: i, end: close + 2 }
}

// True for a SELECT, INSERT, REPLACE, UPDATE or DELETE word token, the verbs that open a hint window.
export function isHintVerbToken(token: Token | undefined): boolean {
  if (token?.kind !== 'word') return false
  const upper = token.upper
  return upper === 'SELECT' || upper === 'INSERT' || upper === 'REPLACE' || upper === 'UPDATE' || upper === 'DELETE'
}
