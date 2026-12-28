// Value of a numeric literal, following the `number` and `int` rules in
// pegjs/mysql.pegjs.
//
// `sign` is '' or '-' or '+'. The parser passes a sign only when it touches the
// digits before the dot, which is the grammar's `int` rule with a sign. The sign
// is part of the text, so a signed value is built from its string form.
//
// Grammar branches reproduced here:
//   int frac exp -> text int+frac+exp
//   int frac     -> parseFloat when it round-trips, text otherwise
//   int exp      -> text int+exp
//   int          -> bigint when |int| > MAX_SAFE_INTEGER, else parseFloat(int)

export interface NumericExponent {
  e: string
  sign: string
  digits: string
}

export interface NumericParts {
  intDigits: string
  dot: boolean
  fracDigits: string
  exp: NumericExponent | null
}

export interface NumberNode {
  type: 'number'
  value: number | string
  parentheses?: boolean
}

export interface BigIntNode {
  type: 'bigint'
  value: string
  parentheses?: boolean
}

export type NumericLiteral = NumberNode | BigIntNode


// Digits of MAX_SAFE_INTEGER = 9007199254740991. A sign-free digit run shorter than 16 digits is
// always safe and longer than 16 is never; only a 16-digit run needs the comparison, so the
// common small integer never reaches BigInt construction. Leading zeros are stripped before the
// width test, matching BigInt's numeric value comparison.
const MAX_SAFE_DIGITS = '9007199254740991'
function isBigIntText(intText: string): boolean {
  let start = intText.charCodeAt(0) === 45 || intText.charCodeAt(0) === 43 ? 1 : 0
  let zeros = start
  while (zeros < intText.length && intText.charCodeAt(zeros) === 48) zeros += 1
  const digits = intText.length - zeros
  if (digits < MAX_SAFE_DIGITS.length) return false
  if (digits > MAX_SAFE_DIGITS.length) return true
  return intText.slice(zeros) > MAX_SAFE_DIGITS
}

// Returns parseFloat(text) when it prints back as the same text, else the text.
function roundTripOrText(text: string): number | string {
  const value = parseFloat(text)
  return value.toString() === text ? value : text
}

export function numericLiteral(sign: string, parts: NumericParts): NumericLiteral {
  const { intDigits, dot, fracDigits, exp } = parts
  const expText = exp ? `${exp.e}${exp.sign}${exp.digits}` : ''

  // Leading-dot literal (`.digits`). The parser never passes a sign here.
  if (intDigits === '') {
    if (exp) return { type: 'number', value: `0.${fracDigits}${expText}` }
    return { type: 'number', value: roundTripOrText(`0.${fracDigits}`) }
  }

  const intText = `${sign}${intDigits}`
  if (dot && exp) {
    // int frac exp. An empty frac gives the grammar's '' for `1.e2`, so the text is int+exp.
    const fracText = fracDigits === '' ? '' : `.${fracDigits}`
    return { type: 'number', value: `${intText}${fracText}${expText}` }
  }
  if (dot) {
    // int frac. An empty frac is still a match, so `1.` takes the int frac branch.
    const numText = fracDigits === '' ? intText : `${intText}.${fracDigits}`
    return { type: 'number', value: roundTripOrText(numText) }
  }
  if (exp) return { type: 'number', value: `${intText}${expText}` }
  if (isBigIntText(intText)) return { type: 'bigint', value: intText }
  return { type: 'number', value: parseFloat(intText) }
}
