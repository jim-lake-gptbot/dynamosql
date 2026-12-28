// Shared MySQL version-comment expander for the Peggy grammar and the native fast parser.
// MySQL executable comments `/*!NNNNN ... */` are expanded before parsing. The parser models
// MySQL 8.4.11, so a comment with no version, or a version <= 80411, runs its contents, and a
// larger version is skipped as an ordinary comment. The expanded text is the same length as the
// input and every replaced character becomes a space (newlines are kept), so offsets and line
// numbers still point into the original SQL. Strings, backtick identifiers, line comments and
// ordinary comments inside the contents are honoured. An unterminated version comment stops the
// expansion and is left as-is, so the usual syntax error still applies.
// Start offsets of the blanked version-comment delimiters and skipped comments. Each one is a token
// to MySQL, so it closes an optimizer hint window even though the parser now sees spaces there.
// scripts/grammar.js inlines this file into pegjs/mysql.pegjs, so it must stay self-contained:
// no imports, and only the two function exports. The mark list is per-call: every
// expandVersionComments invocation resets it, and versionMarkBetween reads the latest expansion.

// Sentinel for "no closer / nothing starts here".
const NOT_FOUND = -1
// Length of the `/*!` introducer, of the `*/` closer, and of a five- or six-digit version.
const MARK_LENGTH = 3
const CLOSER_LENGTH = 2
const VERSION_MIN_DIGITS = 5
const VERSION_MAX_DIGITS = 6
// The modelled server version (8.4.11). Comments gated to a later version are skipped.
const MODELLED_VERSION = 80411
// Whitespace between the version digits and the body (the grammar's isSpace set, wider than __).
const SPACE_CODES = new Set([' ', '\t', '\n', '\r', '\f', '\v'])

let versionCommentMarks = []

// True when a blanked version-comment delimiter starts in [fromPos, toPos): the hint window was
// closed there.
export function versionMarkBetween(fromPos, toPos) {
  for (const mark of versionCommentMarks) if (mark >= fromPos && mark < toPos) return true
  return false
}

function isDigitChar(chr) {
  return chr >= '0' && chr <= '9'
}

function isSpaceChar(chr) {
  return SPACE_CODES.has(chr)
}

// Returns the index just past a quoted string, backtick identifier, line comment or ordinary
// block comment that starts at startAt, or NOT_FOUND when none starts there.
function skipLiteralOrComment(sql, total, startAt) {
  const head = sql[startAt]
  if (head === '\'' || head === '"' || head === '`') {
    let scan = startAt + 1
    while (scan < total) {
      const cur = sql[scan]
      if (cur === '\\' && head !== '`') {
        scan += 2
      } else if (cur === head) {
        if (sql[scan + 1] === head) scan += 2
        else return scan + 1
      } else {
        scan += 1
      }
    }
    return total
  }
  if (head === '#' || (head === '-' && sql[startAt + 1] === '-' && (startAt + 2 >= total || isSpaceChar(sql[startAt + 2])))) {
    let scan = startAt
    while (scan < total && sql[scan] !== '\n' && sql[scan] !== '\r') scan += 1
    return scan
  }
  if (head === '/' && sql[startAt + 1] === '*') {
    const close = sql.indexOf('*/', startAt + 2)
    return close < 0 ? total : close + CLOSER_LENGTH
  }
  return NOT_FOUND
}

// Finds the first `*/` at the top level of a comment body that starts at bodyStart, or NOT_FOUND.
function findTopLevelClose(sql, total, bodyStart) {
  let scan = bodyStart
  while (scan < total) {
    if (sql[scan] === '*' && sql[scan + 1] === '/') return scan
    const jump = skipLiteralOrComment(sql, total, scan)
    scan = jump > scan ? jump : scan + 1
  }
  return NOT_FOUND
}

export function expandVersionComments(sql) {
  if (sql.indexOf('/*!') < 0) {
    // No version comment: the marks of an earlier expansion are already stale, and no reader may
    // see them. Clearing in place keeps the (usually empty) array instead of allocating one.
    if (versionCommentMarks.length > 0) versionCommentMarks.length = 0
    return sql
  }
  versionCommentMarks = []
  const total = sql.length
  const chars = sql.split('')
  let changed = false
  // Blanks [blankFrom, blankTo), keeping newlines so line numbers also stay true.
  function blankRange(blankFrom, blankTo) {
    changed = true
    for (let pos = blankFrom; pos < blankTo; pos += 1) {
      if (sql[pos] !== '\n' && sql[pos] !== '\r') chars[pos] = ' '
    }
  }
  let pos = 0
  while (pos < total) {
    if (sql[pos] === '/' && sql[pos + 1] === '*' && sql[pos + 2] === '!') {
      const digitStart = pos + MARK_LENGTH
      let digits = 0
      while (isDigitChar(sql[digitStart + digits])) digits += 1
      // Six digits followed by whitespace form the version. Otherwise five digits do. Fewer than
      // five digits mean there is no version.
      let bodyStart = digitStart
      let version = null
      if (digits >= VERSION_MAX_DIGITS && isSpaceChar(sql[digitStart + VERSION_MAX_DIGITS])) {
        version = Number(sql.slice(digitStart, digitStart + VERSION_MAX_DIGITS))
        bodyStart = digitStart + VERSION_MAX_DIGITS
      } else if (digits >= VERSION_MIN_DIGITS) {
        version = Number(sql.slice(digitStart, digitStart + VERSION_MIN_DIGITS))
        bodyStart = digitStart + VERSION_MIN_DIGITS
      }
      const executed = version === null || version <= MODELLED_VERSION
      const close = findTopLevelClose(sql, total, bodyStart)
      if (close < 0) break
      if (executed) {
        blankRange(pos, bodyStart)
        blankRange(close, close + CLOSER_LENGTH)
        versionCommentMarks.push(pos, close)
      } else {
        blankRange(pos, close + CLOSER_LENGTH)
        versionCommentMarks.push(pos)
      }
      pos = close + CLOSER_LENGTH
      continue
    }
    const jump = skipLiteralOrComment(sql, total, pos)
    pos = jump > pos ? jump : pos + 1
  }
  // The text is returned unchanged when nothing was blanked, which makes a second expansion pass
  // (fast path and grammar each call once) provably idempotent.
  return changed ? chars.join('') : sql
}
