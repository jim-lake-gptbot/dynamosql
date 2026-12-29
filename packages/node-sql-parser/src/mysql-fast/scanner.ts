// Lazy tokenizer for the MySQL fast path. The parser asks for one token at a time, so a
// decline at token N costs only the N tokens read before it. No token array is built for
// the rest of the input. A failed scan returns LEX_FAIL and leaves the details in lexError,
// so the failure path builds no object.

import type { NumericParts } from './number'
import RESERVED_WORDS from './reserved-words'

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

// Reserved words that Peggy reads as complete operands, so an operator word can follow them.
// Other reserved words, such as SELECT, AND or FROM, are followed by an identifier.
const OPERAND_KEYWORDS: ReadonlySet<string> = new Set([
  'NULL', 'TRUE', 'FALSE', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER',
  'LOCALTIME', 'LOCALTIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP', 'DEFAULT', 'COLUMN', 'IF',
  'SYSTEM', 'SQL_CALC_FOUND_ROWS', 'SQL_SMALL_RESULT', 'END',
])

// True when the token before a word ends an operand, so an operator may follow it. Peggy
// splits a DIV- or MOD-prefixed word in that position. A missing previous token (start of input)
// counts as an operand, so the word declines.
function endsOperand(prev: Token | undefined): boolean {
  if (prev === undefined) return true
  switch (prev.kind) {
    case 'word': return !RESERVED_WORDS.has(prev.upper) || OPERAND_KEYWORDS.has(prev.upper)
    case 'op': return prev.text === ')'
    default: return true
  }
}

// DIV and MOD are operators only as whole words. Peggy splits a longer word that starts with
// DIV or MOD only where an operator can follow an operand: `1 DIVb`, `a MOD_x`, `a mod1`, `NULL mody`.
// In an identifier position Peggy reads the whole word, as in `SELECT div_x`, `FROM div_t` or
// `SET mod_a = 1`, so the word stays a word there.
function isSplitDivModWord(upper: string, prev: Token | undefined): boolean {
  if (upper === 'DIV' || upper === 'MOD') return false
  if (!upper.startsWith('DIV') && !upper.startsWith('MOD')) return false
  return endsOperand(prev)
}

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

// True when the letters before the word's first digit or `$` are one of the DIGIT_SPLIT_KEYWORDS. A word
// with no digit returns false after reading its characters once, and no string is allocated for it.
function isDigitSplitWord(upper: string): boolean {
  let i = 0
  while (i < upper.length) {
    const c = upper.charCodeAt(i)
    if (isDigit(c) || c === 36) return i > 0 && DIGIT_SPLIT_KEYWORDS.has(upper.slice(0, i))
    i += 1
  }
  return false
}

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

function scanVariable(input: string, start: number): { prefix: '@' | '@@', name: string, members: string[], varForm: 'name' | 'numeric' | 'quoted', quote: string, end: number } | null {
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
function scanQuotedIdent(input: string, start: number): { value: string, end: number } | null {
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
function scanQuotedLiteral(input: string, pos: number): LexResult {
  const hex = (input.charCodeAt(pos) | 32) === 120
  const len = input.length
  const digitsStart = pos + 2
  let end = digitsStart
  while (end < len && (hex ? isHexCode(input.charCodeAt(end)) : isBitCode(input.charCodeAt(end)))) end += 1
  if (input.charCodeAt(end) !== 39) return lexFail('literal', pos, input[pos])
  const digits = input.slice(digitsStart, end)
  if (hex && digits.length % 2 === 1) return lexFail('literal', pos, input.slice(pos, end + 1))
  const after = input.charCodeAt(end + 1)
  if (isIdentPart(after) || after === 39 || after === 46) return lexFail('literal', pos, input.slice(pos, end + 2))
  return tok('lit', pos, end + 1, input.slice(pos, end + 1), undefined, digits, undefined,
    undefined, undefined, undefined, undefined, hex ? 'hex_string' : 'bit_string', undefined)
}

// 0x.. or 0b.. with the digits directly after the prefix. The caller has checked the prefix.
function scanPrefixedLiteral(input: string, pos: number): LexResult {
  const hex = (input.charCodeAt(pos + 1) | 32) === 120
  const len = input.length
  const digitsStart = pos + 2
  let end = digitsStart
  while (end < len && (hex ? isHexCode(input.charCodeAt(end)) : isBitCode(input.charCodeAt(end)))) end += 1
  if (end === digitsStart) return lexFail('literal', pos, input.slice(pos, digitsStart))
  if (end < len && (isIdentPart(input.charCodeAt(end)) || input.charCodeAt(end) === 46)) {
    return lexFail('literal', pos, input.slice(pos, end + 1))
  }
  return tok('lit', pos, end, input.slice(pos, end), undefined, input.slice(digitsStart, end), undefined,
    undefined, undefined, undefined, undefined, hex ? 'full_hex_string' : 'bit_string', undefined)
}

// Returns the token that starts at or after `from`, LEX_END at the end of the input,
// or LEX_FAIL with the details in lexError.
// `prev` is the token read just before `from`, or undefined at the start of the input.
// A parser-supplied exemption from the DIV/MOD word split. The token stream sets it only where the
// grammar expects that word: `modify` is the ALTER action keyword after the table name, and `name`
// is a SET variable name after a scope word. Other positions keep the split.
export type SplitSlot = 'none' | 'modify' | 'name'

// Every token is built here so all kinds share ONE V8 hidden class: a fixed key order in a
// single literal. Readers (isWord, isOp, the expression parsers, the error paths) otherwise see
// nine different maps at the same property load and fall back to megamorphic lookups. Unused
// fields are undefined; nothing outside this scanner enumerates token keys or spreads a token
// into an AST node, so the extra slots are invisible to the outputs.
function tok(
  kind: string, pos: number, end: number, text: string,
  upper: string | undefined, value: string | undefined, parts: NumericParts | undefined,
  prefix: '@' | '@@' | undefined, name: string | undefined, members: string[] | undefined,
  quote: string | undefined, type: string | undefined, varForm: string | undefined,
): Token {
  return { kind, pos, end, text, upper, value, parts, prefix, name, members, quote, type, varForm } as unknown as Token
}

export function lexToken(input: string, from: number, prev: Token | undefined, slot: SplitSlot = 'none'): LexResult {
  const len = input.length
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
    if (next === 39) return scanQuotedLiteral(input, pos)
  } else if (code === 48 && (next === 120 || next === 98)) {
    return scanPrefixedLiteral(input, pos)
  }
  if (code === 39) {
    const str = scanString(input, pos)
    if (str === null) return lexFail('string', pos, input[pos])
    return tok('string', pos, str.end, input.slice(pos, str.end), undefined, str.value, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined)
  }
  if (isDigit(code) || (code === 46 && isDigit(next))) {
    const scanned = scanNumber(input, pos)
    if (scanned === null) return lexFail('number', pos, input[pos])
    // A plain integer's token text is exactly scanNumber's intDigits slice, so the second slice
    // is skipped. Dot or exponent forms keep their own text slice. Same string content either way.
    const parts = scanned.parts
    const plainInt = !parts.dot && parts.exp === null && parts.intDigits.length === scanned.end - pos
    return tok('number', pos, scanned.end, plainInt ? parts.intDigits : input.slice(pos, scanned.end),
      undefined, undefined, parts, undefined, undefined, undefined, undefined, undefined, undefined)
  }
  if (code === 96) {
    const quoted = scanQuotedIdent(input, pos)
    if (quoted === null || quoted.value.length === 0) return lexFail('quoted-ident', pos, input[pos])
    return tok('qident', pos, quoted.end, input.slice(pos, quoted.end), undefined, quoted.value, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined)
  }
  if (code === 34) {
    const dq = scanDoubleQuote(input, pos)
    if (dq === null) return lexFail('double-quote', pos, input[pos])
    return tok('dq', pos, dq.end, input.slice(pos, dq.end), undefined, dq.value, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined)
  }
  if (code === 64) {
    const variable = scanVariable(input, pos)
    if (variable === null) return lexFail('variable', pos, input[pos])
    return tok('var', pos, variable.end, input.slice(pos, variable.end), undefined, undefined, undefined,
      variable.prefix, variable.name, variable.members, variable.quote, undefined, variable.varForm)
  }
  if (code === 36) {
    // dollar_ident_name: `$`, then a run of [A-Za-z0-9_$\u0080-\uffff] minus a second `$`, and not
    // followed by `$`. `$$` and `$a$b` are syntax errors in Peggy, so they fail the scan here too.
    let end = pos + 1
    while (end < len) {
      const c = input.charCodeAt(end)
      if (c === 36) return lexFail('dollar-ident', pos, input.slice(pos, end + 1))
      if (!isVarNamePart(c)) break
      end += 1
    }
    const text = input.slice(pos, end)
    return tok('word', pos, end, text, text.toUpperCase(), undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined)
  }
  if (isIdentStart(code)) {
    let end = pos + 1
    // Track whether the word has any lowercase ASCII letter. A word with none is its own
    // uppercase form, so the toUpperCase call (and its new string) is skipped. isIdentPart is
    // ASCII-only, so every character here is a letter, digit, `_` or `$`.
    // The same pass also records the two facts the decline checks below need: whether any digit
    // or `$` appears (isDigitSplitWord scans for exactly that first), and whether the first letter
    // is D or M case-insensitively (the only letters a DIV/MOD prefix can start with). Skipping the
    // separate character scans does not change any result: both checks return false without them.
    let lower = code >= 97
    let digitOrDollar = false
    const couldDivMod = code === 68 || code === 100 || code === 77 || code === 109
    while (end < len) {
      const c = input.charCodeAt(end)
      if (!isIdentPart(c)) break
      if (c >= 97) lower = true
      else if ((c >= 48 && c <= 57) || c === 36) digitOrDollar = true
      end += 1
    }
    const text = input.slice(pos, end)
    const upper = lower ? text.toUpperCase() : text
    // MODE in LOCK IN SHARE MODE is not a split MOD operand. Only that exact preceding text counts.
    const lockInShareMode = upper === 'MODE' && prev?.kind === 'word' && prev.upper === 'SHARE' &&
      /\bLOCK\s+IN\s+$/i.test(input.slice(0, prev.pos))
    // MODE in MATCH ... AGAINST (... IN BOOLEAN MODE) or IN NATURAL LANGUAGE MODE is not a split MOD
    // operand either. Only those exact preceding words count.
    const matchMode = upper === 'MODE' && prev?.kind === 'word' &&
      (prev.upper === 'BOOLEAN' || prev.upper === 'LANGUAGE') &&
      /\bIN\s+(NATURAL\s+)?$/i.test(input.slice(0, prev.pos))
    const exempt = slot === 'name' || (slot === 'modify' && upper === 'MODIFY') || lockInShareMode || matchMode
    if (!exempt && couldDivMod && isSplitDivModWord(upper, prev)) return lexFail('ambiguous-word', pos, text)
    // `u&'..'` and `U&'..'` are unicode string literals in Peggy, not `u & '..'`. Without a space,
    // a bare `u` or `U` followed by `&'` declines. The spaced forms and `u&"..."` match Peggy as AND.
    if (upper === 'U' && end === pos + 1 && input.charCodeAt(end) === 38 && input.charCodeAt(end + 1) === 39) {
      return lexFail('unicode-string', pos, text)
    }
    if (digitOrDollar && isDigitSplitWord(upper)) return lexFail('digit-split-word', pos, text)
    return tok('word', pos, end, text, upper, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined)
  }
  if (code === 63) return tok('param', pos, pos + 1, '?', undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined)
  const operator = operatorAt(input, pos, code)
  if (operator === null) return lexFail('character', pos, input[pos])
  return tok('op', pos, pos + operator.length, operator, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined)
}
