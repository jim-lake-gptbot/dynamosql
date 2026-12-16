import { logger } from '@dynamosql/shared';

import { SQLError } from '../error';
import GlobalSettings from '../global_settings';

import { getExprCollation } from './expression/collation';
import { getExprMysqlType } from './expression/mysql_type';
import { compileAsync } from './expression/value';
import { isDefaultValue } from './helpers/ast_helper';
import { toUserVariable } from './helpers/user_variable';
import * as SelectHandler from './select_handler';
import * as TransactionManager from './transaction_manager';

import type { COLLATIONS } from '../constants/mysql';
import type { MysqlTypeInfo } from './expression/mysql_type';
import type { HandlerParams } from './handler_types';
import type { MysqlValue } from './types/value_type';
import type {
  SetStatement,
  SetAssign,
  Select,
  ExpressionValue,
  ExtractFunc,
  FulltextSearch,
} from 'node-sql-parser/build/mysql';

interface SelectSubquery {
  ast: Select;
}

function isSelectSubquery(
  value: ExpressionValue | ExtractFunc | FulltextSearch
): value is ExpressionValue & SelectSubquery {
  return 'ast' in value;
}

export async function query(
  params: HandlerParams<SetStatement>
): Promise<void> {
  const { ast } = params;
  const expr = ast.expr;
  for (const e of expr) {
    params.signal.throwIfAborted();
    await _handleAssignment(e, params, ast.keyword);
  }
}

async function _handleAssignment(
  expr: SetAssign,
  params: HandlerParams<SetStatement>,
  keyword: string | null | undefined
): Promise<void> {
  const { session, signal } = params;
  const { left, right } = expr;
  const { prefix, members } = left;
  const scope = members.length > 0 ? left.name.toLowerCase() : '';
  const firstMember = members[0];
  const name =
    members.length > 0 && typeof firstMember === 'string'
      ? firstMember
      : left.name;
  const isAutocommit = String(name).toLowerCase() === 'autocommit';
  if (
    isAutocommit &&
    (keyword === 'GLOBAL' || keyword === 'PERSIST' || scope === 'global')
  ) {
    return;
  }
  if (
    isDefaultValue(right) &&
    (prefix === '@@' || prefix === null) &&
    scope !== 'global'
  ) {
    session.setSessionVariable(
      String(name),
      GlobalSettings.getGlobalVariable(String(name))
    );
    return;
  }
  let value: MysqlValue;
  let info: MysqlTypeInfo;
  let collation: COLLATIONS | null = null;
  if (isSelectSubquery(right)) {
    const { rows, queryColumns, state } = await SelectHandler.internalQuery({
      ...params,
      ast: right.ast,
    });
    value = rows[0]?.[0] ?? null;
    const column = queryColumns[0];
    if (!column) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    info = getExprMysqlType(column.expr, state);
  } else {
    const state = { session, signal };
    const compiled = compileAsync(right, state);
    const row = { source: new Map(), group: null, result: null };
    value =
      compiled.kind === 'static'
        ? compiled.value
        : compiled.kind === 'row'
          ? compiled.func(state, row)
          : await compiled.func(state, row);
    info = getExprMysqlType(right, state);
    collation = getExprCollation(right, state);
  }
  if (prefix === '@') {
    session.setVariable(
      left.name,
      toUserVariable(value, info, collation, session)
    );
  } else if (prefix === '@@' || prefix === null) {
    if (scope === 'global') {
      GlobalSettings.setGlobalVariable(
        String(name),
        value,
        session.strictAllTablesMode
      );
    } else if (scope === 'session' || scope === 'local' || !scope) {
      const was_autocommit = session.autocommit;
      session.setSessionVariable(String(name), value);
      const is_autocommit = session.autocommit;
      if (isAutocommit && !was_autocommit && is_autocommit) {
        await TransactionManager.commit({
          dynamodb: params.dynamodb,
          session,
          signal: params.signal,
        });
      }
    }
  } else {
    logger.error('set_handler._handleAssignment: unsupported left:', left);
    throw new SQLError('unsupported');
  }
}
