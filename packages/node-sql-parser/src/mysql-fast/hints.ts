// Optimizer hints (`/*+ ... */`) right after a hintable opening keyword. The fast readers call this
// at the verb position only. It mirrors Peggy's optimizer_hint_slot and parseOptimizerHints, so both
// parsers accept the same comments and produce the same { name, args } items. The lexer fails on every
// other comment as before (the fast path declines it). TokenStream.readHints consumes an eligible
// comment, so the lexer itself has no hint check.

import type { Token } from './scanner'

export interface OptimizerHintItem {
  name: string
  args: string
}

function isHintSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function isNameStart(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f
}

function isNamePart(code: number): boolean {
  return isNameStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x24
}

// Reads the hint comment after a verb that ends at `pos`, after optional [ \t\n\r] only. Returns the
// items with the comment's start and end, or null when there is no `/*+`, no closing `*/`, or a body
// that is not a valid hint list. A null result leaves the comment to the ordinary comment path, so the
// caller adds no field and reports no error. Nothing is allocated unless the comment is a hint.
export function readOptimizerHints(input: string, pos: number): { hints: OptimizerHintItem[], start: number, end: number } | null {
  let i = pos
  while (isHintSpace(input.charCodeAt(i))) i += 1
  if (input.charCodeAt(i) !== 0x2f || input.charCodeAt(i + 1) !== 0x2a || input.charCodeAt(i + 2) !== 0x2b) return null
  const close = input.indexOf('*/', i + 3)
  if (close < 0) return null
  const hints = decodeHints(input, i + 3, close)
  return hints === null ? null : { hints, start: i, end: close + 2 }
}

// Splits input[start, end) into NAME(args) items. Same rules as Peggy's parseOptimizerHints.
function decodeHints(input: string, start: number, end: number): OptimizerHintItem[] | null {
  const hints: OptimizerHintItem[] = []
  let i = start
  for (;;) {
    while (i < end && isHintSpace(input.charCodeAt(i))) i += 1
    if (i >= end) break
    if (!isNameStart(input.charCodeAt(i))) return null
    const nameStart = i
    while (i < end && isNamePart(input.charCodeAt(i))) i += 1
    const name = input.slice(nameStart, i)
    while (i < end && isHintSpace(input.charCodeAt(i))) i += 1
    if (input.charCodeAt(i) !== 0x28) return null // '('
    i += 1
    const argsStart = i
    let depth = 1
    let quote = 0
    for (; i < end && depth > 0; i += 1) {
      const c = input.charCodeAt(i)
      if (quote !== 0) {
        if (c === 0x5c && quote !== 0x60) i += 1 // a backslash escapes the next character in '...' and "..."
        else if (c === quote) quote = 0
      } else if (c === 0x27 || c === 0x22 || c === 0x60) {
        quote = c
      } else if (c === 0x28) {
        depth += 1
      } else if (c === 0x29) {
        depth -= 1
      }
    }
    if (depth !== 0 || quote !== 0) return null
    hints.push({ name: name.toUpperCase(), args: input.slice(argsStart, i - 1) })
  }
  return hints.length > 0 ? hints : null
}

// Returns node with optimizer_hints placed directly after its `type` key, as Peggy orders the
// key for INSERT, REPLACE, UPDATE and DELETE. Only called when there are hints.
export function withHintsAfterType<T extends { type: string }>(node: T, hints: OptimizerHintItem[]): T {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(node)) {
    out[key] = (node as Record<string, unknown>)[key]
    if (key === 'type') out.optimizer_hints = hints
  }
  return out as T
}

// True for a SELECT, INSERT, REPLACE, UPDATE or DELETE word token, the verbs that open a hint window.
export function isHintVerbToken(token: Token | undefined): boolean {
  if (token?.kind !== 'word') return false
  const upper = token.upper
  return upper === 'SELECT' || upper === 'INSERT' || upper === 'REPLACE' || upper === 'UPDATE' || upper === 'DELETE'
}
