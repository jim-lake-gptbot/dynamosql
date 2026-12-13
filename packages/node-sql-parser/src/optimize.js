import { tableToSQL } from './tables'
import { hasVal, toUpper } from './util'

function optimizeToSQL(stmt) {
  const { type, modifier, tables } = stmt
  const tableList = tables.map(tableToSQL).join(', ')
  return [toUpper(type), toUpper(modifier), 'TABLE', tableList].filter(hasVal).join(' ')
}

export {
  optimizeToSQL,
}
