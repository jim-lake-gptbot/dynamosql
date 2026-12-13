import { SQLError } from '../error';
import { Types } from '../types';

import { convertType } from './helpers/column_type_helper';
import * as SchemaManager from './schema_manager';

import type { FieldInfo } from '../types';
import type { HandlerParams } from './handler_types';
import type { Optimize } from 'node-sql-parser/build/mysql';

const RESULT_COLUMNS = ['Table', 'Op', 'Msg_type', 'Msg_text'];

export async function query(
  params: HandlerParams<Optimize>
): Promise<{ rows: unknown[][]; columns: FieldInfo[] }> {
  const { ast, dynamodb, session, signal } = params;
  const rows: unknown[][] = [];
  for (const { db, table } of ast.tables) {
    const database = db ?? session.getCurrentDatabase();
    if (!database) {
      throw new SQLError('no_current_database');
    }
    let messages: { msgType: string; msgText: string }[];
    try {
      const engine = await SchemaManager.getEngine({
        dynamodb,
        session,
        database,
        table,
        signal,
      });
      messages = await engine.optimizeTable({
        dynamodb,
        session,
        database,
        table,
        signal,
      });
    } catch (e) {
      if (!(e instanceof SQLError) || e.code !== 'ER_NO_SUCH_TABLE') {
        throw e;
      }
      messages = [
        {
          msgType: 'Error',
          msgText: `Table '${database}.${table}' doesn't exist`,
        },
        { msgType: 'status', msgText: 'Operation failed' },
      ];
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
