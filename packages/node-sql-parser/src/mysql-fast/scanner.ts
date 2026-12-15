// Lazy tokenizer for the MySQL fast path. The parser asks for one token at a time, so a
// decline at token N costs only the N tokens read before it. No token array is built for
// the rest of the input. A failed scan returns LEX_FAIL and leaves the details in lexError,
// so the failure path builds no object.

import type { NumericParts } from './number'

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

export type Token = StringToken | NumberToken | WordToken | OperatorToken | QuotedIdentToken | DoubleQuoteToken | VariableToken | LiteralToken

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

// Printable ASCII only. A backslash, a control character, or a non-ASCII character
// declines, because the escape rules are not reproduced here.
function isPlainCode(code: number): boolean {
  return code !== 92 && code >= 0x20 && code <= 0x7e
}

// DIV and MOD are operators only as whole words. A longer word that starts with
// either one could parse differently in the grammar, so those words decline.
function isAmbiguousOperatorPrefix(upper: string): boolean {
  if (upper === 'DIV' || upper === 'MOD') return false
  return upper.startsWith('DIV') || upper.startsWith('MOD')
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

// Body of `@name`, `@@name`, `@name.part...` after the sigil(s). Returns null for any form
// Peggy rejects: no name, a digit, a quote or backtick start, `$` start, or a dot without a
// name part. The caller turns null into a decline. The grammar allows no whitespace here.
function scanVariable(input: string, start: number): { prefix: '@' | '@@', name: string, members: string[], end: number } | null {
  const len = input.length
  let pos = start + 1
  let prefix: '@' | '@@' = '@'
  if (input.charCodeAt(pos) === 64) {
    prefix = '@@'
    pos += 1
  }
  const nameStart = pos
  if (!isVarNameStart(input.charCodeAt(pos))) return null
  pos += 1
  while (pos < len && isVarNamePart(input.charCodeAt(pos))) pos += 1
  const name = input.slice(nameStart, pos)
  const members: string[] = []
  while (input.charCodeAt(pos) === 46) {
    const partStart = pos + 1
    if (!isVarNameStart(input.charCodeAt(partStart))) return null
    let end = partStart + 1
    while (end < len && isVarNamePart(input.charCodeAt(end))) end += 1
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
      return next === 62 ? '->' : '-'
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
    default: return null
  }
}

// Body of a single-quoted string. The grammar keeps `''` as two quote characters
// in the value. Returns null for a backslash, a control character, a non-ASCII
// character, or an unterminated string.
function scanString(input: string, start: number): { value: string, end: number } | null {
  let pos = start + 1
  let run = pos
  let value = ''
  while (pos < input.length) {
    const code = input.charCodeAt(pos)
    if (code === 39) {
      if (input.charCodeAt(pos + 1) === 39) {
        value += input.slice(run, pos) + '\'\''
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

// Body of a double-quoted text. Declines on backslash or a control or non-ASCII character,
// as the single-quote string scanner does.
function scanDoubleQuote(input: string, start: number): { value: string, end: number } | null {
  let pos = start + 1
  let run = pos
  let value = ''
  while (pos < input.length) {
    const code = input.charCodeAt(pos)
    if (code === 34) {
      if (input.charCodeAt(pos + 1) === 34) {
        value += input.slice(run, pos) + '""'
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
export function lexToken(input: string, from: number): LexResult {
  const len = input.length
  let pos = from
  while (pos < len && isSpace(input.charCodeAt(pos))) pos += 1
  if (pos >= len) return LEX_END
  const code = input.charCodeAt(pos)
  const next = input.charCodeAt(pos + 1)
  if ((code === 45 && next === 45) || (code === 47 && next === 42) || code === 35) {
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
    if (isAmbiguousOperatorPrefix(upper)) return lexFail('ambiguous-word', pos, text)
    return { kind: 'word', text, upper, pos, end }
  }
  const operator = operatorAt(input, pos, code)
  if (operator === null) return lexFail('character', pos, input[pos])
  if (operator === '->') return lexFail('arrow', pos, operator)
  return { kind: 'op', text: operator, pos, end: pos + operator.length }
}
