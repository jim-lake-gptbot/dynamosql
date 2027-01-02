// Shared optimizer hint reader for the Peggy MySQL grammar and the native fast parser.
// readHintBody decodes the text between `/*+` and the first `*/` into structured hints that follow
// the MySQL 8.4 hint grammar (sql/sql_hints.yy). scripts/grammar.js inlines this file into
// pegjs/mysql.pegjs, so it must stay self-contained: no imports, and only the readHintBody export.

const UINT32_MAX = 4294967295
const UINT64_MAX = BigInt('18446744073709551615')
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER)
// A scaled value must stay below 2^63, as the server checks against LLONG_MAX_DOUBLE.
const SCALED_LIMIT = BigInt('9223372036854775808')
const KIB = 1024
const MIB = KIB * KIB
const GIB = MIB * KIB
const SCALE_FACTORS = { K: BigInt(KIB), M: BigInt(MIB), G: BigInt(GIB) }
const MAX_TIMEOUT_DIGITS = 10
const NO_CODE = -1
const SEMIJOIN_STRATEGIES = new Set(['FIRSTMATCH', 'LOOSESCAN', 'MATERIALIZATION', 'DUPSWEEDOUT'])
const SUBQUERY_STRATEGIES = new Set(['MATERIALIZATION', 'INTOEXISTS'])

// Character codes used by the scanner.
const CODE = {
  TAB        : 9, LF         : 10, CR         : 13, SPACE      : 32, DQUOTE     : 34, DOLLAR     : 36, SQUOTE     : 39, LPAREN     : 40, RPAREN     : 41,
  COMMA      : 44, DOT        : 46, ZERO       : 48, NINE       : 57, EQUALS     : 61, AT         : 64, UPPER_A    : 65, UPPER_Z    : 90,
  BACKSLASH  : 92, UNDERSCORE : 95, BACKTICK   : 96, LOWER_A    : 97, LOWER_Z    : 122,
}

function isSpaceCode(code) {
  return code === CODE.SPACE || code === CODE.TAB || code === CODE.LF || code === CODE.CR
}
function isDigitCode(code) {
  return code >= CODE.ZERO && code <= CODE.NINE
}
function isNameStartCode(code) {
  return (code >= CODE.UPPER_A && code <= CODE.UPPER_Z) || (code >= CODE.LOWER_A && code <= CODE.LOWER_Z) || code === CODE.UNDERSCORE
}
function isNamePartCode(code) {
  return isNameStartCode(code) || isDigitCode(code) || code === CODE.DOLLAR
}

// The scanner state is { input, pos, end }. pos moves forward only.
function peekCode(scan) {
  return scan.pos < scan.end ? scan.input.charCodeAt(scan.pos) : NO_CODE
}

function skipSpace(scan) {
  while (scan.pos < scan.end && isSpaceCode(scan.input.charCodeAt(scan.pos))) scan.pos += 1
}

// Consumes whitespace and reports whether it was present, or the next token is `)`.
function skipRequiredSpace(scan) {
  const from = scan.pos
  skipSpace(scan)
  return scan.pos > from || peekCode(scan) === CODE.RPAREN
}

function consumeCode(scan, code) {
  skipSpace(scan)
  if (peekCode(scan) !== code) return false
  scan.pos += 1
  return true
}

// Consumes `(` and the whitespace after it, so every reader starts at its first token.
function openParen(scan) {
  if (!consumeCode(scan, CODE.LPAREN)) return false
  skipSpace(scan)
  return true
}

function closeParen(scan) {
  return consumeCode(scan, CODE.RPAREN)
}

// Consumes a comma and the whitespace after it. Returns false, with only whitespace consumed,
// when the next token is not a comma.
function hintComma(scan) {
  skipSpace(scan)
  if (peekCode(scan) !== CODE.COMMA) return false
  scan.pos += 1
  skipSpace(scan)
  return true
}

function unescapeCode(letter) {
  switch (letter) {
    case '0': return '\\0'
    case 'b': return '\\b'
    case 'n': return '\\n'
    case 'r': return '\\r'
    case 't': return '\\t'
    case 'Z': return '\\x1a'
    default: return letter
  }
}

// Reads a quoted run that starts at scan.pos. A doubled quote character stands for one quote. A
// backslash escapes the next character when `backslash` is true. Returns null when the run is not
// terminated. scan.pos moves past the closing quote only on success.
function readQuoted(scan, quote, backslash) {
  const { input, end } = scan
  let out = ''
  let from = scan.pos + 1
  let index = from
  while (index < end) {
    const code = input.charCodeAt(index)
    if (code === quote) {
      out += input.slice(from, index)
      if (index + 1 < end && input.charCodeAt(index + 1) === quote) {
        out += input.charAt(index)
        index += 2
        from = index
      } else {
        scan.pos = index + 1
        return out
      }
    } else if (code === CODE.BACKSLASH && backslash) {
      if (index + 1 >= end) return null
      out += input.slice(from, index) + unescapeCode(input.charAt(index + 1))
      index += 2
      from = index
    } else {
      index += 1
    }
  }
  return null
}

// An unquoted NAME. Returns null when there is none.
function readName(scan) {
  if (!isNameStartCode(peekCode(scan))) return null
  const start = scan.pos
  while (scan.pos < scan.end && isNamePartCode(scan.input.charCodeAt(scan.pos))) scan.pos += 1
  return scan.input.slice(start, scan.pos)
}

// A bare name, or the text of a backtick-quoted identifier. Returns null when there is none.
function readIdent(scan) {
  if (peekCode(scan) === CODE.BACKTICK) {
    const text = readQuoted(scan, CODE.BACKTICK, false)
    return text === null || text === '' ? null : text
  }
  return readName(scan)
}

// Reads `@qb` at scan.pos, which must be `@`. The scope name is an identifier with no space after `@`.
function readBlock(scan) {
  scan.pos += 1
  return readIdent(scan)
}

// Reads an optional leading `@qb` scope, then the whitespace before the first argument. Returns ''
// when there is no leading scope, and null on a syntax error.
function readLeadingBlock(scan) {
  if (peekCode(scan) !== CODE.AT) return ''
  const queryBlock = readBlock(scan)
  if (queryBlock === null || !skipRequiredSpace(scan)) return null
  return queryBlock
}

// Adds queryBlock to a hint only when the hint has a leading scope.
function withBlock(hint, queryBlock) {
  if (queryBlock !== '') hint.queryBlock = queryBlock
  return hint
}

// Reads `table` or `table@qb`. Returns { table } or { table, queryBlock }, or null.
function readTableRef(scan) {
  const table = readIdent(scan)
  if (table === null) return null
  if (peekCode(scan) !== CODE.AT) return { table }
  const queryBlock = readBlock(scan)
  return queryBlock === null ? null : { table, queryBlock }
}

function readTableList(scan, name) {
  if (!openParen(scan)) return null
  const queryBlock = readLeadingBlock(scan)
  if (queryBlock === null) return null
  const tables = []
  if (peekCode(scan) !== CODE.RPAREN) {
    for (;;) {
      const ref = readTableRef(scan)
      if (ref === null || (queryBlock !== '' && 'queryBlock' in ref)) return null
      tables.push(ref)
      if (!hintComma(scan)) break
    }
  }
  if (!closeParen(scan)) return null
  return withBlock({ name, tables }, queryBlock)
}

function readIndex(scan, name) {
  if (!openParen(scan)) return null
  const queryBlock = readLeadingBlock(scan)
  if (queryBlock === null) return null
  const table = readTableRef(scan)
  if (table === null || (queryBlock !== '' && 'queryBlock' in table)) return null
  const indexes = []
  const afterTable = scan.pos
  skipSpace(scan)
  if (peekCode(scan) !== CODE.RPAREN) {
    // The index list follows the table after whitespace, and its items are separated by commas.
    if (scan.pos === afterTable) return null
    for (;;) {
      const index = readIdent(scan)
      if (index === null) return null
      indexes.push(index)
      if (!hintComma(scan)) break
    }
  }
  if (!closeParen(scan)) return null
  return withBlock({ name, table, indexes }, queryBlock)
}

function readFixedOrder(scan, name) {
  if (!openParen(scan)) return null
  const queryBlock = readLeadingBlock(scan)
  if (queryBlock === null || !closeParen(scan)) return null
  return withBlock({ name }, queryBlock)
}

function readSemijoin(scan, name) {
  if (!openParen(scan)) return null
  const queryBlock = readLeadingBlock(scan)
  if (queryBlock === null) return null
  const strategies = []
  if (peekCode(scan) !== CODE.RPAREN) {
    for (;;) {
      const word = readName(scan)
      const strategy = word === null ? '' : word.toUpperCase()
      if (!SEMIJOIN_STRATEGIES.has(strategy)) return null
      strategies.push(strategy)
      if (!hintComma(scan)) break
    }
  }
  if (!closeParen(scan)) return null
  return withBlock({ name, strategies }, queryBlock)
}

function readSubquery(scan, name) {
  if (!openParen(scan)) return null
  const queryBlock = readLeadingBlock(scan)
  if (queryBlock === null) return null
  const word = readName(scan)
  const strategy = word === null ? '' : word.toUpperCase()
  if (!SUBQUERY_STRATEGIES.has(strategy) || !closeParen(scan)) return null
  return withBlock({ name, strategy }, queryBlock)
}

function readQbName(scan, name) {
  if (!openParen(scan)) return null
  const queryBlock = readIdent(scan)
  if (queryBlock === null || !closeParen(scan)) return null
  return { name, queryBlock }
}

function readResourceGroup(scan, name) {
  if (!openParen(scan)) return null
  const group = readIdent(scan)
  if (group === null || !closeParen(scan)) return null
  return { name, group }
}

function readMaxExecutionTime(scan, name) {
  if (!openParen(scan)) return null
  const start = scan.pos
  while (isDigitCode(peekCode(scan))) scan.pos += 1
  const digitEnd = scan.pos
  if (digitEnd === start || isNamePartCode(peekCode(scan)) || !closeParen(scan)) return null
  // Strip leading zeros so that a long run of zeros does not count as a large value.
  const digits = scan.input.slice(start, digitEnd).replace(/^0+(?=\d)/, '')
  // MySQL 8.4 reports an oversized value as a syntax error, so the hint list stops here.
  if (digits.length > MAX_TIMEOUT_DIGITS || Number(digits) > UINT32_MAX) return null
  return { name, value: Number(digits) }
}

// An integer with an optional K, M or G scale (scale is '' when absent). Returns a number when it
// is a safe integer, and an exact decimal string otherwise. Returns null when the value is out of
// range for the server.
function integerValue(digits, scale) {
  const count = BigInt(digits)
  if (count > UINT64_MAX) return null
  if (scale !== '' && count * SCALE_FACTORS[scale] >= SCALED_LIMIT) return null
  const value = count <= MAX_SAFE_BIG ?
    { type: 'number', value: Number(count) } :
    { type: 'large_number', value: count.toString() }
  if (scale !== '') value.scale = scale
  return value
}

// A SET_VAR value after `=`. Quoted text is a string. A bare or backtick-quoted word is an
// identifier. A digit run can be an integer, an integer with a K, M or G scale, or a decimal.
function readValue(scan) {
  const code = peekCode(scan)
  if (code === CODE.SQUOTE || code === CODE.DQUOTE) {
    const text = readQuoted(scan, code, true)
    return text === null ? null : { type: 'string', value: text }
  }
  if (code === CODE.BACKTICK || isNameStartCode(code)) {
    const id = readIdent(scan)
    return id === null ? null : { type: 'identifier', value: id }
  }
  if (!isDigitCode(code)) return null
  const start = scan.pos
  while (scan.pos < scan.end && isNamePartCode(scan.input.charCodeAt(scan.pos))) scan.pos += 1
  const word = scan.input.slice(start, scan.pos)
  if (/^\d+$/.test(word)) {
    if (peekCode(scan) === CODE.DOT && scan.pos + 1 < scan.end && isDigitCode(scan.input.charCodeAt(scan.pos + 1))) {
      scan.pos += 1
      const fracStart = scan.pos
      while (isDigitCode(peekCode(scan))) scan.pos += 1
      if (isNamePartCode(peekCode(scan))) return null
      return { type: 'decimal', value: `${word}.${scan.input.slice(fracStart, scan.pos)}` }
    }
    return integerValue(word, '')
  }
  if (/^\d+[KMG]$/.test(word)) {
    const last = word.length - 1
    return integerValue(word.slice(0, last), word.slice(last))
  }
  return { type: 'identifier', value: word }
}

function readSetVar(scan, name) {
  if (!openParen(scan)) return null
  const variable = readIdent(scan)
  if (variable === null) return null
  if (!consumeCode(scan, CODE.EQUALS)) return null
  skipSpace(scan)
  const value = readValue(scan)
  if (value === null || !closeParen(scan)) return null
  return { name, variable, value }
}

function readGenericHint(scan, name) {
  if (!consumeCode(scan, CODE.LPAREN)) return { name, raw: null }
  const start = scan.pos
  let depth = 1
  while (scan.pos < scan.end && depth > 0) {
    const code = scan.input.charCodeAt(scan.pos)
    // Quoted parentheses are data. Keep the original bytes in the final raw slice.
    if (code === CODE.SQUOTE || code === CODE.DQUOTE || code === CODE.BACKTICK) {
      if (readQuoted(scan, code, code !== CODE.BACKTICK) === null) return null
      continue
    }
    if (code === CODE.LPAREN) depth += 1
    else if (code === CODE.RPAREN) depth -= 1
    scan.pos += 1
  }
  if (depth > 0) return null
  return { name, raw: scan.input.slice(start, scan.pos - 1) }
}

const TABLE_HINTS = [
  'JOIN_PREFIX', 'JOIN_ORDER', 'JOIN_SUFFIX', 'BKA', 'NO_BKA', 'BNL', 'NO_BNL', 'HASH_JOIN', 'NO_HASH_JOIN',
  'MERGE', 'NO_MERGE', 'DERIVED_CONDITION_PUSHDOWN', 'NO_DERIVED_CONDITION_PUSHDOWN',
]
const INDEX_HINTS = [
  'INDEX', 'NO_INDEX', 'INDEX_MERGE', 'NO_INDEX_MERGE', 'MRR', 'NO_MRR', 'SKIP_SCAN', 'NO_SKIP_SCAN',
  'JOIN_INDEX', 'NO_JOIN_INDEX', 'GROUP_INDEX', 'NO_GROUP_INDEX', 'ORDER_INDEX', 'NO_ORDER_INDEX',
  'NO_ICP', 'NO_RANGE_OPTIMIZATION',
]
const HINT_READERS = new Map([
  ...TABLE_HINTS.map(name => [name, readTableList]),
  ...INDEX_HINTS.map(name => [name, readIndex]),
  ['JOIN_FIXED_ORDER', readFixedOrder],
  ['SEMIJOIN', readSemijoin], ['NO_SEMIJOIN', readSemijoin],
  ['SUBQUERY', readSubquery],
  ['QB_NAME', readQbName],
  ['RESOURCE_GROUP', readResourceGroup],
  ['MAX_EXECUTION_TIME', readMaxExecutionTime],
  ['SET_VAR', readSetVar],
])

function readHint(scan, name) {
  const reader = HINT_READERS.get(name) ?? readGenericHint
  return reader(scan, name)
}

// Reads the hints in input[start, end), where end is the offset of the first `*/`. Hints are
// separated by whitespace or nothing at all. Reading stops at the first syntax error, and the hints
// before it are kept. Returns null when there is no valid first hint.
export function readHintBody(input, start, end) {
  const scan = { input, pos: start, end }
  const hints = []
  for (;;) {
    skipSpace(scan)
    if (scan.pos >= end) break
    const word = readName(scan)
    if (word === null) break
    const name = word.toUpperCase()
    const hint = readHint(scan, name)
    if (hint === null) break
    hints.push(hint)
  }
  return hints.length > 0 ? hints : null
}
