import { INTEGER_DEFINITION_TYPES } from '../constants/mysql_type';
import { SQLError } from '../error';

import { cellConvert } from './engine/helpers/cell_convert';
import { makeCollation } from './helpers/collation';
import { normalizeFloat, precisionFields } from './helpers/column_type_helper';
import { evaluateCell } from './helpers/run_value';
import { isUniqueConstraint, uniqueIndexName } from './helpers/unique_index';
import * as SchemaManager from './schema_manager';
import * as TransactionManager from './transaction_manager';

import type { Engine, ColumnDefParam, IndexParams, KeyDef } from './engine';
import type { AffectedResult, HandlerParams } from './handler_types';
import type { Alter, ColumnRef } from 'node-sql-parser/build/mysql';

export async function query(
  params: HandlerParams<Alter>
): Promise<AffectedResult | undefined> {
  const { ast, dynamodb, session, signal } = params;
  const firstTable = ast.table[0];
  const dbRaw = firstTable && 'db' in firstTable ? firstTable.db : null;
  const database = dbRaw ?? session.getCurrentDatabase();
  const table =
    firstTable && 'table' in firstTable ? firstTable.table : undefined;
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database: database ?? undefined,
    table,
    signal,
  });

  if (database) {
    const opts = { dynamodb, ast, engine, session, signal, database };
    return TransactionManager.run(_runAlterTable, opts);
  } else {
    throw new SQLError('no_current_database');
  }
}
async function _runAlterTable(
  params: HandlerParams<Alter> & { engine: Engine; database: string }
): Promise<AffectedResult | undefined> {
  const { ast, dynamodb, database, engine, session, signal } = params;
  const firstTable = ast.table[0];
  const table =
    firstTable && 'table' in firstTable ? firstTable.table : undefined;

  if (!table) {
    throw new SQLError('bad_table_name');
  }
  let affectedRows: number | undefined;

  const info = await engine.getTableInfo({
    dynamodb,
    session,
    database,
    table,
    signal,
  });

  const column_list: ColumnDefParam[] = [];

  // Process column additions
  for (const def of ast.expr) {
    if (def.resource !== 'column' || !('action' in def)) {
      continue;
    }
    if (def.action === 'add') {
      const definition = normalizeFloat(def.definition);
      const mysqlType = definition.dataType;
      const column: ColumnDefParam = {
        name: def.column.column,
        mysqlType,
        length: INTEGER_DEFINITION_TYPES.has(mysqlType.toUpperCase())
          ? null
          : (definition.length ?? null),
        ...precisionFields(mysqlType, definition),
        unsigned: definition.suffix?.includes('UNSIGNED') ?? undefined,
        members:
          mysqlType === 'ENUM' || mysqlType === 'SET'
            ? (
                definition.expr as unknown as { value: { value: string }[] }
              ).value.map((member) => member.value.replace(/ +$/, ''))
            : undefined,
        collation: makeCollation(def, info.collation),
        nullable: def.nullable?.value !== 'not null',
        comment:
          typeof def.comment?.value === 'string'
            ? def.comment.value
            : def.comment?.value.value,
      };
      if (def.default_val?.value) {
        const source = await evaluateCell(def.default_val.value, {
          session,
          signal,
        });
        column.default = cellConvert(
          source,
          {
            ...column,
            length: column.length ?? undefined,
            precision: column.precision ?? undefined,
            scale: column.scale ?? undefined,
            fsp: column.fsp ?? undefined,
            collation: column.collation ?? undefined,
          },
          {
            strict: true,
            singleRow: true,
            ignore: false,
            timeZone: session.timeZone,
          }
        );
      }
      column_list.push(column);
      const suffix = def.suffix;
      const position =
        suffix?.keyword.toUpperCase() === 'FIRST'
          ? { first: true }
          : suffix && 'expr' in suffix
            ? { after: String(suffix.expr.column) }
            : {};
      const added = await engine.addColumn({
        dynamodb,
        session,
        database,
        table,
        column,
        position,
        signal,
      });
      if (added) {
        affectedRows = added.affectedRows;
      }
    }
  }
  const known_list = [...info.column_list, ...column_list];
  for (const def of ast.expr) {
    if (
      def.resource === 'constraint' &&
      'action' in def &&
      def.action === 'add'
    ) {
      const constraint = def.create_definitions;
      if (isUniqueConstraint(constraint.constraint_type)) {
        const columns = constraint.definition.map((sub) =>
          String((sub as ColumnRef).column)
        );
        const index_name = uniqueIndexName(
          ('index' in constraint ? constraint.index : null) ??
            constraint.constraint,
          columns,
          []
        );
        await _addIndex(engine, {
          dynamodb,
          session,
          database,
          table,
          index_name,
          key_list: _keyList(columns, known_list),
          is_unique: true,
          indexType: null,
          signal,
        });
      }
    } else if (def.resource === 'index' && 'action' in def) {
      if (def.action === 'add') {
        const columns = def.definition.map((sub) => {
          if (!('column' in sub)) {
            throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
          }
          return String(sub.column);
        });
        await _addIndex(engine, {
          dynamodb,
          session,
          database,
          table,
          index_name: def.index,
          key_list: _keyList(columns, known_list),
          is_unique: false,
          indexType: null,
          signal,
        });
      } else {
        try {
          await engine.deleteIndex({
            dynamodb,
            session,
            database,
            table,
            index_name: def.index,
            signal,
          });
        } catch (err) {
          if (err instanceof Error && err.message === 'index_not_found') {
            throw new SQLError({
              err: 'ER_CANT_DROP_FIELD_OR_KEY',
              args: [def.index],
            });
          }
          throw err;
        }
      }
    }
  }
  return affectedRows === undefined ? undefined : { affectedRows };
}

function _keyList(
  columns: string[],
  known: readonly { name: string; mysqlType: KeyDef['mysqlType'] }[]
): KeyDef[] {
  return columns.map((name) => ({
    name,
    mysqlType: known.find((col) => col.name === name)?.mysqlType ?? 'VARCHAR',
  }));
}
async function _addIndex(engine: Engine, params: IndexParams): Promise<void> {
  try {
    await engine.createIndex(params);
  } catch (err) {
    if (err instanceof Error && err.message === 'index_exists') {
      throw new SQLError({ err: 'ER_DUP_KEYNAME', args: [params.index_name] });
    }
    throw err;
  }
}
