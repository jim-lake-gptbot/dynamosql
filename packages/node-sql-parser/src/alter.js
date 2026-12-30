import { columnDefinitionToSQL, columnRefToSQL, columnsToSQL } from './column'
import { createDefinitionToSQL, createUserToSQL } from './create'
import { indexTypeAndOptionToSQL } from './index-definition'
import { tablesToSQL, tableToSQL } from './tables'
import { exprToSQL } from './expr'
import { selectToSQL } from './select'
import { dataTypeToSQL, getParserOpt, hasVal, toUpper, identifierToSql, literalToSQL } from './util'

// A bound or LIST value is either one literal or a tuple, which keeps its own parentheses.
// Tuples nest to any depth the grammar accepts, e.g. ((1, 2), 3), so this recurses through
// itself: literalToSQL has no expr_list case and would print [object Object] for nested items.
function listValueToSQL(entry) {
  if (entry.type === 'expr_list') return `(${entry.value.map(listValueToSQL).join(', ')})`
  return literalToSQL(entry)
}
// PARTITION BY HASH (cols) [PARTITIONS n] or PARTITION BY RANGE (cols) (definitions).
function partitionBoundToSQL(expr) {
  if (expr.type === 'origin') return expr.value
  if (expr.type === 'expr_list') return expr.value.map(listValueToSQL).join(', ')
  return literalToSQL(expr)
}
function partitionDefinitionToSQL({ name, value }) {
  const expr = value.expr.type === 'origin' ? value.expr.value : `(${partitionBoundToSQL(value.expr)})`
  return ['PARTITION', identifierToSql(name), 'VALUES LESS THAN', expr].join(' ')
}
function tablePartitionByToSQL(partitionBy) {
  const { method, columns, count, definitions, columns_keyword: columnsKeyword } = partitionBy
  const cols = `(${columns.map(columnRefToSQL).join(', ')})`
  if (method === 'hash' || method === 'linear hash' || method === 'key' || method === 'linear key') {
    const head = `PARTITION BY ${toUpper(method)}`
    return [head, cols, count && `PARTITIONS ${count}`].filter(hasVal).join(' ')
  }
  const columnsWord = columnsKeyword ? ' COLUMNS' : ''
  if (method === 'list') {
    const defs = definitions.map(({ name, value }) => `PARTITION ${identifierToSql(name)} VALUES IN (${value.expr.value.map(listValueToSQL).join(', ')})`).join(', ')
    return [`PARTITION BY LIST${columnsWord}`, cols, definitions.length ? `(${defs})` : null].filter(hasVal).join(' ')
  }
  const defs = definitions.map(partitionDefinitionToSQL).join(', ')
  return [`PARTITION BY RANGE${columnsWord}`, cols, definitions.length ? `(${defs})` : null].filter(hasVal).join(' ')
}
// ALTER TABLE partition forms that render as a whole statement tail. Returns null for the rest.
function alterPartitionSpecialToSQL(expr) {
  const { action, names, partitions, partition_by: partitionBy, count, table } = expr
  if (partitionBy) return tablePartitionByToSQL(partitionBy)
  if (action === 'remove partitioning') return 'REMOVE PARTITIONING'
  if (action === 'reorganize') {
    const defs = partitions.map(partitionDefinitionToSQL).join(', ')
    return `REORGANIZE PARTITION ${names.map(partitionName => identifierToSql(partitionName)).join(', ')} INTO (${defs})`
  }
  if (action === 'exchange') {
    const validation = expr.validation ? ` ${expr.validation}` : ''
    return `EXCHANGE PARTITION ${identifierToSql(names[0])} WITH TABLE ${tableToSQL(table)}${validation}`
  }
  if (action === 'add' && hasVal(count)) return `ADD PARTITION PARTITIONS ${count}`
  if (action === 'coalesce') return `COALESCE PARTITION ${count}`
  return null
}
// ALTER PARTITION name list: names are identifiers, and ALL is the keyword.
// The mariadb grammar still emits column_ref items ({ expr: { column } }), so those render as columns.
function partitionItemsToSQL(items) {
  return items.map(entry => {
    if (entry.type === 'all') return 'ALL'
    if (entry.type === 'default') return identifierToSql(entry.value)
    return columnRefToSQL(entry.expr)
  }).join(', ')
}
function alterExprPartition(action, expr) {
  switch (action) {
    case 'add':
      // The MySQL grammar returns every ADD PARTITION name as {type:'default', value}, quoted
      // input or not, so MySQL always writes the name backticked. MariaDB keeps type-distinguished
      // names, which literalToSQL already prints quoted or bare, so leave those alone.
      const { database } = getParserOpt()
      const sql = expr.map(({ name, value }) => {
        const nameSQL = name.type === 'default' && String(database).toLowerCase() === 'mysql' ? identifierToSql(name.value) : literalToSQL(name)
        const bound = value.parentheses ? `(${partitionBoundToSQL(value.expr)})` : partitionBoundToSQL(value.expr)
        return ['PARTITION', nameSQL, 'VALUES', toUpper(value.type), bound].join(' ')
      }).join(', ')
      return `(${sql})`
    case 'drop':
    case 'analyze':
    case 'check':
    case 'optimize':
    case 'rebuild':
    case 'repair':
    case 'truncate':
    case 'discard':
    case 'import':
      return partitionItemsToSQL(expr)
    default:
      return columnsToSQL(expr)
  }
}
// A charset or collation value is a bare name (`default` node, or a plain string from CONVERT),
// or a quoted name (`'x'`, `"x"`, `` `x` ``), which the grammar returns as a quote node.
function charsetValueText(value) {
  return value && typeof value === 'object' ? value.value : value
}
function alterColumnVisibilityToSQL(expr) {
  return ['ALTER COLUMN', columnRefToSQL(expr.column), 'SET', expr.visibility].join(' ')
}
// Table options whose value is a bare DEFAULT, 0 or 1 and prints as an upper-cased word.
const STATS_OPTION_RESOURCES = ['stats_persistent', 'stats_auto_recalc']
function statsOptionName(symbol, resource, expr) {
  if (STATS_OPTION_RESOURCES.includes(resource)) {
    return [symbol, toUpper(expr[resource])].filter(hasVal).join(' ')
  }
  return [symbol, charsetValueText(expr[resource])].filter(val => val !== null).join(' ')
}
function alterExprBodyToSQL(expr) {
  const {
    action,
    create_definitions: createDefinition,
    if_not_exists: ifNotExists, keyword,
    if_exists: ifExists,
    old_column: oldColumn,
    prefix,
    resource,
    symbol,
    suffix,
  } = expr
  let name = ''
  let dataType = []
  switch (resource) {
    case 'column':
      if (action === 'set visibility') return alterColumnVisibilityToSQL(expr)
      if (expr.columns) {
        dataType = [`(${expr.columns.map(columnDefinitionToSQL).join(', ')})`]
      } else if (action === 'set default' || action === 'drop default') {
        name = columnRefToSQL(expr.column)
        if (action === 'set default') dataType = [`SET DEFAULT ${exprToSQL(expr.default)}`]
        else dataType = ['DROP DEFAULT']
        return ['ALTER COLUMN', name, ...dataType].join(' ')
      } else {
        dataType = [columnDefinitionToSQL(expr)]
      }
      break
    case 'index':
      if (expr.visibility) return ['ALTER INDEX', identifierToSql(expr.index), expr.visibility].join(' ')
      dataType = indexTypeAndOptionToSQL(expr)
      name = expr[resource]
      break
    case 'charset':
      if (action !== 'convert') {
        name = [symbol, charsetValueText(expr.charset)].filter(val => val !== null).join(' ')
        break
      }
      return ['CONVERT TO CHARACTER SET', expr.charset === 'DEFAULT' ? 'DEFAULT' : identifierToSql(expr.charset), ...(expr.collate ? ['COLLATE', identifierToSql(expr.collate)] : [])].join(' ')
    case 'keys':
      return [toUpper(action), 'KEYS'].join(' ')
    case 'order':
      return ['ORDER BY', expr.orderby.map(orderItem => exprToSQL(orderItem.expr) + (orderItem.type ? ` ${toUpper(orderItem.type)}` : '')).join(', ')].join(' ')
    case 'force':
      return 'FORCE'
    case 'table':
      name = [expr.database && identifierToSql(expr.database), identifierToSql(expr[resource])].filter(hasVal).join('.')
      break
    case 'schema':
      name = identifierToSql(expr[resource])
      break
    case 'aggregate':
    case 'function':
    case 'domain':
    case 'type':
      name = identifierToSql(expr[resource])
      break
    case 'algorithm':
    case 'lock':
    case 'table-option':
      name = [symbol, toUpper(expr[resource])].filter(hasVal).join(' ')
      break
    case 'constraint':
      if (action === 'alter') {
        // ALTER {CHECK | CONSTRAINT} name [NOT] ENFORCED
        return ['ALTER', toUpper(keyword), identifierToSql(expr.constraint), toUpper(expr.enforced)].filter(hasVal).join(' ')
      }
      name = identifierToSql(expr[resource])
      dataType = [createDefinitionToSQL(createDefinition)]
      break
    case 'partition':
      dataType = [alterExprPartition(action, expr.partitions)]
      break
    case 'key':
      name = identifierToSql(expr[resource])
      break
    default:
      name = statsOptionName(symbol, resource, expr)
      break
  }
  const alterArray = [
    toUpper(action),
    toUpper(keyword),
    toUpper(ifNotExists),
    toUpper(ifExists),
    oldColumn && columnRefToSQL(oldColumn),
    toUpper(prefix),
    name && name.trim(),
    dataType.filter(hasVal).join(' '),
  ]
  if (suffix) {
    alterArray.push(toUpper(suffix.keyword), suffix.expr && columnRefToSQL(suffix.expr))
  }
  // MySQL specific: WITH or WITHOUT VALIDATION follows a single ADD COLUMN after a comma.
  if (expr.validation) return `${alterArray.filter(hasVal).join(' ')}, ${expr.validation}`
  return alterArray.filter(hasVal).join(' ')
}
function alterExprToSQL(expr) {
  if (!expr) return ''
  if (expr.resource === 'partition') {
    const partitionSQL = alterPartitionSpecialToSQL(expr)
    if (partitionSQL) return partitionSQL
  }
  if (expr.action === 'set visibility') return alterColumnVisibilityToSQL(expr)
  if (expr.action === 'rename' && expr.resource === 'index') return ['RENAME', toUpper(expr.keyword), identifierToSql(expr.old_index), 'TO', identifierToSql(expr.index)].join(' ')
  return alterExprBodyToSQL(expr)
}

function alterTableToSQL(stmt) {
  const { type, table, if_exists, prefix, expr = [] } = stmt
  const action = toUpper(type)
  const tableName = tablesToSQL(table)
  const exprList = expr.map(exprToSQL)
  const result = [action, 'TABLE', toUpper(if_exists), literalToSQL(prefix), tableName, exprList.join(', ')]
  return result.filter(hasVal).join(' ')
}

function alterViewToSQL(stmt) {
  const { type, columns, attributes, select, view, with: withExpr } = stmt
  const action = toUpper(type)
  const viewName = tableToSQL(view)
  const result = [action, 'VIEW', viewName]
  if (columns) result.push(`(${columns.map(columnRefToSQL).join(', ')})`)
  if (attributes) result.push(`WITH ${attributes.map(toUpper).join(', ')}`)
  result.push('AS', selectToSQL(select))
  if (withExpr) result.push(toUpper(withExpr))
  return result.filter(hasVal).join(' ')
}
function alterArgsToSQL(arg) {
  const defaultSQL = arg.default && [toUpper(arg.default.keyword), exprToSQL(arg.default.value)].join(' ')
  return [toUpper(arg.mode), arg.name, dataTypeToSQL(arg.type), defaultSQL].filter(hasVal).join(' ')
}

function alterSchemaToSQL(stmt) {
  const { expr, keyword, schema, type } = stmt
  const result = [toUpper(type), toUpper(keyword), identifierToSql(schema), alterExprToSQL(expr)]
  return result.filter(hasVal).join(' ')
}

function alterDomainTypeToSQL(stmt) {
  const { expr, keyword, name, type } = stmt
  const result = [
    toUpper(type),
    toUpper(keyword),
    [identifierToSql(name.schema), identifierToSql(name.name)].filter(hasVal).join('.'),
    alterExprToSQL(expr),
  ]
  return result.filter(hasVal).join(' ')
}

function alterFunctionToSQL(stmt) {
  const { args, expr, keyword, name, type } = stmt
  const result = [
    toUpper(type),
    toUpper(keyword),
    [
      [identifierToSql(name.schema), identifierToSql(name.name)].filter(hasVal).join('.'),
      args && `(${args.expr ? args.expr.map(alterArgsToSQL).join(', ') : ''})`,
    ].filter(hasVal).join(''),
    alterExprToSQL(expr),
  ]
  return result.filter(hasVal).join(' ')
}

function alterAggregateToSQL(stmt) {
  const { args, expr, keyword, name, type } = stmt
  const { expr: argsExpr, orderby } = args
  const result = [
    toUpper(type),
    toUpper(keyword),
    [
      [identifierToSql(name.schema), identifierToSql(name.name)].filter(hasVal).join('.'),
      `(${argsExpr.map(alterArgsToSQL).join(', ')}${orderby ? [' ORDER', 'BY', orderby.map(alterArgsToSQL).join(', ')].join(' ') : ''})`,
    ].filter(hasVal).join(''),
    alterExprToSQL(expr),
  ]
  return result.filter(hasVal).join(' ')
}

function alterSequenceToSQL(stmt) {
  const { type, keyword, sequence, if_exists, expr = [] } = stmt
  const action = toUpper(type)
  const sequenceName = tablesToSQL(sequence)
  const exprList = expr.map(createDefinitionToSQL)
  const result = [action, toUpper(keyword), toUpper(if_exists), sequenceName, exprList.join(', ')]
  return result.filter(hasVal).join(' ')
}

function alterToSQL(stmt) {
  const { keyword = 'table' } = stmt
  switch (keyword) {
    case 'aggregate':
      return alterAggregateToSQL(stmt)
    case 'table':
      return alterTableToSQL(stmt)
    case 'schema':
      return alterSchemaToSQL(stmt)
    case 'sequence':
      return alterSequenceToSQL(stmt)
    case 'domain':
    case 'type':
      return alterDomainTypeToSQL(stmt)
    case 'function':
      return alterFunctionToSQL(stmt)
    case 'view':
      return alterViewToSQL(stmt)
    case 'user':
      return createUserToSQL(stmt)
  }
}

export {
  alterArgsToSQL,
  alterToSQL,
  alterExprToSQL,
  tablePartitionByToSQL,
}
