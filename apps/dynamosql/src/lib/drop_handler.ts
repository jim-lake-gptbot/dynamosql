import { logger } from '@dynamosql/shared';

import { SQLError } from '../error';

import * as SchemaManager from './schema_manager';
import * as TransactionManager from './transaction_manager';

import type { HandlerParams, AffectedResult } from './handler_types';
import type { Drop } from 'node-sql-parser/build/mysql';

export async function query(
  params: HandlerParams<Drop>
): Promise<AffectedResult> {
  const { ast, session, signal, dynamodb } = params;

  if (ast.keyword === 'database' || ast.keyword === 'schema') {
    const dbAst = ast;
    const dbName = String(dbAst.name);
    return {
      affectedRows: await SchemaManager.dropDatabase({
        ...params,
        database: dbName,
        ifExists: ast.prefix === 'if exists',
      }),
    };
  } else if (ast.keyword === 'table') {
    const tableAst = ast;
    if (!Array.isArray(tableAst.name)) {
      throw new SQLError('invalid_drop_table');
    }
    const firstTable = tableAst.name[0];
    if (!firstTable) {
      throw new SQLError('invalid_drop_table');
    }
    const database =
      ('db' in firstTable ? firstTable.db : null) ??
      session.getCurrentDatabase();
    const table = 'table' in firstTable ? firstTable.table : undefined;

    if (!database) {
      throw new SQLError('no_current_database');
    }

    const is_temp = ast.temporary === 'temporary';
    if (is_temp) {
      TransactionManager.assertNotReadOnly(session);
      TransactionManager.openImplicit(session);
    }
    const opts = {
      dynamodb,
      session,
      database,
      table: table ?? '',
      is_temp,
      signal,
    };

    try {
      await SchemaManager.dropTable(opts);
    } catch (err) {
      if (
        err instanceof Error &&
        err.message === 'resource_not_found' &&
        ast.prefix === 'if exists'
      ) {
        return { affectedRows: 0 };
      } else if (err instanceof Error && err.message === 'resource_not_found') {
        throw new SQLError({ err: 'ER_BAD_TABLE_ERROR', args: [table] });
      }
      throw err;
    }
    return { affectedRows: 0 };
  } else if (ast.keyword === 'index') {
    const indexAst = ast;
    const database = indexAst.table.db ?? session.getCurrentDatabase();
    if (!database) {
      throw new SQLError('no_current_database');
    }
    const table = indexAst.table.table;
    const index_name = String(indexAst.name.column);
    const engine = await SchemaManager.getEngine({
      dynamodb,
      session,
      database,
      table,
      signal,
    });
    const result = await TransactionManager.run(
      async (txParams) =>
        engine.modifyTable({
          dynamodb,
          session,
          database,
          table,
          transaction: txParams.transaction,
          changes: [{ type: 'dropIndex', name: index_name }],
          signal,
        }),
      { dynamodb, session, ast, signal }
    );
    return { affectedRows: result.affectedRows ?? 0 };
  } else {
    logger.error('unsupported:', ast);
    throw new SQLError('unsupported');
  }
}
