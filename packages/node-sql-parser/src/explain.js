import { selectToSQL } from './select'
import { toUpper } from './util'

function explainToSQL(stmt) {
  const { type, expr, format } = stmt
  const parts = [toUpper(type)]
  if (format) {
    parts.push(`FORMAT=${format}`)
  }
  parts.push(selectToSQL(expr))
  return parts.join(' ')
}

export {
  explainToSQL,
}
