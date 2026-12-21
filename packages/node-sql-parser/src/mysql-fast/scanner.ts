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
export interface VariableToken {
  kind: 'var'
  prefix: '@' | '@@'
  name: string
  members: string[]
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

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code) || code === 36
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

// `--` starts a comment only when the next character is whitespace, a control character or the
// end of input, as in MySQL. `1--2` is subtraction of -2, and `--?` is a negated parameter.
function isDashComment(input: string, pos: number): boolean {
  if (input.charCodeAt(pos) !== 45 || input.charCodeAt(pos + 1) !== 45) return false
  if (pos + 2 >= input.length) return true
  const after = input.charCodeAt(pos + 2)
  return after <= 32 || after === 127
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
// up, as the Peggy rule [A-Za-z0-9_$\u0080-\uffff] allows.
function isVarNamePart(code: number): boolean {
  return isIdentPart(code) || code >= 0x80
}

// Body of `@name`, `@@name`, `@name.part...` after the sigil(s). Mirrors the Peggy rules
// var_dot_name, without_prefix_var_decl and mem_chain. Returns null for any form Peggy would
// not parse as a variable here: no name, a digit or quote or backtick start, `$` start, or a
// leading dot after `@@`. The caller turns null into a decline. The grammar allows no whitespace.
//
// A single `@` may start with a dot (`@.1`, `@.x`, `@.`). That name is the whole run of name
// characters and dots, so its members stay empty. After an identifier, each dotted member is a
// run of name characters that may start with a digit or be empty (`@a.1`, `@a..b`, `@a.`).
function scanVariable(input: string, start: number): { prefix: '@' | '@@', name: string, members: string[], end: number } | null {
  const len = input.length
  let pos = start + 1
  let prefix: '@' | '@@' = '@'
  if (input.charCodeAt(pos) === 64) {
    prefix = '@@'
    pos += 1
  }
  const nameStart = pos
  if (input.charCodeAt(pos) === 46) {
    if (prefix === '@@') return null
    while (pos < len && (isVarNamePart(input.charCodeAt(pos)) || input.charCodeAt(pos) === 46)) pos += 1
    return { prefix, name: input.slice(nameStart, pos), members: [], end: pos }
  }
  if (!isVarNameStart(input.charCodeAt(pos))) return null
  pos += 1
  while (pos < len && isVarNamePart(input.charCodeAt(pos))) pos += 1
  const name = input.slice(nameStart, pos)
  const members: string[] = []
  while (input.charCodeAt(pos) === 46) {
    const partStart = pos + 1
    let end = partStart
    while (end < len && isVarNamePart(input.charCodeAt(end))) end += 1
    if (end === partStart && prefix === '@@') return null
    members.push(input.slice(partStart, end))
    pos = end
  }
  return { prefix, name, members, end: pos }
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
// the backslash and the character as typed.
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

// Body of a single-quoted or double-quoted text, closed by `quote` (39 or 34). A doubled quote is kept
// as two quote characters. A backslash escape follows escapedControl. A raw control character is kept for
// a single-quoted text. For a double-quoted text, only a raw line feed is kept. Raw non-ASCII characters
// (including surrogate pairs) are kept as typed. Returns null for a backslash at the end of the input, a
// backslash before a control character, a control character that is not kept, or an unterminated text.
function scanQuoted(input: string, start: number, quote: number): { value: string, end: number } | null {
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

// Digits of a numeric literal, following the `number` rule in pegjs/mysql.pegjs.
// The sign is not part of the token. The parser attaches it when the grammar does.
function scanNumber(input: string, start: number): { parts: NumericParts, end: number } | null {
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
  return {
    kind: 'lit',
    type: hex ? 'hex_string' : 'bit_string',
    value: digits,
    text: input.slice(pos, end + 1),
    pos,
    end: end + 1,
  }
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
  return {
    kind: 'lit',
    type: hex ? 'full_hex_string' : 'bit_string',
    value: input.slice(digitsStart, end),
    text: input.slice(pos, end),
    pos,
    end,
  }
}

// Returns the token that starts at or after `from`, LEX_END at the end of the input,
// or LEX_FAIL with the details in lexError.
// `prev` is the token read just before `from`, or undefined at the start of the input.
// A parser-supplied exemption from the DIV/MOD word split. The token stream sets it only where the
// grammar expects that word: `modify` is the ALTER action keyword after the table name, and `name`
// is a SET variable name after a scope word. Other positions keep the split.
export type SplitSlot = 'none' | 'modify' | 'name'

export function lexToken(input: string, from: number, prev: Token | undefined, slot: SplitSlot = 'none'): LexResult {
  const len = input.length
  let pos = from
  while (pos < len && isSpace(input.charCodeAt(pos))) pos += 1
  if (pos >= len) return LEX_END
  const code = input.charCodeAt(pos)
  const next = input.charCodeAt(pos + 1)
  if (isDashComment(input, pos) || (code === 47 && next === 42) || code === 35) {
    return lexFail('comment', pos, input[pos])
  }
  if (code === 88 || code === 120 || code === 66 || code === 98) {
    if (next === 39) return scanQuotedLiteral(input, pos)
  } else if (code === 48 && (next === 120 || next === 98)) {
    return scanPrefixedLiteral(input, pos)
  }
  if (code === 39) {
    const str = scanString(input, pos)
    if (str === null) return lexFail('string', pos, input[pos])
    return { kind: 'string', value: str.value, text: input.slice(pos, str.end), pos, end: str.end }
  }
  if (isDigit(code) || (code === 46 && isDigit(next))) {
    const scanned = scanNumber(input, pos)
    if (scanned === null) return lexFail('number', pos, input[pos])
    return { kind: 'number', parts: scanned.parts, text: input.slice(pos, scanned.end), pos, end: scanned.end }
  }
  if (code === 96) {
    const quoted = scanQuotedIdent(input, pos)
    if (quoted === null || quoted.value.length === 0) return lexFail('quoted-ident', pos, input[pos])
    return { kind: 'qident', value: quoted.value, text: input.slice(pos, quoted.end), pos, end: quoted.end }
  }
  if (code === 34) {
    const dq = scanDoubleQuote(input, pos)
    if (dq === null) return lexFail('double-quote', pos, input[pos])
    return { kind: 'dq', value: dq.value, text: input.slice(pos, dq.end), pos, end: dq.end }
  }
  if (code === 64) {
    const variable = scanVariable(input, pos)
    if (variable === null) return lexFail('variable', pos, input[pos])
    return { kind: 'var', prefix: variable.prefix, name: variable.name, members: variable.members, text: input.slice(pos, variable.end), pos, end: variable.end }
  }
  if (isIdentStart(code)) {
    let end = pos + 1
    // Track whether the word has any lowercase ASCII letter. A word with none is its own
    // uppercase form, so the toUpperCase call (and its new string) is skipped. isIdentPart is
    // ASCII-only, so every character here is a letter, digit, `_` or `$`.
    let lower = code >= 97
    while (end < len) {
      const c = input.charCodeAt(end)
      if (!isIdentPart(c)) break
      if (c >= 97) lower = true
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
    if (!exempt && isSplitDivModWord(upper, prev)) return lexFail('ambiguous-word', pos, text)
    // `u&'..'` and `U&'..'` are unicode string literals in Peggy, not `u & '..'`. Without a space,
    // a bare `u` or `U` followed by `&'` declines. The spaced forms and `u&"..."` match Peggy as AND.
    if (upper === 'U' && end === pos + 1 && input.charCodeAt(end) === 38 && input.charCodeAt(end + 1) === 39) {
      return lexFail('unicode-string', pos, text)
    }
    if (isDigitSplitWord(upper)) return lexFail('digit-split-word', pos, text)
    return { kind: 'word', text, upper, pos, end }
  }
  if (code === 63) return { kind: 'param', text: '?', pos, end: pos + 1 }
  const operator = operatorAt(input, pos, code)
  if (operator === null) return lexFail('character', pos, input[pos])
  return { kind: 'op', text: operator, pos, end: pos + operator.length }
}
