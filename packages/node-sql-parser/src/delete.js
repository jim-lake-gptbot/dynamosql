import { columnsToSQL } from './column'
import { exprToSQL, orderOrPartitionByToSQL } from './expr'
import { limitToSQL } from './limit'
import { tablesToSQL } from './tables'
import { commonOptionConnector, hasVal, identifierToSql, optimizerHintsToSQL, returningToSQL, toUpper } from './util'
import { withToSQL } from './with'

// Single-table DELETE without a target list keeps alias-before-PARTITION order
// (`DELETE FROM t x PARTITION (p0)`). The grammar marks that case with `addition`.
// Other forms go through tablesToSQL, which prints PARTITION before the alias.
function isSingleTableDeleteFrom(stmt) {
  const { table, from } = stmt
  return Array.isArray(table) && table.length === 1 && table[0].addition === true &&
    Array.isArray(from) && from.length === 1 && Array.isArray(from[0].partition)
}

function singleTableFromToSQL(tableInfo) {
  const { db, table, as, partition } = tableInfo
  const name = [db && identifierToSql(db), identifierToSql(table)].filter(hasVal).join('.')
  const alias = as ? ` ${identifierToSql(as)}` : ''
  return `${name}${alias} PARTITION (${partition.map(part => identifierToSql(part)).join(', ')})`
}

function deleteToSQL(stmt) {
  const { columns, from, table, where, orderby, with: withInfo, limit, returning, priority, quick, ignore, using, optimizer_hints: optimizerHints } = stmt
  const clauses = [withToSQL(withInfo), 'DELETE', optimizerHintsToSQL(optimizerHints), ...(priority || []).map(toUpper), toUpper(quick), toUpper(ignore)]
  const columnInfo = columnsToSQL(columns, from)
  clauses.push(columnInfo)
  if (Array.isArray(table)) {
    if (!(table.length === 1 && table[0].addition === true)) clauses.push(tablesToSQL(table))
  }
  if (isSingleTableDeleteFrom(stmt)) {
    clauses.push(`FROM ${singleTableFromToSQL(from[0])}`)
  } else {
    clauses.push(commonOptionConnector('FROM', tablesToSQL, from))
  }
  clauses.push(commonOptionConnector('USING', tablesToSQL, using))
  clauses.push(commonOptionConnector('WHERE', exprToSQL, where))
  clauses.push(orderOrPartitionByToSQL(orderby, 'order by'))
  clauses.push(limitToSQL(limit))
  clauses.push(returningToSQL(returning))
  return clauses.filter(hasVal).join(' ')
}

export {
  deleteToSQL,
}
