// Lazy tokenizer for the MySQL fast path. The parser asks for one token at a time, so a
// decline at token N costs only the N tokens read before it. No token array is built for
// the rest of the input. A failed scan returns LEX_FAIL and leaves the details in lexError,
// so the failure path builds no object.
//
// v2 (design token-stream-v1.md): the scanner is a CONTEXT-FREE raw scan. scanRaw writes a
// compact code + span into the caller's scratch object instead of building a Token. Everything
// that consulted the previous token or the statement-family slot — the DIV/MOD word split, the
// MODE exemptions, the 'modify'/'name' exemptions, endsOperand — moved to the TokenStream
// resolver in tokens.ts, which runs it during the sequential fill so a contextual decline still
// fails on the SAME ordinal with the SAME lexError fields. The token objects consumers read
// (Token below) are now bridge objects materialized by the stream; these types describe them.

import type { NumericParts } from './number'
import {
  C_BIT, C_DQ, C_HEX, C_NUM, C_PARAM, C_QIDENT, C_STR, C_VAR, C_WORD,
  OP_CODE, wordCodeFor,
} from './codes'

export interface StringToken {
  kind: 'string'
  value: string
  text: string
  pos: number
  end: number
}

export interface NumberToken {
  kind: 'number'
  parts: NumericParts
  text: string
  pos: number
  end: number
}

export interface WordToken {
  kind: 'word'
  text: string
  upper: string
  pos: number
  end: number
}

export interface OperatorToken {
  kind: 'op'
  text: string
  pos: number
  end: number
}

// Backtick-quoted identifier. `value` is the text between the backticks.
export interface QuotedIdentToken {
  kind: 'qident'
  value: string
  text: string
  pos: number
  end: number
}

// Double-quoted text. In a SELECT item the grammar reads it as a double_quote_string literal.
export interface DoubleQuoteToken {
  kind: 'dq'
  value: string
  text: string
  pos: number
  end: number
}

// User variable `@name` or system variable `@@name`, with the dotted members Peggy keeps.
// The name and members are the typed text, and no whitespace is allowed inside the token.
// `varForm` selects Peggy's `quoted` key for the node: absent for 'name' (an ident name or a
// leading-dot name), null for 'numeric' (a digit-initial name), and the delimiter for 'quoted'
// (`@`x``, `@'x'` or `@"x"`, where `name` is the raw text between the delimiters).
export interface VariableToken {
  kind: 'var'
  prefix: '@' | '@@'
  name: string
  members: string[]
  varForm: 'name' | 'numeric' | 'quoted'
  quote: string
  text: string
  pos: number
  end: number
}

// Hex or bit literal: `0x41`, `X'41'`, `0b1010` or `b'1010'`. `type` is the node type the grammar
// gives it, and `value` is the digits as typed.
export interface LiteralToken {
  kind: 'lit'
  type: 'full_hex_string' | 'hex_string' | 'bit_string'
  value: string
  text: string
  pos: number
  end: number
}

// Bare `?` parameter marker. Peggy emits it as the origin node { type: 'origin', value: '?' }.
export interface ParamToken {
  kind: 'param'
  text: '?'
  pos: number
  end: number
}

export type Token = StringToken | NumberToken | WordToken | OperatorToken | QuotedIdentToken | DoubleQuoteToken | VariableToken | LiteralToken | ParamToken

// Reason, position and token text of a decline.
export interface DeclineInfo {
  reason: string
  pos: number | null
  token: string | null
}

export const LEX_END: unique symbol = Symbol('mysql-fast:lex-end')
export const LEX_FAIL: unique symbol = Symbol('mysql-fast:lex-fail')
export type LexResult = Token | typeof LEX_END | typeof LEX_FAIL

// Details of the most recent failed scan. The caller reads them right after LEX_FAIL.
export const lexError = { reason: '', pos: 0, token: '' }

function lexFail(reason: string, pos: number, token: string): typeof LEX_FAIL {
  lexError.reason = reason
  lexError.pos = pos
  lexError.token = token
  return LEX_FAIL
}

// Exported for the direct VALUES cursor in insert.ts, which scans cell text from a raw offset.
// It must use the same character sets as lexToken, and these are the same predicates the lexer
// itself applies.
export function isDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

export function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

export function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code) || code === 36
}

export function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

// Raw-offset whitespace skip used by the direct cursor. Same four codes lexToken skips.
export function skipSpace(input: string, pos: number): number {
  while (pos < input.length && isSpace(input.charCodeAt(pos))) pos += 1
  return pos
}

// `--` starts a comment only when the next character is whitespace, a control character or the
// end of input, as in MySQL. `1--2` is subtraction of -2, and `--?` is a negated parameter.
function isDashComment(input: string, pos: number): boolean {
  if (input.charCodeAt(pos) !== 45 || input.charCodeAt(pos + 1) !== 45) return false
  if (pos + 2 >= input.length) return true
  const after = input.charCodeAt(pos + 2)
  return after <= 32 || after === 127
}

// End of a line comment body started at or before `from`: the first line feed or carriage return,
// or the end of input, matching the Peggy rule `(!EOL char)*` where EOL is `[\n\r]+`.
function skipToLineEnd(input: string, from: number, len: number): number {
  let pos = from
  while (pos < len) {
    const code = input.charCodeAt(pos)
    if (code === 10 || code === 13) break
    pos += 1
  }
  return pos
}

// Scratch for skipSpaceComments' decline position, so the hot lexToken path allocates nothing.
// Single-threaded use only: the caller reads the value immediately after a -1 return.
const DECLINE_POS = { pos: 0 }

// Raw-offset whitespace-and-comment skip. It mirrors the Peggy `__` rule: whitespace, `--` line
// comments (only where isDashComment holds), `#` line comments and block comments. A block comment
// ends at the first `*/`, exactly like the grammar's `block_comment`, including `/*+ ... */`: a
// hint is consumed by TokenStream.readHints at its verb slot before the lexer reaches it, and any
// other hint comment is an ordinary comment the grammar keeps nowhere. A version comment `/*!` and
// an unterminated block comment stop the skip and return -1, so the caller reports the same
// `comment` decline the current build reports at the same position. The return is the position of
// the first significant character, or -1 for a decline; `declinePos` receives that position.
export function skipSpaceComments(input: string, from: number, declinePos: { pos: number }): number {
  const len = input.length
  let pos = from
  for (;;) {
    while (pos < len && isSpace(input.charCodeAt(pos))) pos += 1
    if (pos >= len) return pos
    const code = input.charCodeAt(pos)
    if (code === 35) { pos = skipToLineEnd(input, pos + 1, len); continue }
    if (code === 45 && isDashComment(input, pos)) { pos = skipToLineEnd(input, pos + 2, len); continue }
    if (code === 47 && input.charCodeAt(pos + 1) === 42) {
      if (input.charCodeAt(pos + 2) === 33) { declinePos.pos = pos; return -1 }
      const close = input.indexOf('*/', pos + 2)
      if (close < 0) { declinePos.pos = pos; return -1 }
      pos = close + 2
      continue
    }
    return pos
  }
}

// Printable ASCII only. Used for backtick names, which keep the narrow rule.
function isPlainCode(code: number): boolean {
  return code !== 92 && code >= 0x20 && code <= 0x7e
}

// The operand check that used to live here (endsOperand / isSplitDivModWord) now lives in the
// TokenStream resolver (tokens.ts) over the code tables: ENDS_OPERAND for dedicated codes and
// wordEndsOperand(upperAt(i)) for generic words, with the same RESERVED+OPERAND semantics the
// codebook generator baked into the table.

// Keywords that Peggy's keyword rules match with no identifier-boundary check, so a digit right
// after one splits the word: `TRUE1` is a syntax error and `DISTINCT1` is DISTINCT applied to 1.
// Only the text before the first digit is compared. Words such as `TRUE_1` or `NOT1` are not listed
// because Peggy reads them as one identifier or as NOT followed by 1.
const DIGIT_SPLIT_KEYWORDS: ReadonlySet<string> = new Set([
  'TRUE', 'FALSE', 'NULL', 'AND', 'OR', 'XOR', 'IS', 'LIKE', 'AS', 'ALL', 'DISTINCT', 'DISTINCTROW',
  'BINARY', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_BIG_RESULT',
  'SQL_SMALL_RESULT', 'SQL_BUFFER_RESULT', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP',
  'CURRENT_USER', 'LOCALTIME', 'LOCALTIMESTAMP', 'GLOBAL', 'SESSION', 'LOCAL', 'PERSIST',
  'PERSIST_ONLY', 'SAVEPOINT', 'CASE', 'INTERVAL',
])

// ident_name for a variable: the start set of ident_start (ASCII letters, `_`, U+00C0 to
// U+017F and U+4E00 to U+9FA5). A leading `$` declines, because Peggy reads `@$a` as the name `$a`.
function isVarNameStart(code: number): boolean {
  return isIdentStart(code) || (code >= 0xc0 && code <= 0x17f) || (code >= 0x4e00 && code <= 0x9fa5)
}

// ident_part for a variable: ASCII letters, digits, `_` and `$`, and any code unit from U+0080
// up, as the Peggy rule [A-Za-z0-9_$\u0080-\uffff] allows. Exported for the select-item assign
// scan in select.ts, which follows the same run for a bare-name target and its mem_chain parts.
export function isVarNamePart(code: number): boolean {
  return isIdentPart(code) || code >= 0x80
}

// Body of `@name`, `@@name`, `@name.part...` after the sigil(s). Mirrors the Peggy rules
// var_dot_name, quoted_var_name, user_var_decl, without_prefix_var_decl and mem_chain. Returns
// null for any form Peggy would not parse as a variable here: no name, a `$` start, or a leading
// dot after `@@`. The caller turns null into a decline. The grammar allows no whitespace.
//
// A single `@` may start with a dot (`@.1`, `@.x`, `@.`). That name is the whole run of name
// characters and dots, so its members stay empty. After an identifier, each dotted member is a
// run of name characters that may start with a digit or be empty (`@a.1`, `@a..b`, `@a.`); for
// `@@` a member is never empty. After a digit, the whole run of name characters and dots is the
// name (`@1.5`, `@01x`), with empty members and Peggy's `quoted: null` key. A quote or backtick
// opens a quoted name: the raw text between the delimiters, doubling kept as written for all three
// delimiters and a backslash escape kept for `'` and `"` (`@'a''b'`, `@`a``b``, `@'\n'`), an empty
// name declining like the grammar's `+`.
function scanQuotedVarName(input: string, start: number, quote: number): { name: string, end: number } | null {
  const len = input.length
  let pos = start + 1
  while (pos < len) {
    const code = input.charCodeAt(pos)
    if (code === quote) {
      if (pos === start + 1) return null // an empty name is not quoted_var_name
      if (input.charCodeAt(pos + 1) === quote) { pos += 2; continue }
      return { name: input.slice(start + 1, pos), end: pos + 1 }
    }
    if (quote !== 96 && code === 92) {
      if (pos + 1 >= len) return null // a backslash needs the `.` of '\\' .
      pos += 2
      continue
    }
    pos += 1
  }
  return null
}

// The decoded variable payload: the VarScan shape the stream caches plus the token end the raw
// scan needs. One result object serves both, so seeding the stream cache from the scan keeps
// varAt returns identical by construction.
export interface VarScanResult {
  prefix: '@' | '@@'
  name: string
  members: string[]
  varForm: 'name' | 'numeric' | 'quoted'
  quote: string
  end: number
}

// Exported for the stream bridge: scanRaw only records the variable span, and tokenAt materializes
// the name/members payload through this same function on demand.
export function scanVariable(input: string, start: number): VarScanResult | null {
  const len = input.length
  let pos = start + 1
  let prefix: '@' | '@@' = '@'
  if (input.charCodeAt(pos) === 64) {
    prefix = '@@'
    pos += 1
  }
  const first = input.charCodeAt(pos)
  if (first === 46) {
    if (prefix === '@@') return null
    while (pos < len && (isVarNamePart(input.charCodeAt(pos)) || input.charCodeAt(pos) === 46)) pos += 1
    return { prefix, name: input.slice(start + 1, pos), members: [], varForm: 'name', quote: '', end: pos }
  }
  if (first === 39 || first === 34 || first === 96) {
    const quoted = scanQuotedVarName(input, pos, first)
    if (quoted === null) return null
    return { prefix, name: quoted.name, members: [], varForm: 'quoted', quote: input[pos], end: quoted.end }
  }
  if (first >= 48 && first <= 57) {
    let end = pos + 1
    while (end < len && (isVarNamePart(input.charCodeAt(end)) || input.charCodeAt(end) === 46)) end += 1
    return { prefix, name: input.slice(pos, end), members: [], varForm: 'numeric', quote: '', end }
  }
  if (!isVarNameStart(first)) return null
  pos += 1
  while (pos < len && isVarNamePart(input.charCodeAt(pos))) pos += 1
  const name = input.slice(start + (prefix === '@@' ? 2 : 1), pos)
  const members: string[] = []
  while (input.charCodeAt(pos) === 46) {
    const partStart = pos + 1
    let end = partStart
    while (end < len && isVarNamePart(input.charCodeAt(end))) end += 1
    if (end === partStart && prefix === '@@') return null
    members.push(input.slice(partStart, end))
    pos = end
  }
  return { prefix, name, members, varForm: 'name', quote: '', end: pos }
}

// Operator at pos. The longest match wins. `->` is returned so the caller can decline it.
function operatorAt(input: string, pos: number, code: number): string | null {
  const next = input.charCodeAt(pos + 1)
  switch (code) {
    case 60: // <
      if (next === 61) return input.charCodeAt(pos + 2) === 62 ? '<=>' : '<='
      if (next === 62) return '<>'
      if (next === 60) return '<<'
      return '<'
    case 62: // >
      if (next === 61) return '>='
      if (next === 62) return '>>'
      return '>'
    case 33: // !
      return next === 61 ? '!=' : '!'
    case 58: // :
      // `:=` is the assignment operator (KW_ASSIGN). A bare `:` is not an operator, as before.
      return next === 61 ? ':=' : null
    case 124: // |
      return next === 124 ? '||' : '|'
    case 38: // &
      return next === 38 ? '&&' : '&'
    case 45: // -
      if (next === 62) return input.charCodeAt(pos + 2) === 62 ? '->>' : '->'
      return '-'
    case 61: return '='
    case 43: return '+'
    case 42: return '*'
    case 47: return '/'
    case 37: return '%'
    case 94: return '^'
    case 126: return '~'
    case 44: return ','
    case 46: return '.'
    case 40: return '('
    case 41: return ')'
    // Braces only open and close an ODBC `{ OJ ... }` group. The select parser accepts them there
    // and declines them everywhere else.
    case 123: return '{'
    case 125: return '}'
    default: return null
  }
}

// Control code that a backslash escape maps to, or 0 when the escape is kept as two characters.
// Verified against the baseline: \b \f \n \r \t map to their control code. Every other escape,
// including \0, \Z, \%, \_, \\, \', \", \q and a backslash before a non-ASCII character, keeps
// the backslash and the character as typed. (\u is decoded separately by scanQuoted, which needs
// the following four hex digits.)
function escapedControl(code: number): number {
  switch (code) {
    case 98: return 8 // \b
    case 102: return 12 // \f
    case 110: return 10 // \n
    case 114: return 13 // \r
    case 116: return 9 // \t
    default: return 0
  }
}

// Peggy's escape_char maps `\u` plus exactly four hex digits to String.fromCharCode of the code.
// `\u` before anything else falls through to the generic `"\\"` alternative, which keeps the
// backslash and continues scanning at the `u`. Returns the decoded character and the position
// after the four digits, or null when the four hex digits are not there.
function scanUnicodeEscape(input: string, pos: number): { char: string, end: number } | null {
  if (pos + 4 > input.length) return null
  let code = 0
  for (let i = 0; i < 4; i += 1) {
    const c = input.charCodeAt(pos + i)
    let digit: number
    if (c >= 48 && c <= 57) digit = c - 48
    else if (c >= 97 && c <= 102) digit = c - 87
    else if (c >= 65 && c <= 70) digit = c - 55
    else return null
    code = code * 16 + digit
  }
  return { char: String.fromCharCode(code), end: pos + 4 }
}

// Exported for the direct VALUES cursor in insert.ts, which decodes quoted cells from a raw
// offset. This is the exact function lexToken's string and double-quote branches call, so the
// cursor's decoded values and token ends are the scanner's by construction.
// Body of a single-quoted or double-quoted text, closed by `quote` (39 or 34). A doubled quote is kept
// as two quote characters. A backslash escape follows escapedControl. A raw control character is kept for
// a single-quoted text. For a double-quoted text, only a raw line feed is kept. Raw non-ASCII characters
// (including surrogate pairs) are kept as typed. Returns null for a backslash at the end of the input, a
// backslash before a control character, a control character that is not kept, or an unterminated text.
export function scanQuoted(input: string, start: number, quote: number): { value: string, end: number } | null {
  const len = input.length
  let pos = start + 1
  let run = pos
  let value = ''
  while (pos < len) {
    const code = input.charCodeAt(pos)
    if (code === quote) {
      if (input.charCodeAt(pos + 1) === quote) {
        value += input.slice(run, pos) + (quote === 39 ? '\'\'' : '""')
        pos += 2
        run = pos
        continue
      }
      return { value: value + input.slice(run, pos), end: pos + 1 }
    }
    if (code === 92) {
      if (pos + 1 >= len) return null
      const next = input.charCodeAt(pos + 1)
      if (quote === 34 && (next < 0x20 || next === 0x7f) && next !== 10) return null
      if (next === 117) { // 'u'
        const uni = scanUnicodeEscape(input, pos + 2)
        if (uni !== null) {
          value += input.slice(run, pos) + uni.char
          pos = uni.end
          run = pos
          continue
        }
      }
      const mapped = escapedControl(next)
      if (mapped === 0) {
        pos += 2
      } else {
        value += input.slice(run, pos) + String.fromCharCode(mapped)
        pos += 2
        run = pos
      }
      continue
    }
    if ((code < 0x20 || code === 0x7f) && quote === 34 && code !== 10) return null
    pos += 1
  }
  return null
}

// Body of a single-quoted string. Returns null for a string that scanQuoted declines.
function scanString(input: string, start: number): { value: string, end: number } | null {
  return scanQuoted(input, start, 39)
}

// Exported for the direct VALUES cursor in insert.ts, which scans numeric cells from a raw
// offset. This is the exact function lexToken's number branch calls, so the cursor's span, parts
// and accept/reject boundaries (the `1e`/`1x` style failures) are the lexer's own by construction.
// Digits of a numeric literal, following the `number` rule in pegjs/mysql.pegjs.
// The sign is not part of the token. The parser attaches it when the grammar does.
export function scanNumber(input: string, start: number): { parts: NumericParts, end: number } | null {
  let pos = start
  while (isDigit(input.charCodeAt(pos))) pos += 1
  const intDigits = input.slice(start, pos)
  let dot = false
  let fracDigits = ''
  if (input.charCodeAt(pos) === 46) {
    dot = true
    pos += 1
    const fracStart = pos
    while (isDigit(input.charCodeAt(pos))) pos += 1
    fracDigits = input.slice(fracStart, pos)
  }
  if (intDigits === '' && fracDigits === '') return null
  let exp: NumericParts['exp'] = null
  const marker = input.charCodeAt(pos)
  if (marker === 101 || marker === 69) {
    const e = input[pos]
    pos += 1
    let expSign = ''
    const signCode = input.charCodeAt(pos)
    if (signCode === 43 || signCode === 45) {
      expSign = input[pos]
      pos += 1
    }
    const digitsStart = pos
    while (isDigit(input.charCodeAt(pos))) pos += 1
    if (pos === digitsStart) return null
    exp = { e, sign: expSign, digits: input.slice(digitsStart, pos) }
  }
  // A number that runs into an identifier character is not a number literal.
  if (pos < input.length && isIdentPart(input.charCodeAt(pos))) return null
  return { parts: { intDigits, dot, fracDigits, exp }, end: pos }
}

// Body of a backtick identifier. A doubled backtick is kept as two characters, as the
// grammar does. Returns null for a backslash, a control character, or an unterminated name.
// Exported for the stream bridge, which decodes the qident payload on demand.
export function scanQuotedIdent(input: string, start: number): { value: string, end: number } | null {
  let pos = start + 1
  let run = pos
  let value = ''
  while (pos < input.length) {
    const code = input.charCodeAt(pos)
    if (code === 96) {
      if (input.charCodeAt(pos + 1) === 96) {
        value += input.slice(run, pos) + '``'
        pos += 2
        run = pos
        continue
      }
      return { value: value + input.slice(run, pos), end: pos + 1 }
    }
    if (!isPlainCode(code)) return null
    pos += 1
  }
  return null
}

// Body of a double-quoted text. Shares scanQuoted with the single-quote string scanner.
function scanDoubleQuote(input: string, start: number): { value: string, end: number } | null {
  return scanQuoted(input, start, 34)
}

// Hex or bit literal after its prefix. `X'..'` and `b'..'` take their digits between the quotes.
// `0x..` and `0b..` take the digits directly after the prefix. Forms MySQL 8.4 rejects decline:
// odd-length `X'..'`, any digit other than 0 or 1 in a bit literal, an empty `0x` or `0b`, and a
// digit run that touches an identifier character or a dot. The baseline reads those as a column
// with an alias, so they must not reach the parser.
function isHexCode(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)
}

function isBitCode(code: number): boolean {
  return code === 48 || code === 49
}

// X'..' or B'..' followed by a quote. The caller has checked the quote at pos + 1.
// Raw form: writes the literal code and span; the digits stay a lazy payload in the stream.
function scanQuotedLiteral(input: string, pos: number, out: RawOut): RawResult {
  const hex = (input.charCodeAt(pos) | 32) === 120
  const len = input.length
  const digitsStart = pos + 2
  let end = digitsStart
  while (end < len && (hex ? isHexCode(input.charCodeAt(end)) : isBitCode(input.charCodeAt(end)))) end += 1
  if (input.charCodeAt(end) !== 39) return lexFail('literal', pos, input[pos])
  // The old code sliced the digits only to test parity; the span length is the same number.
  if (hex && (end - digitsStart) % 2 === 1) return lexFail('literal', pos, input.slice(pos, end + 1))
  const after = input.charCodeAt(end + 1)
  if (isIdentPart(after) || after === 39 || after === 46) return lexFail('literal', pos, input.slice(pos, end + 2))
  out.code = hex ? C_HEX : C_BIT
  out.start = pos
  out.end = end + 1
  return RAW_OK
}

// 0x.. or 0b.. with the digits directly after the prefix. The caller has checked the prefix.
function scanPrefixedLiteral(input: string, pos: number, out: RawOut): RawResult {
  const hex = (input.charCodeAt(pos + 1) | 32) === 120
  const len = input.length
  const digitsStart = pos + 2
  let end = digitsStart
  while (end < len && (hex ? isHexCode(input.charCodeAt(end)) : isBitCode(input.charCodeAt(end)))) end += 1
  if (end === digitsStart) return lexFail('literal', pos, input.slice(pos, digitsStart))
  if (end < len && (isIdentPart(input.charCodeAt(end)) || input.charCodeAt(end) === 46)) {
    return lexFail('literal', pos, input.slice(pos, end + 1))
  }
  out.code = hex ? C_HEX : C_BIT
  out.start = pos
  out.end = end
  return RAW_OK
}

// A parser-supplied exemption from the DIV/MOD word split. The token stream sets it only where the
// grammar expects that word: `modify` is the ALTER action keyword after the table name, and `name`
// is a SET variable name after a scope word. Other positions keep the split. The v2 stream computes
// the slot over the resolved code buffers in the resolver instead of in the scan.
export type SplitSlot = 'none' | 'modify' | 'name'

// Scratch written by scanRaw for one token: the codebook code, the raw source span, the resolver
// flags, and the payload the scan already decoded for the five kinds that decode during the scan
// (C_STR/C_DQ/C_QIDENT: the string value, C_NUM: the numeric parts, C_VAR: the whole variable
// scan). Every other kind leaves payload undefined. The stream seeds its lazy caches from it so
// the accessors never re-run the scanner. Single-threaded use only, like DECLINE_POS: the stream
// reads the fields immediately after a RAW_OK return, before the next scan.
export interface RawOut {
  code: number
  start: number
  end: number
  flags: number
  payload: string | NumericParts | VarScanResult | undefined
}

export type RawResult = 1 | typeof LEX_END | typeof LEX_FAIL
const RAW_OK = 1

// Flag bit: the word starts with D or M (case-insensitive), so the resolver must test the
// DIV/MOD split against its previous resolved token. The raw scan records it without allocating;
// every other word is published directly.
export const F_DIVMOD = 1

// Scans the token that starts at or after `from`, writing its code and span into `out`.
// Returns RAW_OK, LEX_END at the end of the input, or LEX_FAIL with the details in lexError.
// The scan is context-free: it never consults a previous token or a parser slot, and it
// declines exactly the failures the old lexToken declined without them (comment/version,
// string, number, quoted-ident, double-quote, variable, dollar, literal, unicode `u&'`,
// digit-split-word, character), at the same position with the same token text. The DIV/MOD
// ambiguous-word decline needs the previous token, so the stream resolver raises it during
// the fill, on the same ordinal, with the same lexError fields.
export function scanRaw(input: string, from: number, out: RawOut): RawResult {
  const len = input.length
  out.flags = 0
  out.payload = undefined
  let pos = from
  let code = input.charCodeAt(pos)
  // Fast path: no whitespace and no comment introducer at the scan position. The four skipped
  // codes and the three marker codes are the full set skipSpaceComments acts on, so with any
  // other first character the position and code are already final.
  if (code === 32 || code === 9 || code === 10 || code === 13 || code === 35 || code === 45 || code === 47) {
    const decline = DECLINE_POS
    pos = skipSpaceComments(input, from, decline)
    if (pos === -1) return lexFail('comment', decline.pos, input[decline.pos])
    if (pos >= len) return LEX_END
    code = input.charCodeAt(pos)
  } else if (pos >= len) {
    return LEX_END
  }
  const next = input.charCodeAt(pos + 1)
  if (code === 88 || code === 120 || code === 66 || code === 98) {
    if (next === 39) return scanQuotedLiteral(input, pos, out)
  } else if (code === 48 && (next === 120 || next === 98)) {
    return scanPrefixedLiteral(input, pos, out)
  }
  if (code === 39) {
    const str = scanString(input, pos)
    if (str === null) return lexFail('string', pos, input[pos])
    out.code = C_STR
    out.start = pos
    out.end = str.end
    out.payload = str.value
    return RAW_OK
  }
  if (isDigit(code) || (code === 46 && isDigit(next))) {
    const scanned = scanNumber(input, pos)
    if (scanned === null) return lexFail('number', pos, input[pos])
    out.code = C_NUM
    out.start = pos
    out.end = scanned.end
    out.payload = scanned.parts
    return RAW_OK
  }
  if (code === 96) {
    const quoted = scanQuotedIdent(input, pos)
    if (quoted === null || quoted.value.length === 0) return lexFail('quoted-ident', pos, input[pos])
    out.code = C_QIDENT
    out.start = pos
    out.end = quoted.end
    out.payload = quoted.value
    return RAW_OK
  }
  if (code === 34) {
    const dq = scanDoubleQuote(input, pos)
    if (dq === null) return lexFail('double-quote', pos, input[pos])
    out.code = C_DQ
    out.start = pos
    out.end = dq.end
    out.payload = dq.value
    return RAW_OK
  }
  if (code === 64) {
    const variable = scanVariable(input, pos)
    if (variable === null) return lexFail('variable', pos, input[pos])
    out.code = C_VAR
    out.start = pos
    out.end = variable.end
    out.payload = variable
    return RAW_OK
  }
  if (code === 36) {
    // dollar_ident_name: `$`, then a run of [A-Za-z0-9_$\u0080-\uffff] minus a second `$`, and not
    // followed by `$`. `$$` and `$a$b` are syntax errors in Peggy, so they fail the scan here too.
    // The old scan returned it as a plain word token with no decline checks; the codebook has no
    // dedicated `$`-prefixed word, so it maps to C_WORD with no resolver flag.
    let end = pos + 1
    while (end < len) {
      const c = input.charCodeAt(end)
      if (c === 36) return lexFail('dollar-ident', pos, input.slice(pos, end + 1))
      if (!isVarNamePart(c)) break
      end += 1
    }
    out.code = C_WORD
    out.start = pos
    out.end = end
    return RAW_OK
  }
  if (isIdentStart(code)) {
    let end = pos + 1
    // The character pass records the two facts the checks below need without allocating: whether
    // the first letter is D or M case-insensitively (the only letters a DIV/MOD prefix can start
    // with — the resolver check needs the previous token, so it runs in the stream), and where the
    // digit/$ split point sits (the digit-split decline below compares the letters before it, so
    // the span is sliced only for words that actually contain a digit or `$`).
    let splitAt = -1
    if (code === 68 || code === 100 || code === 77 || code === 109) out.flags = F_DIVMOD
    while (end < len) {
      const c = input.charCodeAt(end)
      if (!isIdentPart(c)) break
      if (splitAt < 0 && ((c >= 48 && c <= 57) || c === 36)) splitAt = end
      end += 1
    }
    // `u&'..'` and `U&'..'` are unicode string literals in Peggy, not `u & '..'`. Without a space,
    // a bare `u` or `U` followed by `&'` declines. The spaced forms and `u&"..."` match Peggy as AND.
    // A single-letter U can never carry the DIV/MOD prefix, so running this before the resolver's
    // ambiguous-word check keeps the first-failure reason identical.
    if ((code === 85 || code === 117) && end === pos + 1 && input.charCodeAt(end) === 38 && input.charCodeAt(end + 1) === 39) {
      return lexFail('unicode-string', pos, input.slice(pos, end))
    }
    // DIGIT_SPLIT_KEYWORDS members never start with DIV/MOD, so the same disjointness argument
    // holds for this decline. The letters before the first digit/$ uppercase to the same text the
    // old isDigitSplitWord(upper) compared.
    if (splitAt > pos && DIGIT_SPLIT_KEYWORDS.has(input.slice(pos, splitAt).toUpperCase())) {
      return lexFail('digit-split-word', pos, input.slice(pos, end))
    }
    out.code = wordCodeFor(input, pos, end)
    out.start = pos
    out.end = end
    return RAW_OK
  }
  if (code === 63) {
    out.code = C_PARAM
    out.start = pos
    out.end = pos + 1
    return RAW_OK
  }
  const operator = operatorAt(input, pos, code)
  if (operator === null) return lexFail('character', pos, input[pos])
  out.code = OP_CODE[operator]
  out.start = pos
  out.end = pos + operator.length
  return RAW_OK
}
