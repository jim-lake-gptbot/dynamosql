import { SQLError } from '../error';

import * as Engine from './engine';
import { cellConvert } from './engine/helpers/cell_convert';
import { getCollation } from './helpers/collation';
import { convertColumnDef } from './helpers/column_def';
import { indexKeyParts } from './helpers/index_key_parts';
import { evaluateCell } from './helpers/run_value';
import { isUniqueConstraint } from './helpers/unique_index';
import * as SchemaManager from './schema_manager';
import * as TransactionManager from './transaction_manager';

import type { COLLATIONS } from '../constants/mysql';
import type {
  ColumnPosition,
  IndexChange,
  IndexKeyPart,
  IndexType,
  ReferenceAction,
  TableChange,
} from './engine';
import type { AffectedResult, HandlerParams } from './handler_types';
import type {
  Alter,
  ColumnRef,
  CreateColumnDefinition,
  ExpressionValue,
} from 'node-sql-parser/build/mysql';

export async function query(
  params: HandlerParams<Alter>
): Promise<AffectedResult | undefined> {
  const { ast, dynamodb, session, signal } = params;
  const firstTable = ast.table[0];
  const dbRaw = firstTable && 'db' in firstTable ? firstTable.db : null;
  const database = dbRaw ?? session.getCurrentDatabase();
  const table =
    firstTable && 'table' in firstTable ? firstTable.table : undefined;
  if (!database) {
    throw new SQLError('no_current_database');
  }
  if (!table) {
    throw new SQLError('bad_table_name');
  }
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const info = await engine.getTableInfo({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const isMemory = engine === Engine.getEngineByName('memory');
  const changes: TableChange[] = [];
  for (const entry of ast.expr) {
    const clauses: ParsedClause[] =
      'columns' in entry && Array.isArray(entry.columns)
        ? entry.columns
        : [entry as ParsedClause];
    for (const clause of clauses) {
      const { action, resource, keyword } = clause;
      let change: TableChange;
      if (resource === 'column') {
        const columnName = String((clause.column as { column: string }).column);
        if (action === 'rename') {
          change = {
            type: 'renameColumn',
            from: String((clause.old_column as { column: string }).column),
            to: columnName,
          };
        } else if (action === 'drop') {
          change = { type: 'dropColumn', name: columnName };
        } else if (action === 'drop default') {
          change = { type: 'dropColumnDefault', name: columnName };
        } else if (action === 'set default') {
          const node = clause.default as {
            parentheses?: boolean;
            type?: string;
          };
          const literal = [
            'number',
            'null',
            'bool',
            'single_quote_string',
            'double_quote_string',
          ].includes(node.type ?? '');
          if (node.parentheses && !literal) {
            change = {
              type: 'setColumnDefault',
              name: columnName,
              default: null,
              defaultExpr: node as ExpressionValue,
            };
          } else {
            const existing = info.column_list.find(
              (col) => col.name.toLowerCase() === columnName.toLowerCase()
            );
            if (!existing) {
              throw new SQLError({
                err: 'ER_BAD_FIELD_ERROR',
                args: [columnName],
              });
            }
            const source = await evaluateCell(node, { session, signal });
            const value = cellConvert(source, existing, {
              strict: true,
              singleRow: true,
              ignore: false,
              timeZone: session.timeZone,
            });
            change = {
              type: 'setColumnDefault',
              name: columnName,
              default: value,
              defaultExpr: null,
            };
          }
        } else if (
          action !== 'add' &&
          action !== 'change' &&
          action !== 'modify'
        ) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        } else {
          const column = await convertColumnDef({
            def: clause as unknown as CreateColumnDefinition,
            collation: info.collation,
            session,
            signal,
            isMemory,
          });
          const suffix = clause.suffix as {
            keyword?: string;
            expr?: { column: string };
          } | null;
          let position: ColumnPosition | null = null;
          if (suffix?.keyword === 'FIRST') {
            position = { first: true };
          } else if (suffix?.keyword) {
            position = { after: String(suffix.expr?.column) };
          }
          if (action === 'add') {
            change = { type: 'addColumn', column, position: position ?? {} };
          } else {
            const oldName =
              clause.old_column !== undefined
                ? String((clause.old_column as { column: string }).column)
                : columnName;
            change = { type: 'changeColumn', name: oldName, column, position };
          }
        }
      } else if (resource === 'index' && action === 'add') {
        const word = String(keyword ?? '').toLowerCase();
        let kind: IndexChange['kind'] = 'index';
        if (word.startsWith('fulltext')) {
          kind = 'fulltext';
        } else if (word.startsWith('spatial')) {
          kind = 'spatial';
        } else if (word.startsWith('unique')) {
          kind = 'unique';
        }
        const index: IndexChange = {
          name: (clause.index as string | undefined) ?? null,
          kind,
          key_list: indexKeyParts(clause.definition as never),
          type: indexType(clause.index_type, clause.index_options),
          visible: indexVisible(clause.index_options),
          comment: indexComment(clause.index_options),
        };
        change = { type: 'addIndex', index };
      } else if (resource === 'index' && action === 'drop') {
        change = { type: 'dropIndex', name: String(clause.index) };
      } else if (resource === 'index' && action === 'alter index') {
        change = {
          type: 'setIndexVisibility',
          name: String(clause.index),
          visible: clause.visibility === 'VISIBLE',
        };
      } else if (resource === 'key' && action === 'drop') {
        if (keyword === 'primary key') {
          change = { type: 'dropPrimaryKey' };
        } else if (keyword === 'foreign key') {
          change = { type: 'dropForeignKey', name: String(clause.key) };
        } else {
          change = { type: 'dropIndex', name: String(clause.key) };
        }
      } else if (resource === 'constraint') {
        const constraint = clause.constraint as string | null | undefined;
        if (action === 'drop') {
          if (keyword === 'check') {
            change = { type: 'dropCheck', name: String(constraint) };
          } else {
            change = { type: 'dropConstraint', name: String(constraint) };
          }
        } else if (action === 'alter') {
          change = {
            type: 'setConstraintEnforced',
            name: String(constraint),
            enforced: clause.enforced === 'enforced',
          };
        } else if (action !== 'add') {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        } else {
          const def = clause.create_definitions as {
            constraint_type: string;
            constraint: string | null;
            index?: string | null;
            index_type?: unknown;
            definition: unknown[];
            index_options?: unknown[] | null;
            reference_definition?: unknown;
            expr?: unknown;
          };
          if (def.constraint_type === 'primary key') {
            change = {
              type: 'addPrimaryKey',
              key_list: indexKeyParts(def.definition as never),
              indexType: indexType(def.index_type, def.index_options),
            };
          } else if (isUniqueConstraint(def.constraint_type)) {
            const index: IndexChange = {
              name: def.index ?? def.constraint ?? null,
              kind: 'unique',
              key_list: indexKeyParts(def.definition as never),
              type: indexType(def.index_type, def.index_options),
              visible: indexVisible(def.index_options),
              comment: indexComment(def.index_options),
            };
            change = { type: 'addIndex', index };
          } else if (def.constraint_type.toLowerCase() === 'foreign key') {
            const ref = def.reference_definition as {
              definition: ColumnRef[];
              table: { db: string | null; table: string }[];
              on_action?: { type: string; value: { value: string } }[];
            };
            const onDelete = ref.on_action?.find((a) => a.type === 'on delete');
            const onUpdate = ref.on_action?.find((a) => a.type === 'on update');
            change = {
              type: 'addForeignKey',
              foreignKey: {
                name: def.constraint ?? def.index ?? null,
                columns: (def.definition as ColumnRef[]).map((sub) =>
                  String(sub.column)
                ),
                refDatabase: ref.table[0]?.db ?? null,
                refTable: ref.table[0]?.table ?? '',
                refColumns: ref.definition.map((sub) => String(sub.column)),
                onDelete: onDelete
                  ? referenceAction(onDelete.value.value)
                  : null,
                onUpdate: onUpdate
                  ? referenceAction(onUpdate.value.value)
                  : null,
              },
            };
          } else if (def.constraint_type === 'check') {
            change = {
              type: 'addCheck',
              name: def.constraint,
              expression: def.definition[0] as never,
              enforced: true,
            };
          } else {
            throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
          }
        }
      } else if (resource === 'keys') {
        change = { type: 'toggleKeys', enabled: action === 'enable' };
      } else if (resource === 'force') {
        change = { type: 'force' };
      } else if (action === 'order by') {
        const orderby = clause.orderby as {
          expr: { column: string };
          type: string;
        }[];
        change = {
          type: 'orderBy',
          columns: orderby.map((item) => ({
            column: String(item.expr.column),
            direction: item.type === 'DESC' ? 'DESC' : 'ASC',
          })),
        };
      } else if (resource === 'algorithm') {
        change = {
          type: 'setAlgorithm',
          algorithm: clause.algorithm as
            'DEFAULT' | 'INSTANT' | 'INPLACE' | 'COPY',
        };
      } else if (resource === 'lock') {
        change = {
          type: 'setLock',
          lock: clause.lock as 'DEFAULT' | 'NONE' | 'SHARED' | 'EXCLUSIVE',
        };
      } else if (resource === 'table' && action === 'rename') {
        change = {
          type: 'renameTable',
          database: null,
          table: String(clause.table),
        };
      } else if (resource === 'partition') {
        const partitions = clause.partitions as {
          expr?: { column?: string; value?: number };
          name?: { value: string };
        }[];
        if (action === 'coalesce') {
          change = {
            type: 'coalescePartition',
            count: Number(partitions[0]?.expr?.value),
          };
        } else if (action === 'add') {
          change = {
            type: 'addPartition',
            definitions: partitions.map((part) => ({
              name: String(part.name?.value),
              values: null,
            })),
          };
        } else {
          const names = partitions.map((part) => String(part.expr?.column));
          const op = String(action).toUpperCase();
          change = {
            type: 'partitionOperation',
            operation: op as never,
            partitions: names,
          };
        }
      } else if (action === 'convert' && resource === 'charset') {
        change = {
          type: 'convertCharset',
          charset: String(clause.charset),
          collation: clause.collate ? collationFrom(clause.collate) : null,
        };
      } else if (resource === 'engine') {
        change = {
          type: 'setTableOptions',
          options: { engine: String(clause.engine) },
        };
      } else if (resource === 'auto_increment') {
        change = {
          type: 'setTableOptions',
          options: { autoIncrement: BigInt(clause.auto_increment as number) },
        };
      } else if (resource === 'comment') {
        const quoted = String(clause.comment);
        const quote = quoted[0] ?? '';
        change = {
          type: 'setTableOptions',
          options: {
            comment: quoted.slice(1, -1).replaceAll(quote + quote, quote),
          },
        };
      } else if (resource === 'row_format') {
        change = {
          type: 'setTableOptions',
          options: { rowFormat: String(clause.row_format) },
        };
      } else if (
        resource === 'charset' ||
        resource === 'character set' ||
        resource === 'default charset' ||
        resource === 'default character set'
      ) {
        const charsetNode = clause[resource] as { value: string };
        change = {
          type: 'setTableOptions',
          options: { charset: charsetNode.value },
        };
      } else if (resource === 'collate' || resource === 'default collate') {
        change = {
          type: 'setTableOptions',
          options: { collation: collationFrom(clause[resource]) },
        };
      } else {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      changes.push(change);
      if (change.type === 'addColumn' || change.type === 'changeColumn') {
        const key_list: IndexKeyPart[] = [
          { column: change.column.name, prefixLength: null, direction: 'ASC' },
        ];
        if (clause.primary_key) {
          changes.push({ type: 'addPrimaryKey', key_list, indexType: null });
        }
        if (clause.unique) {
          changes.push({
            type: 'addIndex',
            index: {
              name: null,
              kind: 'unique',
              key_list,
              type: null,
              visible: true,
              comment: null,
            },
          });
        }
      }
    }
  }
  return TransactionManager.run(
    async (txParams) => {
      const result = await engine.modifyTable({
        dynamodb,
        session,
        database,
        table,
        transaction: txParams.transaction,
        changes,
        signal,
      });
      return result.affectedRows === undefined
        ? undefined
        : { affectedRows: result.affectedRows };
    },
    { dynamodb, session, ast, signal }
  );
}

interface ParsedClause {
  action?: string;
  resource?: string;
  keyword?: string;
  [key: string]: unknown;
}

function referenceAction(value: string): ReferenceAction {
  return value.toUpperCase() as ReferenceAction;
}

function collationFrom(node: unknown): COLLATIONS {
  return getCollation(
    typeof node === 'string' ? node : (node as { value: string }).value
  );
}

function indexType(indexTypeNode: unknown, options: unknown): IndexType {
  const list = [
    indexTypeNode,
    ...((options as unknown[] | null | undefined) ?? []),
  ] as ({ type?: unknown } | null | undefined)[];
  const found = list.find(
    (opt) => opt?.type === 'btree' || opt?.type === 'hash'
  )?.type;
  return found === 'btree' || found === 'hash' ? found : null;
}

function indexVisible(options: unknown): boolean {
  const list = (options as { type?: string }[] | null | undefined) ?? [];
  return !list.some((opt) => opt.type === 'invisible');
}

function indexComment(options: unknown): string | null {
  const list =
    (options as
      { type?: string; value?: { value: string } }[] | null | undefined) ?? [];
  const found = list.find((opt) => opt.type === 'comment');
  return found?.value?.value ?? null;
}
