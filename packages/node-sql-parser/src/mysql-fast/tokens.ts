// v2 token stream (design token-stream-v1.md). One demand-driven fill per ordinal writes
// parallel code + span buffers (codes/starts/ends, lazily allocated, grown by doubling). The scan itself is
// context-free (scanner.ts scanRaw); the resolver runs inside the fill, before an ordinal becomes
// observable, and reproduces exactly the contextual checks the old lexToken did with `prev` and
// `slot`: the DIV/MOD word split, the LOCK-IN-SHARE-MODE / MATCH-AGAINST-MODE exemptions and the
// alter-table/set-name slots. A contextual decline lands on the SAME ordinal with the SAME
// {reason, pos, token} as the old stream and publishes no token, so first-failure parity holds by
// construction (the scan-time declines and the resolver's ambiguous-word check fire on disjoint
// word sets: DIGIT_SPLIT_KEYWORDS and the single-letter `u&'` form never start with DIV/MOD).
//
// The object consumers read (Token) is now a bridge: at(index) materializes the old uniform
// 14-field tok() object from the code + span, memoized per ordinal in `toks`, so unmodified
// grammar modules keep working through the exact same shape. Grammar modules port to codeAt() /
// the lazy payload accessors in step §3; until then every token object exists only for ordinals
// that were actually asked for.

import {
  LEX_END, LEX_FAIL, lexError,
  scanRaw, scanQuoted, scanQuotedIdent, scanNumber, scanVariable,
} from './scanner'
import type { RawOut, SplitSlot, DeclineInfo, Token, WordToken, OperatorToken } from './scanner'
import type { NumericParts } from './number'
import {
  C_WORD, C_EOF, C_FAIL, C_DIV, C_MOD, C_MODE,
  C_STR, C_DQ, C_QIDENT, C_NUM, C_VAR, C_HEX, C_BIT, C_PARAM, C_ALTER, C_TABLE, C_SET, C_DOT,
  CODE_UPPER, CODE_IS_WORD, ENDS_OPERAND, RESERVED_CODES, wordEndsOperand,
} from './codes'
import RESERVED_WORDS from './reserved-words'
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

// Lazy token source. A token is scanned from the input only when the parser asks for it, and it
// is kept in the code buffers so repeated lookahead does not rescan it. `at(i)` returns the token
// with index i, or undefined at the end of input or after a scan failure. A scan failure is
// recorded in `failed`, and the parser then declines with that reason.
// `mode` lets one statement family exempt a split DIV/MOD word at a position its grammar owns:
//   'alter-table': the action keyword MODIFY right after `ALTER TABLE name` or `ALTER TABLE db.name`.
//   'set-name': the variable name right after `SET <scope>`.
// Every other position keeps the normal split.
export type StreamMode = 'alter-table' | 'set-name' | null

const SET_SCOPES: ReadonlySet<string> = new Set(['GLOBAL', 'SESSION', 'LOCAL', 'PERSIST', 'PERSIST_ONLY'])

// The two regexes the old lexToken applied inline to the text before a MODE word. Kept verbatim.
const LOCK_IN_RE = /\bLOCK\s+IN\s+$/i
const IN_NATURAL_RE = /\bIN\s+(NATURAL\s+)?$/i

// Raw-scan scratch (see scanner.ts scanRaw). Single-threaded use only, like DECLINE_POS.
const RAW: RawOut = { code: 0, start: 0, end: 0, flags: 0, payload: undefined }

// Bridge token builder. Every token object is built here so all kinds share ONE V8 hidden class:
// a fixed key order in a single literal, exactly the one the old scanner.tok() produced.
function mkTok(
  kind: string, pos: number, end: number, text: string,
  upper?: string, value?: string, parts?: NumericParts,
  prefix?: '@' | '@@', name?: string, members?: string[],
  quote?: string, type?: string, varForm?: string,
): Token {
  return { kind, pos, end, text, upper, value, parts, prefix, name, members, quote, type, varForm } as unknown as Token
}

export interface VarScan {
  prefix: '@' | '@@'
  name: string
  members: string[]
  varForm: 'name' | 'numeric' | 'quoted'
  quote: string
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

const INIT_CAPACITY = 16

// Shared zero-length buffers for a stream that cannot lease a pool slot (see the constructor's
// spill branch): construction stays allocation-free and the real buffers appear at the first push.
const EMPTY_I32 = new Int32Array(0)
const EMPTY_U8 = new Uint8Array(0)

// Token-buffer pooling (L1+L2): POOL_SETS reusable slot sets of POOL_CAPACITY slots each. A
// top-level entry opens a scope (beginPoolScope/endPoolScope); the first POOL_SETS streams
// constructed inside it lease slots in order instead of allocating, and release them when the
// scope ends. Staleness is safe by the same invariant as the lazy buffers: every element read is
// guarded by `index < count`, and push overwrites a slot before its ordinal becomes observable, so
// a recycled buffer's leftover bytes are never read. A stream that outgrows its slot detaches in
// grow() — grow already replaces this.codes/starts/ends with fresh arrays, leaving the slot's
// 128-length buffers intact for the next lease — and spilled streams keep the old lazy path.
const POOL_SETS = 2
const POOL_CAPACITY = 128

interface SlotSet {
  codes: Uint8Array
  starts: Int32Array
  ends: Int32Array
}

// Slot arrays are allocated lazily on first lease and never reallocated in place. `poolCursor` is
// the next slot to lease; endPoolScope rewinds it (the typed arrays hold no object references, so
// rewinding is the whole release — nothing else needs cleanup).
const pool: (SlotSet | undefined)[] = new Array(POOL_SETS)
// Direct grammar calls can create streams without a surrounding tryFast/astOnly.
// They must own their buffers because no scope will release a lease for them.
const NO_SCOPE = -1
let poolCursor = NO_SCOPE

export function beginPoolScope(): number {
  const mark = poolCursor
  if (mark === NO_SCOPE) poolCursor = 0
  return mark
}

export function endPoolScope(mark: number): void {
  poolCursor = mark
}

// compactKeepLast keeps only ordinal `keep` (count-1). The plain copyWithin shift is wrong here:
// these caches are lazily filled and can be SHORTER than the buffer (never-materialized ordinals
// are holes), so the move must come from the one index that survives, not from a copy window.
function shiftCache<T>(arr: (T | undefined)[], keep: number): void {
  const v = arr[keep]
  arr.length = 0
  arr[0] = v
}

export class TokenStream {
  private readonly input: string
  private readonly mode: StreamMode
  // Encoding decision (§3.5, same-session paired A/B): A (Uint8Array codes) kept; B (one code unit
  // per token in a JS string) measured ~3% slower with wider spread and was removed, switch and all.
  private codes: Uint8Array
  private starts: Int32Array
  private ends: Int32Array
  private capacity = 0
  private count = 0
  private scanPos = 0
  private done = false
  failed: DeclineInfo | null = null
  // B (bench-results/ast2/survey-B.md §4 arm 2): one-slot (ordinal → code) memo. Ordinals never
  // change once published, so the memo is valid for any index the caller re-reads — repeated
  // same-ordinal reads across the precedence levels hit here instead of the bounds+array path.
  // Cleared wherever an ordinal's IDENTITY can change: seekTo (truncates and re-scans from
  // `index`) and compactKeepLast (shifts every live ordinal). Appends (push) and lazy payload fills
  // never touch a published ordinal, so they need no invalidation; past-EOF/C_FAIL reads are not
  // memoized, so a later fill at the same ordinal re-reads. The NaN sentinel can never equal a
  // numeric index, so even a theoretical negative read cannot false-hit before the first store.
  private codeMemoIndex: number = Number.NaN
  private codeMemoCode = 0
  // Lazy payload caches, ordinal-aligned with the buffers. `undefined` means "not computed"; a
  // computed empty string is a real value and never confuses the sentinel.
  private uppers: (string | undefined)[] = []
  private values: (string | undefined)[] = []
  private nums: (NumericParts | undefined)[] = []
  private vars: (VarScan | undefined)[] = []
  // The bridge token cache: tokenAt materializes each requested ordinal once, so repeated
  // lookahead returns the same object, exactly like the old buffer did.
  private toks: (Token | undefined)[] = []

  constructor(input: string, mode: StreamMode = null) {
    this.input = input
    this.mode = mode
    if (poolCursor !== NO_SCOPE && poolCursor < POOL_SETS) {
      // Lease pool slot `poolCursor`: the slot's 128-slot buffers are created on first use and
      // reused, so most streams allocate no typed arrays. The arrays are not zeroed — the stream
      // starts empty (count = 0, set by the field initializers) and every element is written by
      // push before its ordinal becomes observable.
      let slot = pool[poolCursor]
      if (slot === undefined) {
        slot = {
          codes: new Uint8Array(POOL_CAPACITY),
          starts: new Int32Array(POOL_CAPACITY),
          ends: new Int32Array(POOL_CAPACITY),
        }
        pool[poolCursor] = slot
      }
      this.codes = slot.codes
      this.starts = slot.starts
      this.ends = slot.ends
      this.capacity = POOL_CAPACITY
      poolCursor += 1
    } else {
      // Outside a scope or out of slots, start with shared empty arrays.
      // The first grow allocates independent storage.
      this.codes = EMPTY_U8
      this.starts = EMPTY_I32
      this.ends = EMPTY_I32
    }
  }

  private rawCode(index: number): number {
    return this.codes[index]
  }

  private grow(): void {
    const cap = this.capacity === 0 ? INIT_CAPACITY : this.capacity * 4 // ×4: bulk streams (INSERT rows, wide SELECTs) dominated the `grow` frame at ×2
    const nc = new Uint8Array(cap)
    nc.set(this.codes)
    this.codes = nc
    const ns = new Int32Array(cap)
    ns.set(this.starts)
    this.starts = ns
    const ne = new Int32Array(cap)
    ne.set(this.ends)
    this.ends = ne
    this.capacity = cap
  }

  private push(code: number, start: number, end: number): void {
    const n = this.count
    if (n === this.capacity) this.grow()
    this.codes[n] = code
    this.starts[n] = start
    this.ends[n] = end
    this.count = n + 1
  }

  // The split exemption for the token about to become ordinal `n` (the old slotForNext, now over
  // the resolved buffers). The conditions are the same: ALTER/TABLE/name or ALTER/TABLE/name./name
  // for 'modify', SET/scope for 'name'.
  private slotForNext(n: number): SplitSlot {
    if (this.mode === 'alter-table') {
      if (n < 2) return 'none'
      if (this.rawCode(0) !== C_ALTER || this.rawCode(1) !== C_TABLE) return 'none'
      if (n === 3 && this.isNameCodeAt(2)) return 'modify'
      if (n === 5 && this.isNameCodeAt(2) && this.rawCode(3) === C_DOT && this.isNameCodeAt(4)) return 'modify'
      return 'none'
    }
    if (this.mode === 'set-name') {
      if (n === 2 && this.rawCode(0) === C_SET && CODE_IS_WORD[this.rawCode(1)] === 1 &&
        SET_SCOPES.has(this.upperAt(1))) return 'name'
    }
    return 'none'
  }

  private isNameCodeAt(index: number): boolean {
    const c = this.rawCode(index)
    return CODE_IS_WORD[c] === 1 || c === C_QIDENT
  }

  // The upper spelling of word ordinal i: fixed table entry for dedicated codes, memoized
  // slice+upper for generic words. Only called for ordinals already published.
  upperAt(index: number): string {
    const cached = this.uppers[index]
    if (cached !== undefined) return cached
    const code = this.rawCode(index)
    let upper: string
    if (code !== C_WORD) {
      upper = CODE_UPPER[code] as string
    } else {
      upper = this.input.slice(this.starts[index], this.ends[index]).toUpperCase()
      this.uppers[index] = upper
    }
    return upper
  }

  // True when word ordinal `prev` ends an operand, so an operator word may follow it. The old
  // endsOperand over buffer tokens, rewritten over codes: word → !RESERVED.has(upper) ||
  // OPERAND_KEYWORDS.has(upper) (precomputed per dedicated code, runtime for generic words),
  // ')' op → true, every other literal kind → true, no previous token → true.
  private prevEndsOperand(prev: number): boolean {
    if (prev < 0) return true
    const code = this.rawCode(prev)
    if (code === C_WORD) return wordEndsOperand(this.upperAt(prev))
    return ENDS_OPERAND[code] === 1
  }

  // The resolver for a D/M-initial word. Returns true when it failed the stream at this ordinal
  // (nothing is published, scanPos does not move). Replicates the old exempt || isSplitDivModWord
  // chain in the same order over the resolved buffers.
  private resolveDivMod(code: number, start: number, end: number): boolean {
    const n = this.count
    if (code !== C_WORD && (code === C_DIV || code === C_MOD)) return false // exact operators never split
    let upper: string
    if (code === C_WORD) {
      upper = this.input.slice(start, end).toUpperCase()
      this.uppers[n] = upper
    } else {
      upper = CODE_UPPER[code] as string
    }
    if (upper === 'DIV' || upper === 'MOD') return false
    if (!upper.startsWith('DIV') && !upper.startsWith('MOD')) return false
    const slot = this.slotForNext(n)
    // MODE in LOCK IN SHARE MODE / ... IN BOOLEAN MODE / IN NATURAL LANGUAGE MODE is not a split
    // MOD operand. Only those exact preceding words count, with the preceding-text regex applied
    // to input.slice(0, prevStart) exactly as the scanner did.
    let modeExempt = false
    if (code === C_MODE || (code === C_WORD && upper === 'MODE')) {
      if (n > 0) {
        const pc = this.rawCode(n - 1)
        if (CODE_IS_WORD[pc] === 1) {
          const pu = this.upperAt(n - 1)
          const pStart = this.starts[n - 1]
          if (pu === 'SHARE' && LOCK_IN_RE.test(this.input.slice(0, pStart))) modeExempt = true
          else if ((pu === 'BOOLEAN' || pu === 'LANGUAGE') && IN_NATURAL_RE.test(this.input.slice(0, pStart))) modeExempt = true
        }
      }
    }
    const exempt = slot === 'name' || (slot === 'modify' && upper === 'MODIFY') || modeExempt
    if (!exempt && this.prevEndsOperand(n - 1)) {
      this.done = true
      this.failed = { reason: 'scan:ambiguous-word', pos: start, token: this.input.slice(start, end) }
      return true
    }
    return false
  }

  // Scan and resolve one ordinal. Mirrors the old atFill loop body: EOF records tailPos at the
  // scan position (the end of the last published token, not the input length), failure keeps
  // scanPos and publishes nothing, success advances scanPos to the token end.
  private fillOne(): void {
    const r = scanRaw(this.input, this.scanPos, RAW)
    if (r === LEX_END) {
      this.done = true
      tailPos = this.scanPos
      return
    }
    if (r === LEX_FAIL) {
      this.done = true
      this.failed = { reason: `scan:${lexError.reason}`, pos: lexError.pos, token: lexError.token }
      return
    }
    const flags = RAW.flags
    const payload = RAW.payload
    // The scratch must never retain an object/string reference past this call (ast4 §8.4);
    // clearing before the resolver gate covers the ambiguous-word decline path too.
    RAW.payload = undefined
    if (flags !== 0 && this.resolveDivMod(RAW.code, RAW.start, RAW.end)) return
    const n = this.count
    if (payload !== undefined) {
      // Seed the ordinal's payload cache from the scan-time decode so the accessor's
      // `cached !== undefined` sentinel hits: the second scan of §4 never runs.
      switch (RAW.code) {
        case C_NUM: this.nums[n] = payload as NumericParts; break
        case C_STR: case C_DQ: case C_QIDENT: this.values[n] = payload as string; break
        case C_VAR: this.vars[n] = payload as VarScan; break
      }
    }
    this.push(RAW.code, RAW.start, RAW.end)
    this.scanPos = RAW.end
  }

  // Fill until the stream covers `index` or the scan ends/fails. Never allocates by requested
  // index (the old at(Number.MAX_SAFE_INTEGER) idiom is drainTo()).
  private fillTo(index: number): void {
    while (this.count <= index && !this.done) this.fillOne()
  }

  // The hot half of token access: a filled ordinal is a bounds check plus a cache read (the first
  // read of an ordinal materializes the bridge token once). Buffer growth cannot change a token
  // already stored at an index, and neither compactKeepLast nor seekTo keeps stale entries
  // reachable through this fast path: compact shifts every live index, and seekTo truncates at the
  // caller's index, dropping caches with the codes/spans.
  at(index: number): Token | undefined {
    if (index < this.count) {
      const hit = this.toks[index]
      if (hit !== undefined) return hit
      return this.materialize(index)
    }
    this.fillTo(index)
    if (index >= this.count) return undefined
    const hit = this.toks[index]
    if (hit !== undefined) return hit
    return this.materialize(index)
  }

  // The v2 code read for ported grammar modules: fills on demand, returns the codebook code, or
  // C_EOF past the end / C_FAIL past a scan failure. Never allocates.
  codeAt(index: number): number {
    if (index === this.codeMemoIndex) return this.codeMemoCode
    if (index >= this.count) {
      this.fillTo(index)
      if (index >= this.count) return this.failed !== null ? C_FAIL : C_EOF
    }
    const code = this.rawCode(index)
    this.codeMemoIndex = index
    this.codeMemoCode = code
    return code
  }

  // Raw source span of a resolved token, -1 past EOF/failure.
  startAt(index: number): number {
    if (index >= this.count) this.fillTo(index)
    return index < this.count ? this.starts[index] : -1
  }

  endAt(index: number): number {
    if (index >= this.count) this.fillTo(index)
    return index < this.count ? this.ends[index] : -1
  }

  // Scan everything still ahead, preserving done/failed/tailPos exactly like the old
  // at(Number.MAX_SAFE_INTEGER) idiom, and report the number of resolved tokens.
  drainTo(): number {
    while (!this.done) this.fillOne()
    return this.count
  }

  // Drain, then return the scan failure if the stream ended in one. Encapsulates the
  // `at(MAX_SAFE_INTEGER) === undefined && stream.failed` pattern at the statement tails.
  streamFailedAfterDrain(): DeclineInfo | null {
    this.drainTo()
    return this.failed
  }

  // Raw source span of a token — the old `token.text` for every kind EXCEPT C_NUM, where the old
  // text is scanNumber's intDigits slice, not the span (ported sites read numbers via partsAt).
  // Only for published ordinals: codeAt was checked to be a real token first. Ported grammar
  // modules use this instead of materializing a token to read one field (§3, impl-a notes).
  textAt(index: number): string {
    return this.input.slice(this.starts[index], this.ends[index])
  }

  // `RESERVED_WORDS.has(token.upper)` over the stream: dedicated codes know their reservedness at
  // codebook generation (RESERVED_CODES — asserted equal to the set for every dedicated word by
  // bench-results/port-ef/wordmap.mts), a generic C_WORD falls back to RESERVED_WORDS over upperAt.
  // Non-words (ops, literals, EOF/fail) are never reserved, exactly like every old call site,
  // which guarded the test behind `kind === 'word'`.
  isReservedAt(index: number): boolean {
    return this.reservedCodeAt(this.codeAt(index), index)
  }

  // §3.3(d) reservedness from an ALREADY READ code: the same test as isReservedAt without the
  // redundant codeAt re-entry (fill bounds check + code read). Call sites that hold the code at
  // `index` pass it here; behavior identical by construction.
  reservedCodeAt(code: number, index: number): boolean {
    if (CODE_IS_WORD[code] !== 1) return false
    if (code === C_WORD) return RESERVED_WORDS.has(this.upperAt(index))
    return RESERVED_CODES[code] === 1
  }

  // Decoded payload of a string/dq/qident/hex/bit ordinal, memoized. The same scanner functions
  // the old eager token build called, so values are identical by construction.
  valueAt(index: number): string {
    const cached = this.values[index]
    if (cached !== undefined) return cached
    const start = this.starts[index]
    const end = this.ends[index]
    let value: string
    switch (this.rawCode(index)) {
      case C_STR: value = (scanQuoted(this.input, start, 39) as { value: string }).value; break
      case C_DQ: value = (scanQuoted(this.input, start, 34) as { value: string }).value; break
      case C_QIDENT: value = (scanQuotedIdent(this.input, start) as { value: string }).value; break
      // Hex digits: X'B1'/B'01' sit between the quotes; 0xB1/0b01 directly after the prefix.
      case C_HEX: case C_BIT: {
        value = this.input.charCodeAt(start) === 48
          ? this.input.slice(start + 2, end)
          : this.input.slice(start + 2, end - 1)
        break
      }
      default: value = ''
    }
    this.values[index] = value
    return value
  }

  // The old bridge `token.text` of a number ordinal: exactly `plainInt ? parts.intDigits :
  // span slice`, the same rule materialize() uses for C_NUM. Ported number-payload sites that
  // read the old token.text (BigInt(text) bounds checks, `text === intDigits` guards, the
  // digits-as-value in window frame bounds) use this instead of materializing a token; every
  // other numeric read stays on partsAt (numberTextAt is for the two sites where the old code
  // used the TEXT, not the parts). Added by the select-family port (bench-results/port-select).
  numberTextAt(index: number): string {
    const parts = this.partsAt(index)
    const start = this.starts[index]
    const end = this.ends[index]
    const plainInt = !parts.dot && parts.exp === null && parts.intDigits.length === end - start
    return plainInt ? parts.intDigits : this.input.slice(start, end)
  }

  partsAt(index: number): NumericParts {
    const cached = this.nums[index]
    if (cached !== undefined) return cached
    const scanned = scanNumber(this.input, this.starts[index]) as { parts: NumericParts }
    this.nums[index] = scanned.parts
    return scanned.parts
  }

  varAt(index: number): VarScan {
    const cached = this.vars[index]
    if (cached !== undefined) return cached
    const v = scanVariable(this.input, this.starts[index]) as VarScan
    this.vars[index] = v
    return v
  }

  // The compatibility bridge: builds today's uniform tok() object (same key order and values)
  // from the code, span and lazy payloads, and caches it. index must be a published ordinal.
  private materialize(index: number): Token {
    const cached = this.toks[index]
    if (cached !== undefined) return cached
    const code = this.rawCode(index)
    const start = this.starts[index]
    const end = this.ends[index]
    const input = this.input
    let token: Token
    switch (code) {
      case C_STR: {
        token = mkTok('string', start, end, input.slice(start, end), undefined, this.valueAt(index))
        break
      }
      case C_DQ: {
        token = mkTok('dq', start, end, input.slice(start, end), undefined, this.valueAt(index))
        break
      }
      case C_QIDENT: {
        token = mkTok('qident', start, end, input.slice(start, end), undefined, this.valueAt(index))
        break
      }
      case C_NUM: {
        const parts = this.partsAt(index)
        // A plain integer's token text is exactly scanNumber's intDigits slice, as before.
        const plainInt = !parts.dot && parts.exp === null && parts.intDigits.length === end - start
        token = mkTok('number', start, end, plainInt ? parts.intDigits : input.slice(start, end),
          undefined, undefined, parts)
        break
      }
      case C_VAR: {
        const v = this.varAt(index)
        token = mkTok('var', start, end, input.slice(start, end), undefined, undefined, undefined,
          v.prefix, v.name, v.members, v.quote, undefined, v.varForm)
        break
      }
      case C_HEX: case C_BIT: {
        // Same node type the scanner picked: a 0-prefixed hex is full_hex_string, a quoted X'..' is
        // hex_string, and both bit forms are bit_string.
        const hex = code === C_HEX
        const type = !hex ? 'bit_string' : (input.charCodeAt(start) === 48 ? 'full_hex_string' : 'hex_string')
        token = mkTok('lit', start, end, input.slice(start, end), undefined, this.valueAt(index),
          undefined, undefined, undefined, undefined, undefined, type)
        break
      }
      case C_PARAM: {
        token = mkTok('param', start, end, '?')
        break
      }
      default: {
        if (CODE_IS_WORD[code] === 1) {
          const upper = this.upperAt(index)
          token = mkTok('word', start, end, input.slice(start, end), upper)
        } else {
          token = mkTok('op', start, end, CODE_UPPER[code] as string)
        }
      }
    }
    this.toks[index] = token
    return token
  }

  // Direct-cursor support for the INSERT VALUES row loop (see insert.ts). The row loop keeps a
  // proven watermark: while a row is scanned, every parser read is at or after the row's `(`
  // token, and the resolver's only use of the kept previous token is the word-split context, for
  // which the kept last token is the true token before the next read. Dropping the earlier
  // entries therefore changes no resolve result; it only bounds retention. Returns the number of
  // dropped tokens so the parser shifts its own index by the same amount. Behavior of every
  // other route is untouched — only the VALUES loop calls this.
  compactKeepLast(): number {
    const drop = this.count - 1
    if (drop > 0) {
      this.codes.copyWithin(0, drop, this.count)
      this.starts.copyWithin(0, drop, this.count)
      this.ends.copyWithin(0, drop, this.count)
      shiftCache(this.uppers, drop)
      shiftCache(this.values, drop)
      shiftCache(this.nums, drop)
      shiftCache(this.vars, drop)
      shiftCache(this.toks, drop)
      this.count = 1
      this.codeMemoIndex = Number.NaN // every live ordinal shifted (B memo invalidation)
    }
    return drop > 0 ? drop : 0
  }

  // Resume ordinary token reading at the raw position `pos` after the direct cursor consumed
  // text up to it without tokenizing. `index` is the parser's current token index; buffered
  // tokens at or after it fall inside the cursor-consumed span and are discarded, together with
  // every payload and bridge cache entry, so no stale ordinal is reachable. `pos` must be the
  // start of the next token; the kept buffer tail stays the resolver's prev context.
  seekTo(index: number, pos: number): void {
    this.codeMemoIndex = Number.NaN // ordinals at/after `index` get re-scanned (B memo invalidation)
    if (this.count > index) {
      this.count = index
      this.uppers.length = index
      this.values.length = index
      this.nums.length = index
      this.vars.length = index
      this.toks.length = index
    }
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
  // Unhinted SQL allocates nothing here. It does not fill the stream: a verb that was not already
  // scanned has no entry, exactly like the old buffer check.
  readHints(index: number): OptimizerHintItem[] | null {
    if (index >= this.count) return null
    const end = this.ends[index]
    const hinted = readOptimizerHints(this.input, end)
    if (hinted === null) return null
    if (sliceBase === 0 ? versionMarkBetween(end, hinted.start)
      : versionMarkBetween(end + sliceBase, hinted.start + sliceBase)) return null
    if (this.scanPos <= hinted.start) this.scanPos = hinted.end
    return hinted.hints
  }
}
