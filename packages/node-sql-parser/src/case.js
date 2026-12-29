import { exprToSQL } from './expr'
import { usingSuffixToSQL } from './util'

function caseToSQL(expr) {
  const res = ['CASE']
  const { args: conditions, expr: exprItem, parentheses } = expr
  if (exprItem) res.push(exprToSQL(exprItem))
  for (let i = 0, len = conditions.length; i < len; ++i) {
    res.push(conditions[i].type.toUpperCase())
    if (conditions[i].cond) {
      res.push(exprToSQL(conditions[i].cond))
      res.push('THEN')
    }
    res.push(exprToSQL(conditions[i].result))
  }
  res.push('END')
  let result = parentheses ? `(${res.join(' ')})` : res.join(' ')
  const usingStr = usingSuffixToSQL(expr)
  if (usingStr) result = `${result} ${usingStr}`
  return result
}

export {
  caseToSQL,
}
