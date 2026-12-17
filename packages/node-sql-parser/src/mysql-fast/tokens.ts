import { lexToken, lexError, LEX_END, LEX_FAIL } from './scanner'
import type { DeclineInfo, Token, WordToken, OperatorToken } from './scanner'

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
export class TokenStream {
  private readonly input: string
  private readonly buffer: Token[] = []
  private scanPos = 0
  private done = false
  failed: DeclineInfo | null = null

  constructor(input: string) {
    this.input = input
  }

  at(index: number): Token | undefined {
    if (index < this.buffer.length) return this.buffer[index]
    while (this.buffer.length <= index && !this.done) {
      const next = lexToken(this.input, this.scanPos, this.buffer[this.buffer.length - 1])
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
}
