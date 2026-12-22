import { logger } from '@dynamosql/shared';

import { SQLError } from '../error';

import { loadTableDefinition, removeIndex } from './helpers/table_definition';
import * as SchemaManager from './schema_manager';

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
    const tables = tableAst.name.map((tableName) => {
      if (!('table' in tableName)) {
        throw new SQLError('invalid_drop_table');
      }
      const database =
        ('db' in tableName ? tableName.db : null) ??
        session.getCurrentDatabase();
      if (!database) {
        throw new SQLError('no_current_database');
      }
      return { database, table: tableName.table };
    });

    await SchemaManager.dropTables({
      dynamodb,
      session,
      signal,
      tables,
      is_temp: ast.temporary === 'temporary',
      if_exists: ast.prefix === 'if exists',
    });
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
    const definition = await loadTableDefinition({
      dynamodb,
      session,
      database,
      table,
      signal,
    });
    removeIndex(definition, index_name);
    const result = await engine.modifyTable({ ...definition, signal });
    return { affectedRows: result.affectedRows ?? 0 };
  } else {
    logger.error('unsupported:', ast);
    throw new SQLError('unsupported');
  }
}
