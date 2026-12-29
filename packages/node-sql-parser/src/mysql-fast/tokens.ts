import { lexToken, lexError, LEX_END, LEX_FAIL } from './scanner'
import type { DeclineInfo, SplitSlot, Token, WordToken, OperatorToken } from './scanner'
import { readOptimizerHints } from './hints'
import type { OptimizerHintItem } from './hints'
import { versionMarkBetween } from '../version-comments.js'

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

// Window bookkeeping for the sliced statement text. The text a stream reads is a slice of the
// expanded input: `stripClientWrapping` drops a leading comment block, and `EXPLAIN` slices the
// child statement. `sliceBase` is that slice's offset in the expanded input, so `versionMarkBetween`
// can be asked in the original coordinates the marks use. `tailPos` records the scan position where
// the most recent stream reached the end of its input (-1: none has). The wrapper uses it to check,
// with the real lexer, whether a removed trailing `;` was a terminator or sat inside a comment.
// One statement family runs one stream over one text, so these two values are enough for a parse.
let sliceBase = 0
let tailPos = -1

// Top-level entry: the statement text starts at offset `base` in the expanded input, and no
// stream has reached the end yet.
export function resetStreamWindow(base: number): void {
  sliceBase = base
  tailPos = -1
}

// The statement text was sliced `pos` characters from the front: shift the window base.
export function noteStreamSlice(pos: number): void {
  sliceBase += pos
  tailPos = -1
}

export function currentStreamBase(): number {
  return sliceBase
}

export function currentTailPos(): number {
  return tailPos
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

  // The hot half of token access: a buffered token is a bounds check plus an array read. The
  // lexing loop moved to atFill so this method stays small enough to inline at the parser's
  // lookahead sites (T4b measurement: the split removed ~13% of select-family self time in
  // at()/current()/tokenAt()). Buffer growth cannot change a token already stored at an index,
  // and neither compactKeepLast nor seekTo keeps stale entries reachable through this fast path:
  // compact shifts every live index, and seekTo truncates the buffer at the caller's index.
  at(index: number): Token | undefined {
    if (index < this.buffer.length) return this.buffer[index]
    return this.atFill(index)
  }

  // Cold half: lex forward until the buffer covers `index` or the scan ends/fails, then report the
  // token at that index (undefined at end of input or after a scan failure).
  private atFill(index: number): Token | undefined {
    while (this.buffer.length <= index && !this.done) {
      const next = lexToken(this.input, this.scanPos, this.buffer[this.buffer.length - 1], this.slotForNext())
      if (next === LEX_END) {
        this.done = true
        tailPos = this.scanPos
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

  // Direct-cursor support for the INSERT VALUES row loop (see insert.ts). The row loop keeps a
  // proven watermark: while a row is scanned, every parser read is at or after the row's `(`
  // token, and lexToken's only use of the buffered `prev` token is the word-split context, for
  // which the kept last token is the true token before the next read. Dropping the earlier
  // entries therefore changes no lex result; it only bounds retention. Returns the number of
  // dropped tokens so the parser shifts its own index by the same amount. Behavior of every
  // other route is untouched — only the VALUES loop calls this.
  compactKeepLast(): number {
    const drop = this.buffer.length - 1
    if (drop > 0) this.buffer.splice(0, drop)
    return drop > 0 ? drop : 0
  }

  // Resume ordinary token reading at the raw position `pos` after the direct cursor consumed
  // text up to it without tokenizing. `index` is the parser's current token index; buffered
  // tokens at or after it fall inside the cursor-consumed span and are discarded. `pos` must
  // be the start of the next token; the kept buffer tail stays the lexer's prev context.
  seekTo(index: number, pos: number): void {
    if (this.buffer.length > index) this.buffer.length = index
    this.scanPos = pos
  }

  // The statement text the cursor scans directly.
  get source(): string { return this.input }

  // Optimizer hints of the verb token at `index` (SELECT, INSERT, REPLACE, UPDATE or DELETE), or null.
  // The hint window is the first non-whitespace position after the verb, and only [ \t\n\r] may sit
  // between, as in Peggy. When the scanner has not reached the comment it is consumed here and
  // scanning resumes after it. When an earlier buffered lookahead already passed it, the scanner
  // skipped the comment as an ordinary comment — the same bytes leave the scan — and only the hint
  // value is reported. Any other comment at the window start (an ordinary comment closing the window,
  // a `/*!`, or a `/*+` with no decodable body) yields null and the ordinary path decides. A
  // blanked version-comment delimiter between the verb and the `/*+` closes the window, as Peggy's
  // versionMarkBetween check does on the expanded text. The token offsets are in the sliced text,
  // while the marks are original coordinates, so `sliceBase` shifts the window back to the input
  // the expander scanned.
  // Unhinted SQL allocates nothing here.
  readHints(index: number): OptimizerHintItem[] | null {
    const verb = this.buffer[index]
    if (verb === undefined) return null
    const hinted = readOptimizerHints(this.input, verb.end)
    if (hinted === null) return null
    if (sliceBase === 0 ? versionMarkBetween(verb.end, hinted.start)
      : versionMarkBetween(verb.end + sliceBase, hinted.start + sliceBase)) return null
    if (this.scanPos <= hinted.start) this.scanPos = hinted.end
    return hinted.hints
  }
}
