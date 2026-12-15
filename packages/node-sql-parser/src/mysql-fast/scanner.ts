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

export type Token = StringToken | NumberToken | WordToken | OperatorToken | QuotedIdentToken | DoubleQuoteToken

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
  if (isIdentStart(code)) {
    let end = pos + 1
    while (end < len && isIdentPart(input.charCodeAt(end))) end += 1
    const text = input.slice(pos, end)
    const upper = text.toUpperCase()
    if (isAmbiguousOperatorPrefix(upper)) return lexFail('ambiguous-word', pos, text)
    return { kind: 'word', text, upper, pos, end }
  }
  const operator = operatorAt(input, pos, code)
  if (operator === null) return lexFail('character', pos, input[pos])
  if (operator === '->') return lexFail('arrow', pos, operator)
  return { kind: 'op', text: operator, pos, end: pos + operator.length }
}
