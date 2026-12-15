import type { ColumnListEntry, ExprResult, NoMatch } from './ast'
import { NO_MATCH } from './ast'
import type { DeclineInfo, Token } from './scanner'
import type { TokenStream } from './tokens'

// Per-call parser state, shared by the grammar modules. One instance is created for each
// parse call, so no state is shared between calls. The grammar functions take this object
// as their first argument. The recursive entry point parseExpr is implemented by the
// subclass in select.ts, which keeps the grammar modules free of import cycles.
export abstract class ParseContext {
  readonly stream: TokenStream
  index: number
  readonly columnList: ColumnListEntry[]
  decline: DeclineInfo | null
  // True only while an ODKU or INSERT ... SET value is parsed. It lets VALUES(col) parse as a
  // function call there. Everywhere else VALUES is a reserved word and declines.
  allowValuesCall: boolean

  constructor(stream: TokenStream) {
    this.stream = stream
    this.index = 0
    this.columnList = []
    this.decline = null
    this.allowValuesCall = false
  }

  abstract parseExpr(): ExprResult

  tokenAt(index: number): Token | undefined {
    return this.stream.at(index)
  }

  current(): Token | undefined {
    return this.tokenAt(this.index)
  }

  peekAt(offset: number): Token | undefined {
    return this.tokenAt(this.index + offset)
  }

  // Records the first decline. Later declines keep the first reason.
  fail(reason: string, token: Token | undefined | null): NoMatch {
    if (!this.decline) {
      this.decline = {
        reason,
        pos   : token ? token.pos : null,
        token : token ? token.text : null,
      }
    }
    return NO_MATCH
  }

  atEnd(): boolean {
    return this.tokenAt(this.index) === undefined
  }

  // columnList behaves as a set: a repeated entry is kept once, at its first position.
  addColumnEntry(entry: string): void {
    if (!this.columnList.includes(entry)) this.columnList.push(entry)
  }
}
