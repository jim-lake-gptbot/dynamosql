import { lexToken, lexError, LEX_END, LEX_FAIL } from './scanner'
import type { DeclineInfo, SplitSlot, Token, WordToken, OperatorToken } from './scanner'
import { readOptimizerHints } from './hints'
import type { OptimizerHintItem } from './hints'

export function isWord(token: Token | undefined, upper: string): token is WordToken {
  if (!token) return false
  return token.kind === 'word' && token.upper === upper
}

export function isOp(token: Token | undefined, text: string): token is OperatorToken {
  if (!token) return false
  return token.kind === 'op' && token.text === text
}

// Lazy token source. A token is read from the input only when the parser asks for it, and
// it is kept in `buffer` so repeated lookahead does not rescan it. `at(i)` returns the token
// with index i, or undefined at the end of input or after a scan failure. A scan failure is
// recorded in `failed`, and the parser then declines with that reason.
// `mode` lets one statement family exempt a split DIV/MOD word at a position its grammar owns:
//   'alter-table': the action keyword MODIFY right after `ALTER TABLE name` or `ALTER TABLE db.name`.
//   'set-name': the variable name right after `SET <scope>`.
// Every other position keeps the normal split.
export type StreamMode = 'alter-table' | 'set-name' | null

const SET_SCOPES: ReadonlySet<string> = new Set(['GLOBAL', 'SESSION', 'LOCAL', 'PERSIST', 'PERSIST_ONLY'])

function isNameToken(token: Token | undefined): boolean {
  return token?.kind === 'word' || token?.kind === 'qident'
}

export class TokenStream {
  private readonly input: string
  private readonly mode: StreamMode
  private readonly buffer: Token[] = []
  private scanPos = 0
  private done = false
  failed: DeclineInfo | null = null

  constructor(input: string, mode: StreamMode = null) {
    this.input = input
    this.mode = mode
  }

  // The split exemption for the token that is about to be read at index buffer.length.
  private slotForNext(): SplitSlot {
    const b = this.buffer
    const n = b.length
    if (this.mode === 'alter-table') {
      if (!isWord(b[0], 'ALTER') || !isWord(b[1], 'TABLE')) return 'none'
      if (n === 3 && isNameToken(b[2])) return 'modify'
      if (n === 5 && isNameToken(b[2]) && isOp(b[3], '.') && isNameToken(b[4])) return 'modify'
      return 'none'
    }
    if (this.mode === 'set-name') {
      const scope = b[1]
      if (n === 2 && isWord(b[0], 'SET') && scope?.kind === 'word' && SET_SCOPES.has(scope.upper)) return 'name'
    }
    return 'none'
  }

  at(index: number): Token | undefined {
    if (index < this.buffer.length) return this.buffer[index]
    while (this.buffer.length <= index && !this.done) {
      const next = lexToken(this.input, this.scanPos, this.buffer[this.buffer.length - 1], this.slotForNext())
      if (next === LEX_END) {
        this.done = true
      } else if (next === LEX_FAIL) {
        this.done = true
        this.failed = { reason: `scan:${lexError.reason}`, pos: lexError.pos, token: lexError.token }
      } else {
        this.buffer.push(next)
        this.scanPos = next.end
      }
    }
    return this.buffer[index]
  }

  // Optimizer hints of the verb token at `index` (SELECT, INSERT, REPLACE, UPDATE or DELETE), or null.
  // The hint window is the first non-whitespace position after the verb. When the token after the verb
  // is already buffered, it is not a comment (the lexer fails on every comment), so there is no hint.
  // Otherwise the lexer either has not reached that position or stopped there on the comment. A valid
  // hint comment is then consumed and scanning resumes after it. Unhinted SQL allocates nothing here.
  readHints(index: number): OptimizerHintItem[] | null {
    if (index !== this.buffer.length - 1) return null
    if (this.done && this.failed === null) return null
    const verb = this.buffer[index]
    const hinted = readOptimizerHints(this.input, verb.end)
    if (hinted === null) return null
    if (this.failed !== null) {
      if (this.failed.pos !== hinted.start) return null
      this.failed = null
      this.done = false
    }
    this.scanPos = skipCommentsAfterHint(this.input, hinted.end)
    return hinted.hints
  }
}

// Peggy's `__` after the hint slot skips any further block comments, including a second `/*+`, which
// is then an ordinary comment. They are skipped here too, so the hinted statement stays on the fast
// path. A version comment `/*!` or an unterminated comment stays in place, and the lexer declines it
// as before. This runs only after a consumed hint, so unhinted SQL never reaches it.
function skipCommentsAfterHint(input: string, from: number): number {
  let pos = from
  for (;;) {
    let i = pos
    while (i < input.length && isSpaceCode(input.charCodeAt(i))) i += 1
    if (input.charCodeAt(i) !== 0x2f || input.charCodeAt(i + 1) !== 0x2a || input.charCodeAt(i + 2) === 0x21) return pos
    const close = input.indexOf('*/', i + 2)
    if (close < 0) return pos
    pos = close + 2
  }
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}
