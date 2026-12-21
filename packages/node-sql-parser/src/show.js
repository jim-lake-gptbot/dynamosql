import { exprToSQL, varToSQL } from './expr'
import { limitToSQL } from './limit'
import { tableToSQL, tablesToSQL } from './tables'
import { commonOptionConnector, hasVal, identifierToSql, literalToSQL, toUpper } from './util'

function showEventToSQL(showEventExpr) {
  const { in: inClause, from , limit } = showEventExpr
  return [
    commonOptionConnector('IN', literalToSQL, inClause && inClause.right),
    commonOptionConnector('FROM', literalToSQL, from),
    limitToSQL(limit),
  ].filter(hasVal).join(' ')
}

function showLikeAndWhereToSQL(showCharacterSetExpr) {
  const { expr } = showCharacterSetExpr
  if (!expr) return
  const { op } = expr
  if (toUpper(op) === 'LIKE') return commonOptionConnector('LIKE', literalToSQL, expr.right)
  return commonOptionConnector('WHERE', exprToSQL, expr)
}

function showGrantsForUser(showGrantsForExpr) {
  const { for: forExpr } = showGrantsForExpr
  if (!forExpr) return
  const { user, host, role_list, current_user, current_user_parentheses } = forExpr
  let userAndHost = current_user ? `CURRENT_USER${current_user_parentheses ? '()' : ''}` : `'${user}'`
  if (host) userAndHost += `@'${host}'`
  return ['FOR', userAndHost, role_list && 'USING', role_list && role_list.map(role => `'${role}'`).join(', ')].filter(hasVal).join(' ')
}

function showToSQL(showExpr) {
  let { keyword } = showExpr
  const { suffix } = showExpr
  let str = ''
  switch (toUpper(keyword)) {
    case 'BINLOG':
      str = showEventToSQL(showExpr)
      break
    case 'CHARACTER':
    case 'CHARSET':
    case 'COLLATION':
    case 'DATABASES':
    case 'SCHEMAS':
      str = showLikeAndWhereToSQL(showExpr)
      break
    case 'COLUMNS':
      str = [commonOptionConnector('FROM', tablesToSQL, showExpr.from), showLikeAndWhereToSQL(showExpr)].filter(hasVal).join(' ')
      break
    case 'INDEXES':
    case 'INDEX':
      str = commonOptionConnector('FROM', tablesToSQL, showExpr.from)
      break
    case 'TABLES':
    case 'TABLE STATUS':
      str = [commonOptionConnector('FROM', identifierToSql, showExpr.from), showLikeAndWhereToSQL(showExpr)].filter(hasVal).join(' ')
      break
    case 'VARIABLES':
      str = showLikeAndWhereToSQL(showExpr)
      break
    case 'WARNINGS':
    case 'ERRORS':
      str = limitToSQL(showExpr.limit)
      break
    case 'GRANTS':
      str = showGrantsForUser(showExpr)
      break
    case 'CREATE':
      str = suffix === 'database' || suffix === 'schema' ? [showExpr.if_not_exists, identifierToSql(showExpr.database)].filter(hasVal).join(' ') : commonOptionConnector('', tableToSQL, showExpr[suffix])
      break
    case 'VAR':
      str = varToSQL(showExpr.var)
      keyword = ''
      break
    default:
      break
  }
  // SHOW BINARY LOG STATUS is the only form that stores BINARY with suffix status.
  const logWord = toUpper(keyword) === 'BINARY' && toUpper(suffix) === 'STATUS' ? 'LOG' : ''
  return ['SHOW', toUpper(showExpr.full), toUpper(showExpr.scope), toUpper(keyword), logWord, toUpper(suffix), str].filter(hasVal).join(' ')
}

export {
  showToSQL,
}
