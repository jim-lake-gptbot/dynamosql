import { SQLError } from '../error';
import { Types } from '../types';

import { convertType } from './helpers/column_type_helper';
import * as SchemaManager from './schema_manager';

import type { FieldInfo } from '../types';
import type { Engine, OptimizeMessage } from './engine';
import type { HandlerParams } from './handler_types';
import type { Optimize } from 'node-sql-parser/build/mysql';

const RESULT_COLUMNS = ['Table', 'Op', 'Msg_type', 'Msg_text'];

export async function query(
  params: HandlerParams<Optimize>
): Promise<{ rows: unknown[][]; columns: FieldInfo[] }> {
  const { ast, dynamodb, session, signal } = params;
  const rows: unknown[][] = [];
  const engineMessages = new Map<Engine, OptimizeMessage[]>();
  for (const { db, table } of ast.tables) {
    signal.throwIfAborted();
    const database = db ?? session.getCurrentDatabase();
    if (!database) {
      throw new SQLError('no_current_database');
    }
    let messages: OptimizeMessage[];
    try {
      const engine = await SchemaManager.getEngine({
        dynamodb,
        session,
        database,
        table,
        signal,
      });
      await engine.getTableInfo({ dynamodb, session, database, table, signal });
      let cached = engineMessages.get(engine);
      if (cached === undefined) {
        cached = await engine.optimizeTable({
          dynamodb,
          session,
          database,
          table,
          signal,
        });
        engineMessages.set(engine, cached);
      }
      messages = cached;
    } catch (e) {
      if (e instanceof SQLError && e.code === 'ER_NO_SUCH_TABLE') {
        messages = [
          {
            msgType: 'Error',
            msgText: `Table '${database}.${table}' doesn't exist`,
          },
          { msgType: 'status', msgText: 'Operation failed' },
        ];
      } else if (e instanceof SQLError && e.code === 'ER_BAD_DB_ERROR') {
        messages = [
          { msgType: 'Error', msgText: `Unknown database '${database}'` },
          { msgType: 'error', msgText: 'Corrupt' },
        ];
      } else {
        throw e;
      }
    }
    for (const { msgType, msgText } of messages) {
      rows.push([`${database}.${table}`, 'optimize', msgType, msgText]);
    }
  }
  const columns = RESULT_COLUMNS.map((name) =>
    Object.assign(
      name === 'Msg_text'
        ? convertType({
            mysqlType: 'VARCHAR',
            length: 393216,
            computedTextWire: Types.MEDIUM_BLOB,
          })
        : convertType('string'),
      { table: '', orgTable: '', name, orgName: name }
    )
  );
  return { rows, columns };
}
